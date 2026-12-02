// Sessions, scans, and the rule that decides where a tag ended up.
//
// THE DATA MODEL, in one paragraph. A scan records only "this code, at this
// moment". Location is never copied onto a scan at capture time; it is
// resolved from context. Inside a session, a tag's location is the most recent
// location placard scanned before it, falling back to the session's default
// code. That single indirection is what lets the operator set the location
// before scanning, after scanning, or change it a week later: the scans never
// stored it, so one edit moves the whole batch.
//
// Scans are append-only. Nothing is ever deleted — a mistake is voided, which
// keeps the history that makes the record auditable.

import { KIND, parseCode } from './parse.js';

const STORAGE_KEY = 'tagscan.v1';
const DEVICE_KEY = 'tagscan.device';

export const OUTCOME = Object.freeze({
  RECORDED: 'recorded',       // new tag, written to the session
  DUPLICATE: 'duplicate',     // same tag, same location, already have it
  MOVED: 'moved',             // same tag, different location: a correction
  LOCATION_SET: 'location',   // a placard; sets the bin for what follows
  LOCATION_SAME: 'location-same', // placard for the bin already in force
  UNKNOWN: 'unknown',         // not one of our codes; kept for review
  NO_SESSION: 'no-session',   // nothing open to scan into
});

// ---------------------------------------------------------------- persistence

function safeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // private window, blocked site data, thumbnail capture
  }
}

function safeSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function blankState() {
  return { sessions: [], locations: null };
}

let state = blankState();

export function load() {
  const raw = safeGet(STORAGE_KEY);
  if (!raw) {
    state = blankState();
    return state;
  }
  try {
    const parsed = JSON.parse(raw);
    state = {
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
      locations: Array.isArray(parsed.locations) ? parsed.locations : null,
    };
  } catch {
    // Corrupt payload. Keep it under a dated key rather than discarding work,
    // then start clean so the app still opens.
    safeSet(STORAGE_KEY + '.corrupt.' + Date.now(), raw);
    state = blankState();
  }
  return state;
}

export function save() {
  return safeSet(STORAGE_KEY, JSON.stringify(state));
}

export function getState() {
  return state;
}

/** Stable per-install id, so scan ids stay unique across two phones. */
export function deviceId() {
  let id = safeGet(DEVICE_KEY);
  if (!id) {
    id = 'D' + Math.random().toString(36).slice(2, 8).toUpperCase();
    safeSet(DEVICE_KEY, id);
  }
  return id;
}

// -------------------------------------------------------------------- sessions

/**
 * A session id unique on this device. Scan ids are built from it, and an
 * upload retried after a timeout is de-duplicated by scan id on the server —
 * so a collision here would let a retry overwrite a different session's rows.
 * Two sessions opened in the same millisecond would collide on the timestamp
 * alone, which is easy to do by ending one batch and starting the next, so the
 * id is disambiguated against the sessions already on file. Clearing storage
 * also regenerates the device id, so ids stay unique across a wipe too.
 */
function nextSessionId() {
  const stamp = Date.now().toString(36).toUpperCase();
  const prefix = deviceId() + '-' + stamp;
  let id = prefix;
  let n = 1;
  while (state.sessions.some((s) => s.id === id)) {
    id = prefix + '-' + ++n;
  }
  return id;
}

export function openSession({ scannedBy = '', defaultLocation = '' } = {}) {
  const session = {
    id: nextSessionId(),
    startedAt: new Date().toISOString(),
    endedAt: null,
    defaultLocation: defaultLocation || '',
    scannedBy: scannedBy || '',
    note: '',
    scans: [],
    nextSeq: 1,
    uploadedAt: null,
    uploadAttempts: 0,
    lastUploadError: '',
  };
  state.sessions.push(session);
  save();
  return session;
}

export function currentSession() {
  for (let i = state.sessions.length - 1; i >= 0; i--) {
    if (!state.sessions[i].endedAt) return state.sessions[i];
  }
  return null;
}

export function sessionById(id) {
  return state.sessions.find((s) => s.id === id) || null;
}

export function closeSession(session, reason = '') {
  if (!session || session.endedAt) return session;
  session.endedAt = new Date().toISOString();
  if (reason) session.note = session.note ? session.note + '; ' + reason : reason;
  save();
  return session;
}

/** Sessions that still need to reach the server, oldest first. */
export function pendingSessions() {
  return state.sessions.filter((s) => s.endedAt && !s.uploadedAt);
}

// ----------------------------------------------------------------------- scans

/**
 * Append one decoded string to the open session.
 *
 * Deduplication is scoped to (tag, resolved location), not to the tag alone.
 * That matters: if a hide goes into A14 and the operator then scans placard
 * A15 and the same tag again, that is a deliberate correction, not a double
 * read. Treating it as a duplicate would silently leave the hide in A14.
 */
