// Applicant Recording Playback - custom MSE player for the MediaMTX playback server.
// Combines all recording segments into a single seekable timeline.
(function () {
  const BASE = window.videoRecordsURL || "";
  const states = new Map();
  const recordingSegments = new Map();
  const loads = new Map();
  // After a jump, a short first request shows the picture quickly; reading ahead then uses
  // longer requests, because MediaMTX scans the file from its start on every /get.
  const SEEK_CHUNK_SECONDS = 10;
  const PREFETCH_CHUNK_SECONDS = 60;
  const BUFFER_AHEAD_SECONDS = 90;
  const KEEP_BEHIND_SECONDS = 60;
  const TRIM_MIN_SECONDS = 30;
  const KEYFRAME_SLACK_SECONDS = 5;
  const HOLE_SEARCH_SECONDS = 600;
  const MIN_HOLE_SECONDS = 1;
  // A failed range is narrowed down to pieces of this size before it is marked damaged.
  const DAMAGE_RESOLUTION_SECONDS = 2;

  function listUrl(path) {
    const url = new URL('/list', BASE);
    url.searchParams.set('path', path);
    return url.toString();
  }

  function getUrl(path, start, duration) {
    const url = new URL('/get', BASE);
    url.searchParams.set('path', path);
    url.searchParams.set('start', start);
    url.searchParams.set('duration', String(duration));
    url.searchParams.set('format', 'fmp4');
    return url.toString();
  }

  function addSeconds(value, seconds) {
    if (seconds === 0) return value;
    const milliseconds = toEpochSeconds(value) * 1000;
    if (!Number.isFinite(milliseconds)) return String(value);
    const fraction = typeof value === 'string'
      ? value.match(/\.(\d+)(?=Z|[+-]\d{2}:\d{2}$)/)?.[1]
      : null;
    const wholeSecond = Math.floor(milliseconds / 1000) * 1000 + seconds * 1000;
    const utc = new Date(wholeSecond).toISOString();
    return fraction ? utc.replace(/\.000Z$/, `.${fraction}Z`) : utc;
  }

  // MediaMTX /list returns `start` as an ISO-8601 string (e.g. "2026-03-18T18:23:16-04:00").
  function toEpochSeconds(value) {
    const ms = typeof value === 'number' ? value * 1000 : Date.parse(value);
    return Number.isFinite(ms) ? ms / 1000 : NaN;
  }

  function formatLocalTime(value) {
    const ms = typeof value === 'number' ? value * 1000 : Date.parse(value);
    if (!Number.isFinite(ms)) return String(value);
    return new Intl.DateTimeFormat(undefined, {
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).format(new Date(ms));
  }

  function setStatus(el, text) {
    if (!el) return;
    const spinner = el.querySelector?.('[data-status-spinner]');
    const message = el.querySelector?.('[data-status-message]');
    if (spinner && message) {
      const value = text || '';
      const loading = value.startsWith('Cargando');
      if (loading && message.textContent && !message.textContent.startsWith('Cargando')) return;
      spinner.style.display = loading ? 'inline-block' : 'none';
      message.textContent = loading ? '' : value;
      el.title = value;
      el.setAttribute('aria-label', value);
      return;
    }
    if (!text) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    el.textContent = text;
    el.classList.remove('hidden');
  }

  function clearLoadingStatus(el) {
    if (!el) return;
    const message = el.querySelector?.('[data-status-message]');
    const current = message ? message.textContent : el.textContent;
    if (!current || current.startsWith('Cargando')) setStatus(el, '');
  }

  // --- MP4 (fragmented) helpers ---

  function readU32(b, i) {
    return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  }

  function indexOfAscii(bytes, str) {
    const pat = [];
    for (let i = 0; i < str.length; i++) pat.push(str.charCodeAt(i));
    outer:
    for (let i = 0; i <= bytes.length - pat.length; i++) {
      for (let k = 0; k < pat.length; k++) {
        if (bytes[i + k] !== pat[k]) continue outer;
      }
      return i;
    }
    return -1;
  }

  function hex2(n) {
    return n.toString(16).padStart(2, '0').toUpperCase();
  }

  // Build an MSE codec string from the init segment (ftyp+moov).
  function codecString(init) {
    const j = indexOfAscii(init, 'avcC');
    let video = 'avc1.42C01F';
    if (j >= 0 && j + 7 < init.length) {
      video = 'avc1.' + hex2(init[j + 5]) + hex2(init[j + 6]) + hex2(init[j + 7]);
    }
    let audio = null;
    if (indexOfAscii(init, 'Opus') >= 0) audio = 'opus';
    else if (indexOfAscii(init, 'mp4a') >= 0) audio = 'mp4a.40.2';
    return 'video/mp4; codecs="' + video + (audio ? ',' + audio : '') + '"';
  }

  // Split an fMP4 into its init segment (ftyp+moov) and its media fragments.
  function splitInitAndMedia(bytes) {
    let i = 0;
    while (i + 8 <= bytes.length) {
      let size = readU32(bytes, i);
      const type = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]);
      if (size === 1) size = readU32(bytes, i + 8) * 2 ** 32 + readU32(bytes, i + 12);
      if (size < 8) break;
      if (type === 'moov') {
        return { init: bytes.subarray(0, i + size), media: bytes.subarray(i + size) };
      }
      i += size;
    }
    return { init: bytes, media: bytes.subarray(bytes.length) };
  }

  function appendBuffer(sb, data, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      if (!data || data.byteLength === 0) return resolve();
      const cleanup = () => {
        sb.removeEventListener('updateend', onEnd);
        sb.removeEventListener('error', onErr);
        signal.removeEventListener('abort', onAbort);
      };
      const onEnd = () => {
        cleanup();
        resolve();
      };
      const onErr = () => {
        cleanup();
        const err = new Error('SourceBuffer append failed');
        err.name = 'AppendError';
        reject(err);
      };
      const onAbort = () => { cleanup(); reject(signal.reason); };
      sb.addEventListener('updateend', onEnd);
      sb.addEventListener('error', onErr);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        sb.appendBuffer(data);
      } catch (e) {
        // InvalidStateError: the MediaSource was closed by an earlier media error.
        cleanup();
        reject(e);
      }
    });
  }

  function sameBytes(a, b) {
    if (!a || !b) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  async function fetchBytes(url, signal) {
    const resp = await fetch(url, { signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return new Uint8Array(await resp.arrayBuffer());
  }

  // --- Timestamp <-> unified timeline mapping ---

  function segmentAt(st, ts) {
    for (const s of st.segments) {
      if (ts >= s.epoch && ts < s.epoch + s.duration) {
        return s;
      }
    }
    return null;
  }

  function timestampAtPlayerTime(st, playerTime) {
    const segment = st.segments.find(s => playerTime >= s.timelineStart && playerTime < s.timelineStart + s.duration);
    return segment ? segment.epoch + (playerTime - segment.timelineStart) : null;
  }

  function isPlayerTimeBuffered(video, playerTime) {
    for (let i = 0; i < video.buffered.length; i++) {
      if (playerTime >= video.buffered.start(i) - 0.25 && playerTime < video.buffered.end(i)) return true;
    }
    return false;
  }

  // --- Loaded intervals (player time, half-open [from, to)) ---

  function addInterval(list, from, to) {
    const merged = [];
    let a = from;
    let b = to;
    for (const [s, e] of list) {
      if (e < a || s > b) merged.push([s, e]);
      else { a = Math.min(a, s); b = Math.max(b, e); }
    }
    merged.push([a, b]);
    return merged.sort((x, y) => x[0] - y[0]);
  }

  function subtractInterval(list, from, to) {
    const result = [];
    for (const [s, e] of list) {
      if (e <= from || s >= to) { result.push([s, e]); continue; }
      if (s < from) result.push([s, from]);
      if (e > to) result.push([to, e]);
    }
    return result;
  }

  function intervalAt(list, t) {
    return list.find(([s, e]) => t >= s && t < e) || null;
  }

  function superseded() {
    return new DOMException('Superseded', 'AbortError');
  }

  // Thrown for player time inside a stretch the browser could not decode.
  class DamagedRangeError extends Error {
    constructor(from, to) {
      super('Damaged recording range');
      this.name = 'DamagedRangeError';
      this.from = from;
      this.to = to;
    }
  }

  // End of the loaded run containing playerTime, or null when playerTime is not loaded.
  function loadedRunEnd(st, playerTime) {
    const run = st.loaded.find(([s, e]) => playerTime >= s && playerTime < e);
    return run ? run[1] : null;
  }

  function segmentIndexAtPlayer(st, playerTime) {
    return st.segments.findIndex(s => playerTime >= s.timelineStart && playerTime < s.timelineStart + s.duration);
  }

  function enqueueAppend(st, action) {
    const next = st.appendQueue.then(() => {
      if (st.signal.aborted) throw st.signal.reason;
      return action();
    });
    st.appendQueue = next.catch(() => {});
    return next;
  }

  // A listed segment can still lack video for long stretches (the encoder stopped sending
  // frames while audio continued). Right after a range is appended, whatever part of it is
  // not buffered has no picture: report it so the timeline stops calling it covered.
  function recordHoles(st, from, to) {
    const buffered = st.sourceBuffer.buffered;
    const found = [];
    let covered = from;
    for (let i = 0; i < buffered.length; i++) {
      const start = Math.max(buffered.start(i), from);
      const end = Math.min(buffered.end(i), to);
      if (end <= start) continue;
      if (start - covered >= MIN_HOLE_SECONDS) found.push([covered, start]);
      covered = Math.max(covered, end);
    }
    if (to - covered >= MIN_HOLE_SECONDS) found.push([covered, to]);
    const previous = st.holes;
    st.holes = found.reduce((list, [a, b]) => addInterval(list, a, b), subtractInterval(st.holes, from, to));
    if (JSON.stringify(previous) !== JSON.stringify(st.holes)) publishHoles(st);
  }

  function publishHoles(st) {
    let clean = st.holes;
    for (const [a, b] of st.damaged) clean = subtractInterval(clean, a, b);
    const epochs = [
      ...clean.map(([a, b]) => ({ epoch: timestampAtPlayerTime(st, a), duration: b - a })),
      ...st.damaged.map(([a, b]) => ({ epoch: timestampAtPlayerTime(st, a), duration: b - a, damaged: true })),
    ].filter(h => Number.isFinite(h.epoch));
    window.setTelemetryRecordingHoles?.(st.participationID, epochs);
  }

  // --- Damaged stretches ---
  // When the browser cannot parse or decode a stretch it closes the MediaSource for good:
  // every later append throws. Remember the stretch, attach a fresh MediaSource and go on.
  // A failed range longer than DAMAGE_RESOLUTION_SECONDS is only "suspect": it is reloaded
  // in pieces of that size, so a damaged part costs at most that much of the recording.
  function markDamaged(st, from, to) {
    if (to - from > DAMAGE_RESOLUTION_SECONDS + 1e-6) st.suspect = addInterval(st.suspect, from, to);
    else st.damaged = addInterval(st.damaged, from, to);
    console.warn(`Recording range ${from.toFixed(1)}–${to.toFixed(1)}s could not be decoded; reloading the player`);
    publishHoles(st);
    rebuild(st);
    return new DamagedRangeError(from, to);
  }

  // The decoder failed while playing: blame the appended range under the playhead.
  function onMediaError(st) {
    if (st.rebuilding || st.signal.aborted) return;
    const t = st.video.currentTime || 0;
    const range = intervalAt(st.appended, t) || st.appended[st.appended.length - 1] || [t, t + SEEK_CHUNK_SECONDS];
    markDamaged(st, range[0], range[1]);
  }

  async function attachMediaSource(st) {
    const generation = ++st.generation;
    const mediaSource = new MediaSource();
    if (st.objectUrl) URL.revokeObjectURL(st.objectUrl);
    Object.assign(st, { mediaSource, objectUrl: URL.createObjectURL(mediaSource), sourceBuffer: null,
      currentInit: null, loaded: [], appended: [], appendQueue: Promise.resolve() });
    st.video.src = st.objectUrl;
    await new Promise((resolve, reject) => {
      const onAbort = () => reject(st.signal.reason);
      st.signal.addEventListener('abort', onAbort, { once: true });
      mediaSource.addEventListener('sourceopen', () => {
        st.signal.removeEventListener('abort', onAbort);
        resolve();
      }, { once: true, signal: st.signal });
    });
    if (generation !== st.generation) throw superseded();
    st.sourceBuffer = mediaSource.addSourceBuffer(st.mime);
    try { mediaSource.duration = st.totalDuration; } catch (e) { }
  }

  function rebuild(st) {
    if (st.rebuilding) return st.rebuilding;
    // Failing again before the last resume finished: keep that resume's target and intent,
    // the fresh source already reset the playhead and paused state.
    const resumeAt = st.resumePending ? st.resumeAt : (st.video.currentTime || 0);
    // video.paused is already true here: a media error pauses without a 'pause' event.
    const wasPlaying = st.resumePending ? st.resumePlay : st.wantsPlay;
    const token = ++st.resumeToken;
    // The new source starts at 0: until the playhead is back, the player's events are stale.
    st.resumePending = st.followVideo;
    st.resumeAt = resumeAt;
    st.resumePlay = wasPlaying;
    for (const p of st.pending) p.controller.abort(superseded());
    st.rebuilding = attachMediaSource(st).finally(() => { st.rebuilding = null; });
    st.rebuilding.then(() => {
      // A pending chart selection retries on its own (seekRecording).
      if (st.followVideo && st.resume) return st.resume(resumeAt, wasPlaying);
    }).catch(err => {
      if (!st.signal.aborted) console.error('Unable to reload the player:', err);
    }).finally(() => { if (st.resumeToken === token) st.resumePending = false; });
    return st.rebuilding;
  }

  // First player time at or after t outside damaged stretches.
  function skipDamaged(st, t) {
    let range;
    while ((range = intervalAt(st.damaged, t))) t = range[1];
    return t;
  }

  // Download [start, end) seconds of segment i and append it. Each request has its own
  // AbortController so downloads nobody needs anymore can be cancelled (cancelStale).
  function requestRange(st, i, start, end, kind) {
    const segment = st.segments[i];
    const controller = new AbortController();
    const onDispose = () => controller.abort(st.signal.reason);
    st.signal.addEventListener('abort', onDispose, { once: true });
    const req = { from: segment.timelineStart + start, to: segment.timelineStart + end, controller, kind };
    const generation = st.generation;
    req.promise = (async () => {
      try {
        if (kind !== 'prefetch') setStatus(st.status, 'Cargando tramo de video...');
        let bytes;
        if (st.preloaded && st.preloaded.from === req.from && st.preloaded.to === req.to) {
          bytes = st.preloaded.bytes;
          st.preloaded = null;
        } else {
          const url = getUrl(st.participationID, addSeconds(segment.start, start), end - start);
          bytes = await fetchBytes(url, controller.signal);
        }
        const parts = splitInitAndMedia(bytes);
        // Once downloaded, always append: aborting mid-append would leave the SourceBuffer busy.
        await enqueueAppend(st, async () => {
          if (generation !== st.generation) throw superseded();
          const sb = st.sourceBuffer;
          try {
            if (!sameBytes(st.currentInit, parts.init)) {
              const nextMime = codecString(parts.init);
              if (st.currentInit || nextMime !== st.mime) {
                try { sb.changeType(nextMime); }
                catch (err) { console.warn('SourceBuffer.changeType failed for recording range', err); }
              }
              await appendBuffer(sb, parts.init, st.signal);
              st.currentInit = parts.init;
              st.mime = nextMime;
            }
            sb.timestampOffset = req.from;
            await appendBuffer(sb, parts.media, st.signal);
          } catch (err) {
            if (st.signal.aborted) throw err;
            if (generation !== st.generation) throw superseded();
            // The browser rejected these bytes: this range is damaged.
            if (err?.name === 'AppendError') throw markDamaged(st, req.from, req.to);
            // The MediaSource was already closed by a decoding error during playback.
            if (err?.name === 'InvalidStateError') { onMediaError(st); throw superseded(); }
            throw err;
          }
          recordHoles(st, req.from, req.to);
          st.appended.push([req.from, req.to]);
        });
        if (generation === st.generation) st.loaded = addInterval(st.loaded, req.from, req.to);
      } finally {
        st.pending = st.pending.filter(p => p !== req);
        st.signal.removeEventListener('abort', onDispose);
        if (!st.pending.some(p => p.kind !== 'prefetch')) clearLoadingStatus(st.status);
      }
    })();
    st.pending.push(req);
    return req;
  }

  // Make sure playerTime is loaded, downloading `chunk` seconds from there if needed.
  // Resolves to the end of the loaded run containing playerTime (null past the media end).
  // Rejects with AbortError when the download was cancelled by a newer selection.
  async function ensureAt(st, playerTime, chunk, kind) {
    if (st.rebuilding) await st.rebuilding;
    const damaged = intervalAt(st.damaged, playerTime);
    if (damaged) throw new DamagedRangeError(damaged[0], damaged[1]);
    const runEnd = loadedRunEnd(st, playerTime);
    if (runEnd !== null) return runEnd;
    const i = segmentIndexAtPlayer(st, playerTime);
    if (i < 0) return null;
    const pending = st.pending.find(p => playerTime >= p.from && playerTime < p.to);
    if (pending) {
      if (kind !== 'prefetch') pending.kind = kind;
      await pending.promise;
      return loadedRunEnd(st, playerTime);
    }
    const segment = st.segments[i];
    // MediaMTX only takes whole-second offsets from the listed start (see addSeconds).
    // The epsilon absorbs float error (1304.734 - 582.734 = 721.999…) at range boundaries.
    const start = Math.floor(playerTime - segment.timelineStart + 1e-6);
    const nextBoundary = [...st.loaded.map(r => r[0]), ...st.pending.map(p => p.from),
      ...st.damaged.map(r => r[0]), ...st.suspect.map(r => r[0])]
      .filter(t => t > playerTime && t < segment.timelineStart + segment.duration)
      .reduce((a, b) => Math.min(a, b), Infinity) - segment.timelineStart;
    // Inside a suspect stretch, load small pieces so a damaged one is pinned down.
    if (intervalAt(st.suspect, playerTime)) chunk = Math.min(chunk, DAMAGE_RESOLUTION_SECONDS);
    const end = Math.min(start + chunk, segment.duration, nextBoundary);
    await requestRange(st, i, start, end, kind).promise;
    return loadedRunEnd(st, playerTime);
  }

  // Cancel every download that does not cover playerTime (a new selection supersedes them).
  function cancelStale(st, playerTime) {
    for (const p of st.pending) {
      if (!(playerTime >= p.from && playerTime < p.to)) p.controller.abort(new DOMException('Superseded', 'AbortError'));
    }
  }

  // Read ahead only while playing; a paused reviewer jumping between windows downloads
  // just what each jump needs.
  async function prefetch(st) {
    if (st.prefetching) return;
    st.prefetching = true;
    try {
      while (!st.signal.aborted && !st.video.paused && st.followVideo && !st.rebuilding) {
        const now = st.video.currentTime || 0;
        if (loadedRunEnd(st, now) === null) break;
        // Read ahead past loaded runs and known damaged stretches.
        let edge = now;
        for (let next; (next = loadedRunEnd(st, edge) ?? (intervalAt(st.damaged, edge)?.[1])) != null;) edge = next;
        if (edge - now >= BUFFER_AHEAD_SECONDS || edge >= st.totalDuration) break;
        if (await ensureAt(st, edge, PREFETCH_CHUNK_SECONDS, 'prefetch') === null) break;
      }
    } catch (err) {
      // A damaged range found while reading ahead already reloaded the player.
      if (!st.signal.aborted && err?.name !== 'AbortError' && err?.name !== 'DamagedRangeError') console.warn('Unable to read ahead:', err);
    } finally {
      st.prefetching = false;
    }
  }

  function removeRange(st, from, to) {
    const generation = st.generation;
    return enqueueAppend(st, () => new Promise((resolve, reject) => {
      if (generation !== st.generation) { reject(superseded()); return; }
      const sb = st.sourceBuffer;
      const onEnd = () => { cleanup(); resolve(); };
      const onError = () => { cleanup(); reject(new Error('SourceBuffer remove failed')); };
      const cleanup = () => { sb.removeEventListener('updateend', onEnd); sb.removeEventListener('error', onError); };
      sb.addEventListener('updateend', onEnd, { once: true });
      sb.addEventListener('error', onError, { once: true });
      try { sb.remove(from, to); } catch (err) { cleanup(); reject(err); }
    })).then(() => {
      // remove() also drops frames up to the next keyframe after `to`: treat that as unloaded too.
      st.loaded = subtractInterval(st.loaded, from, to + KEYFRAME_SLACK_SECONDS);
    });
  }

  // Keep only [now - KEEP_BEHIND, now + BUFFER_AHEAD + one chunk]. Jumping around the
  // recording otherwise leaves stale ranges ahead of the playhead until the quota runs out.
  function trimBuffer(st) {
    const sb = st.sourceBuffer;
    // While a chart selection is pending the playhead is stale: do not trim around it.
    if (!sb || sb.updating || st.trimming || st.rebuilding || !st.followVideo) return;
    const now = st.video.currentTime || 0;
    const keepFrom = now - KEEP_BEHIND_SECONDS;
    const keepTo = now + BUFFER_AHEAD_SECONDS + PREFETCH_CHUNK_SECONDS;
    const cuts = [];
    for (let i = 0; i < sb.buffered.length; i++) {
      const start = sb.buffered.start(i);
      const end = sb.buffered.end(i);
      if (Math.min(end, keepFrom) - start >= TRIM_MIN_SECONDS) cuts.push([start, Math.min(end, keepFrom)]);
      if (end - Math.max(start, keepTo) >= TRIM_MIN_SECONDS) cuts.push([Math.max(start, keepTo), end]);
    }
    if (cuts.length === 0) return;
    st.trimming = true;
    Promise.all(cuts.map(([from, to]) => removeRange(st, from, to)))
      .catch(err => { if (!st.signal.aborted && err?.name !== 'AbortError') console.warn('Unable to trim video buffer:', err); })
      .finally(() => { st.trimming = false; });
  }

  // Start of the first stretch at or after playerTime with at least half a second of media.
  function playableFrom(video, playerTime) {
    for (let i = 0; i < video.buffered.length; i++) {
      const from = Math.max(video.buffered.start(i), playerTime);
      if (video.buffered.end(i) - from >= 0.5) return from;
    }
    return null;
  }

  // Recordings can lack video inside a listed segment and consecutive segments leave tiny
  // gaps. Load forward from playerTime until media resumes; null when nothing plays within
  // HOLE_SEARCH_SECONDS.
  async function nextPlayableTime(st, playerTime) {
    let t = playerTime;
    while (t < playerTime + HOLE_SEARCH_SECONDS) {
      const damaged = intervalAt(st.damaged, t);
      if (damaged) { t = damaged[1]; continue; }
      const runEnd = await ensureAt(st, t, PREFETCH_CHUNK_SECONDS, 'need');
      if (runEnd === null) return null;
      const resume = playableFrom(st.video, skipDamaged(st, playerTime));
      if (resume !== null && resume < runEnd) return resume;
      t = runEnd;
    }
    return null;
  }

  function publishSegments(participationID, segments) {
    recordingSegments.set(participationID, segments);
    if (window.setTelemetryRecordingSegments) window.setTelemetryRecordingSegments(participationID, segments);
  }

  function updatePosition(participationID, timestamp, video) {
    const position = document.getElementById(`telemetry-position-${participationID}`);
    if (!position || !Number.isFinite(timestamp)) return;
    const minutes = Math.floor((video.currentTime || 0) / 60);
    const seconds = Math.floor((video.currentTime || 0) % 60).toString().padStart(2, '0');
    position.textContent = `Hora local: ${formatLocalTime(timestamp)} · Video: ${minutes}:${seconds}`;
  }

  function seekVideo(video, t) {
    return new Promise((resolve) => {
      const doSeek = () => {
        try {
          video.currentTime = t;
          video.play().catch(() => {});
        } catch (e) { }
        resolve();
      };
      if (video.readyState >= 1) doSeek();
      else video.addEventListener('loadedmetadata', doSeek, { once: true });
    });
  }

  // --- Loading ---

  async function loadRecordings(participationID, container, video, status) {
    window.disposeTelemetryRecording(participationID);
    const controller = new AbortController();
    const { signal } = controller;
    loads.set(participationID, controller);
    if (!BASE) {
      setStatus(status, 'Grabaciones no disponibles (sin servidor de video configurado).');
      publishSegments(participationID, []);
      return;
    }

    const prev = states.get(participationID);
    if (prev && prev.objectUrl) URL.revokeObjectURL(prev.objectUrl);
    states.delete(participationID);
    if (container) container.innerHTML = '';
    video.classList.add('hidden');
    setStatus(status, 'Cargando grabación...');

    try {
      const resp = await fetch(listUrl(participationID), { signal });
      if (resp.status === 400 || resp.status === 404) {
        setStatus(status, 'Grabaciones no disponibles');
        publishSegments(participationID, []);
        return;
      }
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const items = await resp.json();
      if (!Array.isArray(items) || items.length === 0) {
        setStatus(status, 'Grabaciones no disponibles');
        publishSegments(participationID, []);
        return;
      }

      items.sort((a, b) => toEpochSeconds(a.start) - toEpochSeconds(b.start));
      const segments = items.map((it) => ({
        start: it.start,
        epoch: toEpochSeconds(it.start),
        duration: it.duration,
        timelineStart: 0,
      }));
      publishSegments(participationID, segments);

      const firstDuration = Math.min(SEEK_CHUNK_SECONDS, segments[0].duration);
      const firstBytes = await fetchBytes(getUrl(participationID, segments[0].start, firstDuration), signal);
      const mime = codecString(splitInitAndMedia(firstBytes).init);

      if (!window.MediaSource || !MediaSource.isTypeSupported(mime)) {
        console.warn('MSE unsupported for', mime, '- falling back to per-segment playback');
        setupFallback(participationID, segments, container, video, status);
        return;
      }

      let offset = 0;
      for (const segment of segments) {
        segment.timelineStart = offset;
        offset += segment.duration;
      }
      // followVideo: the timeline mirrors the player only while it shows what the user picked.
      // damaged/suspect: stretches the browser could not decode (see markDamaged).
      const st = { segments, mediaSource: null, sourceBuffer: null, objectUrl: null, video, signal,
        mime, currentInit: null, loaded: [], appended: [], pending: [], holes: [], damaged: [], suspect: [],
        appendQueue: Promise.resolve(), status, participationID, followVideo: true, seekToken: 0,
        generation: 0, rebuilding: null, totalDuration: offset, resumeToken: 0, resumePending: false, wantsPlay: false,
        preloaded: { from: 0, to: firstDuration, bytes: firstBytes } };
      states.set(participationID, st);
      await attachMediaSource(st);

      video.classList.remove('hidden');
      renderPlaybackSummary(container, segments);
      const showNotice = message => {
        setStatus(status, message);
        setTimeout(() => { if (status.title === message) setStatus(status, ''); }, 6000);
      };
      // Bit rot is found piece by piece while playing: report consecutive skips as one.
      let lastSkip = null;
      const damagedNotice = (from, to) => {
        const now = performance.now();
        if (lastSkip && now - lastSkip.at < 8000 && from >= lastSkip.from && from - lastSkip.to < 3) from = lastSkip.from;
        lastSkip = { from, to, at: now };
        reportSkip(from, to);
      };
      const reportSkip = (from, to) => showNotice(`Tramo dañado ${formatLocalTime(timestampAtPlayerTime(st, from))}–${formatLocalTime(timestampAtPlayerTime(st, Math.min(to, st.totalDuration - 0.001)))}, omitido`);
      // Show playerTime (or the first undamaged instant after it) on a fresh MediaSource.
      st.resume = async (playerTime, play) => {
        const target = skipDamaged(st, playerTime);
        if (target > playerTime + 0.5) damagedNotice(playerTime, target);
        if (target >= st.totalDuration) { video.pause(); setStatus(status, 'Sin video en este punto'); return; }
        try {
          await ensureAt(st, target, SEEK_CHUNK_SECONDS, 'seek');
        } catch (err) {
          // A newly damaged range triggers another rebuild, which resumes again.
          if (!signal.aborted && err?.name !== 'AbortError' && err?.name !== 'DamagedRangeError') {
            console.error('Error resuming recording:', err);
            setStatus(status, 'No se pudo cargar esta parte de la grabación');
          }
          return;
        }
        if (signal.aborted || !st.followVideo || st.rebuilding) return;
        if (video.readyState < 1) {
          await new Promise(resolve => video.addEventListener('loadedmetadata', resolve, { once: true, signal }));
        }
        if (st.rebuilding) return;  // failed again meanwhile; the newer rebuild resumes
        st.resumePending = false;
        video.currentTime = target;
        if (play) video.play().catch(() => {});
      };
      video.addEventListener('error', () => onMediaError(st), { signal });
      video.addEventListener('play', () => { st.wantsPlay = true; }, { signal });
      video.addEventListener('pause', () => { if (!st.rebuilding && !st.resumePending) st.wantsPlay = false; }, { signal });
      // Skip stretches without video instead of stalling on them. Only while the video
      // drives the timeline: a pending chart selection decides on its own (seekRecording).
      const recoverPlayback = async () => {
        const from = video.currentTime || 0;
        if (st.rebuilding || st.resumePending || st.recovering || !st.followVideo || signal.aborted || playableFrom(video, from) === from) return;
        st.recovering = true;
        try {
          const resume = await nextPlayableTime(st, from);
          if (signal.aborted || !st.followVideo || Math.abs((video.currentTime || 0) - from) > 0.5) return;
          if (resume === null) {
            if (from < st.totalDuration - 0.5) {
              video.pause();
              setStatus(status, 'Sin video en este punto');
            }
            return;
          }
          if (resume <= from) return;
          if (st.damaged.some(([a, b]) => a < resume && b > from)) {
            damagedNotice(from, resume);
          } else if (resume - from >= 1) {
            showNotice(`Sin video ${formatLocalTime(timestampAtPlayerTime(st, from))}–${formatLocalTime(timestampAtPlayerTime(st, resume))}, omitido`);
          }
          video.currentTime = resume;
        } catch (err) {
          if (!signal.aborted && err?.name !== 'AbortError' && err?.name !== 'DamagedRangeError') { console.error('Error skipping recording gap:', err); setStatus(status, 'No se pudo cargar esta parte de la grabación'); }
        } finally {
          st.recovering = false;
        }
      };
      const ensureForCurrentTime = () => {
        // A pending chart selection owns loading (seekRecording); the playhead is stale.
        if (!st.followVideo || st.rebuilding || st.resumePending) return;
        const playerTime = video.currentTime || 0;
        ensureAt(st, playerTime, SEEK_CHUNK_SECONDS, 'seek').then(runEnd => {
          if (signal.aborted || runEnd === null) return;
          if (!isPlayerTimeBuffered(video, playerTime)) recoverPlayback();
          else prefetch(st);
        }).catch(err => {
          if (signal.aborted || err?.name === 'AbortError') return;
          if (err?.name === 'DamagedRangeError') {
            // Scrubbed into a known damaged stretch: continue after it. A stretch that just
            // failed is handled by rebuild(), which resumes on its own.
            if (!st.rebuilding && st.followVideo && intervalAt(st.damaged, video.currentTime || 0)) {
              const from = video.currentTime || 0;
              const to = skipDamaged(st, from);
              damagedNotice(from, to);
              if (to < st.totalDuration) video.currentTime = to;
              else { video.pause(); setStatus(status, 'Sin video en este punto'); }
            }
            return;
          }
          console.error('Error buffering recording:', err);
          setStatus(status, 'No se pudo cargar esta parte de la grabación');
        });
        trimBuffer(st);
      };
      video.addEventListener('waiting', recoverPlayback, { signal });
      const syncTimeline = () => {
        ensureForCurrentTime();
        if (!st.followVideo || st.rebuilding || st.resumePending) return;
        const timestamp = timestampAtPlayerTime(st, video.currentTime || 0);
        if (Number.isFinite(timestamp) && window.setTelemetrySelection) {
          window.setTelemetrySelection(participationID, timestamp);
          updatePosition(participationID, timestamp, video);
        }
      };
      video.addEventListener('timeupdate', syncTimeline, { signal });
      video.addEventListener('seeked', syncTimeline, { signal });
      // Playing or scrubbing the player hands control of the timeline back to the video.
      const followVideo = () => { st.followVideo = true; };
      video.addEventListener('play', followVideo, { signal });
      video.addEventListener('seeking', () => {
        if (st.rebuilding || st.resumePending) return;
        followVideo();
        cancelStale(st, video.currentTime || 0);
        ensureForCurrentTime();
      }, { signal });
      video.addEventListener('playing', () => prefetch(st), { signal });
      await st.resume(0, false);
      const initialTimestamp = timestampAtPlayerTime(st, video.currentTime || 0);
      if (Number.isFinite(initialTimestamp)) window.setTelemetrySelection?.(participationID, initialTimestamp);
      updatePosition(participationID, initialTimestamp, video);
      setStatus(status, '');
    } catch (err) {
      if (signal.aborted) return;
      console.error('Error loading recordings:', err);
      setStatus(status, 'Grabaciones no disponibles');
      publishSegments(participationID, []);
    }
  }

  // Fallback for browsers without MSE support: one button per segment (native player).
  function setupFallback(participationID, segments, container, video, status) {
    setStatus(status, 'Reproductor combinado no soportado; mostrando grabaciones individuales.');
    states.set(participationID, { segments, fallback: true, video, seekToken: 0 });
    publishSegments(participationID, segments);
    if (!container) return;
    container.innerHTML = '';
    segments.forEach((s, idx) => {
      const btn = document.createElement('button');
      btn.className = 'px-3 py-1 bg-shark-700 hover:bg-shark-600 border border-shark-600 text-shark-200 rounded text-xs font-medium transition-colors';
      btn.textContent = `Grabación #${idx + 1} • ${formatLocalTime(s.start)} • ${Math.round(s.duration)}s`;
      btn.onclick = () => {
        video.src = getUrl(participationID, s.start, s.duration);
        video.classList.remove('hidden');
        video.load();
      };
      container.appendChild(btn);
    });
    if (segments[0]) {
      video.src = getUrl(participationID, segments[0].start, segments[0].duration);
      video.classList.remove('hidden');
    }
  }

  // The player must concatenate media, so the shared timeline above is the source
  // of truth for wall-clock time and gaps. This summary makes that explicit.
  function renderPlaybackSummary(container, segments) {
    if (!container) return;
    container.innerHTML = '';
    const first = segments[0];
    const last = segments[segments.length - 1];
    const message = document.createElement('p');
    message.className = 'text-xs text-shark-400';
    message.textContent = `${segments.length} segmento(s), desde ${formatLocalTime(first.start)} hasta ${formatLocalTime(last.epoch + last.duration)}. Los huecos se muestran arriba.`;
    container.appendChild(message);
  }

  window.setupTelemetryModal = function (participationID, containerId, videoId, statusId) {
    const container = document.getElementById(containerId);
    const video = document.getElementById(videoId);
    const status = document.getElementById(statusId);
    if (container && video && status) {
      loadRecordings(participationID, container, video, status);
      const dialog = video.closest('dialog');
      const signal = loads.get(participationID)?.signal;
      dialog?.querySelectorAll('[data-video-step]').forEach(button => button.addEventListener('click', () => {
        if (!Number.isFinite(video.duration)) return;
        video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + Number(button.dataset.videoStep)));
      }, { signal }));
      dialog?.querySelector('[data-video-speed]')?.addEventListener('change', event => {
        // defaultPlaybackRate survives src changes (fallback player swaps segments).
        video.defaultPlaybackRate = video.playbackRate = Number(event.target.value);
      }, { signal });
    }
  };

  window.disposeTelemetryRecording = function (participationID) {
    loads.get(participationID)?.abort();
    loads.delete(participationID);
    const state = states.get(participationID);
    if (state) {
      state.video.pause();
      state.video.removeAttribute('src');
      state.video.load();
      if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
    }
    states.delete(participationID);
    recordingSegments.delete(participationID);
  };

  window.getTelemetryRecordingSegments = function (participationID) {
    return recordingSegments.get(participationID) || [];
  };

  // Seek only when the requested instant is actually recorded. Never snap a gap.
  window.seekRecording = async function (participationID, unixTs) {
    const st = states.get(participationID);
    if (!st || !st.video) return;
    const segment = segmentAt(st, unixTs);
    const status = document.getElementById(`telemetry-status-${participationID}`);
    // Keep the selected instant on the timeline even if the player never gets there.
    const token = ++st.seekToken;
    st.followVideo = false;
    const holdSelection = message => {
      st.video.pause();
      setStatus(status, message);
    };
    if (!segment) {
      holdSelection('Sin video en este instante');
      return;
    }
    setStatus(status, '');
    if (st.fallback) {
      st.video.src = getUrl(participationID, segment.start, segment.duration);
      st.video.load();
      st.video.addEventListener('loadedmetadata', () => {
        seekVideo(st.video, unixTs - segment.epoch);
      }, { once: true });
      return;
    }
    const targetTime = segment.timelineStart + (unixTs - segment.epoch);
    cancelStale(st, targetTime);
    try {
      // A damaged stretch found on the way reloads the player; try again on the new one.
      for (let attempt = 0; ; attempt++) {
        const generation = st.generation;
        try {
          await ensureAt(st, targetTime, SEEK_CHUNK_SECONDS, 'seek');
          break;
        } catch (err) {
          if (token !== st.seekToken || st.followVideo || st.signal.aborted) return;
          if (intervalAt(st.damaged, targetTime)) {
            holdSelection('Este tramo de la grabación está dañado');
            return;
          }
          const reloaded = st.rebuilding || generation !== st.generation;
          if (!reloaded || attempt >= 3) throw err;
          if (st.rebuilding) await st.rebuilding;
        }
      }
      // A newer selection, or the user driving the player, supersedes this request.
      if (token !== st.seekToken || st.followVideo) return;
      if (!isPlayerTimeBuffered(st.video, targetTime)) {
        holdSelection('Sin video en este punto');
        return;
      }
      st.followVideo = true;
      await seekVideo(st.video, targetTime);
      setStatus(status, '');
    } catch (err) {
      if (!st.signal.aborted && token === st.seekToken && !st.followVideo) holdSelection('No se pudo cargar el video');
    }
  };
})();
