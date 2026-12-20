(() => {
  'use strict';

  // ---- Palette & Constants ----
  const COLOR_GREEN = '#39ff14';
  const COLOR_AMBER = '#ffb000';
  const COLOR_BACKING = 'rgba(0, 0, 0, 0.72)';
  const COLOR_PILL = 'rgba(0, 8, 2, 0.68)';

  const DETECT_MIN_INTERVAL_MS = 180; // adaptive 3–5.5 fps inference; HUD renders at 45–60 fps
  const DETECT_MAX_INTERVAL_MS = 320;
  const DETECT_MAX_DIM = 224;         // faster mobile inference for Galaxy A26 Exynos 1380
  const DETECT_MIN_SCORE = 0.44;
  const LOCK_DWELL_MS = 500;          // 500 ms inside center reticle -> amber Fox 1 lock
  const TRACK_MAX_AGE_MS = 650;
  const TRACK_MATCH_DIST = 0.22;
  const RADAR_SWEEP_RPS = 0.5;
  const MAX_LIVE_DPR = 2;             // caps 3x AMOLED canvas fill-rate for smooth 60 fps

  const FONT_STACK = "'Share Tech Mono', 'SF Mono', 'Roboto Mono', monospace";
  const DEG = Math.PI / 180;
  const RAD = 180 / Math.PI;
  const TWO_PI = Math.PI * 2;
  const ROLL_ARC_TICKS = [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60];

  // ---- DOM References ----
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
  const shutterBtn = document.getElementById('shutterBtn');
  const calBtn = document.getElementById('calBtn');
  const shutterFlash = document.getElementById('shutterFlash');
  const hudToast = document.getElementById('hudToast');

  const captureOverlay = document.getElementById('captureOverlay');
  const captureImg = document.getElementById('captureImg');
  const captureMeta = document.getElementById('captureMeta');
  const saveBtn = document.getElementById('saveBtn');
  const shareBtn = document.getElementById('shareBtn');
  const dismissCaptureBtn = document.getElementById('dismissCaptureBtn');

  // Safe-area probe (read ONLY on resize/orientationchange — never per frame)
  const safeProbe = document.createElement('div');
  safeProbe.className = 'safe-probe';
  document.body.appendChild(safeProbe);

  // Pre-rendered radar sprites (rebuilt only on resize for zero-overhead 60 fps radar)
  const radarBaseSprite = document.createElement('canvas');
  const radarSweepSprite = document.createElement('canvas');
  let radarSpriteRadius = 0;

  // ---- Application State ----
  const state = {
    armed: false,
    facingMode: 'environment',
    stream: null,
    switchingCam: false,

    // Viewport metrics (cached)
    viewW: window.innerWidth,
    viewH: window.innerHeight,
    dpr: Math.min(window.devicePixelRatio || 1, MAX_LIVE_DPR),
    safeTop: 10,
    safeRight: 12,
    safeBottom: 12,
    safeLeft: 12,
    screenAngle: getScreenAngle(),

    // Web Audio
    audioCtx: null,

    // Orientation + live motion
    gyroActive: false,
    gyroPermission: 'pending',
    hasAbsoluteHeading: false,
    rawHeading: 0,
    rawPitch: 0,
    rawRoll: 0,
    pitchOffset: 0,
    rollOffset: 0,
    heading: 0,
    pitch: 0,
    roll: 0,
    prevHeading: 0,
    prevPitch: 0,
    turnRateDegS: 0,
    gForce: 1.0,
    rawGForce: 1.0,
    parallaxX: 0,
    parallaxY: 0,

    // Vision detector
    modelStatus: 'IDLE',
    model: null,
    isDetecting: false,
    lastDetectTs: 0,
    lastInferMs: 85,
    detectIntervalMs: DETECT_MIN_INTERVAL_MS,
    nextTrackId: 1,
    tracks: [],
    anyLocked: false,
    lockFlashTimer: 0,
    lockedTrackId: null,

    // Radar ambient contacts
    radarAngle: 0,
    radarBlips: [
      { angle: 0.48, dist: 0.62, intensity: 0.14, driftA: 0.015, driftD: -0.005 },
      { angle: 1.92, dist: 0.42, intensity: 0.14, driftA: -0.011, driftD: 0.006 },
      { angle: 3.35, dist: 0.78, intensity: 0.14, driftA: 0.009, driftD: -0.003 },
      { angle: 4.95, dist: 0.50, intensity: 0.14, driftA: -0.017, driftD: 0.004 },
      { angle: 5.72, dist: 0.84, intensity: 0.14, driftA: 0.007, driftD: -0.002 }
    ],

    // Capture preview
    captureBlob: null,
    captureUrl: null,
    captureFilename: '',

    // FPS telemetry
    fps: 60,
    fpsFrames: 0,
    fpsLastSampleTs: performance.now(),
    lastFrameTs: performance.now()
  };

  let toastTimer = null;

  // ---- Utilities ----
  function clamp(v, min, max) {
    return v < min ? min : v > max ? max : v;
  }

  function wrap360(deg) {
    return ((deg % 360) + 360) % 360;
  }

  function shortestAngleDelta(from, to) {
    let diff = (to - from + 540) % 360 - 180;
    if (diff < -180) diff += 360;
    return diff;
  }

  function getScreenAngle() {
    if (screen.orientation && typeof screen.orientation.angle === 'number') {
      return wrap360(screen.orientation.angle);
    }
    if (typeof window.orientation === 'number') {
      return wrap360(window.orientation);
    }
    return 0;
  }

  function showToast(text, isAmber = false, duration = 1800) {
    hudToast.textContent = text;
    hudToast.classList.toggle('amber', isAmber);
    hudToast.classList.add('visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      hudToast.classList.remove('visible');
    }, duration);
  }

  function formatHeading(deg) {
    return String(Math.round(wrap360(deg)) % 360).padStart(3, '0');
  }

  function cardinalLabel(deg) {
    const d = Math.round(wrap360(deg)) % 360;
    if (d === 0) return 'N';
    if (d === 45) return 'NE';
    if (d === 90) return 'E';
    if (d === 135) return 'SE';
    if (d === 180) return 'S';
    if (d === 225) return 'SW';
    if (d === 270) return 'W';
    if (d === 315) return 'NW';
    return String(Math.round(d / 10)).padStart(2, '0');
  }

  // Draw crisp text with subtle dark pill backing (zero shadowBlur!)
  function drawBackedText(ctx, text, x, y, color, bgAlpha = 0.62, padX = 4, padY = 2) {
    const m = ctx.measureText(text);
    const w = m.width + padX * 2;
    const h = (m.actualBoundingBoxAscent || 8) + (m.actualBoundingBoxDescent || 2) + padY * 2;
    ctx.fillStyle = `rgba(0, 8, 2, ${bgAlpha})`;
    const left = ctx.textAlign === 'center' ? x - w * 0.5 : ctx.textAlign === 'right' ? x - w + padX : x - padX;
    ctx.fillRect(left, y - h * 0.5, w, h);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }

  // ---- Web Audio Lock-On Chirp ----
  function unlockAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!state.audioCtx) state.audioCtx = new AudioCtx();
      if (state.audioCtx.state === 'suspended') {
        state.audioCtx.resume().catch(() => {});
      }
      const buffer = state.audioCtx.createBuffer(1, 1, 22050);
      const src = state.audioCtx.createBufferSource();
      src.buffer = buffer;
      src.connect(state.audioCtx.destination);
      src.start(0);
    } catch (_) {}
  }

  function playLockChirp() {
    const ctx = state.audioCtx;
    if (!ctx) return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();

      osc.type = 'triangle';
      osc.frequency.setValueAtTime(1480, now);
      osc.frequency.setValueAtTime(2220, now + 0.068);

      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1900, now);
      filter.Q.setValueAtTime(1.6, now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.24, now + 0.012);
      gain.gain.setValueAtTime(0.22, now + 0.062);
      gain.gain.linearRampToValueAtTime(0.03, now + 0.067);
      gain.gain.linearRampToValueAtTime(0.26, now + 0.075);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.19);

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now);
      osc.stop(now + 0.21);

      if (navigator.vibrate) navigator.vibrate(25);
    } catch (_) {}
  }

  // ---- 3D DeviceOrientation Math (W3C Z-X'-Y'' rotation matrix) ----
  function computeCameraAttitude(alphaDeg, betaDeg, gammaDeg, screenAngleDeg, compassFallbackDeg) {
    const a = alphaDeg * DEG;
    const b = betaDeg * DEG;
    const g = gammaDeg * DEG;

    const cA = Math.cos(a), sA = Math.sin(a);
    const cB = Math.cos(b), sB = Math.sin(b);
    const cG = Math.cos(g), sG = Math.sin(g);

    const rz = -cB * sG;
    const uz = sB;
    const fx = cA * sG + sA * sB * cG;
    const fy = sA * sG - cA * sB * cG;
    const fz = cB * cG;

    const isFront = state.facingMode === 'user';
    const lx = isFront ? fx : -fx;
    const ly = isFront ? fy : -fy;
    const lz = isFront ? fz : -fz;

    let screenRz = rz;
    let screenUz = uz;
    if (screenAngleDeg === 90) {
      screenRz = -uz;
      screenUz = rz;
    } else if (screenAngleDeg === 270) {
      screenRz = uz;
      screenUz = -rz;
    } else if (screenAngleDeg === 180) {
      screenRz = -rz;
      screenUz = -uz;
    }

    const pitch = Math.asin(clamp(lz, -1, 1)) * RAD;
    const rollMag = Math.hypot(screenRz, screenUz);
    const roll = rollMag > 0.12 ? Math.atan2(screenRz, screenUz) * RAD : 0;

    let heading;
    const horizMag = Math.hypot(lx, ly);
    if (typeof compassFallbackDeg === 'number' && isFinite(compassFallbackDeg)) {
      heading = wrap360(compassFallbackDeg);
    } else if (horizMag > 0.08) {
      heading = wrap360(Math.atan2(lx, ly) * RAD);
    } else {
      heading = state.rawHeading;
    }

    return { heading, pitch, roll };
  }

  function handleOrientation(event, isAbsolute) {
    if (event.alpha === null && event.beta === null && event.gamma === null) return;
    if (!isAbsolute && state.hasAbsoluteHeading) return;
    if (isAbsolute) state.hasAbsoluteHeading = true;

    const attitude = computeCameraAttitude(
      event.alpha ?? 0,
      event.beta ?? 90,
      event.gamma ?? 0,
      state.screenAngle,
      typeof event.webkitCompassHeading === 'number' ? event.webkitCompassHeading : undefined
    );

    if (!state.gyroActive) {
      state.heading = state.prevHeading = attitude.heading;
      state.pitch = state.prevPitch = attitude.pitch;
      state.roll = attitude.roll;
    }
    state.rawHeading = attitude.heading;
    state.rawPitch = attitude.pitch;
    state.rawRoll = attitude.roll;
    state.gyroActive = true;
  }

  function handleDeviceMotion(event) {
    const acc = event.accelerationIncludingGravity;
    if (!acc || acc.x === null) return;
    const mag = Math.hypot(acc.x || 0, acc.y || 0, acc.z || 0) / 9.80665;
    if (Number.isFinite(mag)) {
      state.rawGForce = clamp(mag, 0.2, 4.5);
    }
  }

  async function requestMotionPermissions() {
    let orientOk = false;
    if (typeof window.DeviceOrientationEvent === 'undefined') {
      state.gyroPermission = 'unsupported';
    } else {
      try {
        if (typeof window.DeviceOrientationEvent.requestPermission === 'function') {
          const res = await window.DeviceOrientationEvent.requestPermission();
          state.gyroPermission = res === 'granted' ? 'granted' : 'denied';
          orientOk = res === 'granted';
        } else {
          state.gyroPermission = 'granted';
          orientOk = true;
        }
        if (orientOk) {
          window.addEventListener('deviceorientationabsolute', (e) => handleOrientation(e, true), true);
          window.addEventListener('deviceorientation', (e) => handleOrientation(e, false), true);
        }
      } catch (_) {
        state.gyroPermission = 'denied';
      }
    }

    if (typeof window.DeviceMotionEvent !== 'undefined') {
      try {
        let motionOk = true;
        if (typeof window.DeviceMotionEvent.requestPermission === 'function') {
          motionOk = (await window.DeviceMotionEvent.requestPermission()) === 'granted';
        }
        if (motionOk) {
          window.addEventListener('devicemotion', handleDeviceMotion, true);
        }
      } catch (_) {}
    }

    return orientOk;
  }

  function calibrateHorizon() {
    if (!state.gyroActive) {
      showToast('NO GYRO SIGNAL', true);
      return;
    }
    state.pitchOffset = state.rawPitch;
    state.rollOffset = state.rawRoll;
    state.pitch = 0;
    state.roll = 0;
    state.parallaxX = 0;
    state.parallaxY = 0;
    showToast('HORIZON ZEROED');
  }

  // ---- Camera Control ----
  async function startCamera(facingMode) {
    if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
      state.stream = null;
    }

    const constraints = {
      audio: false,
      video: {
        facingMode: { ideal: facingMode },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 60, min: 30 }
      }
    };

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    state.stream = stream;
    state.facingMode = facingMode;

    state.tracks = [];
    state.lockedTrackId = null;
    if (state.anyLocked) {
      state.anyLocked = false;
      shutterBtn.classList.remove('locked');
    }

    video.classList.toggle('mirrored', facingMode === 'user');
    camTag.textContent = facingMode === 'user' ? 'FRONT' : 'REAR';

    video.srcObject = stream;
    await video.play();
  }

  async function flipCamera() {
    if (state.switchingCam) return;
    state.switchingCam = true;
    const next = state.facingMode === 'environment' ? 'user' : 'environment';
    try {
      await startCamera(next);
      showToast(next === 'user' ? 'FRONT OPTICS' : 'REAR OPTICS');
    } catch (_) {
      showToast('CAM SWITCH FAILED', true);
    } finally {
      state.switchingCam = false;
    }
  }

  // ---- Adaptive On-Device Person Detection (Zero HUD Frame Drops!) ----
  async function initPersonDetector() {
    if (state.model || state.modelStatus === 'LOADING') return;
    state.modelStatus = 'LOADING';

    let tries = 0;
    while (typeof window.cocoSsd === 'undefined' && tries < 60) {
      await new Promise((r) => setTimeout(r, 250));
      tries++;
    }

    if (typeof window.cocoSsd === 'undefined') {
      state.modelStatus = 'ERROR';
      showToast('VISION CDN OFFLINE', true, 2600);
      return;
    }

    try {
      if (window.tf && typeof window.tf.ready === 'function') {
        await window.tf.ready();
      }
      state.model = await window.cocoSsd.load({ base: 'lite_mobilenet_v2' });
      state.modelStatus = 'READY';
      showToast('BANDIT SENSOR READY');
    } catch (_) {
      state.modelStatus = 'ERROR';
      showToast('SENSOR INIT FAILED', true, 2600);
    }
  }

  async function runDetectionStep(now) {
    if (
      state.modelStatus !== 'READY' ||
      !state.model ||
      state.isDetecting ||
      !video.videoWidth ||
      !video.videoHeight ||
      video.readyState < 2 ||
      !captureOverlay.hidden
    ) {
      return;
    }

    if (now - state.lastDetectTs < state.detectIntervalMs) return;
    state.lastDetectTs = now;
    state.isDetecting = true;
    const t0 = performance.now();

    try {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const scale = Math.min(1, DETECT_MAX_DIM / Math.max(vw, vh));
      const dw = Math.max(1, Math.round(vw * scale));
      const dh = Math.max(1, Math.round(vh * scale));

      if (detectCanvas.width !== dw || detectCanvas.height !== dh) {
        detectCanvas.width = dw;
        detectCanvas.height = dh;
      }

      detectCtx.drawImage(video, 0, 0, dw, dh);
      const preds = await state.model.detect(detectCanvas, 8, DETECT_MIN_SCORE);

      const inferNow = performance.now();
      state.lastInferMs = inferNow - t0;
      // Keep headroom for 45–60 fps rendering on mid-range mobile GPUs
      state.detectIntervalMs = clamp(state.lastInferMs * 1.35 + 45, DETECT_MIN_INTERVAL_MS, DETECT_MAX_INTERVAL_MS);

      const people = [];
      for (let i = 0; i < preds.length; i++) {
        const p = preds[i];
        if (p.class !== 'person' || p.score < DETECT_MIN_SCORE) continue;
        const [x, y, w, h] = p.bbox;
        people.push({
          cx: (x + w * 0.5) / dw,
          cy: (y + h * 0.5) / dh,
          bw: w / dw,
          bh: h / dh,
          score: p.score
        });
      }

      updateTracks(people, inferNow);
    } catch (_) {
      // Ignore single-frame hiccups
    } finally {
      state.isDetecting = false;
    }
  }

  function updateTracks(detections, now) {
    const usedIds = new Set();

    for (let i = 0; i < detections.length; i++) {
      const det = detections[i];
      let bestTrack = null;
      let bestDist = TRACK_MATCH_DIST;

      for (let j = 0; j < state.tracks.length; j++) {
        const tr = state.tracks[j];
        if (usedIds.has(tr.id)) continue;
        const d = Math.hypot(det.cx - tr.targetCx, det.cy - tr.targetCy);
        if (d < bestDist) {
          bestDist = d;
          bestTrack = tr;
        }
      }

      if (bestTrack) {
        usedIds.add(bestTrack.id);
        const dtSec = clamp((now - bestTrack.lastSeen) / 1000, 0.05, 0.5);
        // Smooth velocity estimate for silky 60 fps interpolation between detections
        bestTrack.vx = bestTrack.vx * 0.45 + ((det.cx - bestTrack.targetCx) / dtSec) * 0.55;
        bestTrack.vy = bestTrack.vy * 0.45 + ((det.cy - bestTrack.targetCy) / dtSec) * 0.55;
        bestTrack.targetCx = det.cx;
        bestTrack.targetCy = det.cy;
        bestTrack.targetBw = det.bw;
        bestTrack.targetBh = det.bh;
        bestTrack.score = det.score;
        bestTrack.lastSeen = now;
      } else {
        const tr = {
          id: state.nextTrackId++,
          cx: det.cx,
          cy: det.cy,
          bw: det.bw,
          bh: det.bh,
          targetCx: det.cx,
          targetCy: det.cy,
          targetBw: det.bw,
          targetBh: det.bh,
          vx: 0,
          vy: 0,
          score: det.score,
          lockMs: 0,
          locked: false,
          graceMs: 0,
          lastSeen: now
        };
        usedIds.add(tr.id);
        state.tracks.push(tr);
      }
    }

    state.tracks = state.tracks.filter((tr) => now - tr.lastSeen <= TRACK_MAX_AGE_MS);
  }

  // ---- Pre-Rendered Radar Sprites (rebuilt only on resize) ----
  function rebuildRadarSprites(r, lw) {
    if (Math.abs(r - radarSpriteRadius) < 1.5 && radarBaseSprite.width > 0) return;
    radarSpriteRadius = r;

    const pad = Math.ceil(4 * (r / 34));
    const size = Math.ceil((r + pad) * 2);
    const c = size * 0.5;
    const dpr = state.dpr;

    // Static scope disc + rings + bezel ticks
    radarBaseSprite.width = Math.round(size * dpr);
    radarBaseSprite.height = Math.round(size * dpr);
    const bCtx = radarBaseSprite.getContext('2d');
    bCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bCtx.clearRect(0, 0, size, size);
    bCtx.translate(c, c);

    // Dark translucent AMOLED disc
    bCtx.fillStyle = 'rgba(0, 14, 3, 0.62)';
    bCtx.beginPath();
    bCtx.arc(0, 0, r, 0, TWO_PI);
    bCtx.fill();

    // Inner range rings (3 concentric rings)
    bCtx.strokeStyle = 'rgba(57, 255, 20, 0.28)';
    bCtx.lineWidth = Math.max(0.75, lw * 0.6);
    for (const frac of [0.33, 0.66]) {
      bCtx.beginPath();
      bCtx.arc(0, 0, r * frac, 0, TWO_PI);
      bCtx.stroke();
    }

    // Subtle crosshairs + diagonal spokes
    bCtx.strokeStyle = 'rgba(57, 255, 20, 0.2)';
    bCtx.beginPath();
    bCtx.moveTo(-r, 0); bCtx.lineTo(r, 0);
    bCtx.moveTo(0, -r); bCtx.lineTo(0, r);
    const diag = r * 0.707;
    bCtx.moveTo(-diag, -diag); bCtx.lineTo(diag, diag);
    bCtx.moveTo(diag, -diag); bCtx.lineTo(-diag, diag);
    bCtx.stroke();

    // Outer bezel ring + 12 clock ticks
    bCtx.strokeStyle = 'rgba(57, 255, 20, 0.88)';
    bCtx.lineWidth = lw;
    bCtx.beginPath();
    bCtx.arc(0, 0, r, 0, TWO_PI);
    bCtx.stroke();

    bCtx.beginPath();
    for (let i = 0; i < 12; i++) {
      const ang = (i * Math.PI) / 6;
      const major = i % 3 === 0;
      const tLen = major ? r * 0.14 : r * 0.08;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      bCtx.moveTo(ca * (r - tLen), sa * (r - tLen));
      bCtx.lineTo(ca * r, sa * r);
    }
    bCtx.stroke();

    // Ownship center marker
    bCtx.fillStyle = COLOR_GREEN;
    bCtx.beginPath();
    bCtx.moveTo(0, -r * 0.08);
    bCtx.lineTo(-r * 0.07, r * 0.07);
    bCtx.lineTo(r * 0.07, r * 0.07);
    bCtx.closePath();
    bCtx.fill();

    // Sweep cone sprite (rotated cheaply each frame)
    radarSweepSprite.width = Math.round(size * dpr);
    radarSweepSprite.height = Math.round(size * dpr);
    const sCtx = radarSweepSprite.getContext('2d');
    sCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    sCtx.clearRect(0, 0, size, size);
    sCtx.translate(c, c);

    const steps = 14;
    const span = 0.85;
    for (let i = 0; i < steps; i++) {
      const a0 = -span * ((i + 1) / steps);
      const a1 = -span * (i / steps);
      const alpha = (1 - i / steps) * 0.34;
      sCtx.fillStyle = `rgba(57, 255, 20, ${alpha.toFixed(3)})`;
      sCtx.beginPath();
      sCtx.moveTo(0, 0);
      sCtx.arc(0, 0, r - 0.8, a0, a1);
      sCtx.closePath();
      sCtx.fill();
    }

    // Crisp leading sweep line
    sCtx.strokeStyle = COLOR_GREEN;
    sCtx.lineWidth = Math.max(1, lw * 0.95);
    sCtx.beginPath();
    sCtx.moveTo(0, 0);
    sCtx.lineTo(r - 0.8, 0);
    sCtx.stroke();
  }

  // ---- Coordinate Mappers (zero DOM calls per frame!) ----
  function makeViewportMapper(cw, ch) {
    const vw = video.videoWidth || cw;
    const vh = video.videoHeight || ch;
    const mirrored = state.facingMode === 'user';
    const scale = Math.max(cw / vw, ch / vh);
    const dw = vw * scale;
    const dh = vh * scale;
    const ox = (cw - dw) * 0.5;
    const oy = (ch - dh) * 0.5;

    return {
      isFullRes: false,
      toX: (nx) => ox + (mirrored ? 1 - nx : nx) * dw,
      toY: (ny) => oy + ny * dh,
      scaleW: (nw) => nw * dw,
      scaleH: (nh) => nh * dh,
      padT: state.safeTop,
      padR: state.safeRight,
      padB: state.safeBottom,
      padL: state.safeLeft
    };
  }

  function makeFullResMapper(vw, vh) {
    const mirrored = state.facingMode === 'user';
    return {
      isFullRes: true,
      toX: (nx) => (mirrored ? 1 - nx : nx) * vw,
      toY: (ny) => ny * vh,
      scaleW: (nw) => nw * vw,
      scaleH: (nh) => nh * vh,
      padT: Math.round(vh * 0.025),
      padR: Math.round(vw * 0.025),
      padB: Math.round(vh * 0.025),
      padL: Math.round(vw * 0.025)
    };
  }

  // ---- Per-Frame Simulation & Lock Logic ----
  function stepSimulation(dtMs, now) {
    const dt = clamp(dtMs / 1000, 0.001, 0.08);

    // FPS meter
    state.fpsFrames++;
    if (now - state.fpsLastSampleTs >= 500) {
      state.fps = Math.round((state.fpsFrames * 1000) / (now - state.fpsLastSampleTs));
      state.fpsFrames = 0;
      state.fpsLastSampleTs = now;
    }

    // Smooth gyro + G-meter
    const alphaSmooth = 1 - Math.exp(-dt * 14);
    if (state.gyroActive) {
      const dRawH = shortestAngleDelta(state.heading, state.rawHeading);
      const targetPitch = state.rawPitch - state.pitchOffset;
      const targetRoll = state.rawRoll - state.rollOffset;

      state.heading = wrap360(state.heading + dRawH * alphaSmooth);
      state.pitch += (targetPitch - state.pitch) * alphaSmooth;
      state.roll += (targetRoll - state.roll) * alphaSmooth;

      const dH = shortestAngleDelta(state.prevHeading, state.heading);
      const dP = state.pitch - state.prevPitch;
      state.prevHeading = state.heading;
      state.prevPitch = state.pitch;

      const instTurn = clamp(dH / dt, -240, 240);
      state.turnRateDegS += (instTurn - state.turnRateDegS) * (1 - Math.exp(-dt * 10));

      const maxParallax = 26;
      const targetPx = clamp(-dH * 5.8, -maxParallax, maxParallax);
      const targetPy = clamp(dP * 5.8, -maxParallax, maxParallax);
      const pSmooth = 1 - Math.exp(-dt * 9);
      state.parallaxX += (targetPx - state.parallaxX) * pSmooth;
      state.parallaxY += (targetPy - state.parallaxY) * pSmooth;
    } else {
      const t = now * 0.00055;
      state.heading = wrap360(Math.sin(t * 0.35) * 4.5);
      state.pitch = Math.sin(t * 0.58) * 1.4;
      state.roll = Math.cos(t * 0.42) * 1.1;
      state.turnRateDegS = Math.cos(t * 0.35) * 1.8;
      state.parallaxX *= 0.9;
      state.parallaxY *= 0.9;
    }

    state.gForce += (state.rawGForce - state.gForce) * (1 - Math.exp(-dt * 8));

    // Rotate radar & update ambient blips
    const prevRadar = state.radarAngle;
    state.radarAngle = (state.radarAngle + RADAR_SWEEP_RPS * TWO_PI * dt) % TWO_PI;
    for (let i = 0; i < state.radarBlips.length; i++) {
      const b = state.radarBlips[i];
      b.angle = (b.angle + b.driftA * dt + TWO_PI) % TWO_PI;
      b.dist = clamp(b.dist + b.driftD * dt, 0.2, 0.88);
      const crossed =
        (prevRadar <= state.radarAngle && b.angle >= prevRadar && b.angle <= state.radarAngle) ||
        (prevRadar > state.radarAngle && (b.angle >= prevRadar || b.angle <= state.radarAngle));
      b.intensity = crossed ? 1.0 : Math.max(0.1, b.intensity - dt * 0.44);
    }

    if (state.lockFlashTimer > 0) {
      state.lockFlashTimer = Math.max(0, state.lockFlashTimer - dt);
    }

    // Update & velocity-extrapolate tracked BANDIT targets smoothly at 60 fps
    const mapper = makeViewportMapper(state.viewW, state.viewH);
    const minDim = Math.min(state.viewW, state.viewH);
    const reticleX = state.viewW * 0.5 + state.parallaxX;
    const reticleY = state.viewH * 0.5 + state.parallaxY;
    const lockRadius = minDim * 0.175;
    const trackLerp = 1 - Math.exp(-dt * 16);

    let anyLockedNow = false;
    let lockedId = null;

    for (let i = 0; i < state.tracks.length; i++) {
      const tr = state.tracks[i];
      // Predict slightly ahead between inference ticks (capped to 180ms)
      const ageSec = clamp((now - tr.lastSeen) / 1000, 0, 0.18);
      const predX = clamp(tr.targetCx + tr.vx * ageSec * 0.6, 0.02, 0.98);
      const predY = clamp(tr.targetCy + tr.vy * ageSec * 0.6, 0.02, 0.98);

      tr.cx += (predX - tr.cx) * trackLerp;
      tr.cy += (predY - tr.cy) * trackLerp;
      tr.bw += (tr.targetBw - tr.bw) * trackLerp;
      tr.bh += (tr.targetBh - tr.bh) * trackLerp;

      const sx = mapper.toX(tr.cx);
      const sy = mapper.toY(tr.cy);
      const inside = Math.hypot(sx - reticleX, sy - reticleY) <= lockRadius;

      if (inside) {
        tr.graceMs = 200;
        tr.lockMs = Math.min(LOCK_DWELL_MS, tr.lockMs + dtMs);
        if (tr.lockMs >= LOCK_DWELL_MS && !tr.locked) {
          tr.locked = true;
          state.lockFlashTimer = 0.28;
          playLockChirp();
        }
      } else if (tr.graceMs > 0) {
        tr.graceMs = Math.max(0, tr.graceMs - dtMs);
      } else {
        tr.lockMs = Math.max(0, tr.lockMs - dtMs * 1.5);
        if (tr.lockMs < LOCK_DWELL_MS * 0.45) tr.locked = false;
      }

      if (tr.locked) {
        anyLockedNow = true;
        if (lockedId === null) lockedId = tr.id;
      }
    }

    state.lockedTrackId = lockedId;
    if (anyLockedNow !== state.anyLocked) {
      state.anyLocked = anyLockedNow;
      shutterBtn.classList.toggle('locked', anyLockedNow);
    }
  }

  // ---- High-Detail Zero-Blur Vector HUD Renderer ----
  function renderHud(ctx, width, height, mapper, now) {
    ctx.save();
    ctx.clearRect(0, 0, width, height);

    const minDim = Math.min(width, height);
    const isPortrait = height > width;
    const unit = minDim / 360;
    const lw = Math.max(1.1, 1.3 * unit);

    ctx.lineCap = 'square';
    ctx.lineJoin = 'miter';
    ctx.textBaseline = 'middle';

    const cx = width * 0.5;
    const cy = height * 0.5;
    const pxOffset = state.parallaxX * unit;
    const pyOffset = state.parallaxY * unit;

    // 1. Subtle fighter canopy corner frame brackets + amber lock flash
    drawFrameAndLockVignette(ctx, width, height, mapper, unit, lw);

    // 2. Top compass heading tape with MAG box & locked-target heading bug
    drawCompassTape(ctx, width, mapper, unit, lw);

    // 3. Dynamic bank/roll protractor arc
    drawRollArc(ctx, cx, cy, minDim, unit, lw, isPortrait);

    // 4. Left & right vertical instrument tapes (PIT / TRN rate)
    drawVerticalTapes(ctx, width, cy, minDim, mapper, unit, lw, isPortrait);

    // 5. Center F-16 style pitch ladder
    drawPitchLadder(ctx, cx, cy, minDim, unit, lw, isPortrait);

    // 6. Top-right proximity radar (cached sprite + rotating N + live contacts)
    drawProximityRadar(ctx, width, mapper, unit, lw, isPortrait);

    // 7. Optical center gun-cross + gyro Flight Path Vector / lock reticle
    drawCenterReticle(ctx, cx, cy, cx + pxOffset, cy + pyOffset, minDim, unit, lw);

    // 8. Peripheral tactical telemetry (G-load, FPS, MASTER ARM, A/A, SNSR, BND)
    drawTelemetry(ctx, width, height, mapper, unit, isPortrait);

    // 9. Target cue line + BANDIT diamonds + callout tags + Fox 1 lock symbology
    drawBanditTracks(ctx, cx + pxOffset, cy + pyOffset, minDim, mapper, unit, lw, now);

    ctx.restore();
  }

  function drawFrameAndLockVignette(ctx, w, h, mapper, unit, lw) {
    const padL = Math.max(mapper.padL, 10 * unit);
    const padR = Math.max(mapper.padR, 10 * unit);
    const padT = Math.max(mapper.padT, 8 * unit);
    const padB = Math.max(mapper.padB, 8 * unit);
    const tick = 16 * unit;
    const isLocked = state.anyLocked;

    // Subtle dark edge backing for daylight contrast
    ctx.strokeStyle = COLOR_BACKING;
    ctx.lineWidth = lw * 2.4;
    ctx.beginPath();
    ctx.moveTo(padL, padT + tick); ctx.lineTo(padL, padT); ctx.lineTo(padL + tick, padT);
    ctx.moveTo(w - padR - tick, padT); ctx.lineTo(w - padR, padT); ctx.lineTo(w - padR, padT + tick);
    ctx.moveTo(padL, h - padB - tick); ctx.lineTo(padL, h - padB); ctx.lineTo(padL + tick, h - padB);
    ctx.moveTo(w - padR - tick, h - padB); ctx.lineTo(w - padR, h - padB); ctx.lineTo(w - padR, h - padB - tick);
    ctx.stroke();

    ctx.strokeStyle = isLocked ? COLOR_AMBER : 'rgba(57, 255, 20, 0.58)';
    ctx.lineWidth = lw * (isLocked ? 1.4 : 1.0);
    ctx.stroke();

    // Brief crisp amber lock-acquisition border flash when Fox 1 snaps on
    if (state.lockFlashTimer > 0) {
      const a = clamp(state.lockFlashTimer / 0.28, 0, 1) * 0.65;
      ctx.strokeStyle = `rgba(255, 176, 0, ${a.toFixed(3)})`;
      ctx.lineWidth = 3 * unit;
      ctx.strokeRect(padL + 2 * unit, padT + 2 * unit, w - padL - padR - 4 * unit, h - padT - padB - 4 * unit);
    }
  }

  function drawCompassTape(ctx, width, mapper, unit, lw) {
    const cx = width * 0.5;
    const topY = Math.max(mapper.padT, 10 * unit) + 20 * unit;
    const tapeW = Math.min(width * 0.66, 290 * unit);
    const halfW = tapeW * 0.5;
    const pxPerDeg = tapeW / 90;

    ctx.save();
    ctx.beginPath();
    ctx.rect(cx - halfW, topY - 19 * unit, tapeW, 42 * unit);
    ctx.clip();

    // Faint tinted ribbon behind tape for instant readability over bright clouds
    ctx.fillStyle = 'rgba(0, 10, 2, 0.34)';
    ctx.fillRect(cx - halfW, topY - 18 * unit, tapeW, 22 * unit);

    ctx.font = `${Math.round(9.5 * unit)}px ${FONT_STACK}`;
    ctx.textAlign = 'center';

    const startDeg = Math.floor((state.heading - 48) / 5) * 5;
    const endDeg = Math.ceil((state.heading + 48) / 5) * 5;

    ctx.strokeStyle = 'rgba(57, 255, 20, 0.88)';
    ctx.lineWidth = lw;
    ctx.beginPath();
    for (let deg = startDeg; deg <= endDeg; deg += 5) {
      const x = cx + (deg - state.heading) * pxPerDeg;
      if (Math.abs(x - cx) > halfW + 4) continue;
      const major = deg % 10 === 0;
      const tickH = major ? 8.5 * unit : 4.5 * unit;
      ctx.moveTo(x, topY + 2 * unit);
      ctx.lineTo(x, topY + 2 * unit - tickH);
    }
    ctx.stroke();

    for (let deg = startDeg; deg <= endDeg; deg += 10) {
      const x = cx + (deg - state.heading) * pxPerDeg;
      const ratio = Math.abs(x - cx) / halfW;
      if (ratio > 0.94 || Math.abs(x - cx) < 23 * unit) continue;
      const fade = clamp(1 - (ratio - 0.58) / 0.38, 0.3, 1);
      ctx.fillStyle = `rgba(57, 255, 20, ${(0.95 * fade).toFixed(2)})`;
      ctx.fillText(cardinalLabel(deg), x, topY - 11.5 * unit);
    }

    // Amber heading bug pointing toward locked BANDIT bearing relative to reticle
    if (state.lockedTrackId !== null) {
      for (let i = 0; i < state.tracks.length; i++) {
        const tr = state.tracks[i];
        if (tr.id !== state.lockedTrackId) continue;
        const mirrorSign = state.facingMode === 'user' ? -1 : 1;
        const relDeg = (tr.cx - 0.5) * 52 * mirrorSign;
        const bugX = clamp(cx + relDeg * pxPerDeg, cx - halfW + 6 * unit, cx + halfW - 6 * unit);
        ctx.fillStyle = COLOR_AMBER;
        ctx.beginPath();
        ctx.moveTo(bugX, topY + 2.5 * unit);
        ctx.lineTo(bugX - 4 * unit, topY + 9 * unit);
        ctx.lineTo(bugX + 4 * unit, topY + 9 * unit);
        ctx.closePath();
        ctx.fill();
        break;
      }
    }

    ctx.restore();

    // Baseline + side end-caps
    ctx.strokeStyle = 'rgba(57, 255, 20, 0.65)';
    ctx.lineWidth = lw * 0.9;
    ctx.beginPath();
    ctx.moveTo(cx - halfW, topY + 2.5 * unit);
    ctx.lineTo(cx + halfW, topY + 2.5 * unit);
    ctx.moveTo(cx - halfW, topY - 2 * unit);
    ctx.lineTo(cx - halfW, topY + 6 * unit);
    ctx.moveTo(cx + halfW, topY - 2 * unit);
    ctx.lineTo(cx + halfW, topY + 6 * unit);
    ctx.stroke();

    // Boxed HDG digital window
    const boxW = 38 * unit;
    const boxH = 16.5 * unit;
    const boxY = topY - 18.5 * unit;
    ctx.fillStyle = COLOR_PILL;
    ctx.fillRect(cx - boxW * 0.5, boxY, boxW, boxH);
    ctx.strokeStyle = COLOR_GREEN;
    ctx.lineWidth = lw * 1.1;
    ctx.strokeRect(cx - boxW * 0.5, boxY, boxW, boxH);

    // Downward caret under box
    ctx.fillStyle = COLOR_GREEN;
    ctx.beginPath();
    ctx.moveTo(cx, topY + 3.5 * unit);
    ctx.lineTo(cx - 4 * unit, topY + 9.5 * unit);
    ctx.lineTo(cx + 4 * unit, topY + 9.5 * unit);
    ctx.closePath();
    ctx.fill();

    ctx.font = `${Math.round(11 * unit)}px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.fillStyle = COLOR_GREEN;
    ctx.fillText(formatHeading(state.heading), cx, boxY + boxH * 0.5 + 0.5 * unit);

    ctx.font = `${Math.round(7.5 * unit)}px ${FONT_STACK}`;
    ctx.fillStyle = 'rgba(57, 255, 20, 0.72)';
    ctx.fillText('HDG MAG', cx, topY + 15.5 * unit);
  }

  function drawRollArc(ctx, cx, cy, minDim, unit, lw, isPortrait) {
    const r = minDim * (isPortrait ? 0.365 : 0.315);
    ctx.save();
    ctx.translate(cx, cy);

    // Fixed curved bank scale (-60° to +60°) at bottom of pitch zone like F-16 HUD
    const baseAngle = -Math.PI * 0.5;
    ctx.strokeStyle = 'rgba(57, 255, 20, 0.58)';
    ctx.lineWidth = lw * 0.9;
    ctx.beginPath();
    ctx.arc(0, 0, r, baseAngle - 55 * DEG, baseAngle + 55 * DEG);
    ctx.stroke();

    ctx.beginPath();
    for (let i = 0; i < ROLL_ARC_TICKS.length; i++) {
      const deg = ROLL_ARC_TICKS[i];
      const ang = baseAngle + deg * DEG;
      const major = deg === 0 || Math.abs(deg) === 30 || Math.abs(deg) === 60;
      const len = major ? 7.5 * unit : 4 * unit;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      ctx.moveTo(ca * r, sa * r);
      ctx.lineTo(ca * (r + len), sa * (r + len));
    }
    ctx.stroke();

    // Fixed zenith zero triangle
    ctx.fillStyle = COLOR_GREEN;
    ctx.beginPath();
    ctx.moveTo(0, -r - 1.5 * unit);
    ctx.lineTo(-4 * unit, -r - 8 * unit);
    ctx.lineTo(4 * unit, -r - 8 * unit);
    ctx.closePath();
    ctx.fill();

    // Moving bank pointer sliding along the arc as you tilt left/right
    const clampedRoll = clamp(state.roll, -60, 60);
    ctx.save();
    ctx.rotate(clampedRoll * DEG);
    ctx.strokeStyle = Math.abs(state.roll) > 35 ? COLOR_AMBER : COLOR_GREEN;
    ctx.lineWidth = lw * 1.15;
    ctx.beginPath();
    ctx.moveTo(0, -r + 1.5 * unit);
    ctx.lineTo(-4.5 * unit, -r + 9 * unit);
    ctx.lineTo(4.5 * unit, -r + 9 * unit);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();

    ctx.restore();
  }

  function drawVerticalTapes(ctx, width, cy, minDim, mapper, unit, lw, isPortrait) {
    const tapeH = Math.min(minDim * (isPortrait ? 0.44 : 0.56), 170 * unit);
    const halfH = tapeH * 0.5;
    const insetL = Math.max(mapper.padL, 12 * unit) + 26 * unit;
    const insetR = width - Math.max(mapper.padR, 12 * unit) - (isPortrait || mapper.isFullRes ? 26 * unit : 94 * unit);

    // ---- LEFT TAPE: PITCH / CLIMB (°) ----
    drawSingleTape(
      ctx,
      insetL,
      cy,
      halfH,
      state.pitch,
      2,        // tick every 2 deg
      10,       // major label every 10 deg
      3.4 * unit,
      true,
      'PIT',
      `${state.pitch > 0.4 ? '+' : state.pitch < -0.4 ? '-' : ' '}${String(Math.abs(Math.round(state.pitch))).padStart(2, '0')}°`,
      unit,
      lw
    );

    // ---- RIGHT TAPE: TURN / PAN RATE (°/s) ----
    drawSingleTape(
      ctx,
      insetR,
      cy,
      halfH,
      state.turnRateDegS,
      10,
      20,
      1.15 * unit,
      false,
      'TRN',
      `${Math.abs(Math.round(state.turnRateDegS))}`,
      unit,
      lw
    );
  }

  function drawSingleTape(ctx, x, cy, halfH, value, step, majorStep, pxPerUnit, alignLeft, header, readout, unit, lw) {
    const tickDir = alignLeft ? -1 : 1;

    // Backing strip for outdoor contrast
    ctx.fillStyle = 'rgba(0, 10, 2, 0.28)';
    ctx.fillRect(alignLeft ? x - 20 * unit : x - 2 * unit, cy - halfH, 22 * unit, halfH * 2);

    ctx.save();
    ctx.beginPath();
    ctx.rect(x - 32 * unit, cy - halfH, 64 * unit, halfH * 2);
    ctx.clip();

    // Vertical spine
    ctx.strokeStyle = 'rgba(57, 255, 20, 0.62)';
    ctx.lineWidth = lw * 0.9;
    ctx.beginPath();
    ctx.moveTo(x, cy - halfH);
    ctx.lineTo(x, cy + halfH);
    ctx.stroke();

    const spanUnits = halfH / pxPerUnit + step;
    const minV = Math.floor((value - spanUnits) / step) * step;
    const maxV = Math.ceil((value + spanUnits) / step) * step;

    ctx.strokeStyle = 'rgba(57, 255, 20, 0.85)';
    ctx.lineWidth = lw * 0.85;
    ctx.font = `${Math.round(8.2 * unit)}px ${FONT_STACK}`;
    ctx.textAlign = alignLeft ? 'right' : 'left';

    ctx.beginPath();
    for (let v = minV; v <= maxV; v += step) {
      const y = cy + (value - v) * pxPerUnit;
      const major = v % majorStep === 0;
      const tLen = (major ? 7.5 : 4) * unit;
      ctx.moveTo(x, y);
      ctx.lineTo(x + tickDir * tLen, y);
    }
    ctx.stroke();

    ctx.fillStyle = 'rgba(57, 255, 20, 0.84)';
    for (let v = minV; v <= maxV; v += majorStep) {
      const y = cy + (value - v) * pxPerUnit;
      if (Math.abs(y - cy) < 11 * unit) continue; // keep readout box clear
      ctx.fillText(String(Math.round(v)), x + tickDir * 10 * unit, y);
    }

    ctx.restore();

    // Header above tape
    ctx.font = `${Math.round(7.8 * unit)}px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(57, 255, 20, 0.72)';
    ctx.fillText(header, x + tickDir * 8 * unit, cy - halfH - 8 * unit);

    // Caret box readout
    const boxW = 31 * unit;
    const boxH = 15 * unit;
    const bx = alignLeft ? x - boxW - 2 * unit : x + 2 * unit;
    ctx.fillStyle = COLOR_PILL;
    ctx.fillRect(bx, cy - boxH * 0.5, boxW, boxH);
    ctx.strokeStyle = COLOR_GREEN;
    ctx.lineWidth = lw;
    ctx.strokeRect(bx, cy - boxH * 0.5, boxW, boxH);

    ctx.font = `${Math.round(9.5 * unit)}px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.fillStyle = COLOR_GREEN;
    ctx.fillText(readout, bx + boxW * 0.5, cy + 0.5 * unit);
  }

  function drawPitchLadder(ctx, cx, cy, minDim, unit, lw, isPortrait) {
    const pxPerDeg = (isPortrait ? 4.9 : 4.2) * unit;
    const clipR = minDim * (isPortrait ? 0.305 : 0.268);
    const gap = 31 * unit;
    const barW = 33 * unit;
    const horizonW = 94 * unit;
    const tickLen = 7 * unit;

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, clipR, 0, TWO_PI);
    ctx.clip();

    ctx.translate(cx, cy);
    ctx.rotate(state.roll * DEG);

    ctx.font = `${Math.round(9 * unit)}px ${FONT_STACK}`;
    ctx.textAlign = 'center';

    const minPitch = Math.max(-90, Math.floor((state.pitch - 28) / 5) * 5);
    const maxPitch = Math.min(90, Math.ceil((state.pitch + 28) / 5) * 5);

    for (let deg = minPitch; deg <= maxPitch; deg += 5) {
      const y = (state.pitch - deg) * pxPerDeg;
      if (Math.abs(y) > clipR + 10 * unit) continue;

      const fade = clamp(1 - Math.abs(y) / (clipR * 1.08), 0.25, 1);

      if (deg === 0) {
        // Bold horizon line with crisp dark backing
        ctx.setLineDash([]);
        ctx.strokeStyle = COLOR_BACKING;
        ctx.lineWidth = lw * 2.4;
        ctx.beginPath();
        ctx.moveTo(-horizonW, y); ctx.lineTo(-gap, y);
        ctx.moveTo(gap, y); ctx.lineTo(horizonW, y);
        ctx.stroke();

        ctx.strokeStyle = `rgba(57, 255, 20, ${fade.toFixed(2)})`;
        ctx.lineWidth = lw * 1.15;
        ctx.stroke();

        ctx.fillStyle = `rgba(57, 255, 20, ${fade.toFixed(2)})`;
        ctx.fillText('0', -horizonW - 8 * unit, y);
        ctx.fillText('0', horizonW + 8 * unit, y);
      } else if (deg > 0) {
        // Positive climb bars — subtle fighter slant proportional to pitch
        const slant = clamp(deg * 0.14, 0, 7) * unit;
        ctx.setLineDash([]);
        ctx.strokeStyle = `rgba(57, 255, 20, ${(0.9 * fade).toFixed(2)})`;
        ctx.lineWidth = lw;
        ctx.beginPath();
        ctx.moveTo(-gap - barW, y - slant);
        ctx.lineTo(-gap, y);
        ctx.lineTo(-gap, y + tickLen);

        ctx.moveTo(gap + barW, y - slant);
        ctx.lineTo(gap, y);
        ctx.lineTo(gap, y + tickLen);
        ctx.stroke();

        ctx.fillStyle = `rgba(57, 255, 20, ${(0.9 * fade).toFixed(2)})`;
        ctx.fillText(String(deg), -gap - barW - 10 * unit, y - slant);
        ctx.fillText(String(deg), gap + barW + 10 * unit, y - slant);
      } else {
        // Negative dive bars — crisp dashed with upward inner ticks
        const slant = clamp(Math.abs(deg) * 0.14, 0, 7) * unit;
        ctx.setLineDash([4.5 * unit, 3.2 * unit]);
        ctx.strokeStyle = `rgba(57, 255, 20, ${(0.84 * fade).toFixed(2)})`;
        ctx.lineWidth = lw;
        ctx.beginPath();
        ctx.moveTo(-gap - barW, y + slant);
        ctx.lineTo(-gap, y);
        ctx.moveTo(gap + barW, y + slant);
        ctx.lineTo(gap, y);
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(-gap, y); ctx.lineTo(-gap, y - tickLen);
        ctx.moveTo(gap, y); ctx.lineTo(gap, y - tickLen);
        ctx.stroke();

        ctx.fillStyle = `rgba(57, 255, 20, ${(0.86 * fade).toFixed(2)})`;
        ctx.fillText(String(deg), -gap - barW - 12 * unit, y + slant);
        ctx.fillText(String(deg), gap + barW + 12 * unit, y + slant);
      }
    }

    ctx.setLineDash([]);
    ctx.restore();
  }

  function drawProximityRadar(ctx, width, mapper, unit, lw, isPortrait) {
    const r = (isPortrait ? 31 : 34) * unit;
    const controlsClear = !isPortrait && !mapper.isFullRes ? 76 * unit : 4 * unit;
    const rightPad = Math.max(mapper.padR, 14 * unit) + controlsClear;
    const topPad = Math.max(mapper.padT, 10 * unit) + (isPortrait ? 45 * unit : 12 * unit);
    const rx = width - rightPad - r;
    const ry = topPad + r;

    if (mapper.isFullRes) {
      // Draw vector radar directly onto full-res capture canvas so saved PNGs stay razor sharp
      drawVectorRadarFullRes(ctx, rx, ry, r, unit, lw);
      return;
    }

    rebuildRadarSprites(r, lw);
    const spriteSize = radarBaseSprite.width / state.dpr;
    const half = spriteSize * 0.5;

    ctx.save();
    ctx.translate(rx, ry);

    // 1. Pre-rendered scope base
    ctx.drawImage(radarBaseSprite, -half, -half, spriteSize, spriteSize);

    // 2. Pre-rendered sweep wedge rotated cheaply
    ctx.save();
    ctx.rotate(state.radarAngle);
    ctx.drawImage(radarSweepSprite, -half, -half, spriteSize, spriteSize);
    ctx.restore();

    // 3. Simulated ambient blips with tiny velocity ticks
    for (let i = 0; i < state.radarBlips.length; i++) {
      const b = state.radarBlips[i];
      const bx = Math.cos(b.angle) * b.dist * r;
      const by = Math.sin(b.angle) * b.dist * r;
      ctx.fillStyle = `rgba(57, 255, 20, ${clamp(b.intensity, 0.12, 1).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(bx, by, (1.4 + b.intensity * 1.1) * unit, 0, TWO_PI);
      ctx.fill();
    }

    // 4. Live detected friends/BANDIT pips on the proximity scope
    for (let i = 0; i < state.tracks.length; i++) {
      const tr = state.tracks[i];
      const relX = (tr.cx - 0.5) * 2 * (state.facingMode === 'user' ? -1 : 1);
      const relY = -0.32 - (1 - tr.cy) * 0.48;
      const bx = clamp(relX, -0.78, 0.78) * r;
      const by = clamp(relY, -0.78, 0.78) * r;
      const d = 2.8 * unit;
      ctx.fillStyle = tr.locked ? COLOR_AMBER : COLOR_GREEN;
      ctx.beginPath();
      ctx.moveTo(bx, by - d);
      ctx.lineTo(bx + d, by);
      ctx.lineTo(bx, by + d);
      ctx.lineTo(bx - d, by);
      ctx.closePath();
      ctx.fill();
    }

    // 5. Rotating North marker on radar bezel
    const nAng = -Math.PI * 0.5 - state.heading * DEG;
    ctx.font = `${Math.round(7.6 * unit)}px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.fillStyle = COLOR_AMBER;
    ctx.fillText('N', Math.cos(nAng) * (r + 5.5 * unit), Math.sin(nAng) * (r + 5.5 * unit));

    // Scope footer label
    ctx.fillStyle = 'rgba(57, 255, 20, 0.78)';
    ctx.font = `${Math.round(7.8 * unit)}px ${FONT_STACK}`;
    ctx.fillText('RDR 10NM', 0, r + 9.5 * unit);

    ctx.restore();
  }

  function drawVectorRadarFullRes(ctx, rx, ry, r, unit, lw) {
    ctx.save();
    ctx.translate(rx, ry);
    ctx.fillStyle = 'rgba(0, 14, 3, 0.62)';
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, TWO_PI);
    ctx.fill();

    ctx.strokeStyle = 'rgba(57, 255, 20, 0.3)';
    ctx.lineWidth = lw * 0.65;
    for (const frac of [0.33, 0.66]) {
      ctx.beginPath();
      ctx.arc(0, 0, r * frac, 0, TWO_PI);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(-r, 0); ctx.lineTo(r, 0);
    ctx.moveTo(0, -r); ctx.lineTo(0, r);
    ctx.stroke();

    // Sweep wedge
    for (let i = 0; i < 10; i++) {
      const a0 = state.radarAngle - 0.8 * ((i + 1) / 10);
      const a1 = state.radarAngle - 0.8 * (i / 10);
      ctx.fillStyle = `rgba(57, 255, 20, ${((1 - i / 10) * 0.32).toFixed(3)})`;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, r, a0, a1);
      ctx.closePath();
      ctx.fill();
    }
    ctx.strokeStyle = COLOR_GREEN;
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(Math.cos(state.radarAngle) * r, Math.sin(state.radarAngle) * r);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, TWO_PI);
    ctx.stroke();

    for (let i = 0; i < state.radarBlips.length; i++) {
      const b = state.radarBlips[i];
      ctx.fillStyle = `rgba(57, 255, 20, ${clamp(b.intensity, 0.14, 1).toFixed(2)})`;
      ctx.beginPath();
      ctx.arc(Math.cos(b.angle) * b.dist * r, Math.sin(b.angle) * b.dist * r, 2 * unit, 0, TWO_PI);
      ctx.fill();
    }
    for (let i = 0; i < state.tracks.length; i++) {
      const tr = state.tracks[i];
      const bx = clamp((tr.cx - 0.5) * 2 * (state.facingMode === 'user' ? -1 : 1), -0.78, 0.78) * r;
      const by = clamp(-0.32 - (1 - tr.cy) * 0.48, -0.78, 0.78) * r;
      const d = 2.8 * unit;
      ctx.fillStyle = tr.locked ? COLOR_AMBER : COLOR_GREEN;
      ctx.beginPath();
      ctx.moveTo(bx, by - d); ctx.lineTo(bx + d, by); ctx.lineTo(bx, by + d); ctx.lineTo(bx - d, by);
      ctx.closePath();
      ctx.fill();
    }

    ctx.fillStyle = 'rgba(57, 255, 20, 0.78)';
    ctx.font = `${Math.round(7.8 * unit)}px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.fillText('RDR 10NM', 0, r + 9.5 * unit);
    ctx.restore();
  }

  function drawCenterReticle(ctx, fixedCx, fixedCy, rx, ry, minDim, unit, lw) {
    // 1. Subtle fixed optical gun-cross at true lens center
    ctx.strokeStyle = 'rgba(57, 255, 20, 0.46)';
    ctx.lineWidth = lw * 0.85;
    const g = 6 * unit;
    ctx.beginPath();
    ctx.moveTo(fixedCx - g, fixedCy); ctx.lineTo(fixedCx - 2 * unit, fixedCy);
    ctx.moveTo(fixedCx + 2 * unit, fixedCy); ctx.lineTo(fixedCx + g, fixedCy);
    ctx.moveTo(fixedCx, fixedCy - g); ctx.lineTo(fixedCx, fixedCy - 2 * unit);
    ctx.moveTo(fixedCx, fixedCy + 2 * unit); ctx.lineTo(fixedCx, fixedCy + g);
    ctx.stroke();

    // 2. Main dynamic reticle + Flight Path Vector (gyro parallax smoothed!)
    const isLocked = state.anyLocked;
    const r = minDim * 0.088;
    const armOut = 12 * unit;
    const armIn = 5 * unit;

    ctx.save();
    ctx.translate(rx, ry);

    // Dark backing ring for instant daylight crispness
    ctx.strokeStyle = COLOR_BACKING;
    ctx.lineWidth = lw * 2.5;
    ctx.beginPath();
    for (let q = 0; q < 4; q++) {
      const a0 = q * (Math.PI * 0.5) + 0.24;
      const a1 = (q + 1) * (Math.PI * 0.5) - 0.24;
      ctx.moveTo(Math.cos(a0) * r, Math.sin(a0) * r);
      ctx.arc(0, 0, r, a0, a1);
    }
    ctx.stroke();

    ctx.strokeStyle = isLocked ? COLOR_AMBER : COLOR_GREEN;
    ctx.fillStyle = isLocked ? COLOR_AMBER : COLOR_GREEN;
    ctx.lineWidth = lw * (isLocked ? 1.35 : 1.15);
    ctx.stroke();

    // Cardinal stadia ticks
    ctx.beginPath();
    ctx.moveTo(-r - armOut, 0); ctx.lineTo(-r + armIn, 0);
    ctx.moveTo(r - armIn, 0); ctx.lineTo(r + armOut, 0);
    ctx.moveTo(0, -r - armOut); ctx.lineTo(0, -r + armIn);
    ctx.moveTo(0, r - armIn); ctx.lineTo(0, r + armOut);
    ctx.stroke();

    // Authentic fighter Flight Path Vector (circle + wings + vertical tail fin)
    const fpvR = 4.6 * unit;
    ctx.beginPath();
    ctx.arc(0, 0, fpvR, 0, TWO_PI);
    ctx.moveTo(-fpvR - 9 * unit, 0); ctx.lineTo(-fpvR, 0);
    ctx.moveTo(fpvR, 0); ctx.lineTo(fpvR + 9 * unit, 0);
    ctx.moveTo(0, -fpvR); ctx.lineTo(0, -fpvR - 5.5 * unit);
    ctx.stroke();

    // Dwell lock progress arc around reticle (0 → 500 ms)
    let maxRatio = 0;
    for (let i = 0; i < state.tracks.length; i++) {
      const tr = state.tracks[i];
      if (tr.lockMs > 0) {
        const frac = tr.lockMs / LOCK_DWELL_MS;
        if (frac > maxRatio) maxRatio = frac;
      }
    }
    if (maxRatio > 0.04 && maxRatio < 1) {
      ctx.strokeStyle = COLOR_AMBER;
      ctx.lineWidth = lw * 2.1;
      ctx.beginPath();
      ctx.arc(0, 0, r + 6.5 * unit, -Math.PI * 0.5, -Math.PI * 0.5 + maxRatio * TWO_PI);
      ctx.stroke();

      ctx.font = `${Math.round(8.8 * unit)}px ${FONT_STACK}`;
      ctx.textAlign = 'center';
      drawBackedText(ctx, `ACQ ${Math.round(maxRatio * 100)}%`, 0, r + 19 * unit, COLOR_AMBER);
    } else if (isLocked) {
      ctx.font = `bold ${Math.round(9.5 * unit)}px ${FONT_STACK}`;
      ctx.textAlign = 'center';
      drawBackedText(ctx, 'SHOOT · FOX 1', 0, r + 19 * unit, COLOR_AMBER, 0.72, 6, 2);
    }

    ctx.restore();
  }

  function drawTelemetry(ctx, width, height, mapper, unit, isPortrait) {
    const padL = Math.max(mapper.padL, 14 * unit) + 4 * unit;
    const padR = width - Math.max(mapper.padR, 14 * unit) - (isPortrait || mapper.isFullRes ? 4 * unit : 80 * unit);
    const topY = Math.max(mapper.padT, 10 * unit) + (isPortrait ? 52 * unit : 18 * unit);

    ctx.font = `${Math.round(9.2 * unit)}px ${FONT_STACK}`;
    ctx.textAlign = 'left';

    // Top-left master status stack
    drawBackedText(ctx, `G  ${state.gForce.toFixed(1)}`, padL, topY, state.gForce > 1.8 ? COLOR_AMBER : COLOR_GREEN, 0.45, 3, 1);
    drawBackedText(ctx, state.gyroActive ? 'GYRO ON' : 'GYRO SIM', padL, topY + 13 * unit, state.gyroActive ? 'rgba(57,255,20,0.85)' : 'rgba(57,255,20,0.55)', 0.45, 3, 1);

    let sensorTxt = 'SNSR IDLE';
    let sensorCol = 'rgba(57,255,20,0.6)';
    if (state.modelStatus === 'LOADING') {
      sensorTxt = 'SNSR INIT';
      sensorCol = COLOR_GREEN;
    } else if (state.modelStatus === 'READY') {
      if (state.anyLocked) { sensorTxt = 'TGT LOCK'; sensorCol = COLOR_AMBER; }
      else if (state.tracks.length > 0) { sensorTxt = 'TRK ACTV'; sensorCol = COLOR_GREEN; }
      else { sensorTxt = 'SNSR RDY'; sensorCol = COLOR_GREEN; }
    } else if (state.modelStatus === 'ERROR') {
      sensorTxt = 'SNSR ERR';
      sensorCol = COLOR_AMBER;
    }
    drawBackedText(ctx, sensorTxt, padL, topY + 26 * unit, sensorCol, 0.45, 3, 1);

    // Bottom status strip (clear of shutter bar in portrait & side bar in landscape)
    const bottomY = isPortrait
      ? height - Math.max(mapper.padB, 14 * unit) - (mapper.isFullRes ? 24 * unit : 96 * unit)
      : height - Math.max(mapper.padB, 12 * unit) - 18 * unit;

    ctx.textAlign = 'left';
    drawBackedText(ctx, 'A/A · ARM', padL, bottomY - 12 * unit, state.anyLocked ? COLOR_AMBER : 'rgba(57,255,20,0.85)', 0.5, 4, 1);
    drawBackedText(
      ctx,
      state.tracks.length > 0 ? `BND: ${state.tracks.length}` : 'SCANNING',
      padL,
      bottomY,
      state.anyLocked ? COLOR_AMBER : COLOR_GREEN,
      0.5,
      4,
      1
    );

    // Bottom-right FPS counter
    ctx.textAlign = 'right';
    const fpsCol = state.fps >= 40 ? COLOR_GREEN : COLOR_AMBER;
    drawBackedText(ctx, `${state.fps} FPS`, padR, bottomY, fpsCol, 0.55, 4, 1);
    drawBackedText(ctx, `D${state.detectIntervalMs > 0 ? Math.round(1000 / state.detectIntervalMs) : 0}Hz`, padR, bottomY - 12 * unit, 'rgba(57,255,20,0.7)', 0.45, 4, 1);
  }

  function drawBanditTracks(ctx, rx, ry, minDim, mapper, unit, lw, now) {
    if (state.tracks.length === 0) return;

    // Nearest unlocked target gets a sleek dashed cue line from the reticle
    let nearestTrack = null;
    let nearestDist = Infinity;

    for (let i = 0; i < state.tracks.length; i++) {
      const tr = state.tracks[i];
      const sx = mapper.toX(tr.cx);
      const sy = mapper.toY(tr.cy);
      const d = Math.hypot(sx - rx, sy - ry);
      if (d < nearestDist) {
        nearestDist = d;
        nearestTrack = { tr, sx, sy, d };
      }
    }

    if (nearestTrack && nearestTrack.d > minDim * 0.14) {
      const ang = Math.atan2(nearestTrack.sy - ry, nearestTrack.sx - rx);
      const rStart = minDim * 0.088 + 13 * unit;
      const rEnd = nearestTrack.d - 28 * unit;
      if (rEnd > rStart + 6 * unit) {
        ctx.save();
        ctx.setLineDash([4 * unit, 4 * unit]);
        ctx.strokeStyle = nearestTrack.tr.locked ? 'rgba(255, 176, 0, 0.72)' : 'rgba(57, 255, 20, 0.48)';
        ctx.lineWidth = lw * 0.9;
        ctx.beginPath();
        ctx.moveTo(rx + Math.cos(ang) * rStart, ry + Math.sin(ang) * rStart);
        ctx.lineTo(rx + Math.cos(ang) * rEnd, ry + Math.sin(ang) * rEnd);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }
    }

    for (let i = 0; i < state.tracks.length; i++) {
      const tr = state.tracks[i];
      const x = mapper.toX(tr.cx);
      const y = mapper.toY(tr.cy);
      const bw = mapper.scaleW(tr.bw);
      const bh = mapper.scaleH(tr.bh);
      const radius = clamp(Math.min(bw, bh) * 0.54, 22 * unit, 88 * unit);
      const isLocked = tr.locked;
      const col = isLocked ? COLOR_AMBER : COLOR_GREEN;

      ctx.save();
      ctx.translate(x, y);

      // Subtle silhouette framing L-brackets (makes friends look framed like targeting optics!)
      const hx = clamp(bw * 0.46, radius * 0.85, 120 * unit);
      const hy = clamp(bh * 0.46, radius * 0.85, 170 * unit);
      const br = 9 * unit;
      ctx.strokeStyle = isLocked ? 'rgba(255, 176, 0, 0.68)' : 'rgba(57, 255, 20, 0.36)';
      ctx.lineWidth = lw * 0.9;
      ctx.beginPath();
      ctx.moveTo(-hx, -hy + br); ctx.lineTo(-hx, -hy); ctx.lineTo(-hx + br, -hy);
      ctx.moveTo(hx - br, -hy); ctx.lineTo(hx, -hy); ctx.lineTo(hx, -hy + br);
      ctx.moveTo(-hx, hy - br); ctx.lineTo(-hx, hy); ctx.lineTo(-hx + br, hy);
      ctx.moveTo(hx - br, hy); ctx.lineTo(hx, hy); ctx.lineTo(hx, hy - br);
      ctx.stroke();

      // Dark backing diamond + crisp main rotated diamond (45° square)
      ctx.strokeStyle = COLOR_BACKING;
      ctx.lineWidth = lw * (isLocked ? 3.2 : 2.5);
      ctx.beginPath();
      ctx.moveTo(0, -radius); ctx.lineTo(radius, 0); ctx.lineTo(0, radius); ctx.lineTo(-radius, 0);
      ctx.closePath();
      ctx.stroke();

      ctx.strokeStyle = col;
      ctx.lineWidth = lw * (isLocked ? 1.65 : 1.3);
      ctx.stroke();

      if (isLocked) {
        // Double inner amber lock diamond + 4 heavy lock apex chevrons
        const ir = radius * 0.75;
        ctx.lineWidth = lw * 0.95;
        ctx.beginPath();
        ctx.moveTo(0, -ir); ctx.lineTo(ir, 0); ctx.lineTo(0, ir); ctx.lineTo(-ir, 0);
        ctx.closePath();
        ctx.stroke();

        const pulse = 1 + Math.sin(now * 0.016) * 0.14;
        const ap = (radius + 6 * unit) * pulse;
        const t = 5.5 * unit;
        ctx.lineWidth = lw * 1.45;
        ctx.beginPath();
        ctx.moveTo(-t, -ap + t); ctx.lineTo(0, -ap); ctx.lineTo(t, -ap + t);
        ctx.moveTo(-t, ap - t); ctx.lineTo(0, ap); ctx.lineTo(t, ap - t);
        ctx.moveTo(-ap + t, -t); ctx.lineTo(-ap, 0); ctx.lineTo(-ap + t, t);
        ctx.moveTo(ap - t, -t); ctx.lineTo(ap, 0); ctx.lineTo(ap - t, t);
        ctx.stroke();
      } else if (tr.lockMs > 18) {
        // Tightening amber acquisition diamond during 500 ms dwell
        const frac = tr.lockMs / LOCK_DWELL_MS;
        const ar = radius * (1.42 - 0.42 * frac);
        ctx.strokeStyle = COLOR_AMBER;
        ctx.lineWidth = lw * 1.15;
        ctx.beginPath();
        ctx.moveTo(0, -ar); ctx.lineTo(ar, 0); ctx.lineTo(0, ar); ctx.lineTo(-ar, 0);
        ctx.closePath();
        ctx.stroke();
      }

      // Center diamond pip
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(0, 0, 2.2 * unit, 0, TWO_PI);
      ctx.fill();

      // Leader line & callout tag (BND-01 / confidence % / relative bearing)
      const relBrg = Math.round((tr.cx - 0.5) * 52 * (state.facingMode === 'user' ? -1 : 1));
      const brgStr = `${relBrg >= 0 ? '+' : '-'}${String(Math.abs(relBrg)).padStart(2, '0')}°`;
      const idStr = `BND-${String(tr.id).padStart(2, '0')}`;
      const confStr = `${Math.round(tr.score * 100)}% ${brgStr}`;
      const lx1 = radius * 0.56;
      const ly1 = -radius * 0.56;
      const lx2 = radius * 0.85 + 8 * unit;
      const ly2 = -radius * 0.85 - 6 * unit;

      ctx.strokeStyle = isLocked ? COLOR_AMBER : 'rgba(57, 255, 20, 0.78)';
      ctx.lineWidth = lw * 0.85;
      ctx.beginPath();
      ctx.moveTo(lx1, ly1);
      ctx.lineTo(lx2, ly2);
      ctx.lineTo(lx2 + 12 * unit, ly2);
      ctx.stroke();

      ctx.font = `${Math.round(8.2 * unit)}px ${FONT_STACK}`;
      ctx.textAlign = 'left';
      drawBackedText(ctx, idStr, lx2 + 14 * unit, ly2 - 4 * unit, col, 0.58, 3, 1);
      drawBackedText(ctx, confStr, lx2 + 14 * unit, ly2 + 6 * unit, col, 0.52, 3, 1);

      // Centered BANDIT header above diamond
      ctx.font = `bold ${Math.round(11 * unit)}px ${FONT_STACK}`;
      ctx.textAlign = 'center';
      drawBackedText(ctx, 'BANDIT', 0, -radius - (isLocked ? 18 : 12) * unit, col, 0.7, 5, 2);

      // Rapid flashing "Fox 1" directly underneath when locked
      if (isLocked) {
        const flashOn = mapper.isFullRes || Math.floor(now / 140) % 2 === 0;
        ctx.font = `bold ${Math.round(15.5 * unit)}px ${FONT_STACK}`;
        drawBackedText(
          ctx,
          'Fox 1',
          0,
          radius + 22 * unit,
          flashOn ? COLOR_AMBER : 'rgba(255, 176, 0, 0.48)',
          0.78,
          6,
          2
        );
      }

      ctx.restore();
    }
  }

  // ---- Canvas Sizing & Safe-Area Caching ----
  function resizeCanvas() {
    state.viewW = window.innerWidth;
    state.viewH = window.innerHeight;
    state.dpr = Math.min(window.devicePixelRatio || 1, MAX_LIVE_DPR);
    state.screenAngle = getScreenAngle();

    // Cache safe-area insets ONCE on resize (zero style recalc during 60 fps loop)
    const cs = getComputedStyle(safeProbe);
    state.safeTop = parseFloat(cs.paddingTop) || 10;
    state.safeRight = parseFloat(cs.paddingRight) || 12;
    state.safeBottom = parseFloat(cs.paddingBottom) || 12;
    state.safeLeft = parseFloat(cs.paddingLeft) || 12;

    hudCanvas.width = Math.round(state.viewW * state.dpr);
    hudCanvas.height = Math.round(state.viewH * state.dpr);
    hudCanvas.style.width = `${state.viewW}px`;
    hudCanvas.style.height = `${state.viewH}px`;
    hudCtx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);

    // Rebuild radar sprites on next frame
    radarSpriteRadius = 0;
  }

  // ---- Full-Resolution Composite Capture ----
  function captureFrame() {
    if (!video.videoWidth || !video.videoHeight || video.readyState < 2) {
      showToast('NO VIDEO FRAME', true);
      return;
    }

    shutterFlash.classList.remove('firing');
    void shutterFlash.offsetWidth;
    shutterFlash.classList.add('firing');
    if (navigator.vibrate) navigator.vibrate(20);

    const vw = video.videoWidth;
    const vh = video.videoHeight;

    const outCanvas = document.createElement('canvas');
    outCanvas.width = vw;
    outCanvas.height = vh;
    const outCtx = outCanvas.getContext('2d');

    outCtx.save();
    if (state.facingMode === 'user') {
      outCtx.translate(vw, 0);
      outCtx.scale(-1, 1);
    }
    outCtx.drawImage(video, 0, 0, vw, vh);
    outCtx.restore();

    const hudLayer = document.createElement('canvas');
    hudLayer.width = vw;
    hudLayer.height = vh;
    const hudLayerCtx = hudLayer.getContext('2d');
    renderHud(hudLayerCtx, vw, vh, makeFullResMapper(vw, vh), performance.now());
    outCtx.drawImage(hudLayer, 0, 0);

    outCanvas.toBlob((blob) => {
      if (!blob) {
        showToast('CAPTURE FAILED', true);
        return;
      }

      if (state.captureUrl) URL.revokeObjectURL(state.captureUrl);

      const ts = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;

      state.captureBlob = blob;
      state.captureUrl = URL.createObjectURL(blob);
      state.captureFilename = `viper-hud-${stamp}.png`;

      captureImg.src = state.captureUrl;
      captureMeta.textContent = `${vw} × ${vh} PNG`;

      let canShare = false;
      try {
        const testFile = new File([blob], state.captureFilename, { type: 'image/png' });
        canShare = typeof navigator.share === 'function' && (
          typeof navigator.canShare !== 'function' || navigator.canShare({ files: [testFile] })
        );
      } catch (_) {}
      shareBtn.hidden = !canShare;
      captureOverlay.hidden = false;
    }, 'image/png');
  }

  function saveCapture() {
    if (!state.captureUrl) return;
    const link = document.createElement('a');
    link.href = state.captureUrl;
    link.download = state.captureFilename || 'viper-hud.png';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast('PNG SAVED');
  }

  async function shareCapture() {
    if (!state.captureBlob || typeof navigator.share !== 'function') return;
    try {
      const file = new File([state.captureBlob], state.captureFilename, { type: 'image/png' });
      await navigator.share({ title: 'VIPER HUD CAM', text: 'HUD Capture', files: [file] });
    } catch (err) {
      if (err && err.name !== 'AbortError') showToast('SHARE CANCELLED', true);
    }
  }

  function dismissCapture() {
    captureOverlay.hidden = true;
    captureImg.removeAttribute('src');
    if (state.captureUrl) {
      URL.revokeObjectURL(state.captureUrl);
      state.captureUrl = null;
    }
    state.captureBlob = null;
  }

  // ---- Main 60 FPS Render Loop ----
  function tick(now) {
    const dtMs = now - state.lastFrameTs;
    state.lastFrameTs = now;

    if (state.armed) {
      stepSimulation(dtMs, now);
      renderHud(hudCtx, state.viewW, state.viewH, makeViewportMapper(state.viewW, state.viewH), now);
      runDetectionStep(now);
    }

    requestAnimationFrame(tick);
  }

  // ---- ARM CAM Activation ----
  async function armCameraApp() {
    armBtn.disabled = true;
    armStatus.classList.remove('error');
    armStatus.textContent = 'INITIALIZING OPTICS & GYRO...';

    unlockAudio();
    await requestMotionPermissions();

    try {
      await startCamera('environment');
    } catch (err) {
      armBtn.disabled = false;
      armStatus.classList.add('error');
      armStatus.textContent = err && err.name === 'NotAllowedError'
        ? 'CAMERA PERMISSION DENIED — ALLOW ACCESS & RETRY'
        : 'CAMERA UNAVAILABLE — CHECK HTTPS / PERMISSIONS';
      return;
    }

    state.armed = true;
    state.lastFrameTs = performance.now();
    state.fpsLastSampleTs = state.lastFrameTs;
    resizeCanvas();

    armOverlay.classList.add('disarmed');
    controlsBar.hidden = false;
    setTimeout(() => { armOverlay.hidden = true; }, 280);

    initPersonDetector();
    showToast(state.gyroPermission === 'denied' ? 'GYRO DENIED — SIM MODE' : 'HUD ARMED', state.gyroPermission === 'denied', 2200);
  }

  // ---- Events ----
  armBtn.addEventListener('click', armCameraApp);
  flipBtn.addEventListener('click', flipCamera);
  calBtn.addEventListener('click', calibrateHorizon);
  shutterBtn.addEventListener('click', captureFrame);

  saveBtn.addEventListener('click', saveCapture);
  shareBtn.addEventListener('click', shareCapture);
  dismissCaptureBtn.addEventListener('click', dismissCapture);

  window.addEventListener('resize', resizeCanvas);
  window.addEventListener('orientationchange', () => setTimeout(resizeCanvas, 80));
  if (screen.orientation && typeof screen.orientation.addEventListener === 'function') {
    screen.orientation.addEventListener('change', resizeCanvas);
  }

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  resizeCanvas();
  requestAnimationFrame(tick);
})();
