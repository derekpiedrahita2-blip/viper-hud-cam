(() => {
  'use strict';

  const COLOR_GREEN = '#39ff14';
  const COLOR_AMBER = '#ffb000';
  const MAX_LIVE_DPR = 2;
  const DETECT_INTERVAL_MS = 350;
  const DETECT_MAX_DIM = 224;
  const DETECT_MIN_SCORE = 0.45;
  const DEG = Math.PI / 180;

  const video = document.getElementById('cameraVideo');
  const hudCanvas = document.getElementById('hudCanvas');
  const hudCtx = hudCanvas.getContext('2d', { alpha: true, desynchronized: true });
  const detectCanvas = document.getElementById('detectCanvas');
  const detectCtx = detectCanvas.getContext('2d', { alpha: false, willReadFrequently: false });

  const armOverlay = document.getElementById('armOverlay');
  const armBtn = document.getElementById('armBtn');
  const armStatus = document.getElementById('armStatus');
  const controlsBar = document.getElementById('controlsBar');
  const flipBtn = document.getElementById('flipBtn');
  const camTag = document.getElementById('camTag');
  const calBtn = document.getElementById('calBtn');
  const shutterBtn = document.getElementById('shutterBtn');
  const shutterFlash = document.getElementById('shutterFlash');
  const hudToast = document.getElementById('hudToast');

  const captureOverlay = document.getElementById('captureOverlay');
  const captureImg = document.getElementById('captureImg');
  const captureMeta = document.getElementById('captureMeta');
  const saveBtn = document.getElementById('saveBtn');
  const shareBtn = document.getElementById('shareBtn');
  const dismissCaptureBtn = document.getElementById('dismissCaptureBtn');

  const state = {
    armed: false,
    facingMode: 'environment',
    stream: null,
    switching: false,
    viewW: window.innerWidth,
    viewH: window.innerHeight,
    dpr: Math.min(window.devicePixelRatio || 1, MAX_LIVE_DPR),
    gyroActive: false,
    rawPitch: 0,
    rawRoll: 0,
    rawHeading: 0,
    pitchOffset: 0,
    rollOffset: 0,
    pitch: 0,
    roll: 0,
    heading: 0,
    model: null,
    modelLoading: false,
    detecting: false,
    lastDetectTs: 0,
    detections: [],
    radarAngle: 0,
    fps: 60,
    lastFrameTs: performance.now(),
    captureUrl: '',
    captureBlob: null
  };

  let toastTimer = null;

  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function wrap360(deg) {
    return ((deg % 360) + 360) % 360;
  }

  function showToast(msg, isAmber = false, duration = 1800) {
    if (!hudToast) return;
    hudToast.textContent = msg;
    hudToast.classList.toggle('amber', isAmber);
    hudToast.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => hudToast.classList.remove('visible'), duration);
  }

  function resize() {
    state.viewW = window.innerWidth;
    state.viewH = window.innerHeight;
    state.dpr = Math.min(window.devicePixelRatio || 1, MAX_LIVE_DPR);
    hudCanvas.width = Math.round(state.viewW * state.dpr);
    hudCanvas.height = Math.round(state.viewH * state.dpr);
    hudCtx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  }

  async function startCamera(mode) {
    if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
      state.stream = null;
    }

    const attempts = [
      { video: { facingMode: { ideal: mode }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
      { video: { facingMode: { ideal: mode } }, audio: false },
      { video: true, audio: false }
    ];

    let stream = null;
    let lastErr = null;
    for (const constraints of attempts) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(constraints);
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!stream) {
      throw lastErr || new Error('Camera unavailable');
    }

    state.stream = stream;
    state.facingMode = mode;
    state.detections = [];

    video.classList.toggle('mirrored', mode === 'user');
    if (camTag) camTag.textContent = mode === 'user' ? 'FRONT' : 'REAR';
    video.srcObject = stream;
    await video.play();
  }

  function onOrientation(e) {
    if (typeof e.beta === 'number') state.rawPitch = e.beta;
    if (typeof e.gamma === 'number') state.rawRoll = e.gamma;
    if (typeof e.webkitCompassHeading === 'number') {
      state.rawHeading = wrap360(e.webkitCompassHeading);
    } else if (typeof e.alpha === 'number') {
      state.rawHeading = wrap360(360 - e.alpha);
    }
    state.gyroActive = true;
  }

  async function enableGyro() {
    if (typeof window.DeviceOrientationEvent === 'undefined') return;
    if (typeof window.DeviceOrientationEvent.requestPermission === 'function') {
      const res = await window.DeviceOrientationEvent.requestPermission();
      if (res !== 'granted') return;
    }
    window.addEventListener('deviceorientationabsolute', onOrientation, true);
    window.addEventListener('deviceorientation', onOrientation, true);
  }

  async function initDetectorInBackground() {
    if (state.model || state.modelLoading || typeof window.cocoSsd === 'undefined') return;
    state.modelLoading = true;
    try {
      if (window.tf && typeof window.tf.ready === 'function') {
        await window.tf.ready();
      }
      state.model = await window.cocoSsd.load({ base: 'lite_mobilenet_v2' });
      showToast('BANDIT SENSOR READY');
    } catch (_) {
      showToast('OPTICS ONLY', true);
    } finally {
      state.modelLoading = false;
    }
  }

  async function runDetection(now) {
    if (
      !state.model ||
      state.detecting ||
      now - state.lastDetectTs < DETECT_INTERVAL_MS ||
      video.readyState < 2 ||
      !captureOverlay.hidden
    ) {
      return;
    }

    state.detecting = true;
    state.lastDetectTs = now;

    try {
      const vw = video.videoWidth || 1280;
      const vh = video.videoHeight || 720;
      const scale = Math.min(1, DETECT_MAX_DIM / Math.max(vw, vh));
      const dw = Math.max(1, Math.round(vw * scale));
      const dh = Math.max(1, Math.round(vh * scale));

      if (detectCanvas.width !== dw || detectCanvas.height !== dh) {
        detectCanvas.width = dw;
        detectCanvas.height = dh;
      }

      detectCtx.drawImage(video, 0, 0, dw, dh);
      const preds = await state.model.detect(detectCanvas, 4, DETECT_MIN_SCORE);
      state.detections = preds.filter((p) => p.class === 'person' && p.score >= DETECT_MIN_SCORE);
    } catch (_) {
      // Keep HUD running if a single frame fails
    } finally {
      state.detecting = false;
    }
  }

  function drawHud(now) {
    if (!state.armed) return;

    const dtMs = Math.max(1, now - state.lastFrameTs);
    state.lastFrameTs = now;
    const instantFps = 1000 / dtMs;
    state.fps = state.fps * 0.9 + instantFps * 0.1;

    const w = state.viewW;
    const h = state.viewH;
    hudCtx.clearRect(0, 0, w, h);

    if (state.gyroActive) {
      state.pitch += (state.rawPitch - state.pitchOffset - state.pitch) * 0.2;
      state.roll += (state.rawRoll - state.rollOffset - state.roll) * 0.2;
      state.heading = state.rawHeading;
    }

    state.radarAngle = (state.radarAngle + (dtMs / 1000) * Math.PI) % (Math.PI * 2);

    hudCtx.save();
    hudCtx.strokeStyle = COLOR_GREEN;
    hudCtx.fillStyle = COLOR_GREEN;
    hudCtx.lineWidth = 1.5;
    hudCtx.font = '12px "Share Tech Mono", monospace';

    hudCtx.fillText(
      `FPS ${Math.round(state.fps)}  HDG ${String(Math.round(state.heading)).padStart(3, '0')}°`,
      14,
      h - 112
    );
    hudCtx.fillText(
      `P ${state.pitch.toFixed(1)}°  R ${state.roll.toFixed(1)}°`,
      14,
      h - 94
    );

    hudCtx.translate(w * 0.5, h * 0.5);
    hudCtx.rotate(state.roll * DEG);
    const yOff = clamp(state.pitch * 2.0, -130, 130);
    hudCtx.beginPath();
    hudCtx.moveTo(-120, yOff);
    hudCtx.lineTo(-32, yOff);
    hudCtx.moveTo(32, yOff);
    hudCtx.lineTo(120, yOff);
    hudCtx.stroke();

    hudCtx.beginPath();
    hudCtx.arc(0, 0, 26, 0, Math.PI * 2);
    hudCtx.stroke();
    hudCtx.restore();

    const r = 34;
    const rx = w - r - 18;
    const ry = r + 18;
    hudCtx.save();
    hudCtx.translate(rx, ry);
    hudCtx.fillStyle = 'rgba(0, 14, 3, 0.58)';
    hudCtx.beginPath();
    hudCtx.arc(0, 0, r, 0, Math.PI * 2);
    hudCtx.fill();
    hudCtx.strokeStyle = COLOR_GREEN;
    hudCtx.lineWidth = 1.25;
    hudCtx.stroke();
    hudCtx.beginPath();
    hudCtx.moveTo(0, 0);
    hudCtx.lineTo(Math.cos(state.radarAngle) * r, Math.sin(state.radarAngle) * r);
    hudCtx.stroke();
    hudCtx.restore();

    const mirrored = state.facingMode === 'user';
    hudCtx.strokeStyle = COLOR_AMBER;
    hudCtx.lineWidth = 2;
    for (const det of state.detections) {
      const [bx, by, bw, bh] = det.bbox;
      const nx = bx / (detectCanvas.width || 224);
      const ny = by / (detectCanvas.height || 224);
      const nw = bw / (detectCanvas.width || 224);
      const nh = bh / (detectCanvas.height || 224);
      const drawX = mirrored ? (1 - nx - nw) * w : nx * w;
      hudCtx.strokeRect(drawX, ny * h, nw * w, nh * h);
    }

    runDetection(now);
    requestAnimationFrame(drawHud);
  }

  function captureFrame() {
    const out = document.createElement('canvas');
    out.width = 1920;
    out.height = 1080;
    const octx = out.getContext('2d');

    if (video.readyState >= 2) {
      octx.drawImage(video, 0, 0, 1920, 1080);
    }
    octx.drawImage(hudCanvas, 0, 0, 1920, 1080);

    if (shutterFlash) {
      shutterFlash.classList.remove('firing');
      void shutterFlash.offsetWidth;
      shutterFlash.classList.add('firing');
    }

    out.toBlob((blob) => {
      if (!blob) return;
      if (state.captureUrl) URL.revokeObjectURL(state.captureUrl);
      state.captureBlob = blob;
      state.captureUrl = URL.createObjectURL(blob);
      captureImg.src = state.captureUrl;
      if (captureMeta) captureMeta.textContent = '1920 × 1080 PNG';
      captureOverlay.hidden = false;

      const file = new File([blob], 'viper-hud.png', { type: 'image/png' });
      const canShare = typeof navigator.share === 'function' && (!navigator.canShare || navigator.canShare({ files: [file] }));
      shareBtn.hidden = !canShare;
      shareBtn.onclick = async () => {
        try {
          await navigator.share({ files: [file], title: 'VIPER HUD CAM' });
          showToast('SHARED');
        } catch (_) {}
      };
    }, 'image/png');
  }

  armBtn.addEventListener('click', async () => {
    armBtn.disabled = true;
    if (armStatus) {
      armStatus.classList.remove('error');
      armStatus.textContent = 'ARMING OPTICS...';
    }

    try {
      await startCamera(state.facingMode);
      await enableGyro().catch(() => {});
      state.armed = true;
      resize();
      armOverlay.classList.add('disarmed');
      armOverlay.hidden = true;
      controlsBar.hidden = false;
      state.lastFrameTs = performance.now();
      requestAnimationFrame(drawHud);
      initDetectorInBackground();
      showToast('OPTICS ARMED');
    } catch (err) {
      armBtn.disabled = false;
      if (armStatus) {
        armStatus.classList.add('error');
        armStatus.textContent = `CAM ERR: ${err && err.name ? err.name : 'FAILED'}`;
      }
    }
  });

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

  shutterBtn.addEventListener('click', captureFrame);

  dismissCaptureBtn.addEventListener('click', () => {
    captureOverlay.hidden = true;
  });

  saveBtn.addEventListener('click', () => {
    if (!state.captureUrl) return;
    const a = document.createElement('a');
    a.href = state.captureUrl;
    a.download = `viper-hud-${Date.now()}.png`;
    a.click();
    showToast('PNG SAVED');
  });

  window.addEventListener('resize', resize);
  window.addEventListener('orientationchange', () => setTimeout(resize, 120));
})();
