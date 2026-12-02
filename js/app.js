// Views and wiring. Everything that decides anything lives in store.js; this
// file only moves data onto the screen and reacts to taps.

import { CONFIG } from './config.js';
import { KIND, looksLikeTag } from './parse.js';
import * as store from './store.js';
import * as sync from './sync.js';
import * as scan from './scanner.js';

const $ = (id) => document.getElementById(id);
const VIEWS = ['home', 'scan', 'review'];

let geo = null;          // latest fix, or null
let geoWatch = null;
let detachWedge = null;
let activeView = 'home';
let scanMode = 'wedge-only';
let torchOn = false;
let idleTimer = null;

// ------------------------------------------------------------------- views

function show(name) {
  activeView = name;
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== name;
  window.scrollTo(0, 0);
}

// -------------------------------------------------------------------- home

function renderHome() {
  const list = store.locationCatalog(CONFIG.fallbackLocations);
  const sel = $('locPick');
  const keep = sel.value;
  sel.innerHTML = '<option value="">Assign later</option>';
  for (const loc of list) {
    const opt = document.createElement('option');
    opt.value = loc.code;
    opt.textContent = `${loc.code} — ${loc.name}`;
    sel.appendChild(opt);
  }
  // Default to whatever was used last: most batches repeat the previous one.
  const last = lastUsedLocation();
  sel.value = keep || last || '';

  const pending = store.pendingSessions();
  $('queueBadge').hidden = pending.length === 0;
  $('queueBadge').textContent = `${pending.length} to upload`;
  $('queuePanel').hidden = pending.length === 0;

  const q = $('queueList');
  q.innerHTML = '';
  for (const s of pending) {
    const rows = store.tagRows(s).length;
    const el = document.createElement('div');
    el.className = 'entry';
    el.innerHTML = '<span class="n">·</span><span class="v"></span>';
    const v = el.querySelector('.v');
    v.textContent = `${rows} tag${rows === 1 ? '' : 's'} · ${s.defaultLocation || 'unassigned'}`;
    const em = document.createElement('em');
    em.textContent =
      new Date(s.startedAt).toLocaleString() +
      (s.lastUploadError ? ` · last error: ${s.lastUploadError}` : '');
    v.appendChild(em);
    q.appendChild(el);
  }

  const who = localStorage.getItem('tagscan.who');
  if (who && !$('who').value) $('who').value = who;
}

function lastUsedLocation() {
  const sessions = store.getState().sessions;
  for (let i = sessions.length - 1; i >= 0; i--) {
    if (sessions[i].defaultLocation) return sessions[i].defaultLocation;
  }
  return '';
}

// -------------------------------------------------------------------- scan

async function startSession() {
  const scannedBy = $('who').value.trim();
  try {
    localStorage.setItem('tagscan.who', scannedBy);
  } catch { /* storage may be blocked */ }

  store.openSession({ scannedBy, defaultLocation: $('locPick').value });

  // Audio must be unlocked from inside a real tap, so prime it here.
  scan.primeAudio();

  show('scan');
  resetScanView();
  startGeo();

  scanMode = scan.capability();
  $('scanStatus').textContent = {
    mlkit: 'Native scanner active.',
    browser: 'Browser scanner active.',
    'wedge-only': 'No camera scanner on this device. Use a Bluetooth scanner or the keypad.',
  }[scanMode];

  try {
    if (scanMode === 'mlkit') {
      await scan.startMlkit(handleCode);
      $('torchBtn').hidden = false;
    } else if (scanMode === 'browser') {
      await scan.startBrowser($('vid'), handleCode, { onStalled: warnStalled });
      $('torchBtn').hidden = !scan.browserTorchAvailable();
    }
  } catch (err) {
    $('scanStatus').textContent = `Camera unavailable: ${err.message}. The keypad and any Bluetooth scanner still work.`;
  }

  armIdleTimer();
}

function warnStalled() {
  // detect() resolving empty forever means the decoder never came up — most
  // often the Play Services barcode module has not downloaded yet. Say so,
  // because it looks identical to "no tag in frame".
  $('scanStatus').textContent =
    'Camera is running but nothing has decoded yet. If this is a new phone, connect to Wi-Fi once so the scanner module can download.';
}

