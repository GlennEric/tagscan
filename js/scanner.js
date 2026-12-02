// Input paths, in order of preference. All four feed the same callback, so the
// rest of the app never knows or cares where a code came from.
//
//   1. ML Kit, through the Capacitor plugin. Native decode, bundled model, so
//      it works offline from the moment the app installs.
//   2. BarcodeDetector, the browser API. Only exists in Chrome on Android, and
//      NOT in desktop Chrome on Windows — so this path is untestable on a
//      Windows dev box. That is a quirk of the API, not of this code.
//   3. Keyboard wedge. A Bluetooth gun or foot pedal paired as an HID keyboard
//      types the code followed by Enter. Always listening, costs nothing.
//   4. The keypad, in app.js. Always available, needs no hardware.
//
// NOTE ON PLUGIN ACCESS: this project has no bundler, so plugins are reached
// through the global Capacitor bridge rather than an npm import. The bridge
// injects window.Capacitor.Plugins on device; in a plain browser it is absent,
// which is exactly the feature test we want.

const QR_ONLY = ['QR_CODE'];

// Fraction of the frame treated as the aiming zone. Roughly matches the
// on-screen reticle; widen it if operators find aiming fiddly, narrow it if
// they catch neighbouring tags.
const AIM_ZONE = 0.72;

/**
 * One code per frame, chosen by aim.
 *
 * A camera pointed at a loaded cart sees several tags at once, and recording
 * all of them is silently wrong — it logs hides the operator never handled.
 * So: discard anything outside the central zone, then take whichever of the
 * rest is nearest the centre. Rejecting too eagerly is the safe direction,
 * because a rejected read is obvious (no beep, re-aim) while a wrong read is
 * invisible until something goes missing.
 */
function pickAimed(codes, frameW, frameH) {
  if (!codes || !codes.length) return null;
  if (!frameW || !frameH) return codes[0];

  const cx = frameW / 2;
  const cy = frameH / 2;
  const halfW = (frameW * AIM_ZONE) / 2;
  const halfH = (frameH * AIM_ZONE) / 2;

  let best = null;
  let bestDist = Infinity;

  for (const c of codes) {
    const centre = centreOf(c);
    if (!centre) continue;
    if (Math.abs(centre.x - cx) > halfW) continue;
    if (Math.abs(centre.y - cy) > halfH) continue;
    const dist = (centre.x - cx) ** 2 + (centre.y - cy) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }
  return best;
}

function centreOf(code) {
  const box = code.boundingBox;
  if (box && Number.isFinite(box.x)) {
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }
  const pts = code.cornerPoints;
  if (pts && pts.length) {
    let sx = 0;
    let sy = 0;
    for (const p of pts) {
      sx += p.x;
      sy += p.y;
    }
    return { x: sx / pts.length, y: sy / pts.length };
  }
  return null;
}

