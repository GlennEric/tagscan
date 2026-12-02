// Getting sessions to the server, and surviving the dock's bad signal.
//
// Nothing here is urgent. A session lives on the phone from the moment it opens
// and is only marked uploaded after the server confirms. If every attempt
// fails, the data sits in local storage until the phone is back on shop Wi-Fi.
//
// Retries are safe because every scan carries a deterministic id built from
// its session id and sequence number: the server upserts by scan id, so the
// same session posted five times produces one set of rows.

import { CONFIG } from './config.js';
import * as store from './store.js';

/**
 * Build a GET url with the shared token attached. The read actions are gated
 * server-side, so without this they return "bad token".
 */
function url_(action, extra) {
  return (
    CONFIG.endpoint +
    '?action=' + encodeURIComponent(action) +
    '&token=' + encodeURIComponent(CONFIG.token) +
    (extra || '')
  );
}

/** Does the server answer at all? Doubles as the "am I at the shop?" hint. */
export async function reachable(timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url_('ping'), {
      method: 'GET',
      signal: ctrl.signal,
      redirect: 'follow',
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Pull the location catalog. Cached, so a dead network keeps the last list. */
export async function refreshLocations() {
  try {
    const res = await fetch(url_('locations'), { redirect: 'follow' });
    if (!res.ok) return null;
    const body = await res.json();
    if (body && Array.isArray(body.locations)) {
      store.setLocationCatalog(body.locations);
      return body.locations;
    }
  } catch { /* offline; the cached catalog stands */ }
  return null;
}

function payloadFor(session) {
  return {
    token: CONFIG.token,
    device: store.deviceId(),
    session: {
      id: session.id,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      defaultLocation: session.defaultLocation,
      scannedBy: session.scannedBy,
      note: session.note,
    },
    // The full scan history, not the deduplicated view. The server derives
    // current location with "latest scan wins", so it needs every row.
    scans: store.tagRows(session),
  };
}

/**
 * Upload one session. Resolves {ok, error}. Never throws, so a caller looping
 * over the queue cannot be derailed by one bad session.
 */
export async function uploadSession(session) {
  if (!session.endedAt) return { ok: false, error: 'session still open' };
  if (session.uploadedAt) return { ok: true };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONFIG.uploadTimeoutMs);

  try {
    const res = await fetch(CONFIG.endpoint, {
      method: 'POST',
      // text/plain dodges a CORS preflight, which Apps Script handles poorly.
      // The server parses the body as JSON regardless.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payloadFor(session)),
      signal: ctrl.signal,
      redirect: 'follow',
    });

    session.uploadAttempts = (session.uploadAttempts || 0) + 1;

    if (!res.ok) {
      session.lastUploadError = 'HTTP ' + res.status;
      store.save();
      return { ok: false, error: session.lastUploadError };
    }

    let body = null;
    try {
      body = await res.json();
    } catch {
      session.lastUploadError = 'server did not return JSON (check the deployment URL)';
      store.save();
      return { ok: false, error: session.lastUploadError };
    }

    if (!body || body.ok !== true) {
      session.lastUploadError = (body && body.error) || 'server rejected the upload';
      store.save();
      return { ok: false, error: session.lastUploadError };
    }

    session.uploadedAt = new Date().toISOString();
    session.lastUploadError = '';
    session.serverWrote = body.written != null ? body.written : null;
    store.save();
    return { ok: true, written: body.written };
  } catch (err) {
    session.uploadAttempts = (session.uploadAttempts || 0) + 1;
    session.lastUploadError =
      err && err.name === 'AbortError' ? 'timed out' : (err && err.message) || 'network error';
    store.save();
    return { ok: false, error: session.lastUploadError };
  } finally {
    clearTimeout(timer);
  }
}

/** Walk the queue oldest first. Stops on the first failure to avoid a stampede. */
export async function flushQueue(onProgress = null) {
  const queue = store.pendingSessions();
  const result = { attempted: 0, uploaded: 0, failed: 0, lastError: '' };

  for (const session of queue) {
    result.attempted++;
    if (onProgress) onProgress(session, result);
    const r = await uploadSession(session);
    if (r.ok) {
      result.uploaded++;
    } else {
      result.failed++;
      result.lastError = r.error;
      break;
    }
  }

  if (result.uploaded) store.pruneUploaded();
  return result;
}

/** Ask the server where one tag is now. Needs a connection; returns null without. */
export async function lookupTag(tag) {
  try {
    const res = await fetch(url_('where', '&tag=' + encodeURIComponent(tag)), { redirect: 'follow' });
    if (!res.ok) return null;
    const body = await res.json();
    return body && body.ok ? body : null;
  } catch {
    return null;
  }
}