function resetScanView() {
  $('count').textContent = '0';
  $('scanLog').innerHTML = '<div class="empty">Nothing scanned yet.</div>';
  $('lastRead').innerHTML = '<em>Ready</em>';
  $('lastRead').append('Point at a tag');
  $('keypadWrap').hidden = true;
  $('keypadVal').value = '';
  updateBinChip();
}

function updateBinChip() {
  const s = store.currentSession();
  const chip = $('binChip');
  if (!s) return;
  const loc = store.activeLocation(s);
  chip.textContent = loc || 'no location';
  chip.classList.toggle('unset', !loc);
}

function flash() {
  const f = $('flash');
  f.classList.add('on');
  setTimeout(() => f.classList.remove('on'), 95);
}

// The detector fires every frame, so one code held in view arrives ~30 times a
// second. Ignore a repeat of the same string for a moment: without this the
// operator gets a burst of beeps and cannot tell one read from two.
const REPEAT_COOLDOWN_MS = 1200;
let recentCodes = new Map();

function onCooldown(raw) {
  const now = Date.now();
  const last = recentCodes.get(raw) || 0;
  recentCodes.set(raw, now);
  if (recentCodes.size > 400) recentCodes.clear(); // long sessions, bounded memory
  return now - last < REPEAT_COOLDOWN_MS;
}

/** Every input path lands here. */
function handleCode(raw) {
  const s = store.currentSession();
  if (!s) return;
  if (onCooldown(raw)) return;

  const result = store.addScan(raw, geo);
  armIdleTimer();

  switch (result.outcome) {
    case store.OUTCOME.RECORDED:
      scan.tone('recorded');
      flash();
      logEntry(result.scan, `recorded into ${store.activeLocation(s) || 'no location'}`);
      break;
    case store.OUTCOME.MOVED:
      scan.tone('recorded');
      flash();
      logEntry(result.scan, `moved from ${result.from || 'unassigned'}`, 'is-location');
      break;
    case store.OUTCOME.DUPLICATE:
      scan.tone('duplicate');
      logEntry(result.scan, 'already in this batch', 'is-dupe');
      break;
    case store.OUTCOME.LOCATION_SET:
      scan.tone('location');
      updateBinChip();
      logEntry(result.scan, 'location set', 'is-location');
      // A new bin means a tag scanned moments ago is now a legitimate move,
      // not a repeat, so the cooldown must not suppress it.
      recentCodes.clear();
      break;
    case store.OUTCOME.LOCATION_SAME:
      // Already in this bin. Say nothing and record nothing.
      return;
    case store.OUTCOME.UNKNOWN:
      // Not stored — the tone is the whole response. Shown in the running log
      // only so the operator can see what the camera just read.
      scan.tone('reject');
      logLine({ label: result.raw, marker: '!', note: 'not one of our codes', cls: 'is-bad' });
      return;
    default:
      return;
  }

  $('count').textContent = String(store.effectiveRows(s).length);
}

function logEntry(scanRow, note, cls = '') {
  logLine({
    label: scanRow.kind === KIND.LOCATION ? scanRow.locationCode : scanRow.tag || scanRow.raw,
    marker: scanRow.kind === KIND.LOCATION ? '◆' : String(scanRow.seq),
    note: note + (scanRow.ranch ? ` · ${scanRow.ranch}` : ''),
    cls,
    at: scanRow.scannedAt,
  });
}

/** One row in the running log, plus the big "last read" line over the camera. */
function logLine({ label, marker, note, cls = '', at = null }) {
  const log = $('scanLog');
  const holder = log.querySelector('.empty');
  if (holder) holder.remove();

  const el = document.createElement('div');
  el.className = `entry ${cls}`.trim();
  el.innerHTML = '<span class="n"></span><span class="v"></span><span class="t"></span>';
  el.querySelector('.n').textContent = marker;

  const v = el.querySelector('.v');
  v.textContent = label;
  const em = document.createElement('em');
  em.textContent = note;
  v.appendChild(em);

  el.querySelector('.t').textContent = new Date(at || Date.now()).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });

  log.insertBefore(el, log.firstChild);

  const last = $('lastRead');
  last.innerHTML = '<em></em>';
  last.firstChild.textContent = note;
  last.append(label);
}

async function stopScanning() {
  if (scanMode === 'mlkit') await scan.stopMlkit();
  else if (scanMode === 'browser') scan.stopBrowser($('vid'));
  torchOn = false;
  $('torchBtn').textContent = 'Light';
  clearTimeout(idleTimer);
}