/** Area of a code's footprint; the nearest tag is the biggest one on screen. */
function areaOf(code) {
  const box = code.boundingBox;
  if (box && Number.isFinite(box.width)) return box.width * box.height;
  const pts = code.cornerPoints;
  if (pts && pts.length >= 3) {
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    return (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
  }
  return 0;
}

function plugin() {
  const cap = globalThis.Capacitor;
  if (!cap || !cap.isNativePlatform || !cap.isNativePlatform()) return null;
  return (cap.Plugins && cap.Plugins.BarcodeScanning) || null;
}

function hasBrowserDetector() {
  return typeof globalThis.BarcodeDetector === 'function';
}

/** 'mlkit' | 'browser' | 'wedge-only' — what this device can actually do. */
export function capability() {
  if (plugin()) return 'mlkit';
  if (hasBrowserDetector() && globalThis.isSecureContext) return 'browser';
  return 'wedge-only';
}

// ------------------------------------------------------------------- ML Kit

let mlkitListener = null;

export async function startMlkit(onCode) {
  const p = plugin();
  if (!p) throw new Error('ML Kit plugin unavailable');

  const granted = await p.requestPermissions();
  if (granted && granted.camera !== 'granted' && granted.camera !== 'limited') {
    throw new Error('Camera permission denied');
  }

  // startScan renders the camera BEHIND the webview, so the page has to get out
  // of the way or the preview is invisible. The body class does that in CSS.
  document.body.classList.add('scanning-native');

  mlkitListener = await p.addListener('barcodesScanned', (event) => {
    const list = (event && event.barcodes) || [];
    if (!list.length) return;
    // The plugin does not report frame dimensions, so the centre test used on
    // the browser path is unavailable here. Nearest tag instead: the biggest
    // footprint on screen is the one being aimed at. VERIFY ON DEVICE.
    let best = null;
    let bestArea = -1;
    for (const b of list) {
      if (!b || !b.rawValue) continue;
      const area = areaOf(b);
      if (area > bestArea) {
        bestArea = area;
        best = b;
      }
    }
    if (best) onCode(best.rawValue);
  });

  await p.startScan({ formats: QR_ONLY });
}

export async function stopMlkit() {
  const p = plugin();
  document.body.classList.remove('scanning-native');
  try {
    if (mlkitListener) {
      await mlkitListener.remove();
      mlkitListener = null;
    }
  } catch { /* listener already gone */ }
  try {
    if (p) await p.stopScan();
  } catch { /* scan already stopped */ }
}

export async function mlkitTorch(on) {
  const p = plugin();
  if (!p) return false;
  try {
    if (on) await p.enableTorch();
    else await p.disableTorch();
    return true;
  } catch {
    return false;
  }
}

// -------------------------------------------------------- browser fallback

let browserStream = null;
let browserTrack = null;
let browserRunning = false;

export async function startBrowser(videoEl, onCode, { onStalled = null } = {}) {
  if (!hasBrowserDetector()) throw new Error('BarcodeDetector unavailable');

  browserStream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    audio: false,
  });
  browserTrack = browserStream.getVideoTracks()[0];
  videoEl.srcObject = browserStream;
  await videoEl.play();

  // Keep the lens hunting; tags arrive at unpredictable distances.
  try {
    const caps = browserTrack.getCapabilities ? browserTrack.getCapabilities() : {};
    if (caps.focusMode && caps.focusMode.includes('continuous')) {
      await browserTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
    }
  } catch { /* focus control is optional */ }

  const detector = new globalThis.BarcodeDetector({ formats: ['qr_code'] });
  browserRunning = true;

  // A brand-new device may not have the Play Services barcode module yet, and
  // in that state detect() resolves EMPTY rather than throwing. Empty forever
  // therefore means "detector not working", not "no tag in frame", and the
  // operator needs to be told the difference.
  let frames = 0;
  let everFound = false;

  const loop = async () => {
    if (!browserRunning) return;
    if (videoEl.readyState < 2) return requestAnimationFrame(loop);
    try {
      const codes = await detector.detect(videoEl);
      frames++;
      const target = pickAimed(codes, videoEl.videoWidth, videoEl.videoHeight);
      if (target && target.rawValue) {
        everFound = true;
        onCode(target.rawValue);
      }
      if (!everFound && frames === 150 && onStalled) onStalled();
    } catch { /* a dropped frame is not fatal */ }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

export function stopBrowser(videoEl) {
  browserRunning = false;
  try {
    if (browserStream) browserStream.getTracks().forEach((t) => t.stop());
  } catch { /* already stopped */ }
  browserStream = null;
  browserTrack = null;
  if (videoEl) videoEl.srcObject = null;
}

export async function browserTorch(on) {
  if (!browserTrack) return false;
  try {
    await browserTrack.applyConstraints({ advanced: [{ torch: !!on }] });
    return true;
  } catch {
    return false;
  }
}

export function browserTorchAvailable() {
  if (!browserTrack || !browserTrack.getCapabilities) return false;
  try {
    return !!browserTrack.getCapabilities().torch;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------ keyboard wedge

/**
 * A Bluetooth scanner or pedal in HID keyboard mode types the code and then
 * Enter. Volume keys are NOT usable here: Android consumes them before the
 * page sees a keydown, which rules out most cheap selfie remotes.
 *
 * Keystrokes are ignored while a text field has focus, so hand-typing into the
 * keypad does not also fire the wedge.
 */
export function attachKeyboardWedge(onCode, { minLength = 3 } = {}) {
  let buffer = '';
  let lastAt = 0;

  const handler = (e) => {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;

    const now = Date.now();
    // A long gap means a new code began; a human cannot type a 20-char URL in
    // under a second, so this also keeps stray keypresses from accumulating.
    if (now - lastAt > 1000) buffer = '';
    lastAt = now;

    if (e.key === 'Enter' || e.key === 'Tab') {
      const code = buffer.trim();
      buffer = '';
      if (code.length >= minLength) {
        e.preventDefault();
        onCode(code);
      }
      return;
    }
    if (e.key && e.key.length === 1) buffer += e.key;
  };

  document.addEventListener('keydown', handler);
  return () => document.removeEventListener('keydown', handler);
}

// -------------------------------------------------------------------- sound

let audioCtx = null;

/**
 * Feedback tones. Three distinct sounds so the operator never has to look at
 * the screen: a tag landed, a repeat, or something wrong. Must be primed from
 * inside a real tap, which app.js does when a session starts.
 */
export function tone(kind) {
  const spec = {
    recorded: [[1180, 90]],
    duplicate: [[440, 55]],
    location: [[760, 70], [1020, 90]],
    reject: [[300, 150], [240, 180]],
    end: [[660, 90], [440, 170]],
  }[kind] || [[900, 60]];

  try {
    if (!audioCtx) audioCtx = new (globalThis.AudioContext || globalThis.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    let at = audioCtx.currentTime;
    for (const [freq, ms] of spec) {
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'square';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.2, at);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + ms / 1000);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(at);
      osc.stop(at + ms / 1000);
      at += ms / 1000 + 0.02;
    }
  } catch { /* audio is a nicety, never load-bearing */ }

  const pattern = { recorded: 40, duplicate: 0, location: [30, 40, 30], reject: [80, 60, 80] }[kind];
  try {
    if (pattern && navigator.vibrate) navigator.vibrate(pattern);
  } catch { /* vibration is Android-only */ }
}

export function primeAudio() {
  tone('location');
}
