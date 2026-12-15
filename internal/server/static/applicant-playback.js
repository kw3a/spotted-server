// Applicant Recording Playback - custom MSE player for the MediaMTX playback server.
// Combines all recording segments into a single seekable timeline.
(function () {
  const BASE = window.videoRecordsURL || "";
  const states = new Map();
  const recordingSegments = new Map();
  const loads = new Map();
  // One streaming /get at a time (see "Streaming download"). It reads at most
  // STREAM_AHEAD_SECONDS past the playhead; an instant up to STREAM_WAIT_SECONDS past what
  // it delivered is reached by reading on instead of a new request.
  const STREAM_AHEAD_SECONDS = 120;
  const STREAM_WAIT_SECONDS = 15;
  const BUFFER_AHEAD_SECONDS = 90;
  // How far after a selected instant its first picture may start (keyframe spacing).
  const FIRST_PICTURE_SECONDS = 2.5;
  // Downloaded media stays (revisiting a window needs no new request) up to this much;
  // beyond it, or when the browser's quota runs out, the farthest stretches go first.
  const MAX_BUFFERED_SECONDS = 600;
  const KEEP_BEHIND_SECONDS = 30;
  const KEYFRAME_SLACK_SECONDS = 5;
  const HOLE_SEARCH_SECONDS = 600;
  const MIN_HOLE_SECONDS = 1;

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

  // Buffered ranges that hold a picture. Chrome reports a stretch without video frames
  // (audio only) as buffered when it arrives in the same append as the frames around it,
  // so the holes found in the samples themselves are taken out.
  function pictureRanges(st) {
    const buffered = st.video.buffered;
    let ranges = [];
    for (let i = 0; i < buffered.length; i++) ranges.push([buffered.start(i), buffered.end(i)]);
    for (const [a, b] of st.holes) ranges = subtractInterval(ranges, a, b);
    return ranges;
  }

  function isPlayerTimeBuffered(st, playerTime) {
    return pictureRanges(st).some(([a, b]) => playerTime >= a - 0.25 && playerTime < b);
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
  // frames while audio continued: hidden tab). Found from the video sample times of each
  // downloaded fragment, not from SourceBuffer.buffered, which bridges such stretches.
  function addHole(st, from, to) {
    if (!(to - from >= MIN_HOLE_SECONDS)) return;
    const previous = st.holes;
    st.holes = addInterval(st.holes, from, to);
    if (JSON.stringify(previous) !== JSON.stringify(st.holes)) publishHoles(st);
  }

  // Track the video samples of `stream` (fragment times are relative to stream.from).
  function trackPictures(st, stream, fragment) {
    const base = stream.from;
    if (!fragment.video) return;
    const { start, end, gaps } = fragment.video;
    // Before the first frame: only a hole from the segment start. A download from inside
    // the segment can begin with audio ahead of its first frame.
    if (stream.videoEnd !== null || stream.offset === 0) addHole(st, stream.videoEnd ?? base, base + start);
    for (const [a, b] of gaps) addHole(st, base + a, base + b);
    stream.videoEnd = Math.max(stream.videoEnd ?? -Infinity, base + end);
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
  function markDamaged(st, from, to) {
    st.damaged = addInterval(st.damaged, from, to);
    console.warn(`Recording range ${from.toFixed(1)}–${to.toFixed(1)}s could not be decoded; reloading the player`);
    publishHoles(st);
    rebuild(st);
    return new DamagedRangeError(from, to);
  }

  // First video keyframe after t seen in the downloaded stream, or null.
  function nextKeyframe(st, t) {
    return st.keyframes.find(k => k > t + 0.05) ?? null;
  }

  // The decoder failed while playing. Frames up to the next keyframe depend on the broken
  // one, so that whole stretch is lost. When the keyframe is not known yet, skip ahead in
  // growing steps until playback holds.
  function onMediaError(st) {
    if (st.rebuilding || st.signal.aborted) return;
    const t = st.video.currentTime || 0;
    const previous = st.damaged.find(([, b]) => Math.abs(b - t) < 0.5);
    st.damageStep = previous ? Math.min((st.damageStep || 2) * 2, 64) : 2;
    const keyframe = nextKeyframe(st, t);
    markDamaged(st, t, keyframe ?? Math.min(t + st.damageStep, st.totalDuration));
  }

  // Appends wait on st.whenAttached while no SourceBuffer exists (first load, rebuilds).
  function expectAttach(st) {
    if (!st.resolveAttached) st.whenAttached = new Promise(resolve => { st.resolveAttached = resolve; });
  }

  async function attachMediaSource(st) {
    const generation = ++st.generation;
    expectAttach(st);
    const mediaSource = new MediaSource();
    if (st.objectUrl) URL.revokeObjectURL(st.objectUrl);
    Object.assign(st, { mediaSource, objectUrl: URL.createObjectURL(mediaSource), sourceBuffer: null,
      currentInit: null, loaded: [] });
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
    const resolve = st.resolveAttached;
    st.resolveAttached = null;
    resolve();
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
    // The running download goes on into the new MediaSource (see appendFragments).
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

  // --- Streaming download ---
  // MediaMTX reads a recording file from its beginning on every /get, so a request costs
  // more the further into the file it starts (seconds near the end of a long file), and
  // concurrent requests slow each other down. The player therefore keeps one request at a
  // time, from the selected instant to the end of its segment, and appends it fragment by
  // fragment as it arrives: the picture shows after the first fragment and playing on needs
  // no new request.

  function concatBytes(chunks) {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return out;
  }

  function boxAt(bytes, i) {
    if (i + 8 > bytes.length) return null;
    let size = readU32(bytes, i);
    let header = 8;
    if (size === 1) {
      if (i + 16 > bytes.length) return null;
      size = readU32(bytes, i + 8) * 2 ** 32 + readU32(bytes, i + 12);
      header = 16;
    }
    if (size < header) throw new Error('Invalid MP4 box size');
    const type = String.fromCharCode(bytes[i + 4], bytes[i + 5], bytes[i + 6], bytes[i + 7]);
    return { type, start: i, body: i + header, end: i + size };
  }

  function childBoxes(bytes, box) {
    const out = [];
    for (let i = box.body; i + 8 <= box.end;) {
      const child = boxAt(bytes, i);
      if (!child || child.end > box.end) break;
      out.push(child);
      i = child.end;
    }
    return out;
  }

  function findChild(bytes, box, type) {
    return childBoxes(bytes, box).find(b => b.type === type) || null;
  }

  // Tracks of an init segment: timescale, whether it is video, trex defaults.
  function parseInit(init) {
    const tracks = new Map();
    const moov = boxAt(init, init.length >= 8 && boxAt(init, 0).type === 'ftyp' ? boxAt(init, 0).end : 0);
    for (const trak of childBoxes(init, moov).filter(b => b.type === 'trak')) {
      const tkhd = findChild(init, trak, 'tkhd');
      const mdia = findChild(init, trak, 'mdia');
      const mdhd = mdia && findChild(init, mdia, 'mdhd');
      const hdlr = mdia && findChild(init, mdia, 'hdlr');
      if (!tkhd || !mdhd || !hdlr) continue;
      const id = readU32(init, tkhd.body + (init[tkhd.body] === 1 ? 20 : 12));
      const timescale = readU32(init, mdhd.body + (init[mdhd.body] === 1 ? 20 : 12));
      const handler = String.fromCharCode(...init.subarray(hdlr.body + 8, hdlr.body + 12));
      tracks.set(id, { timescale, video: handler === 'vide', duration: 0, flags: 0 });
    }
    const mvex = findChild(init, moov, 'mvex');
    for (const trex of mvex ? childBoxes(init, mvex).filter(b => b.type === 'trex') : []) {
      const track = tracks.get(readU32(init, trex.body + 4));
      if (track) {
        track.duration = readU32(init, trex.body + 12);
        track.flags = readU32(init, trex.body + 20);
      }
    }
    return tracks;
  }

  // Media span of a moof in seconds from the start of the response, and its video keyframes.
  function parseFragment(bytes, moof, tracks) {
    let start = Infinity;
    let end = -Infinity;
    const keyframes = [];
    let video = null;
    for (const traf of childBoxes(bytes, moof).filter(b => b.type === 'traf')) {
      const tfhd = findChild(bytes, traf, 'tfhd');
      const track = tfhd && tracks.get(readU32(bytes, tfhd.body + 4));
      if (!track || !track.timescale) continue;
      const flags = readU32(bytes, tfhd.body) & 0xffffff;
      let o = tfhd.body + 8;
      if (flags & 0x1) o += 8;
      if (flags & 0x2) o += 4;
      let defaultDuration = track.duration;
      let defaultFlags = track.flags;
      if (flags & 0x8) { defaultDuration = readU32(bytes, o); o += 4; }
      if (flags & 0x10) o += 4;
      if (flags & 0x20) defaultFlags = readU32(bytes, o);
      const tfdt = findChild(bytes, traf, 'tfdt');
      let dts = !tfdt ? 0 : bytes[tfdt.body] === 1
        ? readU32(bytes, tfdt.body + 4) * 2 ** 32 + readU32(bytes, tfdt.body + 8)
        : readU32(bytes, tfdt.body + 4);
      start = Math.min(start, dts / track.timescale);
      for (const trun of childBoxes(bytes, traf).filter(b => b.type === 'trun')) {
        const runFlags = readU32(bytes, trun.body) & 0xffffff;
        const count = readU32(bytes, trun.body + 4);
        let p = trun.body + 8;
        if (runFlags & 0x1) p += 4;
        let firstFlags = null;
        if (runFlags & 0x4) { firstFlags = readU32(bytes, p); p += 4; }
        for (let k = 0; k < count; k++) {
          let duration = defaultDuration;
          let sampleFlags = k === 0 && firstFlags !== null ? firstFlags : defaultFlags;
          if (runFlags & 0x100) { duration = readU32(bytes, p); p += 4; }
          if (runFlags & 0x200) p += 4;
          if (runFlags & 0x400) { sampleFlags = readU32(bytes, p); p += 4; }
          if (runFlags & 0x800) p += 4;
          if (track.video) {
            const t = dts / track.timescale;
            // sample_is_non_sync_sample clear: a keyframe.
            if (!(sampleFlags & 0x10000)) keyframes.push(t);
            if (!video) video = { start: t, end: t, gaps: [] };
            else if (t - video.end >= MIN_HOLE_SECONDS) video.gaps.push([video.end, t]);
            // A frame's own duration does not count as picture: a stalled encoder's last
            // frame can span the whole gap.
            video.end = Math.max(video.end, t + Math.min(duration / track.timescale, 0.5));
          }
          dts += duration;
        }
      }
      end = Math.max(end, dts / track.timescale);
    }
    return Number.isFinite(start) ? { start, end: Math.max(start, end), keyframes, video } : null;
  }

  // Some WebRTC encoders emit access units holding only a prefix NAL (type 14) or other
  // non-picture NAL units. Chrome's decoder rejects such a sample ("Failed to send video
  // packet for decoding") and the MediaSource dies with it. Fold each one into the next
  // sample (a prefix NAL belongs right before a picture), or into the previous one when it
  // is last. Only the bytes handed to the browser change, never the recording.
  function hasPicture(bytes, from, to) {
    for (let p = from; p + 5 <= to;) {
      const length = readU32(bytes, p);
      const type = bytes[p + 4] & 0x1f;
      if (type >= 1 && type <= 5) return true;
      if (length === 0) return false;
      p += 4 + length;
    }
    return false;
  }

  function writeU32(bytes, i, value) {
    bytes[i] = value >>> 24; bytes[i + 1] = (value >>> 16) & 0xff; bytes[i + 2] = (value >>> 8) & 0xff; bytes[i + 3] = value & 0xff;
  }

  // `fragment` is one moof followed by its mdat. Returns it unchanged when nothing needs fixing.
  function sanitizeFragment(fragment, tracks) {
    const moof = boxAt(fragment, 0);
    for (const traf of childBoxes(fragment, moof).filter(b => b.type === 'traf')) {
      const tfhd = findChild(fragment, traf, 'tfhd');
      const track = tfhd && tracks.get(readU32(fragment, tfhd.body + 4));
      const tfhdFlags = tfhd ? readU32(fragment, tfhd.body) & 0xffffff : 0;
      if (!track?.video || (tfhdFlags & 0x1)) continue;  // only moof-relative data offsets
      let o = tfhd.body + 8;
      if (tfhdFlags & 0x2) o += 4;
      let defaultDuration = track.duration;
      let defaultSize = 0;
      let defaultFlags = track.flags;
      if (tfhdFlags & 0x8) { defaultDuration = readU32(fragment, o); o += 4; }
      if (tfhdFlags & 0x10) { defaultSize = readU32(fragment, o); o += 4; }
      if (tfhdFlags & 0x20) defaultFlags = readU32(fragment, o);
      for (const trun of childBoxes(fragment, traf).filter(b => b.type === 'trun')) {
        const version = fragment[trun.body];
        const runFlags = readU32(fragment, trun.body) & 0xffffff;
        if (!(runFlags & 0x1)) continue;
        const count = readU32(fragment, trun.body + 4);
        let p = trun.body + 8;
        const dataOffset = readU32(fragment, p) | 0;
        p += 4;
        let firstFlags = null;
        if (runFlags & 0x4) { firstFlags = readU32(fragment, p); p += 4; }
        const samples = [];
        let at = moof.start + dataOffset;
        for (let k = 0; k < count; k++) {
          const sample = { duration: defaultDuration, size: defaultSize, flags: k === 0 && firstFlags !== null ? firstFlags : defaultFlags, cto: 0 };
          if (runFlags & 0x100) { sample.duration = readU32(fragment, p); p += 4; }
          if (runFlags & 0x200) { sample.size = readU32(fragment, p); p += 4; }
          if (runFlags & 0x400) { sample.flags = readU32(fragment, p); p += 4; }
          if (runFlags & 0x800) { sample.cto = version === 1 ? readU32(fragment, p) | 0 : readU32(fragment, p); p += 4; }
          sample.empty = !hasPicture(fragment, at, at + sample.size);
          at += sample.size;
          samples.push(sample);
        }
        if (samples.length < 2 || !samples.some(x => x.empty)) continue;
        const merged = [];
        for (let k = 0; k < samples.length; k++) {
          const sample = samples[k];
          if (!sample.empty) { merged.push({ ...sample }); continue; }
          const next = samples[k + 1];
          if (next) {
            // Same decode position as the empty sample; the picture keeps its own timing.
            next.cto += sample.duration;
            next.duration += sample.duration;
            next.size += sample.size;
          } else if (merged.length) {
            merged[merged.length - 1].size += sample.size;
            merged[merged.length - 1].duration += sample.duration;
          } else {
            merged.push({ ...sample });
          }
        }
        // New trun with every per-sample field explicit.
        const newFlags = 0x1 | 0x100 | 0x200 | 0x400 | 0x800;
        const size = 8 + 4 + 4 + 4 + merged.length * 16;
        const box = new Uint8Array(size);
        writeU32(box, 0, size);
        box.set([0x74, 0x72, 0x75, 0x6e], 4);  // 'trun'
        writeU32(box, 8, (version << 24) | newFlags);
        writeU32(box, 12, merged.length);
        merged.forEach((x, k) => {
          const q = 20 + k * 16;
          writeU32(box, q, x.duration);
          writeU32(box, q + 4, x.size);
          writeU32(box, q + 8, x.flags);
          writeU32(box, q + 12, x.cto >>> 0);
        });
        const delta = size - (trun.end - trun.start);
        const out = new Uint8Array(fragment.length + delta);
        out.set(fragment.subarray(0, trun.start), 0);
        out.set(box, trun.start);
        out.set(fragment.subarray(trun.end), trun.end + delta);
        writeU32(out, moof.start, (moof.end - moof.start) + delta);
        writeU32(out, traf.start, (traf.end - traf.start) + delta);
        // Sample data moved by delta: shift every data offset of this moof (ours included).
        const newMoof = boxAt(out, 0);
        for (const t of childBoxes(out, newMoof).filter(b => b.type === 'traf')) {
          for (const r of childBoxes(out, t).filter(b => b.type === 'trun')) {
            if (!(readU32(out, r.body) & 0x1)) continue;
            const old = r.start === trun.start ? dataOffset : (readU32(out, r.body + 8) | 0);
            writeU32(out, r.body + 8, (old + delta) >>> 0);
          }
        }
        // One trun per call: fix the rest on the result.
        return sanitizeFragment(out, tracks);
      }
    }
    return fragment;
  }

  function notifyStream(stream) {
    for (const check of [...stream.waiters]) check();
  }

  // Can `stream` reach player time t by just reading on (no new request)?
  function streamCovers(st, stream, t) {
    if (!stream || stream.done || stream.controller.signal.aborted) return false;
    const segment = st.segments[stream.segment];
    return t >= stream.progress - 1e-6 && t < stream.progress + STREAM_WAIT_SECONDS &&
      t < segment.timelineStart + segment.duration;
  }

  // Start the one download, from `offset` whole seconds into segment i to its end.
  function startStream(st, i, offset) {
    st.stream?.controller.abort(superseded());
    const segment = st.segments[i];
    const controller = new AbortController();
    const onDispose = () => controller.abort(st.signal.reason);
    st.signal.addEventListener('abort', onDispose, { once: true });
    const from = segment.timelineStart + offset;
    const stream = { segment: i, from, progress: from, controller, done: false, complete: false,
      error: null, init: null, tracks: null, waiters: new Set(), appendedTo: null, appendedGeneration: -1,
      videoEnd: null, offset };
    stream.initReady = new Promise((resolve, reject) => { stream.resolveInit = resolve; stream.rejectInit = reject; });
    stream.initReady.catch(() => {});
    st.stream = stream;
    stream.finished = (async () => {
      try {
        await readStream(st, stream, offset);
        stream.complete = true;
        // No video after the last frame, up to where the download ended.
        if (stream.videoEnd !== null || offset === 0) addHole(st, stream.videoEnd ?? stream.from, stream.progress);
        // The file ended before the listed duration (cut recording): nothing to load there.
        const end = segment.timelineStart + segment.duration;
        if (stream.progress < end - 0.5 && !controller.signal.aborted) {
          st.loaded = addInterval(st.loaded, stream.progress, end);
          st.holes = addInterval(st.holes, stream.progress, end);
          publishHoles(st);
        }
      } catch (err) {
        if (!controller.signal.aborted && !st.signal.aborted) stream.error = err;
        stream.rejectInit(err);
      } finally {
        stream.done = true;
        st.signal.removeEventListener('abort', onDispose);
        if (st.stream === stream) st.stream = null;
        notifyStream(stream);
      }
    })();
    return stream;
  }

  // Read ahead at most STREAM_AHEAD_SECONDS past the playhead unless someone waits for data.
  async function waitForRoom(st, stream) {
    while (!stream.controller.signal.aborted && stream.waiters.size === 0) {
      const now = st.video.currentTime || 0;
      const anchor = now >= stream.from - 1 && now <= stream.progress ? now : stream.from;
      if (stream.progress - anchor < STREAM_AHEAD_SECONDS) return;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 500);
        stream.waiters.add(function wake() { clearTimeout(timer); stream.waiters.delete(wake); resolve(); });
      });
    }
  }

  async function readStream(st, stream, offset) {
    const segment = st.segments[stream.segment];
    const url = getUrl(st.participationID, addSeconds(segment.start, offset), segment.duration - offset);
    const resp = await fetch(url, { signal: stream.controller.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const reader = resp.body.getReader();
    stream.controller.signal.addEventListener('abort', () => reader.cancel().catch(() => {}), { once: true });
    let pending = new Uint8Array(0);
    let ftyp = null;
    for (;;) {
      await waitForRoom(st, stream);
      let chunk;
      try {
        chunk = await reader.read();
      } catch (err) {
        // The server dropped a stalled or broken connection: keep what arrived.
        if (stream.controller.signal.aborted) throw err;
        console.warn('Recording download interrupted:', err);
        return;
      }
      if (chunk.done) break;
      pending = pending.length ? concatBytes([pending, chunk.value]) : chunk.value;
      const fragments = [];
      let i = 0;
      for (;;) {
        const box = boxAt(pending, i);
        if (!box || box.end > pending.length) break;
        if (box.type === 'moof') {
          const mdat = boxAt(pending, box.end);
          if (!mdat || mdat.end > pending.length) break;
          const span = stream.tracks && parseFragment(pending, box, stream.tracks);
          if (span) fragments.push({ bytes: sanitizeFragment(pending.subarray(box.start, mdat.end), stream.tracks), ...span });
          i = mdat.end;
          continue;
        }
        if (box.type === 'ftyp') ftyp = pending.slice(box.start, box.end);
        if (box.type === 'moov') {
          stream.init = concatBytes([ftyp || new Uint8Array(0), pending.subarray(box.start, box.end)]);
          stream.tracks = parseInit(stream.init);
          stream.resolveInit(stream.init);
        }
        i = box.end;
      }
      pending = pending.slice(i);
      if (fragments.length) await appendFragments(st, stream, fragments);
    }
  }

  // Append complete fragments of `stream`. A batch the browser rejects is marked damaged;
  // the download carries on into the rebuilt MediaSource.
  async function appendFragments(st, stream, fragments) {
    const base = stream.from;
    let added = false;
    for (const f of fragments) {
      for (const k of f.keyframes) {
        const key = Math.round((base + k) * 100);
        if (st.keyframeKeys.has(key)) continue;
        st.keyframeKeys.add(key);
        st.keyframes.push(key / 100);
        added = true;
      }
    }
    if (added) st.keyframes.sort((a, b) => a - b);
    for (const f of fragments) trackPictures(st, stream, f);
    // Fragments inside a known damaged stretch would only fail again. A fragment holding the
    // keyframe that ends a stretch stays: playback resumes at that keyframe, and the frames
    // before it are dropped by the browser (after a rebuild it waits for a keyframe).
    const endsDamage = (f, b) => f.keyframes.some(k => base + k >= b - 0.05 && k < f.end);
    const usable = fragments.filter(f => !st.damaged.some(([a, b]) =>
      a < base + f.end && b > base + f.start && !endsDamage(f, b)));
    const batchEnd = base + fragments[fragments.length - 1].end;
    if (usable.length) {
      const from = base + usable[0].start;
      const to = base + usable[usable.length - 1].end;
      const bytes = concatBytes(usable.map(f => f.bytes));
      await enqueueAppend(st, async () => {
        while (!st.sourceBuffer) {
          await Promise.race([st.whenAttached, new Promise((_, reject) => {
            if (st.signal.aborted) reject(st.signal.reason);
            st.signal.addEventListener('abort', () => reject(st.signal.reason), { once: true });
          })]);
        }
        const generation = st.generation;
        const sb = st.sourceBuffer;
        try {
          if (!sameBytes(st.currentInit, stream.init)) {
            const nextMime = codecString(stream.init);
            if (st.currentInit || nextMime !== st.mime) {
              try { sb.changeType(nextMime); }
              catch (err) { console.warn('SourceBuffer.changeType failed for recording range', err); }
            }
            await appendBuffer(sb, stream.init, st.signal);
            st.currentInit = stream.init;
            st.mime = nextMime;
          }
          if (sb.timestampOffset !== base) sb.timestampOffset = base;
          try {
            await appendBuffer(sb, bytes, st.signal);
          } catch (err) {
            if (err?.name !== 'QuotaExceededError') throw err;
            // Out of quota: free everything outside the playhead window, then retry once.
            // (Inside an append action: remove directly, the queue is ours.)
            for (const [a, b] of trimCuts(st, true)) {
              await new Promise((resolve, reject) => {
                sb.addEventListener('updateend', resolve, { once: true });
                try { sb.remove(a, b); } catch (removeErr) { reject(removeErr); }
              });
              st.loaded = subtractInterval(st.loaded, a, b + KEYFRAME_SLACK_SECONDS);
            }
            await appendBuffer(sb, bytes, st.signal);
          }
        } catch (err) {
          if (st.signal.aborted) throw err;
          if (generation !== st.generation) return;  // rebuilt meanwhile: this batch is lost
          if (err?.name === 'AppendError') { markDamaged(st, from, to); return; }
          if (err?.name === 'InvalidStateError') { onMediaError(st); return; }
          throw err;
        }
        // Contiguous with what this download appended before into the same MediaSource.
        const runFrom = stream.appendedGeneration === generation && stream.appendedTo !== null
          ? stream.appendedTo
          : (stream.appendedTo === null ? stream.from : from);
        stream.appendedTo = to;
        stream.appendedGeneration = generation;
        st.loaded = addInterval(st.loaded, runFrom, to);
      }).catch(err => {
        if (!st.signal.aborted && err?.name !== 'AbortError') console.warn('Unable to append recording data:', err);
      });
    }
    stream.progress = Math.max(stream.progress, batchEnd);
    notifyStream(stream);
  }

  // Resolve once player time t is loaded, the download passed it, or it ended.
  function waitLoaded(st, stream, t) {
    return new Promise(resolve => {
      const check = () => {
        if (loadedRunEnd(st, t) !== null || stream.done || stream.progress > t + 1 || intervalAt(st.damaged, t)) {
          stream.waiters.delete(check);
          resolve();
        }
      };
      stream.waiters.add(check);
      notifyStream(stream);  // also wakes a download paused by waitForRoom
    });
  }

  // Make sure playerTime is loaded, starting a download there if the current one will not
  // reach it soon. Resolves to the end of the loaded run containing playerTime (null past
  // the media end). Rejects with AbortError when a newer selection cancelled the download.
  async function ensureAt(st, playerTime, kind = 'seek', retried = false) {
    if (st.rebuilding) await st.rebuilding;
    const damaged = intervalAt(st.damaged, playerTime);
    if (damaged) throw new DamagedRangeError(damaged[0], damaged[1]);
    const runEnd = loadedRunEnd(st, playerTime);
    if (runEnd !== null) return runEnd;
    const i = segmentIndexAtPlayer(st, playerTime);
    if (i < 0) return null;
    let stream = st.stream;
    if (!streamCovers(st, stream, playerTime) || stream.segment !== i) {
      // MediaMTX only takes whole-second offsets from the listed start (see addSeconds).
      // The epsilon absorbs float error (1304.734 - 582.734 = 721.999…) at boundaries.
      stream = startStream(st, i, Math.floor(playerTime - st.segments[i].timelineStart + 1e-6));
    }
    const generation = st.generation;
    if (kind !== 'prefetch') setStatus(st.status, 'Cargando tramo de video...');
    try {
      await waitLoaded(st, stream, playerTime);
    } finally {
      if (kind !== 'prefetch') clearLoadingStatus(st.status);
    }
    const nowDamaged = intervalAt(st.damaged, playerTime);
    if (nowDamaged) throw new DamagedRangeError(nowDamaged[0], nowDamaged[1]);
    const loadedEnd = loadedRunEnd(st, playerTime);
    if (loadedEnd !== null) return loadedEnd;
    // Rebuilt meanwhile (a damaged stretch): what this download appended went with the
    // old MediaSource; the caller retries on the new one.
    if (stream.controller.signal.aborted || st.rebuilding || generation !== st.generation) throw superseded();
    // The download went past playerTime without it being appended (a batch lost to an
    // earlier rebuild): read it again once, from there.
    if (!stream.error && !retried && stream.progress > playerTime) return ensureAt(st, playerTime, kind, true);
    throw stream.error || new Error('Recording data unavailable');
  }

  // Cancel the download when a new selection does not continue it.
  function cancelStale(st, playerTime) {
    const stream = st.stream;
    if (!stream || streamCovers(st, stream, playerTime)) return;
    const runEnd = loadedRunEnd(st, playerTime);
    if (runEnd !== null && runEnd >= stream.progress - 0.5) return;  // same run, keep reading
    stream.controller.abort(superseded());
  }

  // While playing, make sure a download keeps BUFFER_AHEAD_SECONDS ahead (next segment
  // included); a paused reviewer jumping between windows downloads just what each needs.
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
        if (await ensureAt(st, edge, 'prefetch') === null) break;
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
      if (generation !== st.generation || !st.sourceBuffer) { reject(superseded()); return; }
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

  // Drop buffered media farthest from the playhead while more than MAX_BUFFERED_SECONDS is
  // kept (or, with `force`, everything outside the protected window). The window around the
  // playhead, [now - KEEP_BEHIND, now + read-ahead], always stays.
  function trimCuts(st, force) {
    const sb = st.sourceBuffer;
    const now = st.video.currentTime || 0;
    const keepFrom = now - KEEP_BEHIND_SECONDS;
    const keepTo = now + STREAM_AHEAD_SECONDS + STREAM_WAIT_SECONDS;
    let total = 0;
    const pieces = [];
    for (let i = 0; i < sb.buffered.length; i++) {
      const start = sb.buffered.start(i);
      const end = sb.buffered.end(i);
      total += end - start;
      if (start < keepFrom) pieces.push([start, Math.min(end, keepFrom)]);
      if (end > keepTo) pieces.push([Math.max(start, keepTo), end]);
    }
    const budget = force ? 0 : MAX_BUFFERED_SECONDS;
    if (total <= budget || pieces.length === 0) return [];
    const distance = ([a, b]) => Math.max(now - b, a - now);
    pieces.sort((x, y) => distance(y) - distance(x));
    const cuts = [];
    for (const piece of pieces) {
      if (total <= budget * 0.8) break;
      cuts.push(piece);
      total -= piece[1] - piece[0];
    }
    return cuts;
  }

  function trimBuffer(st) {
    // While a chart selection is pending the playhead is stale: do not trim around it.
    if (!st.sourceBuffer || st.trimming || st.rebuilding || !st.followVideo) return;
    const cuts = trimCuts(st, false);
    if (cuts.length === 0) return;
    st.trimming = true;
    Promise.all(cuts.map(([from, to]) => removeRange(st, from, to)))
      .catch(err => { if (!st.signal.aborted && err?.name !== 'AbortError') console.warn('Unable to trim video buffer:', err); })
      .finally(() => { st.trimming = false; });
  }

  // Start of the first stretch at or after playerTime with at least half a second of media.
  function playableFrom(st, playerTime) {
    for (const [a, b] of pictureRanges(st)) {
      const from = Math.max(a, playerTime);
      if (b - from >= 0.5) return from;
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
      const runEnd = await ensureAt(st, t, 'need');
      if (runEnd === null) return null;
      const resume = playableFrom(st, skipDamaged(st, playerTime));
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
    setVideoVisible(video, false);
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

      let offset = 0;
      for (const segment of segments) {
        segment.timelineStart = offset;
        offset += segment.duration;
      }
      // followVideo: the timeline mirrors the player only while it shows what the user picked.
      // damaged: stretches the browser could not decode (see markDamaged).
      // keyframes: video keyframes seen in downloads (player time), to skip damage precisely.
      const st = { segments, mediaSource: null, sourceBuffer: null, objectUrl: null, video, signal,
        mime: null, currentInit: null, loaded: [], holes: [], damaged: [], keyframes: [], keyframeKeys: new Set(), stream: null,
        whenAttached: null, resolveAttached: null, appendQueue: Promise.resolve(), status, participationID, followVideo: true,
        seekToken: 0, generation: 0, rebuilding: null, totalDuration: offset, resumeToken: 0,
        resumePending: false, wantsPlay: false };
      // The first download tells the codecs; it goes on to fill the player once attached.
      expectAttach(st);
      const first = startStream(st, 0, 0);
      st.mime = codecString(await first.initReady);
      if (!window.MediaSource || !MediaSource.isTypeSupported(st.mime)) {
        first.controller.abort(superseded());
        console.warn('MSE unsupported for', st.mime, '- falling back to per-segment playback');
        setupFallback(participationID, segments, container, video, status);
        return;
      }
      states.set(participationID, st);
      await attachMediaSource(st);

      setVideoVisible(video, true);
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
          await ensureAt(st, target, 'seek');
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
        if (st.rebuilding || st.resumePending || st.recovering || !st.followVideo || signal.aborted || playableFrom(st, from) === from) return;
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
        ensureAt(st, playerTime, 'seek').then(runEnd => {
          if (signal.aborted || runEnd === null) return;
          if (!isPlayerTimeBuffered(st, playerTime)) recoverPlayback();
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

  // --- Player controls ---
  // The browser's own controls fade out while playing; the reviewer needs them in sight.
  // An always-visible bar under the video replaces them, except in fullscreen.
  function videoControls(video) {
    return video.closest('dialog')?.querySelector('[data-video-controls]') || null;
  }

  function setVideoVisible(video, visible) {
    video.classList.toggle('hidden', !visible);
    const bar = videoControls(video);
    bar?.classList.toggle('hidden', !visible);
    bar?.classList.toggle('flex', visible);
  }

  function formatClock(seconds) {
    const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  // displayTime / displayDuration: what to show. A rebuild briefly resets the element
  // (position 0, no duration); the recording's own values stand in meanwhile.
  function setupVideoControls(video, signal, {
    displayTime = () => video.currentTime,
    displayDuration = () => video.duration,
  } = {}) {
    const bar = videoControls(video);
    if (!bar) return;
    const q = selector => bar.querySelector(selector);
    const play = q('[data-video-play]');
    const seek = q('[data-video-seek]');
    const time = q('[data-video-time]');
    const mute = q('[data-video-mute]');
    const volume = q('[data-video-volume]');
    const fullscreen = q('[data-video-fullscreen]');
    const on = (target, type, handler) => target?.addEventListener(type, handler, { signal });
    let dragging = false;

    const duration = () => {
      const d = displayDuration();
      return Number.isFinite(d) ? d : 0;
    };
    const renderTime = () => {
      const now = displayTime() || 0;
      if (!dragging) seek.value = String(now);
      time.textContent = `${formatClock(dragging ? Number(seek.value) : now)} / ${formatClock(duration())}`;
    };
    const renderDuration = () => { seek.max = String(duration()); renderTime(); };
    const renderPlay = () => {
      const playing = !video.paused;
      q('[data-icon-play]').classList.toggle('hidden', playing);
      q('[data-icon-pause]').classList.toggle('hidden', !playing);
      const label = playing ? 'Pausar' : 'Reproducir';
      play.setAttribute('aria-label', label);
      play.title = label;
    };
    const renderVolume = () => {
      const silent = video.muted || video.volume === 0;
      q('[data-icon-volume]').classList.toggle('hidden', silent);
      q('[data-icon-muted]').classList.toggle('hidden', !silent);
      const label = silent ? 'Activar sonido' : 'Silenciar';
      mute.setAttribute('aria-label', label);
      mute.title = label;
      volume.value = String(video.muted ? 0 : video.volume);
    };
    const togglePlay = () => {
      if (!duration()) return;
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    };

    on(play, 'click', togglePlay);
    on(video, 'click', () => { if (!document.fullscreenElement) togglePlay(); });
    on(video, 'play', renderPlay);
    on(video, 'pause', renderPlay);
    on(video, 'timeupdate', renderTime);
    on(video, 'seeked', renderTime);
    on(video, 'durationchange', renderDuration);
    on(video, 'loadedmetadata', renderDuration);
    on(video, 'emptied', () => { renderDuration(); renderPlay(); });
    on(video, 'volumechange', renderVolume);
    // While dragging only the label follows; the seek happens on release.
    on(seek, 'input', () => { dragging = true; renderTime(); });
    on(seek, 'change', () => {
      dragging = false;
      if (duration()) video.currentTime = Math.min(Number(seek.value), duration());
      renderTime();
    });
    on(mute, 'click', () => {
      if (video.muted || video.volume === 0) {
        video.muted = false;
        if (video.volume === 0) video.volume = 1;
      } else {
        video.muted = true;
      }
    });
    on(volume, 'input', () => {
      video.volume = Number(volume.value);
      video.muted = video.volume === 0;
    });
    on(fullscreen, 'click', () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else video.requestFullscreen?.().catch(() => {});
    });
    // Fullscreen: the browser's controls (auto-hiding there is fine).
    on(document, 'fullscreenchange', () => { video.controls = document.fullscreenElement === video; });
    video.controls = false;
    renderDuration();
    renderPlay();
    renderVolume();
  }

  window.setupTelemetryModal = function (participationID, containerId, videoId, statusId) {
    const container = document.getElementById(containerId);
    const video = document.getElementById(videoId);
    const status = document.getElementById(statusId);
    if (container && video && status) {
      loadRecordings(participationID, container, video, status);
      const dialog = video.closest('dialog');
      const signal = loads.get(participationID)?.signal;
      setupVideoControls(video, signal, {
        displayTime: () => {
          const st = states.get(participationID);
          return st?.resumePending ? st.resumeAt : video.currentTime;
        },
        displayDuration: () => {
          const st = states.get(participationID);
          return Number.isFinite(video.duration) ? video.duration : (st?.totalDuration ?? NaN);
        },
      });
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
          await ensureAt(st, targetTime, 'seek');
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
      // The first fragments can carry audio ahead of the first picture (a download starts
      // at a keyframe): give the picture that long to show up before calling it a gap.
      let seekTo = targetTime;
      if (!isPlayerTimeBuffered(st, targetTime)) {
        const segmentEnd = segment.timelineStart + segment.duration - 0.05;
        try {
          await ensureAt(st, Math.min(targetTime + FIRST_PICTURE_SECONDS, segmentEnd), 'seek');
        } catch (err) {
          if (err?.name !== 'DamagedRangeError') throw err;
        }
        if (token !== st.seekToken || st.followVideo) return;
        const picture = playableFrom(st, targetTime);
        if (picture === null || picture > targetTime + FIRST_PICTURE_SECONDS) {
          holdSelection('Sin video en este punto');
          return;
        }
        seekTo = picture;
      }
      st.followVideo = true;
      await seekVideo(st.video, seekTo);
      setStatus(status, '');
    } catch (err) {
      if (!st.signal.aborted && token === st.seekToken && !st.followVideo) holdSelection('No se pudo cargar el video');
    }
  };
})();