function armIdleTimer() {
  clearTimeout(idleTimer);
  if (!CONFIG.idleTimeoutSec) return;
  idleTimer = setTimeout(() => endSession('idle timeout'), CONFIG.idleTimeoutSec * 1000);
}

// ------------------------------------------------------------------ review

async function endSession(reason = '') {
  const s = store.currentSession();
  if (!s) return;
  await stopScanning();
  stopGeo();
  scan.tone('end');
  store.closeSession(s, reason);
  renderReview(s.id);
  show('review');
}

let reviewingId = null;

function renderReview(sessionId) {
  reviewingId = sessionId;
  const s = store.sessionById(sessionId);
  if (!s) return;

  const rows = store.effectiveRows(s);
  const all = store.tagRows(s);
  const secs = (new Date(s.endedAt || Date.now()) - new Date(s.startedAt)) / 1000;

  $('reviewSummary').textContent =
    `${rows.length} tag${rows.length === 1 ? '' : 's'} in ${Math.round(secs)} s` +
    (all.length !== rows.length ? ` · ${all.length} scans including corrections` : '') +
    (s.scannedBy ? ` · ${s.scannedBy}` : '');

  // The batch-level picker only governs scans with no placard in force. Say so
  // plainly, because otherwise changing it looks like it should move everything.
  const placardUsed = s.scans.some((x) => x.kind === KIND.LOCATION && !x.voided);
  const unassigned = rows.filter((r) => !r.locationCode).length;

  const sel = $('reviewLoc');
  sel.innerHTML = '<option value="">Leave unassigned</option>';
  for (const loc of store.locationCatalog(CONFIG.fallbackLocations)) {
    const opt = document.createElement('option');
    opt.value = loc.code;
    opt.textContent = `${loc.code} — ${loc.name}`;
    sel.appendChild(opt);
  }
  sel.value = s.defaultLocation || '';
  sel.disabled = false;

  $('reviewLocHint').textContent = placardUsed
    ? 'Placards were scanned in this batch, so this only sets tags scanned before the first placard.'
    : 'Applies to every tag in this batch.';

  const warn = $('reviewWarn');
  if (unassigned > 0) {
    warn.hidden = false;
    warn.textContent = `${unassigned} tag${unassigned === 1 ? ' has' : 's have'} no location. Pick one above, or upload as unassigned and fix it in the sheet.`;
  } else {
    warn.hidden = true;
  }

  const t = $('reviewTable');
  t.innerHTML = '<tr><th>Tag</th><th>Ranch</th><th>Location</th><th>Reads</th></tr>';
  for (const r of rows) {
    const tr = document.createElement('tr');
    const cell = (text, cls) => {
      const td = document.createElement('td');
      if (cls) td.className = cls;
      td.textContent = text;
      tr.appendChild(td);
    };
    cell(r.tag, 'num');
    cell(r.ranch || '—');
    cell(r.locationCode || 'unassigned', r.movedFrom ? 'moved' : '');
    cell(r.repeats ? String(r.repeats + 1) : '1', 'num');
    if (r.movedFrom) tr.cells[2].title = `moved from ${r.movedFrom}`;
    t.appendChild(tr);
  }
  if (!rows.length) {
    t.innerHTML += '<tr><td colspan="4">No tags in this batch.</td></tr>';
  }

  $('reviewStatus').textContent = s.uploadedAt
    ? `Uploaded ${new Date(s.uploadedAt).toLocaleString()}.`
    : '';
  $('acceptBtn').disabled = !!s.uploadedAt;
}

async function acceptAndUpload() {
  const s = store.sessionById(reviewingId);
  if (!s) return;

  $('acceptBtn').disabled = true;
  $('reviewStatus').textContent = 'Uploading…';

  const r = await sync.uploadSession(s);
  if (r.ok) {
    $('reviewStatus').textContent = `Uploaded${r.written != null ? ` · ${r.written} rows written` : ''}.`;
    setTimeout(() => {
      renderHome();
      show('home');
    }, 900);
  } else {
    $('acceptBtn').disabled = false;
    $('reviewStatus').textContent =
      `Not uploaded: ${r.error}. The batch is saved on this phone and will go up from the home screen when you have signal.`;
  }
  renderHome();
}

// --------------------------------------------------------------------- geo

