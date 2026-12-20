(() => {
  'use strict';

  // ---- Palette & Constants ----
  const COLOR_GREEN = '#39ff14';
  const COLOR_GREEN_DIM = 'rgba(57, 255, 20, 0.48)';
  const COLOR_GREEN_SOFT = 'rgba(57, 255, 20, 0.18)';
  const COLOR_AMBER = '#ffb000';
  const COLOR_AMBER_DIM = 'rgba(255, 176, 0, 0.55)';
  const COLOR_SHADOW = 'rgba(0, 0, 0, 0.72)';

  const DETECT_INTERVAL_MS = 125; // ~8 fps throttled inference
  const DETECT_MAX_DIM = 320;
  const DETECT_MIN_SCORE = 0.45;
  const LOCK_DWELL_MS = 500; // 500 ms inside center reticle -> amber Fox 1 lock
  const TRACK_MAX_AGE_MS = 420;
  const TRACK_MATCH_DIST = 0.18;
  const RADAR_SWEEP_RPS = 0.45; // rotations per second

  // ---- DOM References ----
  const video = document.getElementById('cameraVideo');
  const hudCanvas = document.getElementById('hudCanvas');
  const hudCtx = hudCanvas.getContext('2d', { alpha: true });
  const detectCanvas = document.getElementById('detectCanvas');
  const detectCtx = detectCanvas.getContext('2d', { willReadFrequently: false });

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

  // ---- Application State ----
  const state = {
    armed: false,
    facingMode: 'environment', // 'environment' (rear) | 'user' (front)
    stream: null,
    switchingCam: false,

    // Canvas CSS dimensions & DPR
    viewW: window.innerWidth,
    viewH: window.innerHeight,
    dpr: Math.min(window.devicePixelRatio || 1, 3),

    // Web Audio
    audioCtx: null,

    // Orientation (raw + calibrated + low-pass smoothed)
    gyroActive: false,
    gyroPermission: 'pending', // 'pending' | 'granted' | 'denied' | 'unsupported'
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
    prevRoll: 0,
    parallaxX: 0,
    parallaxY: 0,
    lastGyroTs: 0,
    screenAngle: getScreenAngle(),

    // Vision detector
    modelStatus: 'IDLE', // 'IDLE' | 'LOADING' | 'READY' | 'ERROR'
    model: null,
    isDetecting: false,
    lastDetectTs: 0,
    nextTrackId: 1,
    tracks: [], // { id, cx, cy, bw, bh, score, targetCx, targetCy, targetBw, targetBh, lockMs, locked, lastSeen, graceMs }
    anyLocked: false,

    // Radar ambient blips (decorative simulated contacts)
    radarAngle: 0,
    radarBlips: [
      { angle: 0.48, dist: 0.62, intensity: 0.1, driftA: 0.012, driftD: -0.004 },
      { angle: 1.92, dist: 0.44, intensity: 0.1, driftA: -0.009, driftD: 0.005 },
      { angle: 3.35, dist: 0.78, intensity: 0.1, driftA: 0.008, driftD: -0.003 },
      { angle: 4.95, dist: 0.52, intensity: 0.1, driftA: -0.015, driftD: 0.004 },
      { angle: 5.72, dist: 0.84, intensity: 0.1, driftA: 0.006, driftD: -0.002 }
    ],

    // Capture preview blob/file
    captureBlob: null,
    captureUrl: null,
    captureFilename: '',

    // Loop timing
    lastFrameTs: performance.now()
  };

  let toastTimer = null;

  // ---- Utilities ----
  const DEG = Math.PI / 180;
  const RAD = 180 / Math.PI;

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
    const rounded = Math.round(wrap360(deg)) % 360;
    return String(rounded).padStart(3, '0');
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

  // ---- Web Audio Lock-On Chirp ----
  function unlockAudio() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!state.audioCtx) {
        state.audioCtx = new AudioCtx();
      }
      if (state.audioCtx.state === 'suspended') {
        state.audioCtx.resume().catch(() => {});
      }
      // Play silent 1-sample buffer to guarantee mobile unlock
      const buffer = state.audioCtx.createBuffer(1, 1, 22050);
      const src = state.audioCtx.createBufferSource();
      src.buffer = buffer;
      src.connect(state.audioCtx.destination);
      src.start(0);
    } catch (_) {
      // Ignore audio errors gracefully
    }
  }

  function playLockChirp() {
    const ctx = state.audioCtx;
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();

      // Crisp dual-step fighter lock-on chirp (~160 ms)
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(1480, now);
      osc.frequency.setValueAtTime(2220, now + 0.068);

      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(1900, now);
      filter.Q.setValueAtTime(1.6, now);

      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.22, now + 0.012);
      gain.gain.setValueAtTime(0.20, now + 0.062);
      gain.gain.linearRampToValueAtTime(0.03, now + 0.067);
      gain.gain.linearRampToValueAtTime(0.24, now + 0.075);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.185);

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);

      osc.start(now);
      osc.stop(now + 0.2);

      if (navigator.vibrate) {
        navigator.vibrate(25);
      }
    } catch (_) {
      // Non-fatal
    }
  }

  // ---- DeviceOrientation 3D Camera Math ----
  // Maps W3C DeviceOrientation (alpha, beta, gamma) using Z-X'-Y'' rotation matrix
  // to camera optical axis heading, pitch (+ climb / - dive), and horizon roll.
  function computeCameraAttitude(alphaDeg, betaDeg, gammaDeg, screenAngleDeg, compassFallbackDeg) {
    const a = alphaDeg * DEG;
    const b = betaDeg * DEG;
    const g = gammaDeg * DEG;

    const cA = Math.cos(a), sA = Math.sin(a);
    const cB = Math.cos(b), sB = Math.sin(b);
    const cG = Math.cos(g), sG = Math.sin(g);

    // Device +X (portrait right) in world (East, North, Up)
    const rx = cA * cG - sA * sB * sG;
    const ry = sA * cG + cA * sB * sG;
    const rz = -cB * sG;

    // Device +Y (portrait top) in world (East, North, Up)
    const ux = -sA * cB;
    const uy = cA * cB;
    const uz = sB;

    // Device +Z (out of screen toward user) in world
    const fx = cA * sG + sA * sB * cG;
    const fy = sA * sG - cA * sB * cG;
    const fz = cB * cG;

    // Rear camera optical axis points along -Z_device; front along +Z_device
    const isFront = state.facingMode === 'user';
    const lx = isFront ? fx : -fx;
    const ly = isFront ? fy : -fy;
    const lz = isFront ? fz : -fz;

    // Rotate device screen axes by current display orientation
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

    // Pitch: pulling phone nose up -> positive degrees, pushing down -> negative degrees
    const pitch = Math.asin(clamp(lz, -1, 1)) * RAD;

    // Horizon bank/roll directly as canvas rotation angle (counter-rotates world horizon)
    // Project world Up (0,0,1) onto screenRight/screenUp plane.
    const rollMag = Math.hypot(screenRz, screenUz);
    const roll = rollMag > 0.12 ? Math.atan2(screenRz, screenUz) * RAD : 0;

    // Compass heading: clockwise degrees from North (0=N, 90=E, 180=S, 270=W)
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
    if (event.alpha === null && event.beta === null && event.gamma === null) {
      return;
    }
    if (!isAbsolute && state.hasAbsoluteHeading) {
      // Prefer absolute stream when available on Android Chrome
      return;
    }
    if (isAbsolute) {
      state.hasAbsoluteHeading = true;
    }

    const alpha = event.alpha ?? 0;
    const beta = event.beta ?? 90;
    const gamma = event.gamma ?? 0;
    const webkitHeading = typeof event.webkitCompassHeading === 'number'
      ? event.webkitCompassHeading
      : undefined;

    const attitude = computeCameraAttitude(
      alpha,
      beta,
      gamma,
      state.screenAngle,
      webkitHeading
    );

    if (!state.gyroActive) {
      state.rawHeading = attitude.heading;
      state.rawPitch = attitude.pitch;
      state.rawRoll = attitude.roll;
      state.heading = attitude.heading;
      state.pitch = attitude.pitch;
      state.roll = attitude.roll;
      state.prevHeading = attitude.heading;
      state.prevPitch = attitude.pitch;
      state.prevRoll = attitude.roll;
    } else {
      state.rawHeading = attitude.heading;
      state.rawPitch = attitude.pitch;
      state.rawRoll = attitude.roll;
    }

    state.gyroActive = true;
    state.lastGyroTs = performance.now();
  }

  async function requestOrientationPermission() {
    if (typeof window.DeviceOrientationEvent === 'undefined') {
      state.gyroPermission = 'unsupported';
      return false;
    }

    try {
      if (typeof window.DeviceOrientationEvent.requestPermission === 'function') {
        const result = await window.DeviceOrientationEvent.requestPermission();
        state.gyroPermission = result === 'granted' ? 'granted' : 'denied';
        if (result !== 'granted') return false;
      } else {
        state.gyroPermission = 'granted';
      }

      window.addEventListener('deviceorientationabsolute', (e) => handleOrientation(e, true), true);
      window.addEventListener('deviceorientation', (e) => handleOrientation(e, false), true);
      return true;
    } catch (_) {
      state.gyroPermission = 'denied';
      return false;
    }
  }

  function calibrateHorizon() {
    if (!state.gyroActive) {
      showToast('NO GYRO SIGNAL', true);
      return;
    }
    // If already near zero offset and user taps CAL, zero to current hold angle;
    // pressing again while holding level resets cleanly back to 0°!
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
        height: { ideal: 1080 }
      }
    };

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    state.stream = stream;
    state.facingMode = facingMode;

    // Reset tracks on camera flip so stale boxes don't linger
    state.tracks = [];
    state.anyLocked = false;
    shutterBtn.classList.remove('locked');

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

  // ---- Person Detection (Throttled ~8 fps on hidden downscaled canvas) ----
  async function initPersonDetector() {
    if (state.model || state.modelStatus === 'LOADING') return;
    state.modelStatus = 'LOADING';

    // Wait briefly if deferred CDN scripts are still finishing load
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
    } catch (err) {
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

    if (now - state.lastDetectTs < DETECT_INTERVAL_MS) return;
    state.lastDetectTs = now;
    state.isDetecting = true;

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

      // Draw raw (unmirrored) video frame into downscaled hidden canvas
      detectCtx.drawImage(video, 0, 0, dw, dh);

      const preds = await state.model.detect(detectCanvas, 10, DETECT_MIN_SCORE);
      const people = preds
        .filter((p) => p.class === 'person' && p.score >= DETECT_MIN_SCORE)
        .map((p) => {
          const [x, y, w, h] = p.bbox;
          return {
            cx: (x + w * 0.5) / dw,
            cy: (y + h * 0.5) / dh,
            bw: w / dw,
            bh: h / dh,
            score: p.score
          };
        });

      updateTracks(people, performance.now());
    } catch (_) {
      // Ignore single-frame inference hiccups
    } finally {
      state.isDetecting = false;
    }
  }

  function updateTracks(detections, now) {
    const usedTrackIds = new Set();

    for (const det of detections) {
      let bestTrack = null;
      let bestDist = TRACK_MATCH_DIST;

      for (const tr of state.tracks) {
        if (usedTrackIds.has(tr.id)) continue;
        const d = Math.hypot(det.cx - tr.targetCx, det.cy - tr.targetCy);
        if (d < bestDist) {
          bestDist = d;
          bestTrack = tr;
        }
      }

      if (bestTrack) {
        usedTrackIds.add(bestTrack.id);
        bestTrack.targetCx = det.cx;
        bestTrack.targetCy = det.cy;
        bestTrack.targetBw = det.bw;
        bestTrack.targetBh = det.bh;
        bestTrack.score = det.score;
        bestTrack.lastSeen = now;
      } else {
        const newTrack = {
          id: state.nextTrackId++,
          cx: det.cx,
          cy: det.cy,
          bw: det.bw,
          bh: det.bh,
          targetCx: det.cx,
          targetCy: det.cy,
          targetBw: det.bw,
          targetBh: det.bh,
          score: det.score,
          lockMs: 0,
          locked: false,
          graceMs: 0,
          lastSeen: now
        };
        usedTrackIds.add(newTrack.id);
        state.tracks.push(newTrack);
      }
    }

    // Prune stale tracks
    state.tracks = state.tracks.filter((tr) => now - tr.lastSeen <= TRACK_MAX_AGE_MS);
  }

  // ---- Coordinate Mapping (object-fit: cover vs full video resolution) ----
  const safeProbe = document.createElement('div');
  safeProbe.className = 'safe-probe';
  document.body.appendChild(safeProbe);

  function getSafeInset(propName, fallback) {
    const cs = getComputedStyle(safeProbe);
    const val = parseFloat(cs[propName]);
    return Number.isFinite(val) && val > 0 ? val : fallback;
  }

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
      // Safe insets in canvas pixels for Galaxy A26 notch & gesture bar
      padT: getSafeInset('paddingTop', 10),
      padR: getSafeInset('paddingRight', 12),
      padB: getSafeInset('paddingBottom', 12),
      padL: getSafeInset('paddingLeft', 12)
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

  // ---- Per-Frame Smoothing & Lock-On State Update ----
  function stepSimulation(dtMs, now) {
    const dt = clamp(dtMs / 1000, 0.001, 0.1);

    // Low-pass filter gyro angles (wrap-safe)
    const alphaSmooth = 1 - Math.exp(-dt * 12);
    if (state.gyroActive) {
      const targetPitch = state.rawPitch - state.pitchOffset;
      const targetRoll = state.rawRoll - state.rollOffset;

      state.heading = wrap360(state.heading + shortestAngleDelta(state.heading, state.rawHeading) * alphaSmooth);
      state.pitch += (targetPitch - state.pitch) * alphaSmooth;
      state.roll += (targetRoll - state.roll) * alphaSmooth;

      // Subtle reticle parallax driven by smoothed angular motion
      const dH = shortestAngleDelta(state.prevHeading, state.heading);
      const dP = state.pitch - state.prevPitch;
      state.prevHeading = state.heading;
      state.prevPitch = state.pitch;
      state.prevRoll = state.roll;

      const maxParallax = 24;
      const targetPx = clamp(-dH * 5.2, -maxParallax, maxParallax);
      const targetPy = clamp(dP * 5.2, -maxParallax, maxParallax);
      const pSmooth = 1 - Math.exp(-dt * 8.5);
      state.parallaxX += (targetPx - state.parallaxX) * pSmooth;
      state.parallaxY += (targetPy - state.parallaxY) * pSmooth;
    } else {
      // Gentle alive idle drift on desktop/devices without gyro
      const t = now * 0.0005;
      state.heading = wrap360(Math.sin(t * 0.35) * 3.2);
      state.pitch = Math.sin(t * 0.6) * 0.8;
      state.roll = Math.cos(t * 0.45) * 0.6;
      state.parallaxX *= 0.9;
      state.parallaxY *= 0.9;
    }

    // Rotate radar sweep & animate ambient blips
    const prevRadar = state.radarAngle;
    state.radarAngle = (state.radarAngle + RADAR_SWEEP_RPS * Math.PI * 2 * dt) % (Math.PI * 2);
    for (const blip of state.radarBlips) {
      blip.angle = (blip.angle + blip.driftA * dt + Math.PI * 2) % (Math.PI * 2);
      blip.dist = clamp(blip.dist + blip.driftD * dt, 0.2, 0.88);

      // Check if sweep beam crossed this blip this frame
      const crossed =
        (prevRadar <= state.radarAngle && blip.angle >= prevRadar && blip.angle <= state.radarAngle) ||
        (prevRadar > state.radarAngle && (blip.angle >= prevRadar || blip.angle <= state.radarAngle));
      if (crossed) {
        blip.intensity = 1.0;
      } else {
        blip.intensity = Math.max(0.08, blip.intensity - dt * 0.42);
      }
    }

    // Smooth tracked person boxes & evaluate 500ms center-reticle lock-on
    const mapper = makeViewportMapper(state.viewW, state.viewH);
    const minDim = Math.min(state.viewW, state.viewH);
    const reticleX = state.viewW * 0.5 + state.parallaxX;
    const reticleY = state.viewH * 0.5 + state.parallaxY;
    const lockRadius = minDim * 0.165;

    const trackLerp = 1 - Math.exp(-dt * 14);
    let anyLockedNow = false;

    for (const tr of state.tracks) {
      tr.cx += (tr.targetCx - tr.cx) * trackLerp;
      tr.cy += (tr.targetCy - tr.cy) * trackLerp;
      tr.bw += (tr.targetBw - tr.bw) * trackLerp;
      tr.bh += (tr.targetBh - tr.bh) * trackLerp;

      const sx = mapper.toX(tr.cx);
      const sy = mapper.toY(tr.cy);
      const dist = Math.hypot(sx - reticleX, sy - reticleY);
      const inside = dist <= lockRadius;

      if (inside) {
        tr.graceMs = 180;
        tr.lockMs = Math.min(LOCK_DWELL_MS, tr.lockMs + dtMs);
        if (tr.lockMs >= LOCK_DWELL_MS && !tr.locked) {
          tr.locked = true;
          playLockChirp();
        }
      } else {
        if (tr.graceMs > 0) {
          tr.graceMs = Math.max(0, tr.graceMs - dtMs);
        } else {
          tr.lockMs = Math.max(0, tr.lockMs - dtMs * 1.6);
          if (tr.lockMs < LOCK_DWELL_MS * 0.45) {
            tr.locked = false;
          }
        }
      }

      if (tr.locked) anyLockedNow = true;
    }

    state.anyLocked = anyLockedNow;
    shutterBtn.classList.toggle('locked', anyLockedNow);
  }

  // ---- Shared Vector HUD Renderer (Live Screen AND Full-Res PNG Capture!) ----
  function renderHud(ctx, width, height, mapper, now) {
    ctx.save();
    ctx.clearRect(0, 0, width, height);

    const minDim = Math.min(width, height);
    const isPortrait = height > width;
    // Uniform vector scale unit so strokes & type match crisply at both CSS and 1080p/4K capture
    const unit = minDim / 360;
    const lw = Math.max(1.15, 1.35 * unit);
    const fontFamily = "'Share Tech Mono', 'SF Mono', 'Roboto Mono', monospace";

    ctx.lineCap = 'square';
    ctx.lineJoin = 'miter';
    ctx.textBaseline = 'middle';

    // Subtle phosphor shadow for crisp legibility over bright skies & daylight scenes
    const setGreenStyle = (alpha = 1) => {
      ctx.strokeStyle = alpha === 1 ? COLOR_GREEN : `rgba(57, 255, 20, ${alpha})`;
      ctx.fillStyle = alpha === 1 ? COLOR_GREEN : `rgba(57, 255, 20, ${alpha})`;
      ctx.shadowColor = COLOR_SHADOW;
      ctx.shadowBlur = 3.5 * unit;
    };

    const setAmberStyle = (alpha = 1) => {
      ctx.strokeStyle = alpha === 1 ? COLOR_AMBER : `rgba(255, 176, 0, ${alpha})`;
      ctx.fillStyle = alpha === 1 ? COLOR_AMBER : `rgba(255, 176, 0, ${alpha})`;
      ctx.shadowColor = COLOR_SHADOW;
      ctx.shadowBlur = 4.5 * unit;
    };

    // Scale parallax proportionally for full-res captures
    const pxOffset = state.parallaxX * unit;
    const pyOffset = state.parallaxY * unit;
    const cx = width * 0.5;
    const cy = height * 0.5;

    // 1. Subtle outer viewfinder frame ticks
    drawFrameTicks(ctx, width, height, mapper, unit, lw, setGreenStyle);

    // 2. Top compass tape
    drawCompassTape(ctx, width, mapper, unit, lw, fontFamily, setGreenStyle);

    // 3. Decorative top-right proximity radar sweep
    drawProximityRadar(ctx, width, mapper, unit, lw, fontFamily, isPortrait, setGreenStyle, setAmberStyle);

    // 4. Center pitch ladder (rotates with roll, shifts vertically with pitch)
    drawPitchLadder(ctx, cx, cy, minDim, unit, lw, fontFamily, setGreenStyle);

    // 5. Center reticle with subtle gyro-smoothed parallax
    drawCenterReticle(ctx, cx + pxOffset, cy + pyOffset, minDim, unit, lw, fontFamily, setGreenStyle, setAmberStyle);

    // 6. Peripheral minimal telemetry (PITCH / ROLL / SENSOR status)
    drawTelemetry(ctx, width, height, mapper, unit, fontFamily, isPortrait, setGreenStyle, setAmberStyle);

    // 7. Tracked BANDIT person diamonds & Fox 1 lock-on callouts
    drawBanditTracks(ctx, mapper, unit, lw, fontFamily, now, setGreenStyle, setAmberStyle);

    ctx.restore();
  }

  function drawFrameTicks(ctx, w, h, mapper, unit, lw, setGreenStyle) {
    setGreenStyle(0.45);
    ctx.lineWidth = lw;
    const padX = Math.max(mapper.padL, 12 * unit);
    const padR = Math.max(mapper.padR, 12 * unit);
    const padT = Math.max(mapper.padT, 10 * unit);
    const padB = Math.max(mapper.padB, 10 * unit);
    const tick = 14 * unit;

    ctx.beginPath();
    // Top-left
    ctx.moveTo(padX, padT + tick);
    ctx.lineTo(padX, padT);
    ctx.lineTo(padX + tick, padT);
    // Top-right
    ctx.moveTo(w - padR - tick, padT);
    ctx.lineTo(w - padR, padT);
    ctx.lineTo(w - padR, padT + tick);
    // Bottom-left
    ctx.moveTo(padX, h - padB - tick);
    ctx.lineTo(padX, h - padB);
    ctx.lineTo(padX + tick, h - padB);
    // Bottom-right
    ctx.moveTo(w - padR - tick, h - padB);
    ctx.lineTo(w - padR, h - padB);
    ctx.lineTo(w - padR, h - padB - tick);
    ctx.stroke();
  }

  function drawCompassTape(ctx, width, mapper, unit, lw, fontFamily, setGreenStyle) {
    const cx = width * 0.5;
    const topY = Math.max(mapper.padT, 12 * unit) + 18 * unit;
    const tapeW = Math.min(width * 0.58, 260 * unit);
    const halfW = tapeW * 0.5;
    const pxPerDeg = tapeW / 90; // 90° visible arc across tape

    ctx.save();
    // Clip scrolling ticks cleanly inside tape span
    ctx.beginPath();
    ctx.rect(cx - halfW, topY - 18 * unit, tapeW, 38 * unit);
    ctx.clip();

    setGreenStyle(0.9);
    ctx.lineWidth = lw;
    ctx.font = `${Math.round(10 * unit)}px ${fontFamily}`;
    ctx.textAlign = 'center';

    const startDeg = Math.floor((state.heading - 48) / 5) * 5;
    const endDeg = Math.ceil((state.heading + 48) / 5) * 5;

    ctx.beginPath();
    for (let deg = startDeg; deg <= endDeg; deg += 5) {
      const x = cx + (deg - state.heading) * pxPerDeg;
      const distRatio = Math.abs(x - cx) / halfW;
      if (distRatio > 1.02) continue;

      const isMajor = deg % 10 === 0;
      const tickH = isMajor ? 8 * unit : 4.5 * unit;
      ctx.moveTo(x, topY + 2 * unit);
      ctx.lineTo(x, topY + 2 * unit - tickH);
    }
    ctx.stroke();

    // Degree / cardinal labels
    for (let deg = startDeg; deg <= endDeg; deg += 10) {
      const x = cx + (deg - state.heading) * pxPerDeg;
      const distRatio = Math.abs(x - cx) / halfW;
      if (distRatio > 0.92) continue;
      // Skip label directly behind center heading box
      if (Math.abs(x - cx) < 22 * unit) continue;

      const fade = clamp(1 - (distRatio - 0.55) / 0.4, 0.25, 1);
      setGreenStyle(0.92 * fade);
      ctx.fillText(cardinalLabel(deg), x, topY - 12 * unit);
    }

    ctx.restore();

    // Horizontal baseline under tape
    setGreenStyle(0.55);
    ctx.lineWidth = lw * 0.85;
    ctx.beginPath();
    ctx.moveTo(cx - halfW, topY + 2.5 * unit);
    ctx.lineTo(cx + halfW, topY + 2.5 * unit);
    ctx.stroke();

    // Center heading caret & crisp digital heading box
    const boxW = 36 * unit;
    const boxH = 16 * unit;
    const boxY = topY - 18 * unit;

    ctx.save();
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(0, 0, 0, 0.62)';
    ctx.fillRect(cx - boxW * 0.5, boxY, boxW, boxH);
    ctx.restore();

    setGreenStyle(1);
    ctx.lineWidth = lw;
    ctx.strokeRect(cx - boxW * 0.5, boxY, boxW, boxH);

    // Caret arrow pointing up to tape
    ctx.beginPath();
    ctx.moveTo(cx, topY + 4 * unit);
    ctx.lineTo(cx - 4.5 * unit, topY + 10.5 * unit);
    ctx.lineTo(cx + 4.5 * unit, topY + 10.5 * unit);
    ctx.closePath();
    ctx.fill();

    ctx.font = `${Math.round(11 * unit)}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.fillText(formatHeading(state.heading), cx, boxY + boxH * 0.5 + 0.5 * unit);
  }

  function drawProximityRadar(ctx, width, mapper, unit, lw, fontFamily, isPortrait, setGreenStyle, setAmberStyle) {
    const r = (isPortrait ? 31 : 34) * unit;
    const controlsClear = !isPortrait && !mapper.isFullRes ? 76 * unit : 4 * unit;
    const rightPad = Math.max(mapper.padR, 14 * unit) + controlsClear;
    const topPad = Math.max(mapper.padT, 12 * unit) + (isPortrait ? 44 * unit : 12 * unit);
    const rx = width - rightPad - r;
    const ry = topPad + r;

    ctx.save();
    ctx.translate(rx, ry);

    // Subtle dark disc backing for AMOLED clarity outdoors
    ctx.save();
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(0, 12, 2, 0.52)';
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Clip sweep & blips inside circle
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.clip();

    // Trailing phosphor radar sweep wedge
    const sweepSteps = 10;
    const wedgeSpan = 0.72; // radians
    for (let i = 0; i < sweepSteps; i++) {
      const a0 = state.radarAngle - wedgeSpan * ((i + 1) / sweepSteps);
      const a1 = state.radarAngle - wedgeSpan * (i / sweepSteps);
      const alpha = (1 - i / sweepSteps) * 0.28;
      ctx.fillStyle = `rgba(57, 255, 20, ${alpha.toFixed(3)})`;
      ctx.shadowBlur = 0;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, r, a0, a1);
      ctx.closePath();
      ctx.fill();
    }

    // Simulated ambient blips
    for (const blip of state.radarBlips) {
      const bx = Math.cos(blip.angle) * blip.dist * r;
      const by = Math.sin(blip.angle) * blip.dist * r;
      const a = clamp(blip.intensity, 0.08, 1);

      ctx.save();
      ctx.shadowColor = COLOR_GREEN;
      ctx.shadowBlur = 6 * a * unit;
      ctx.fillStyle = `rgba(57, 255, 20, ${a.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(bx, by, (1.6 + a * 1.1) * unit, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Show active tracked bandits as crisp amber/green ticks on proximity scope
    for (const tr of state.tracks) {
      const relX = (tr.cx - 0.5) * 2 * (state.facingMode === 'user' ? -1 : 1);
      const relY = -0.35 - (1 - tr.cy) * 0.45;
      const bx = clamp(relX, -0.78, 0.78) * r;
      const by = clamp(relY, -0.78, 0.78) * r;
      if (tr.locked) {
        setAmberStyle(1);
      } else {
        setGreenStyle(0.95);
      }
      const d = 2.6 * unit;
      ctx.beginPath();
      ctx.moveTo(bx, by - d);
      ctx.lineTo(bx + d, by);
      ctx.lineTo(bx, by + d);
      ctx.lineTo(bx - d, by);
      ctx.closePath();
      ctx.fill();
    }

    // Leading sweep line
    setGreenStyle(0.95);
    ctx.lineWidth = lw * 0.9;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(Math.cos(state.radarAngle) * r, Math.sin(state.radarAngle) * r);
    ctx.stroke();

    ctx.restore();

    // Inner range rings & crosshairs
    setGreenStyle(0.32);
    ctx.lineWidth = lw * 0.65;
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.35, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(0, 0, r * 0.68, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-r, 0);
    ctx.lineTo(r, 0);
    ctx.moveTo(0, -r);
    ctx.lineTo(0, r);
    ctx.stroke();

    // Outer scope ring
    setGreenStyle(0.88);
    ctx.lineWidth = lw;
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.stroke();

    // Center ownship triangle
    ctx.beginPath();
    ctx.moveTo(0, -2.5 * unit);
    ctx.lineTo(-2.5 * unit, 2.5 * unit);
    ctx.lineTo(2.5 * unit, 2.5 * unit);
    ctx.closePath();
    ctx.fill();

    // Tiny scope label
    setGreenStyle(0.75);
    ctx.font = `${Math.round(8.2 * unit)}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.fillText('RDR 10NM', 0, r + 9 * unit);

    ctx.restore();
  }

  function drawPitchLadder(ctx, cx, cy, minDim, unit, lw, fontFamily, setGreenStyle) {
    // Camera vertical FOV mapping: ~5.2 px per degree scaled by screen unit
    const pxPerDeg = 5.0 * unit;
    const clipRadius = minDim * 0.34;
    const gap = 36 * unit;
    const barW = 36 * unit;
    const horizonW = 92 * unit;
    const tickLen = 7.5 * unit;

    ctx.save();
    // Clip pitch ladder neatly so lines never crash into compass tape or bottom controls
    ctx.beginPath();
    ctx.arc(cx, cy, clipRadius, 0, Math.PI * 2);
    ctx.clip();

    ctx.translate(cx, cy);
    // Rotate world pitch ladder by horizon bank angle
    ctx.rotate(state.roll * DEG);

    ctx.font = `${Math.round(9.5 * unit)}px ${fontFamily}`;
    ctx.textAlign = 'center';
    ctx.lineWidth = lw;

    const minPitch = Math.max(-90, Math.floor((state.pitch - 32) / 5) * 5);
    const maxPitch = Math.min(90, Math.ceil((state.pitch + 32) / 5) * 5);

    for (let deg = minPitch; deg <= maxPitch; deg += 5) {
      // Positive pitch bars appear above center when pitching down; when pulling UP (+pitch),
      // the 0° horizon shifts BELOW center, and +10° sits near center.
      const y = (state.pitch - deg) * pxPerDeg;
      if (Math.abs(y) > clipRadius + 10 * unit) continue;

      const fade = clamp(1 - Math.abs(y) / (clipRadius * 1.08), 0.25, 1);
      setGreenStyle(0.88 * fade);

      if (deg === 0) {
        // Solid horizon line with center break
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(-horizonW, y);
        ctx.lineTo(-gap, y);
        ctx.moveTo(gap, y);
        ctx.lineTo(horizonW, y);
        ctx.stroke();

        ctx.fillText('0', -horizonW - 9 * unit, y);
        ctx.fillText('0', horizonW + 9 * unit, y);
      } else if (deg > 0) {
        // Positive pitch: solid line, downward inner ticks
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(-gap - barW, y);
        ctx.lineTo(-gap, y);
        ctx.lineTo(-gap, y + tickLen);

        ctx.moveTo(gap + barW, y);
        ctx.lineTo(gap, y);
        ctx.lineTo(gap, y + tickLen);
        ctx.stroke();

        if (deg % 10 === 0 || deg === 5) {
          ctx.fillText(`${deg}`, -gap - barW - 11 * unit, y + 1 * unit);
          ctx.fillText(`${deg}`, gap + barW + 11 * unit, y + 1 * unit);
        }
      } else {
        // Negative pitch (dive): dashed line, upward inner ticks
        ctx.setLineDash([4.5 * unit, 3.5 * unit]);
        ctx.beginPath();
        ctx.moveTo(-gap - barW, y);
        ctx.lineTo(-gap, y);
        ctx.moveTo(gap + barW, y);
        ctx.lineTo(gap, y);
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(-gap, y);
        ctx.lineTo(-gap, y - tickLen);
        ctx.moveTo(gap, y);
        ctx.lineTo(gap, y - tickLen);
        ctx.stroke();

        if (deg % 10 === 0 || deg === -5) {
          ctx.fillText(`${deg}`, -gap - barW - 13 * unit, y - 1 * unit);
          ctx.fillText(`${deg}`, gap + barW + 13 * unit, y - 1 * unit);
        }
      }
    }

    ctx.setLineDash([]);
    ctx.restore();
  }

  function drawCenterReticle(ctx, rx, ry, minDim, unit, lw, fontFamily, setGreenStyle, setAmberStyle) {
    const isLocked = state.anyLocked;
    if (isLocked) {
      setAmberStyle(1);
    } else {
      setGreenStyle(0.95);
    }

    const r = minDim * 0.088;
    const armOut = 11 * unit;
    const armIn = 5 * unit;

    ctx.save();
    ctx.translate(rx, ry);
    ctx.lineWidth = lw * 1.1;

    // Broken circular gun-sight ring
    const gapAng = 0.24;
    for (let q = 0; q < 4; q++) {
      const a0 = q * (Math.PI * 0.5) + gapAng;
      const a1 = (q + 1) * (Math.PI * 0.5) - gapAng;
      ctx.beginPath();
      ctx.arc(0, 0, r, a0, a1);
      ctx.stroke();
    }

    // Cardinal reticle stadia ticks
    ctx.beginPath();
    ctx.moveTo(-r - armOut, 0);
    ctx.lineTo(-r + armIn, 0);
    ctx.moveTo(r - armIn, 0);
    ctx.lineTo(r + armOut, 0);
    ctx.moveTo(0, -r - armOut);
    ctx.lineTo(0, -r + armIn);
    ctx.moveTo(0, r - armIn);
    ctx.lineTo(0, r + armOut);
    ctx.stroke();

    // Subtle aircraft boresight watermark (wings + center dot)
    ctx.lineWidth = lw * 1.05;
    ctx.beginPath();
    ctx.moveTo(-16 * unit, 0);
    ctx.lineTo(-6 * unit, 0);
    ctx.lineTo(-3 * unit, 4 * unit);
    ctx.moveTo(16 * unit, 0);
    ctx.lineTo(6 * unit, 0);
    ctx.lineTo(3 * unit, 4 * unit);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(0, 0, 1.9 * unit, 0, Math.PI * 2);
    ctx.fill();

    // Draw subtle dwell progress ring if any target is charging toward 500ms lock
    let maxRatio = 0;
    for (const tr of state.tracks) {
      if (tr.lockMs > 0) {
        maxRatio = Math.max(maxRatio, tr.lockMs / LOCK_DWELL_MS);
      }
    }
    if (maxRatio > 0.04 && maxRatio < 1) {
      setAmberStyle(0.9);
      ctx.lineWidth = lw * 1.7;
      ctx.beginPath();
      ctx.arc(0, 0, r + 6 * unit, -Math.PI * 0.5, -Math.PI * 0.5 + maxRatio * Math.PI * 2);
      ctx.stroke();
    }

    // Compact reticle mode text right below boresight
    if (isLocked) {
      setAmberStyle(0.95);
      ctx.font = `${Math.round(9 * unit)}px ${fontFamily}`;
      ctx.textAlign = 'center';
      ctx.fillText('LOCK', 0, r + 18 * unit);
    }

    ctx.restore();
  }

  function drawTelemetry(ctx, width, height, mapper, unit, fontFamily, isPortrait, setGreenStyle, setAmberStyle) {
    const padL = Math.max(mapper.padL, 16 * unit) + 4 * unit;
    const topY = Math.max(mapper.padT, 12 * unit) + (isPortrait ? 52 * unit : 20 * unit);

    ctx.font = `${Math.round(10 * unit)}px ${fontFamily}`;
    ctx.textAlign = 'left';

    // Top-left attitude readout (PITCH / ROLL)
    const pVal = Math.round(state.pitch);
    const pStr = `${pVal > 0 ? '+' : pVal < 0 ? '-' : ' '}${String(Math.abs(pVal)).padStart(2, '0')}°`;
    const rVal = Math.round(state.roll);
    const rPrefix = rVal === 0 ? '' : (rVal < 0 ? 'R' : 'L');
    const rStr = `${rPrefix}${String(Math.abs(rVal)).padStart(2, '0')}°`;

    setGreenStyle(0.9);
    ctx.fillText(`PIT ${pStr}`, padL, topY);
    ctx.fillText(`ROL ${rStr}`, padL, topY + 13 * unit);

    // Compact gyro & sensor micro-indicators
    const gyroTxt = state.gyroActive ? 'GYRO ON' : 'GYRO SIM';
    setGreenStyle(state.gyroActive ? 0.72 : 0.48);
    ctx.font = `${Math.round(8.8 * unit)}px ${fontFamily}`;
    ctx.fillText(gyroTxt, padL, topY + 26 * unit);

    let sensorTxt = 'SNSR IDLE';
    if (state.modelStatus === 'LOADING') sensorTxt = 'SNSR INIT';
    else if (state.modelStatus === 'READY') sensorTxt = state.anyLocked ? 'TGT LOCK' : 'SNSR RDY';
    else if (state.modelStatus === 'ERROR') sensorTxt = 'SNSR ERR';

    if (state.anyLocked || state.modelStatus === 'ERROR') {
      setAmberStyle(0.95);
    } else {
      setGreenStyle(state.modelStatus === 'READY' ? 0.8 : 0.55);
    }
    ctx.fillText(sensorTxt, padL, topY + 37 * unit);

    // Active bandit count micro-tag at bottom-left above controls
    const count = state.tracks.length;
    if (count > 0) {
      const bottomY = isPortrait
        ? height - Math.max(mapper.padB, 16 * unit) - (mapper.isFullRes ? 28 * unit : 98 * unit)
        : height - Math.max(mapper.padB, 12 * unit) - 18 * unit;
      if (state.anyLocked) setAmberStyle(0.95);
      else setGreenStyle(0.88);
      ctx.font = `${Math.round(9.5 * unit)}px ${fontFamily}`;
      ctx.fillText(`BND: ${count}`, padL, bottomY);
    }
  }

  function drawBanditTracks(ctx, mapper, unit, lw, fontFamily, now, setGreenStyle, setAmberStyle) {
    for (const tr of state.tracks) {
      const x = mapper.toX(tr.cx);
      const y = mapper.toY(tr.cy);
      const bw = mapper.scaleW(tr.bw);
      const bh = mapper.scaleH(tr.bh);

      // Diamond half-radius sized naturally around detected person
      const radius = clamp(Math.min(bw, bh) * 0.58, 22 * unit, 96 * unit);
      const isLocked = tr.locked;

      ctx.save();
      ctx.translate(x, y);

      if (isLocked) {
        setAmberStyle(1);
      } else {
        setGreenStyle(0.95);
      }

      // Outer rotated diamond (45° square)
      ctx.lineWidth = lw * (isLocked ? 1.55 : 1.25);
      ctx.beginPath();
      ctx.moveTo(0, -radius);
      ctx.lineTo(radius, 0);
      ctx.lineTo(0, radius);
      ctx.lineTo(-radius, 0);
      ctx.closePath();
      ctx.stroke();

      // Secondary inner lock diamond when amber-locked
      if (isLocked) {
        const ir = radius * 0.78;
        ctx.lineWidth = lw * 0.85;
        ctx.beginPath();
        ctx.moveTo(0, -ir);
        ctx.lineTo(ir, 0);
        ctx.lineTo(0, ir);
        ctx.lineTo(-ir, 0);
        ctx.closePath();
        ctx.stroke();

        // Corner apex emphasis ticks
        const t = 5 * unit;
        ctx.lineWidth = lw * 1.4;
        ctx.beginPath();
        ctx.moveTo(-t, -radius - 4 * unit); ctx.lineTo(0, -radius - 9 * unit); ctx.lineTo(t, -radius - 4 * unit);
        ctx.moveTo(-t, radius + 4 * unit); ctx.lineTo(0, radius + 9 * unit); ctx.lineTo(t, radius + 4 * unit);
        ctx.stroke();
      } else if (tr.lockMs > 20) {
        // Subtle acquiring pip during the 500ms dwell countdown
        const frac = tr.lockMs / LOCK_DWELL_MS;
        setAmberStyle(0.85);
        ctx.lineWidth = lw * 1.1;
        ctx.beginPath();
        ctx.moveTo(0, -radius * (0.4 + 0.5 * frac));
        ctx.lineTo(radius * (0.4 + 0.5 * frac), 0);
        ctx.lineTo(0, radius * (0.4 + 0.5 * frac));
        ctx.lineTo(-radius * (0.4 + 0.5 * frac), 0);
        ctx.closePath();
        ctx.stroke();
      }

      // Tiny center pip inside diamond
      if (isLocked) setAmberStyle(0.95);
      else setGreenStyle(0.85);
      ctx.beginPath();
      ctx.arc(0, 0, 2 * unit, 0, Math.PI * 2);
      ctx.fill();

      // Label above diamond: BANDIT
      const labelY = -radius - (isLocked ? 17 : 11) * unit;
      ctx.font = `${Math.round(11 * unit)}px ${fontFamily}`;
      ctx.textAlign = 'center';
      ctx.fillText('BANDIT', 0, labelY);

      // Flash "Fox 1" directly underneath when locked!
      if (isLocked) {
        // Crisp rapid tactical flash (always crisp on capture frames too!)
        const flashOn = mapper.isFullRes || Math.floor(now / 150) % 2 === 0;
        const foxY = radius + 21 * unit;
        ctx.font = `bold ${Math.round(15 * unit)}px ${fontFamily}`;
        setAmberStyle(flashOn ? 1 : 0.42);
        ctx.fillText('Fox 1', 0, foxY);
      }

      ctx.restore();
    }
  }

  // ---- Canvas Sizing ----
  function resizeCanvas() {
    state.viewW = window.innerWidth;
    state.viewH = window.innerHeight;
    state.dpr = Math.min(window.devicePixelRatio || 1, 3);
    state.screenAngle = getScreenAngle();

    hudCanvas.width = Math.round(state.viewW * state.dpr);
    hudCanvas.height = Math.round(state.viewH * state.dpr);
    hudCanvas.style.width = `${state.viewW}px`;
    hudCanvas.style.height = `${state.viewH}px`;
    hudCtx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
  }

  // ---- Capture Full-Resolution Video + HUD Composite PNG ----
  function captureFrame() {
    if (!video.videoWidth || !video.videoHeight || video.readyState < 2) {
      showToast('NO VIDEO FRAME', true);
      return;
    }

    // Trigger quick shutter flash animation
    shutterFlash.classList.remove('firing');
    void shutterFlash.offsetWidth; // restart CSS animation cleanly
    shutterFlash.classList.add('firing');

    if (navigator.vibrate) {
      navigator.vibrate(20);
    }

    const vw = video.videoWidth;
    const vh = video.videoHeight;

    const outCanvas = document.createElement('canvas');
    outCanvas.width = vw;
    outCanvas.height = vh;
    const outCtx = outCanvas.getContext('2d');

    // Draw current video frame at full native resolution (mirror if front camera)
    outCtx.save();
    if (state.facingMode === 'user') {
      outCtx.translate(vw, 0);
      outCtx.scale(-1, 1);
    }
    outCtx.drawImage(video, 0, 0, vw, vh);
    outCtx.restore();

    // Composite exact vector HUD directly at full video resolution
    const fullMapper = makeFullResMapper(vw, vh);
    const hudLayer = document.createElement('canvas');
    hudLayer.width = vw;
    hudLayer.height = vh;
    const hudLayerCtx = hudLayer.getContext('2d');
    renderHud(hudLayerCtx, vw, vh, fullMapper, performance.now());
    outCtx.drawImage(hudLayer, 0, 0);

    outCanvas.toBlob((blob) => {
      if (!blob) {
        showToast('CAPTURE FAILED', true);
        return;
      }

      if (state.captureUrl) {
        URL.revokeObjectURL(state.captureUrl);
      }

      const ts = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}`;

      state.captureBlob = blob;
      state.captureUrl = URL.createObjectURL(blob);
      state.captureFilename = `viper-hud-${stamp}.png`;

      captureImg.src = state.captureUrl;
      captureMeta.textContent = `${vw} × ${vh} PNG`;

      // Show SHARE button only if navigator.share can share files (or basic share)
      let canShare = false;
      try {
        const testFile = new File([blob], state.captureFilename, { type: 'image/png' });
        canShare = typeof navigator.share === 'function' && (
          typeof navigator.canShare !== 'function' || navigator.canShare({ files: [testFile] })
        );
      } catch (_) {
        canShare = false;
      }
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
      await navigator.share({
        title: 'VIPER HUD CAM',
        text: 'HUD Capture',
        files: [file]
      });
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        showToast('SHARE CANCELLED', true);
      }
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

  // ---- Main Render Loop ----
  function tick(now) {
    const dtMs = now - state.lastFrameTs;
    state.lastFrameTs = now;

    if (state.armed) {
      stepSimulation(dtMs, now);
      const mapper = makeViewportMapper(state.viewW, state.viewH);
      renderHud(hudCtx, state.viewW, state.viewH, mapper, now);
      runDetectionStep(now);
    }

    requestAnimationFrame(tick);
  }

  // ---- ARM CAM Activation ----
  async function armCameraApp() {
    armBtn.disabled = true;
    armStatus.classList.remove('error');
    armStatus.textContent = 'INITIALIZING OPTICS & GYRO...';

    // 1. Unlock Web Audio synchronously inside tap gesture
    unlockAudio();

    // 2. Request DeviceOrientation permission (required on iOS Safari; instant on Android Chrome)
    await requestOrientationPermission();

    // 3. Open rear camera
    try {
      await startCamera('environment');
    } catch (err) {
      armBtn.disabled = false;
      armStatus.classList.add('error');
      const msg = err && err.name === 'NotAllowedError'
        ? 'CAMERA PERMISSION DENIED — ALLOW ACCESS & RETRY'
        : 'CAMERA UNAVAILABLE — CHECK HTTPS / PERMISSIONS';
      armStatus.textContent = msg;
      return;
    }

    // 4. Reveal live HUD viewfinder
    state.armed = true;
    state.lastFrameTs = performance.now();
    resizeCanvas();

    armOverlay.classList.add('disarmed');
    controlsBar.hidden = false;
    setTimeout(() => {
      armOverlay.hidden = true;
    }, 280);

    // 5. Kick off on-device person detection load asynchronously so viewfinder is instant
    initPersonDetector();

    if (state.gyroPermission === 'denied') {
      showToast('GYRO DENIED — SIM MODE', true, 2400);
    } else {
      showToast('HUD ARMED');
    }
  }

  // ---- Event Bindings ----
  armBtn.addEventListener('click', armCameraApp);
  flipBtn.addEventListener('click', flipCamera);
  calBtn.addEventListener('click', calibrateHorizon);
  shutterBtn.addEventListener('click', captureFrame);

  saveBtn.addEventListener('click', saveCapture);
  shareBtn.addEventListener('click', shareCapture);
  dismissCaptureBtn.addEventListener('click', dismissCapture);

  window.addEventListener('resize', resizeCanvas);
  window.addEventListener('orientationchange', () => {
    setTimeout(resizeCanvas, 80);
  });
  if (screen.orientation && typeof screen.orientation.addEventListener === 'function') {
    screen.orientation.addEventListener('change', resizeCanvas);
  }

  // Register Service Worker for Android home-screen PWA installability
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  // Init sizing and start animation loop
  resizeCanvas();
  requestAnimationFrame(tick);
})();
