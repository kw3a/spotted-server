// Quiz Recording - Auto-start recording for quiz sessions
// Adapted from recording.js with auto-start, no preview, and ParticipationID integration
(function () {
    // ParticipationID will be set globally by the template
    const sessionID = window.participationID;

    const BASE_URL = (window.videoPublishURL || "").replace(/\/?$/, "/");

    let pc = null;
    let localStream = null;
    let whipResourceLocation = null;

    // Original streams (to stop at the end)
    let screenStream = null;
    let camStream = null;

    let isRecording = false;

    // Recording quality target: 720p at 30 fps. The browser lowers resolution and/or frame
    // rate when the network or device can't keep up (see limitVideoEncoding).
    const VIDEO_WIDTH = 1280;
    const VIDEO_HEIGHT = 720;
    const VIDEO_MAX_FPS = 30;
    const VIDEO_MAX_BITRATE = 1500000; // bits per second

    // Worker that ticks the canvas redraw (see startFrameTicker)
    let frameTicker = null;
    let sourceVideos = [];

    // Camera drawn in the recording. Replaced when the camera is lost and asked for again
    // (see onCameraLost): a camera that drops off the bus ends its track for good.
    const CAMERA_CONSTRAINTS = { width: { ideal: 640 }, height: { ideal: 360 } };
    let camTrack = null;
    let camRetryTimer = null;
    let camDeviceChangeHandler = null;

    // Result of the last enumerateDevices() call (null = unknown)
    let availableDevices = { cam: null, mic: null };

    function log(...args) {
        console.log('[Quiz Recording]', ...args);
    }

    function getEl(id) {
        return document.getElementById(id);
    }

    function setStateEl(id, state) {
        const el = getEl(id);
        if (!el) return;
        // Reset classes
        el.className = 'w-3 h-3 rounded-full mt-1';

        let title = state;
        let colorClass = 'bg-gray-400'; // Default/unknown

        if (state === 'not-available') {
            title = 'No disponible';
            colorClass = 'bg-gray-500';
        } else if (state === 'not-allowed') {
            title = 'No permitido';
            colorClass = 'bg-red-500';
        } else if (state === 'pending') {
            title = 'Pendiente';
            colorClass = 'bg-gray-400';
        } else if (state === 'working') {
            title = 'Activo';
            colorClass = 'bg-green-500';
        } else if (state === 'lost') {
            title = 'Desconectada, reconectando...';
            colorClass = 'bg-red-500';
        }

        el.title = title;
        el.classList.add(colorClass);
        el.textContent = ''; // Clear text
    }

    function preferH264(sdp) {
        const lines = sdp.split("\r\n");
        const mLineIndex = lines.findIndex(l => l.startsWith("m=video"));
        if (mLineIndex === -1) return sdp;
        const h264pt = lines
            .filter(l => l.startsWith("a=rtpmap") && l.toLowerCase().includes("h264"))
            .map(l => l.split(" ")[0].split(":")[1])[0];
        if (!h264pt) return sdp;
        const parts = lines[mLineIndex].split(" ");
        const newMLine = parts.slice(0, 3).join(" ") + " " + h264pt + " " + parts.slice(3).filter(p => p !== h264pt).join(" ");
        lines[mLineIndex] = newMLine;
        return lines.join("\r\n");
    }

    // --- Permissions & availability helpers ---
    async function checkDevicesAndPermissions() {
        try {
            if (navigator.permissions) {
                try {
                    const camPerm = await navigator.permissions.query({ name: 'camera' });
                    updateStateFromPermission('cam', camPerm.state);
                    camPerm.onchange = () => updateStateFromPermission('cam', camPerm.state);
                } catch (e) {
                    updateStateFromPermission('cam', 'unknown');
                }
                try {
                    const micPerm = await navigator.permissions.query({ name: 'microphone' });
                    updateStateFromPermission('mic', micPerm.state);
                    micPerm.onchange = () => updateStateFromPermission('mic', micPerm.state);
                } catch (e) {
                    updateStateFromPermission('mic', 'unknown');
                }
            } else {
                updateStateFromPermission('cam', 'unknown');
                updateStateFromPermission('mic', 'unknown');
            }
        } catch (e) {
            console.warn('Permission query failed', e);
        }

        if (navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function') {
            setStateEl('screenState', 'pending');
        } else {
            setStateEl('screenState', 'not-available');
        }

        try {
            if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
                const devices = await navigator.mediaDevices.enumerateDevices();
                const hasCam = devices.some(d => d.kind === 'videoinput');
                const hasMic = devices.some(d => d.kind === 'audioinput');
                availableDevices = { cam: hasCam, mic: hasMic };
                if (!hasCam) setStateEl('camState', 'not-available');
                if (!hasMic) setStateEl('micState', 'not-available');
            }
        } catch { }
    }

    function updateStateFromPermission(which, permState) {
        if (which === 'cam') {
            if (permState === 'granted') setStateEl('camState', 'working');
            else if (permState === 'denied') setStateEl('camState', 'not-allowed');
            else setStateEl('camState', 'not-available');
        } else if (which === 'mic') {
            if (permState === 'granted') setStateEl('micState', 'working');
            else if (permState === 'denied') setStateEl('micState', 'not-allowed');
            else setStateEl('micState', 'not-available');
        }
    }

    // Error raised when camera/microphone/screen cannot be obtained.
    // `reason` is the DOMException name (or 'unsupported'), `step` is 'camera' | 'screen' | 'media'.
    class MediaStartError extends Error {
        constructor(reason, step, cause) {
            super(describeMediaError(reason, step));
            this.name = 'MediaStartError';
            this.reason = reason;
            this.step = step;
            this.cause = cause;
        }
    }

    function missingDevicesText() {
        const missing = [];
        if (availableDevices.cam === false) missing.push('cámara');
        if (availableDevices.mic === false) missing.push('micrófono');
        return missing.length ? missing.join(' ni ') : 'cámara o micrófono';
    }

    function describeMediaError(reason, step) {
        if (reason === 'unsupported') {
            return 'Tu navegador no permite grabar cámara o pantalla. Usa una versión reciente de Chrome, Edge o Firefox.';
        }
        if (step === 'screen') {
            if (reason === 'InvalidStateError' || reason === 'InvalidAccessError') {
                return 'El navegador no permitió compartir la pantalla porque pasó demasiado tiempo desde el clic. Vuelve a pulsar el botón para intentarlo.';
            }
            if (reason === 'NotAllowedError' || reason === 'AbortError') {
                return 'Debes compartir tu pantalla para iniciar la prueba.';
            }
            return 'No se pudo compartir la pantalla. Inténtalo de nuevo.';
        }
        switch (reason) {
            case 'NotFoundError':
            case 'OverconstrainedError':
                return `No se encontró ${missingDevicesText()}. La prueba requiere cámara y micrófono: conéctalos y vuelve a intentarlo.`;
            case 'NotAllowedError':
            case 'SecurityError':
                return 'Debes permitir el acceso a la cámara y al micrófono. Revisa los permisos del sitio en tu navegador y vuelve a intentarlo.';
            case 'NotReadableError':
            case 'AbortError':
                return 'No se pudo usar la cámara o el micrófono: puede que otra aplicación los esté usando. Ciérrala y vuelve a intentarlo.';
            default:
                return 'No se pudo acceder a la cámara o al micrófono. Inténtalo de nuevo.';
        }
    }

    // Reflect the real cause of the failure in the status indicators.
    function showMediaErrorState(err) {
        if (err.step === 'screen') {
            setStateEl('screenState', err.reason === 'unsupported' ? 'not-available' : 'not-allowed');
            // Camera and microphone were released, so they are no longer active
            setStateEl('camState', 'pending');
            setStateEl('micState', 'pending');
            return;
        }
        // The screen (asked first) was released too
        if (err.step === 'camera') setStateEl('screenState', 'pending');
        if (err.reason === 'NotFoundError' || err.reason === 'OverconstrainedError') {
            setStateEl('camState', availableDevices.cam === true ? 'pending' : 'not-available');
            setStateEl('micState', availableDevices.mic === true ? 'pending' : 'not-available');
        } else if (err.reason === 'NotAllowedError' || err.reason === 'SecurityError') {
            setStateEl('camState', 'not-allowed');
            setStateEl('micState', 'not-allowed');
        } else {
            setStateEl('camState', 'not-available');
            setStateEl('micState', 'not-available');
        }
    }

    async function startMixedStream() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            throw new MediaStartError('unsupported', 'media', null);
        }

        // Screen first: getDisplayMedia only works shortly after the click (transient user
        // activation, ~5 s). Asked after the camera, the time spent on the camera/microphone
        // permission prompt used it up and the screen request was rejected until a reload
        // (when the camera permission is remembered). getUserMedia needs no activation.
        if (typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
            throw new MediaStartError('unsupported', 'screen', null);
        }
        try {
            screenStream = await navigator.mediaDevices.getDisplayMedia({
                video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: VIDEO_MAX_FPS } },
                audio: false
            });
        } catch (err) {
            throw new MediaStartError(err.name, 'screen', err);
        }

        setStateEl('screenState', 'working');

        // Request camera and microphone
        try {
            camStream = await navigator.mediaDevices.getUserMedia({
                video: CAMERA_CONSTRAINTS,
                audio: true
            });
        } catch (err) {
            throw new MediaStartError(err.name, 'camera', err);
        }
        camTrack = camStream.getVideoTracks()[0];
        const micTrack = camStream.getAudioTracks()[0];

        // Update status
        setStateEl('camState', camTrack ? 'working' : 'not-available');
        setStateEl('micState', micTrack ? 'working' : 'not-available');

        // Create canvas for mixing screen + camera
        const canvas = document.createElement('canvas');
        canvas.width = VIDEO_WIDTH;
        canvas.height = VIDEO_HEIGHT;
        const ctx = canvas.getContext('2d');

        const screenVideo = createSourceVideo(screenStream);
        const camVideo = createSourceVideo(new MediaStream([camTrack]));
        await Promise.all([startSourceVideo(screenVideo, 'screen'), startSourceVideo(camVideo, 'camera')]);

        function draw() {
            // Skip a source until it has a frame to show (drawing it earlier leaves a blank).
            if (screenVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
                ctx.drawImage(screenVideo, 0, 0, canvas.width, canvas.height);
            }
            // Camera overlay (top-right corner)
            const camW = canvas.width / 4, camH = canvas.height / 4, margin = canvas.width / 64;
            const camX = canvas.width - camW - margin;
            if (camLost) {
                // Show the loss in the recording instead of the last camera picture.
                ctx.fillStyle = '#111';
                ctx.fillRect(camX, margin, camW, camH);
                ctx.fillStyle = '#f87171';
                ctx.font = `bold ${Math.round(camH / 9)}px sans-serif`;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText('Cámara desconectada', camX + camW / 2, margin + camH / 2);
            } else if (camVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
                ctx.drawImage(camVideo, camX, margin, camW, camH);
                watchCamera();
            }
        }

        // Camera watchdog. In Firefox the camera element sometimes stops receiving frames
        // while the screen keeps going: the recording then shows one fixed camera image.
        // A live camera never gives exactly the same pixels for 3 s; when it does,
        // reattach the track so the element picks up new frames.
        const camProbe = document.createElement('canvas');
        camProbe.width = 32;
        camProbe.height = 18;
        const camProbeCtx = camProbe.getContext('2d', { willReadFrequently: true });
        let camLastSum = -1, camSameCount = 0, camCheckedAt = 0, camRecoveries = 0;
        function watchCamera() {
            if (!camTrack) return; // devices released (recording stopped)
            const now = performance.now();
            if (now - camCheckedAt < 1000) return;
            camCheckedAt = now;
            let sum = 0;
            try {
                camProbeCtx.drawImage(camVideo, 0, 0, camProbe.width, camProbe.height);
                const px = camProbeCtx.getImageData(0, 0, camProbe.width, camProbe.height).data;
                for (let i = 0; i < px.length; i += 4) sum = (sum * 31 + px[i] + px[i + 1] * 3 + px[i + 2] * 7) >>> 0;
            } catch (err) {
                return;
            }
            camSameCount = sum === camLastSum ? camSameCount + 1 : 0;
            camLastSum = sum;
            // An ended track gives no more frames: reattaching can't help, ask for the camera again.
            if (camTrack.readyState !== 'live') {
                onCameraLost('track not live');
                return;
            }
            // A covered or truly static camera also repeats: after the first try, retry every 30 s
            if (camSameCount < (camRecoveries === 0 ? 3 : 30)) return;
            camSameCount = 0;
            camRecoveries++;
            log(`Camera frozen (track muted=${camTrack.muted}), reattaching (#${camRecoveries})`);
            camVideo.srcObject = new MediaStream([camTrack]);
            camVideo.play().catch(err => log('Camera replay failed:', err));
        }

        // Camera loss. When the camera drops off the bus (USB disconnect) the browser ends its
        // track, the element keeps the last frame and the recording showed it frozen while the
        // screen and microphone went on. Mark it lost, show it in the recording and ask for
        // the camera again until it is back: right away when a device appears, else with a
        // growing pause (1 s .. 5 s).
        let camLost = false, camReacquiring = false, camAttempts = 0;
        function watchCameraTrack(track) {
            track.addEventListener('mute', () => log('Camera track muted'));
            track.addEventListener('unmute', () => log('Camera track unmuted'));
            track.addEventListener('ended', () => {
                log('Camera track ended');
                if (track === camTrack) onCameraLost('track ended');
            });
        }
        function onCameraLost(reason) {
            if (camLost || !camStream) return; // already recovering, or the recording stopped
            camLost = true;
            camAttempts = 0;
            log(`Camera lost (${reason}), asking for it again`);
            setStateEl('camState', 'lost');
            scheduleCameraRetry(0);
        }
        function scheduleCameraRetry(delay) {
            clearTimeout(camRetryTimer);
            camRetryTimer = setTimeout(reacquireCamera, delay);
        }
        async function reacquireCamera() {
            camRetryTimer = null;
            if (!camLost || !camStream || camReacquiring) return;
            camReacquiring = true;
            camAttempts++;
            try {
                const stream = await navigator.mediaDevices.getUserMedia({ video: CAMERA_CONSTRAINTS, audio: false });
                const track = stream.getVideoTracks()[0];
                if (!camStream || !track || track.readyState !== 'live') {
                    // Stopped meanwhile, or the camera went away again
                    stream.getTracks().forEach(t => t.stop());
                    if (camStream) scheduleCameraRetry(Math.min(5000, camAttempts * 1000));
                    return;
                }
                const old = camTrack;
                camTrack = track;
                watchCameraTrack(track);
                old?.stop();
                camVideo.srcObject = new MediaStream([track]);
                await camVideo.play().catch(err => log('Camera replay failed:', err));
                camSameCount = 0;
                camLastSum = -1;
                camLost = false;
                setStateEl('camState', 'working');
                log(`Camera back after ${camAttempts} attempt(s): ${track.label}`);
            } catch (err) {
                log(`Camera not available yet (attempt ${camAttempts}):`, err.name);
                if (err.name === 'NotAllowedError' || err.name === 'SecurityError') setStateEl('camState', 'not-allowed');
                scheduleCameraRetry(Math.min(5000, camAttempts * 1000));
            } finally {
                camReacquiring = false;
            }
        }
        // The camera coming back (USB reconnect) shows up as a device change.
        camDeviceChangeHandler = () => { if (camLost) scheduleCameraRetry(300); };
        navigator.mediaDevices.addEventListener?.('devicechange', camDeviceChangeHandler);
        watchCameraTrack(camTrack);
        draw();
        startFrameTicker(draw);

        const mixedStream = canvas.captureStream(VIDEO_MAX_FPS);
        const videoTrack = mixedStream.getVideoTracks()[0];
        // Screen content: ask the encoder to keep text sharp rather than motion smooth.
        if (videoTrack && 'contentHint' in videoTrack) videoTrack.contentHint = 'detail';
        if (micTrack) mixedStream.addTrack(micTrack);
        return mixedStream;
    }

    // Source <video> elements are never shown: muted + inline so the browser lets them play.
    // Source elements live in the page (2 px, transparent): browsers may stop updating a
    // video element that isn't in the document, which froze the camera in the recording.
    function createSourceVideo(stream) {
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.autoplay = true;
        video.setAttribute('aria-hidden', 'true');
        video.style.cssText = 'position:fixed;left:0;bottom:0;width:2px;height:2px;opacity:0.01;pointer-events:none;z-index:-1;';
        video.srcObject = stream;
        document.body.appendChild(video);
        sourceVideos.push(video);
        return video;
    }

    async function startSourceVideo(video, step) {
        try {
            await video.play();
        } catch (err) {
            throw new MediaStartError(err.name, step, err);
        }
    }

    // Redraw the canvas from a Worker timer. requestAnimationFrame stops while the tab is
    // hidden and main-thread timers are throttled to 1/s, which froze the recording whenever
    // the candidate looked at another window; Worker timers keep their rate.
    function startFrameTicker(draw) {
        stopFrameTicker();
        const source = `setInterval(() => postMessage(0), ${Math.round(1000 / VIDEO_MAX_FPS)});`;
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        try {
            frameTicker = new Worker(url);
            frameTicker.onmessage = draw;
        } catch (err) {
            // Workers unavailable: fall back to a main-thread timer.
            log('Frame worker unavailable, using setInterval:', err);
            const id = setInterval(draw, Math.round(1000 / VIDEO_MAX_FPS));
            frameTicker = { terminate: () => clearInterval(id) };
        } finally {
            URL.revokeObjectURL(url);
        }
    }

    function stopFrameTicker() {
        if (frameTicker) {
            frameTicker.terminate();
            frameTicker = null;
        }
    }

    // Cap the video encoding at VIDEO_MAX_FPS and VIDEO_MAX_BITRATE, and let the browser trade
    // resolution and frame rate for bandwidth ('balanced'). Holding 720p on a slow link
    // ('maintain-resolution') left the frames between keyframes empty: the image only
    // changed every 2 s. Sending more than the network carries loses packets.
    async function limitVideoEncoding(sender) {
        try {
            const params = sender.getParameters();
            if (!params.encodings || params.encodings.length === 0) {
                log('No video encodings to limit');
                return;
            }
            params.encodings[0].maxBitrate = VIDEO_MAX_BITRATE;
            params.encodings[0].maxFramerate = VIDEO_MAX_FPS;
            params.degradationPreference = 'balanced';
            await sender.setParameters(params);
        } catch (err) {
            // Not every browser accepts every field; recording works without the cap.
            log('Could not limit video encoding:', err);
        }
    }

    async function startRecording() {
        if (isRecording) {
            log('Recording already in progress');
            return true;
        }

        if (!sessionID) {
            log('Error: No participationID available');
            const err = new Error('No participationID available');
            err.userMessage = 'No se encontró la participación. Recarga la página.';
            throw err;
        }

        log('Starting recording for participation:', sessionID);

        try {
            localStream = await startMixedStream();
            isRecording = true;
        } catch (err) {
            log('Error obtaining media:', err.cause || err);
            // Release whatever was obtained (e.g. camera granted but screen share cancelled)
            stopAllDevices();
            if (err instanceof MediaStartError) {
                showMediaErrorState(err);
                throw err;
            }
            const wrapped = new Error('Unexpected media error');
            wrapped.userMessage = 'No se pudo acceder a la cámara, el micrófono o la pantalla. Inténtalo de nuevo.';
            throw wrapped;
        }

        pc = new RTCPeerConnection({ iceServers: [] });
        const videoSenders = [];
        for (const track of localStream.getTracks()) {
            const sender = pc.addTrack(track, localStream);
            if (track.kind === 'video') videoSenders.push(sender);
        }

        pc.addEventListener('icecandidate', e => {
            if (e.candidate) log('ICE candidate local:', e.candidate.candidate);
            else log('ICE gathering finished.');
        });

        try {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            let h264Sdp = preferH264(offer.sdp);

            const path = sessionID.trim().replace(/^\/+|\/+$/g, '');
            const publishUrl = BASE_URL + encodeURIComponent(path) + '/whip';
            log('POST SDP offer to', publishUrl);

            const resp = await fetch(publishUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/sdp',
                    'Accept': 'application/sdp'
                },
                body: h264Sdp
            });

            if (!resp.ok) {
                const text = await resp.text().catch(() => '<no body>');
                throw new Error(`HTTP ${resp.status} ${resp.statusText} - ${text}`);
            }

            const answerSDP = await resp.text();
            whipResourceLocation = resp.headers.get('Location') || null;
            log('Response OK. Location:', whipResourceLocation);

            await pc.setRemoteDescription({ type: 'answer', sdp: answerSDP });
            // Encodings exist once negotiation is done (some browsers list none before).
            for (const sender of videoSenders) await limitVideoEncoding(sender);
            log('RemoteDescription set. Recording in progress.');
            return true;
        } catch (err) {
            log('Error publishing stream:', err);
            pc?.close();
            pc = null;
            localStream?.getTracks().forEach(t => t.stop());
            localStream = null;
            stopAllDevices();
            isRecording = false;
            // Throw so the UI knows
            throw err;
        }
    }

    async function stopRecording() {
        if (!isRecording) {
            log('No recording in progress');
            return;
        }

        log('Stopping recording...');

        try {
            if (whipResourceLocation) {
                let url = whipResourceLocation;
                if (!/^https?:\/\//i.test(url)) {
                    const base = new URL(BASE_URL + sessionID.trim().replace(/^\/+|\/+$/g, '') + '/whip');
                    url = new URL(url, base).toString();
                }
                log('Sending DELETE to', url);
                await fetch(url, { method: 'DELETE' }).catch(e => log('DELETE error (ignore):', e));
                whipResourceLocation = null;
            }

            pc?.getSenders().forEach(s => {
                try { s.track?.stop(); } catch (e) { }
            });
            pc?.close();
            pc = null;

            localStream?.getTracks().forEach(t => t.stop());
            localStream = null;

            stopAllDevices();
            log('Recording stopped.');
        } finally {
            isRecording = false;
        }
    }

    function stopAllDevices() {
        stopFrameTicker();
        sourceVideos.forEach(v => { v.srcObject = null; v.remove(); });
        sourceVideos = [];
        if (screenStream) {
            screenStream.getTracks().forEach(t => t.stop());
            screenStream = null;
        }
        // Camera recovery (see onCameraLost): no more retries once devices are released.
        clearTimeout(camRetryTimer);
        camRetryTimer = null;
        if (camDeviceChangeHandler) {
            navigator.mediaDevices?.removeEventListener?.('devicechange', camDeviceChangeHandler);
            camDeviceChangeHandler = null;
        }
        if (camStream) {
            camStream.getTracks().forEach(t => t.stop());
            camStream = null;
        }
        // A camera asked for again is not in camStream
        camTrack?.stop();
        camTrack = null;
    }

    // --- Error display (in the recording lock overlay) ---
    function showRecordingError(message) {
        const box = getEl('recording-error');
        const text = getEl('recording-error-message');
        if (!box || !text) {
            console.error('[Quiz Recording]', message);
            return;
        }
        text.textContent = message;
        box.classList.remove('hidden');
    }

    function clearRecordingError() {
        getEl('recording-error')?.classList.add('hidden');
    }

    // Keep the header button and the overlay button in the same state
    function setStartButtons(label, disabled) {
        const headerBtn = getEl('btn-start-recording');
        if (headerBtn) {
            headerBtn.disabled = disabled;
            (headerBtn.querySelector('span') || headerBtn).textContent = label;
        }
        const lockBtn = getEl('recording-lock-btn');
        if (lockBtn) {
            lockBtn.disabled = disabled;
            lockBtn.textContent = label;
        }
    }

    // Initialization logic
    function init() {
        log('Initializing recording logic...');

        const startBtn = document.getElementById('btn-start-recording');
        const statusIcons = document.getElementById('recording-status-icons');

        if (startBtn) {
            log('Start button found in DOM');

            // Clean up: Clone to remove old listeners
            const newBtn = startBtn.cloneNode(true);

            // Validate: If parentNode is missing, the button is detached -> unexpected
            if (!startBtn.parentNode) {
                log('Warning: Start button parent missing');
                return;
            }

            startBtn.parentNode.replaceChild(newBtn, startBtn);
            log('Start button listener attached');

            newBtn.addEventListener('click', async () => {
                log('Button clicked');
                clearRecordingError();
                setStartButtons('Iniciando...', true);

                // NOW we check permissions/devices
                await checkDevicesAndPermissions();

                try {
                    const success = await startRecording();
                    log('startRecording returned', success);

                    if (success) {
                        // Toggle UI: Hide button, Show icons
                        newBtn.style.display = 'none';
                        const recordingLock = document.getElementById('recording-lock');
                        if (recordingLock) recordingLock.remove();
                        const currentStatusIcons = document.getElementById('recording-status-icons');
                        if (currentStatusIcons) {
                            log('Showing status icons');
                            currentStatusIcons.classList.remove('hidden');
                        } else {
                            console.error('Error: recording-status-icons not found in DOM');
                        }
                    } else {
                        showRecordingError('No se pudo iniciar la grabación. Inténtalo de nuevo.');
                        setStartButtons('Reintentar', false);
                    }
                } catch (err) {
                    console.error("Failed to start recording:", err);
                    showRecordingError(err.userMessage
                        || (err.name === 'MediaStartError' ? err.message : null)
                        || 'Falló la conexión con el servidor de video. Revisa tu conexión e inténtalo de nuevo.');
                    setStartButtons('Reintentar', false);
                }
            });
        } else {
            console.error('Fatal: Start recording button not found');
        }
    }

    // Since this script is placed at the end of the body (inserted by HTMX),
    // it executes immediately when the snippet is parsed.
    // We can just call init().
    init();

    // Stop recording on page unload (quiz finish, browser close, etc.)
    window.addEventListener('beforeunload', () => {
        if (pc) pc.close();
        if (localStream) localStream.getTracks().forEach(t => t.stop());
        stopAllDevices();
    });

    // Expose stop function globally for manual quiz finish
    window.stopQuizRecording = stopRecording;

})();