function startGeo() {
  if (!navigator.geolocation || geoWatch != null) return;
  try {
    geoWatch = navigator.geolocation.watchPosition(
      (p) => {
        geo = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy };
      },
      () => { geo = null; },  // a denied or failed fix changes nothing else
      { enableHighAccuracy: true, maximumAge: 20000, timeout: 25000 },
    );
  } catch { /* no geolocation; the column stays blank */ }
}

function stopGeo() {
  try {
    if (geoWatch != null) navigator.geolocation.clearWatch(geoWatch);
  } catch { /* already cleared */ }
  geoWatch = null;
}

// ------------------------------------------------------------------- events

$('startBtn').addEventListener('click', startSession);
$('endBtn').addEventListener('click', () => endSession(''));
$('backBtn').addEventListener('click', () => {
  // Reopening means a fresh session; the reviewed one keeps its own identity.
  renderHome();
  show('home');
});
$('acceptBtn').addEventListener('click', acceptAndUpload);

$('keypadBtn').addEventListener('click', () => {
  const w = $('keypadWrap');
  w.hidden = !w.hidden;
  if (!w.hidden) $('keypadVal').focus();
});

function addFromKeypad() {
  const v = $('keypadVal').value.trim();
  if (!looksLikeTag(v)) {
    $('scanStatus').textContent = 'A tag is exactly five digits.';
    scan.tone('reject');
    return;
  }
  handleCode(v);
  $('keypadVal').value = '';
}
$('keypadAdd').addEventListener('click', addFromKeypad);
$('keypadVal').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    addFromKeypad();
  }
});

$('torchBtn').addEventListener('click', async () => {
  torchOn = !torchOn;
  const ok = scanMode === 'mlkit' ? await scan.mlkitTorch(torchOn) : await scan.browserTorch(torchOn);
  if (!ok) {
    torchOn = false;
    $('torchBtn').hidden = true;
    return;
  }
  $('torchBtn').textContent = torchOn ? 'Light off' : 'Light';
});

$('reviewLoc').addEventListener('change', (e) => {
  const s = store.sessionById(reviewingId);
  if (!s || s.uploadedAt) return;
  s.defaultLocation = e.target.value;
  store.save();
  renderReview(reviewingId);
});

$('flushBtn').addEventListener('click', async () => {
  $('flushBtn').disabled = true;
  $('flushResult').textContent = 'Uploading…';
  const r = await sync.flushQueue();
  $('flushResult').textContent = r.failed
    ? `${r.uploaded} uploaded, stopped on: ${r.lastError}`
    : `${r.uploaded} session${r.uploaded === 1 ? '' : 's'} uploaded.`;
  $('flushBtn').disabled = false;
  renderHome();
});

$('lookupBtn').addEventListener('click', async () => {
  const tag = $('lookup').value.trim();
  if (!looksLikeTag(tag)) {
    $('lookupResult').textContent = 'A tag is exactly five digits.';
    return;
  }
  $('lookupResult').textContent = 'Looking…';
  const r = await sync.lookupTag(tag);
  if (!r) {
    $('lookupResult').textContent = 'No answer from the server. This lookup needs a connection.';
  } else if (!r.found) {
    $('lookupResult').textContent = `${tag} has never been scanned.`;
  } else {
    $('lookupResult').textContent =
      `${tag} → ${r.locationCode || 'unassigned'}, as of ${new Date(r.scannedAt).toLocaleString()}` +
      (r.scannedBy ? ` by ${r.scannedBy}` : '');
  }
});

// ---------------------------------------------------------------- bootstrap

store.load();
renderHome();
show('home');

// A Bluetooth gun or pedal is useful on every screen, not just while scanning.
detachWedge = scan.attachKeyboardWedge((code) => {
  if (activeView === 'scan') handleCode(code);
});

// Opportunistic housekeeping. All of this fails quietly with no network.
(async () => {
  const up = await sync.reachable();
  if (!up) {
    const pending = store.pendingSessions().length;
    if (pending) {
      $('homeNotice').hidden = false;
      $('homeNotice').textContent =
        `No connection to the server. ${pending} batch${pending === 1 ? '' : 'es'} will upload when you are back on shop Wi-Fi.`;
    }
    return;
  }
  await sync.refreshLocations();
  renderHome();
  if (store.pendingSessions().length) {
    const r = await sync.flushQueue();
    if (r.uploaded) {
      $('flushResult').textContent = `${r.uploaded} queued session${r.uploaded === 1 ? '' : 's'} uploaded.`;
      renderHome();
    }
  }
})();