export function addScan(rawInput, geo = null) {
  const session = currentSession();
  if (!session) return { outcome: OUTCOME.NO_SESSION };

  const parsed = parseCode(rawInput);
  const now = new Date().toISOString();
  const currentLoc = activeLocation(session);

  if (parsed.kind === KIND.LOCATION) {
    // Re-reading the placard already in force changes nothing, so record
    // nothing. Without this, holding the camera on a placard writes one row
    // per frame and buries the session log in noise.
    if (parsed.locationCode === currentLoc) {
      return { outcome: OUTCOME.LOCATION_SAME, locationCode: currentLoc };
    }
    const scan = baseScan(session, parsed, now, geo);
    scan.locationCode = parsed.locationCode;
    session.scans.push(scan);
    save();
    return { outcome: OUTCOME.LOCATION_SET, scan, locationCode: parsed.locationCode };
  }

  if (parsed.kind === KIND.TAG) {
    const prior = session.scans.find(
      (s) => s.kind === KIND.TAG && !s.voided && s.tag === parsed.tag,
    );
    if (prior && resolvedLocationOf(session, prior) === currentLoc) {
      prior.repeats = (prior.repeats || 0) + 1;
      save();
      return { outcome: OUTCOME.DUPLICATE, scan: prior };
    }
    const scan = baseScan(session, parsed, now, geo);
    session.scans.push(scan);
    save();
    return { outcome: prior ? OUTCOME.MOVED : OUTCOME.RECORDED, scan, from: prior ? resolvedLocationOf(session, prior) : '' };
  }

  // Codes we do not recognize are not stored. The reject tone tells the
  // operator immediately and they re-aim or type the number, so the correction
  // happens in the moment; persisting them would mostly collect stray QRs from
  // around the shop. A damaged tag does not land here either — QR error
  // correction means a degraded code fails to decode rather than decoding to
  // something plausible but wrong.
  return { outcome: OUTCOME.UNKNOWN, raw: parsed.raw };
}

function baseScan(session, parsed, now, geo) {
  const seq = session.nextSeq++;
  return {
    // Deterministic, so an upload retried after a timeout cannot double-write.
    id: session.id + '-' + String(seq).padStart(4, '0'),
    seq,
    kind: parsed.kind,
    raw: parsed.raw,
    tag: parsed.tag,
    ranch: parsed.ranch,
    locationCode: '',          // only set on location scans
    scannedAt: now,
    repeats: 0,
    voided: false,
    lat: geo && Number.isFinite(geo.lat) ? geo.lat : '',
    lon: geo && Number.isFinite(geo.lon) ? geo.lon : '',
    acc: geo && Number.isFinite(geo.acc) ? Math.round(geo.acc) : '',
  };
}

export function voidScan(session, scanId) {
  const scan = session.scans.find((s) => s.id === scanId);
  if (!scan) return null;
  scan.voided = true;
  save();
  return scan;
}

// ------------------------------------------------------- location resolution

/** The bin currently in force: last location placard, else session default. */
export function activeLocation(session) {
  for (let i = session.scans.length - 1; i >= 0; i--) {
    const s = session.scans[i];
    if (s.kind === KIND.LOCATION && !s.voided) return s.locationCode;
  }
  return session.defaultLocation || '';
}

/** The bin that was in force at the moment a given scan happened. */
export function resolvedLocationOf(session, scan) {
  let loc = session.defaultLocation || '';
  for (const s of session.scans) {
    if (s.seq >= scan.seq) break;
    if (s.kind === KIND.LOCATION && !s.voided) loc = s.locationCode;
  }
  return loc;
}

/**
 * Every tag scan with its resolved location, in scan order. This is what gets
 * uploaded: the full history, so the server can derive current location by
 * "latest scan wins" without needing to know anything about sessions.
 */
export function tagRows(session) {
  const rows = [];
  let loc = session.defaultLocation || '';
  for (const s of session.scans) {
    if (s.kind === KIND.LOCATION && !s.voided) {
      loc = s.locationCode;
      continue;
    }
    if (s.kind !== KIND.TAG || s.voided) continue;
    rows.push({
      scanId: s.id,
      seq: s.seq,
      tag: s.tag,
      ranch: s.ranch,
      locationCode: loc,
      scannedAt: s.scannedAt,
      repeats: s.repeats || 0,
      lat: s.lat,
      lon: s.lon,
      acc: s.acc,
    });
  }
  return rows;
}

/**
 * One entry per tag — the final state the session produced. This is the review
 * screen's list, and it is deliberately NOT what gets uploaded: a tag moved
 * mid-session shows here once, but both scans are sent so the trail survives.
 */
export function effectiveRows(session) {
  const byTag = new Map();
  for (const row of tagRows(session)) {
    const existing = byTag.get(row.tag);
    if (existing) {
      byTag.set(row.tag, {
        ...row,
        repeats: existing.repeats + row.repeats,
        movedFrom: existing.locationCode !== row.locationCode ? existing.locationCode : existing.movedFrom || '',
      });
    } else {
      byTag.set(row.tag, { ...row, movedFrom: '' });
    }
  }
  return [...byTag.values()];
}

/** Distinct location codes a session touched, for the review header. */
export function locationsUsed(session) {
  const set = new Set();
  for (const row of tagRows(session)) set.add(row.locationCode || '(unassigned)');
  return [...set];
}

// ------------------------------------------------------------ location catalog

export function setLocationCatalog(list) {
  if (!Array.isArray(list)) return;
  state.locations = list
    .filter((l) => l && l.code)
    .map((l) => ({ code: String(l.code).toUpperCase(), name: String(l.name || l.code) }));
  save();
}

export function locationCatalog(fallback) {
  return state.locations && state.locations.length ? state.locations : fallback;
}

/** Trim uploaded sessions once there are plenty, so storage cannot run away. */
export function pruneUploaded(keep = 50) {
  const uploaded = state.sessions.filter((s) => s.uploadedAt);
  if (uploaded.length <= keep) return 0;
  const cutoff = uploaded
    .map((s) => s.uploadedAt)
    .sort()
    .slice(-keep)[0];
  const before = state.sessions.length;
  state.sessions = state.sessions.filter((s) => !s.uploadedAt || s.uploadedAt >= cutoff);
  save();
  return before - state.sessions.length;
}
