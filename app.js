(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const video = $('cameraVideo');
  const hudCanvas = $('hudCanvas');
  const detectCanvas = $('detectCanvas');
  const shutterFlash = $('shutterFlash');
  const hudToast = $('hudToast');
  const controlsBar = $('controlsBar');
  const flipBtn = $('flipBtn');
  const camTag = $('camTag');
  const shutterBtn = $('shutterBtn');
  const calBtn = $('calBtn');
  const armOverlay = $('armOverlay');
  const armBtn = $('armBtn');
  const armStatus = $('armStatus');
  const captureOverlay = $('captureOverlay');
  const captureImg = $('captureImg');
  const captureMeta = $('captureMeta');
  const saveBtn = $('saveBtn');
  const shareBtn = $('shareBtn');
  const dismissCaptureBtn = $('dismissCaptureBtn');

  const hudCtx = hudCanvas ? hudCanvas.getContext('2d') : null;
  const detectCtx = detectCanvas ? detectCanvas.getContext('2d', { willReadFrequently: true }) : null;

  const state = {
    armed: false,
    switching: false,
    facingMode: 'environment',
    stream: null,
    rafId: null,
    lastFrameTs: 0,
    radarAngle: 0,
    gyroActive: false,
    rawPitch: 0,
    rawRoll: 0,
    pitchOffset: 0,
    rollOffset: 0,
    pitch: 0,
    roll: 0,
    heading: null,
    captureUrl: '',
    captureBlob: null,
    detector: null,
    detectorLoading: false,
    detections: [],
    lastDetectTs: 0,
    audioCtx: null,
  };

  let toastTimer = null;

  function setStatus(msg, isError = false) {
    if (!armStatus) return;
    armStatus.textContent = msg;
    armStatus.style.color = isError ? '#ff5555' : '';
  }

  function showToast(msg, isError = false) {
    if (!hudToast) return;
    hudToast.textContent = msg;
    hudToast.classList.toggle('error', Boolean(isError));
    hudToast.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      hudToast.classList.remove('visible');
    }, 1800);
  }

  function unlockAudio() {
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;
      if (!state.audioCtx) {
        state.audioCtx = new AudioContextClass();
      }
      if (state.audioCtx.state === 'suspended') {
        state.audioCtx.resume().catch(() => {});
      }
    } catch (_) {
      // Ignore audio restrictions
    }
  }

  function playBeep(freq = 880, duration = 0.06, type = 'sine') {
    try {
      if (!state.audioCtx || state.audioCtx.state !== 'running') return;
      const now = state.audioCtx.currentTime;
      const osc = state.audioCtx.createOscillator();
      const gain = state.audioCtx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, now);
      gain.gain.setValueAtTime(0.05, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      osc.connect(gain);
      gain.connect(state.audioCtx.destination);
      osc.start(now);
      osc.stop(now + duration);
    } catch (_) {
      // Ignore audio errors
    }
  }

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = window.innerWidth;
    const height = window.innerHeight;
    if (hudCanvas) {
      hudCanvas.width = Math.max(1, Math.floor(width * dpr));
      hudCanvas.height = Math.max(1, Math.floor(height * dpr));
      hudCanvas.style.width = `${width}px`;
      hudCanvas.style.height = `${height}px`;
      if (hudCtx) {
        hudCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    }
  }

  function handleOrientation(event) {
    if (typeof event.beta === 'number' && typeof event.gamma === 'number') {
      state.gyroActive = true;
      state.rawPitch = event.beta - 90;
      state.rawRoll = event.gamma;
      state.pitch = state.rawPitch - state.pitchOffset;
      state.roll = state.rawRoll - state.rollOffset;
    }
    if (typeof event.webkitCompassHeading === 'number') {
      state.heading = event.webkitCompassHeading;
    } else if (event.absolute && typeof event.alpha === 'number') {
      state.heading = (360 - event.alpha) % 360;
    }
  }

  async function enableGyro() {
    try {
      if (typeof DeviceOrientationEvent !== 'undefined' &&
          typeof DeviceOrientationEvent.requestPermission === 'function') {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') return;
      }
      window.addEventListener('deviceorientation', handleOrientation, true);
      window.addEventListener('deviceorientationabsolute', handleOrientation, true);
    } catch (_) {
      // Gyro optional on unsupported devices
    }
  }

  function stopStream() {
    if (state.stream) {
      state.stream.getTracks().forEach((track) => track.stop());
      state.stream = null;
    }
  }

  async function startCamera(facingMode = 'environment') {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('NO_CAMERA_API');
    }

    stopStream();

    const constraintsList = [
      {
        audio: false,
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
      },
      {
        audio: false,
        video: { facingMode },
      },
      {
        audio: false,
        video: true,
      },
    ];

    let stream = null;
    let lastErr = null;
    for (const constraints of constraintsList) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!stream) {
      throw lastErr || new Error('CAMERA_DENIED');
    }

    state.stream = stream;
    state.facingMode = facingMode;

    if (video) {
      video.srcObject = stream;
      video.setAttribute('playsinline', '');
      video.muted = true;
      await Promise.race([
        video.play().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }

    if (camTag) {
      camTag.textContent = facingMode === 'user' ? 'FRONT' : 'REAR';
    }
  }

  async function initDetectorInBackground() {
    if (state.detector || state.detectorLoading) return;
    if (typeof cocoSsd === 'undefined' || typeof cocoSsd.load !== 'function') return;

    state.detectorLoading = true;
    try {
      state.detector = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
      showToast('BANDIT LOCK READY');
    } catch (_) {
      state.detector = null;
    } finally {
      state.detectorLoading = false;
    }
  }

  async function runDetection(now) {
    if (!state.detector || !video || video.readyState < 2 || !detectCanvas || !detectCtx) return;
    if (now - state.lastDetectTs < 450) return;
    state.lastDetectTs = now;

    const targetW = 320;
    const aspect = (video.videoHeight || 9) / (video.videoWidth || 16);
    const targetH = Math.max(180, Math.round(targetW * aspect));
    detectCanvas.width = targetW;
    detectCanvas.height = targetH;
    detectCtx.drawImage(video, 0, 0, targetW, targetH);

    try {
      const preds = await state.detector.detect(detectCanvas);
      state.detections = preds
        .filter((p) => p.class === 'person' && p.score >= 0.52)
        .map((p) => ({
          x: p.bbox[0] / targetW,
          y: p.bbox[1] / targetH,
          w: p.bbox[2] / targetW,
          h: p.bbox[3] / targetH,
          score: p.score,
        }));
    } catch (_) {
      // Ignore frame detection error
    }
  }

  function drawHud(now) {
    if (!hudCtx || !hudCanvas) return;

    const w = window.innerWidth;
    const h = window.innerHeight;
    const cx = w / 2;
    const cy = h / 2;
    const dt = state.lastFrameTs ? Math.min((now - state.lastFrameTs) / 1000, 0.1) : 0.016;
    state.lastFrameTs = now;
    state.radarAngle = (state.radarAngle + dt * 1.8) % (Math.PI * 2);

    hudCtx.clearRect(0, 0, w, h);

    // Compass tape at top
    hudCtx.save();
    hudCtx.strokeStyle = 'rgba(57, 255, 20, 0.75)';
    hudCtx.fillStyle = '#39ff14';
    hudCtx.font = '12px "Share Tech Mono", monospace';
    hudCtx.textAlign = 'center';
    const heading = state.heading ?? 0;
    hudCtx.beginPath();
    hudCtx.moveTo(cx - 120, 44);
    hudCtx.lineTo(cx + 120, 44);
    hudCtx.stroke();
    hudCtx.fillText(state.heading === null ? 'HDG ---' : `HDG ${String(Math.round(heading)).padStart(3, '0')}°`, cx, 30);

    // Pitch & roll horizon ladder
    hudCtx.translate(cx, cy);
    hudCtx.rotate((-state.roll * Math.PI) / 180);
    const pitchPx = state.pitch * 3;
    hudCtx.strokeStyle = 'rgba(57, 255, 20, 0.65)';
    hudCtx.lineWidth = 1.5;
    hudCtx.beginPath();
    hudCtx.moveTo(-95, pitchPx);
    hudCtx.lineTo(-28, pitchPx);
    hudCtx.moveTo(28, pitchPx);
    hudCtx.lineTo(95, pitchPx);
    hudCtx.stroke();
    hudCtx.restore();

    // Center reticle
    hudCtx.save();
    hudCtx.strokeStyle = '#39ff14';
    hudCtx.lineWidth = 1.6;
    hudCtx.beginPath();
    hudCtx.arc(cx, cy, 26, 0, Math.PI * 2);
    hudCtx.stroke();
    hudCtx.fillStyle = '#ffb000';
    hudCtx.fillRect(cx - 2.5, cy - 2.5, 5, 5);
    hudCtx.restore();

    // Bottom-left mini radar sweep
    const rx = 64;
    const ry = h - 128;
    const rr = 34;
    hudCtx.save();
    hudCtx.strokeStyle = 'rgba(57, 255, 20, 0.55)';
    hudCtx.fillStyle = 'rgba(0, 20, 0, 0.45)';
    hudCtx.beginPath();
    hudCtx.arc(rx, ry, rr, 0, Math.PI * 2);
    hudCtx.fill();
    hudCtx.stroke();
    hudCtx.beginPath();
    hudCtx.moveTo(rx, ry);
    hudCtx.lineTo(rx + Math.cos(state.radarAngle) * rr, ry + Math.sin(state.radarAngle) * rr);
    hudCtx.strokeStyle = '#39ff14';
    hudCtx.stroke();
    hudCtx.restore();

    // Person lock boxes
    for (const det of state.detections) {
      const bx = det.x * w;
      const by = det.y * h;
      const bw = det.w * w;
      const bh = det.h * h;
      hudCtx.save();
      hudCtx.strokeStyle = '#ffb000';
      hudCtx.lineWidth = 2;
      hudCtx.strokeRect(bx, by, bw, bh);
      hudCtx.fillStyle = '#ffb000';
      hudCtx.font = '11px "Share Tech Mono", monospace';
      hudCtx.fillText(`LOCK ${Math.round(det.score * 100)}%`, bx, Math.max(14, by - 6));
      hudCtx.restore();
    }

    runDetection(now);
    state.rafId = requestAnimationFrame(drawHud);
  }

  async function armCamera() {
    if (!armBtn || armBtn.disabled) return;
    armBtn.disabled = true;
    setStatus('ARMING OPTICS...');
    unlockAudio();

    try {
      await Promise.race([
        startCamera(state.facingMode),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('CAMERA_TIMEOUT')), 8000)
        ),
      ]);
      await enableGyro();
      resize();

      state.armed = true;
      if (armOverlay) armOverlay.hidden = true;
      if (controlsBar) controlsBar.hidden = false;

      if (state.rafId) cancelAnimationFrame(state.rafId);
      state.lastFrameTs = performance.now();
      state.rafId = requestAnimationFrame(drawHud);

      playBeep(960, 0.08, 'triangle');
      showToast('OPTICS ARMED');
      initDetectorInBackground();
    } catch (err) {
      armBtn.disabled = false;
      const code = err && err.name ? err.name : err && err.message ? err.message : 'FAILED';
      setStatus(`CAM ERR: ${code}`, true);
      showToast('ARM FAILED', true);
    }
  }

  async function captureFrame() {
    if (!video || video.readyState < 2) {
      showToast('NO VIDEO FEED', true);
      return;
    }

    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    const outCanvas = document.createElement('canvas');
    outCanvas.width = vw;
    outCanvas.height = vh;
    const outCtx = outCanvas.getContext('2d');
    if (!outCtx) return;

    outCtx.drawImage(video, 0, 0, vw, vh);
    if (hudCanvas) {
      outCtx.drawImage(hudCanvas, 0, 0, vw, vh);
    }

    if (shutterFlash) {
      shutterFlash.classList.add('active');
      setTimeout(() => shutterFlash.classList.remove('active'), 140);
    }
    playBeep(1200, 0.05, 'square');

    outCanvas.toBlob(async (blob) => {
      if (!blob) return;
      if (state.captureUrl) URL.revokeObjectURL(state.captureUrl);
      state.captureBlob = blob;
      state.captureUrl = URL.createObjectURL(blob);

      if (captureImg) captureImg.src = state.captureUrl;
      if (captureMeta) captureMeta.textContent = `${vw} × ${vh} PNG`;
      if (captureOverlay) captureOverlay.hidden = false;

      if (shareBtn && navigator.canShare) {
        const file = new File([blob], `viper-hud-${Date.now()}.png`, { type: 'image/png' });
        shareBtn.hidden = !navigator.canShare({ files: [file] });
        shareBtn.onclick = async () => {
          try {
            await navigator.share({ files: [file], title: 'VIPER HUD CAM' });
            showToast('SHARED');
          } catch (_) {
            // Cancelled
          }
        };
      }
    }, 'image/png');
  }

  function wireEvents() {
    if (armBtn) {
      armBtn.addEventListener('click', armCamera);
    }

    if (flipBtn) {
      flipBtn.addEventListener('click', async () => {
        if (state.switching) return;
        state.switching = true;
        const next = state.facingMode === 'environment' ? 'user' : 'environment';
        try {
          await startCamera(next);
          showToast(next === 'user' ? 'FRONT OPTICS' : 'REAR OPTICS');
        } catch (_) {
          showToast('CAM SWITCH FAILED', true);
        } finally {
          state.switching = false;
        }
      });
    }

    if (calBtn) {
      calBtn.addEventListener('click', () => {
        if (!state.gyroActive) {
          showToast('NO GYRO SIGNAL', true);
          return;
        }
        state.pitchOffset = state.rawPitch;
        state.rollOffset = state.rawRoll;
        state.pitch = 0;
        state.roll = 0;
        showToast('HORIZON ZEROED');
      });
    }

    if (shutterBtn) {
      shutterBtn.addEventListener('click', captureFrame);
    }

    if (dismissCaptureBtn) {
      dismissCaptureBtn.addEventListener('click', () => {
        if (captureOverlay) captureOverlay.hidden = true;
      });
    }

    if (saveBtn) {
      saveBtn.addEventListener('click', () => {
        if (!state.captureUrl) return;
        const a = document.createElement('a');
        a.href = state.captureUrl;
        a.download = `viper-hud-${Date.now()}.png`;
        a.click();
        showToast('PNG SAVED');
      });
    }

    window.addEventListener('resize', resize);
    window.addEventListener('orientationchange', () => setTimeout(resize, 120));
  }

  window.addEventListener('error', (event) => {
    if (!state.armed && event && event.message) {
      setStatus(`ERR: ${event.message}`, true);
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      resize();
      wireEvents();
    });
  } else {
    resize();
    wireEvents();
  }
})();
