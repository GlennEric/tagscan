// Turns a raw decoded string into a typed record.
//
// Two code families share one scan stream, and this module is what tells them
// apart. Nothing else in the app needs to know the printed formats.
//
// GAME TAGS — already printed, thousands in circulation. Do not change these
// formats without reprinting:
//   https://script.google.com/macros/s/<id>/exec?tab=<ranch>&tag=<number>
//   12345                       (bare five-digit number: typed, or read by OCR)
//
// LOCATION PLACARDS — new, to be printed for cubbies and docks:
//   https://script.google.com/macros/s/<id>/exec?loc=<CODE>
//   LOC:SALT-A14                (short form; makes a much smaller QR)
//
// Anything else is kind "unknown". Unknown codes are still recorded verbatim
// rather than dropped, so a stray QR shows up at review instead of vanishing.

export const KIND = Object.freeze({
  TAG: 'tag',
  LOCATION: 'location',
  UNKNOWN: 'unknown',
});

const BARE_TAG_RE = /^\d{5}$/;
const SHORT_LOC_RE = /^LOC:([A-Za-z0-9][A-Za-z0-9_-]*)$/;

// Query-parameter names are internal constants, never user input.
const PARAM_RE = {
  loc: /[?&]loc=([^&#]*)/i,
  tag: /[?&]tag=([^&#]*)/i,
  tab: /[?&]tab=([^&#]*)/i,
};

function param(raw, name) {
  const m = PARAM_RE[name].exec(raw);
  if (!m || !m[1]) return '';
  try {
    return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim();
  } catch {
    // A malformed percent-escape should not lose the scan.
    return m[1].trim();
  }
}

export function normalizeTag(v) {
  return String(v == null ? '' : v).trim();
}

export function normalizeLocation(v) {
  return String(v == null ? '' : v).trim().toUpperCase();
}

/**
 * @param {string} rawInput  exactly what the scanner or keypad produced
 * @returns {{kind: string, raw: string, tag: string, ranch: string, locationCode: string}}
 */
export function parseCode(rawInput) {
  const raw = String(rawInput == null ? '' : rawInput).trim();
  const empty = { kind: KIND.UNKNOWN, raw, tag: '', ranch: '', locationCode: '' };
  if (!raw) return empty;

  // Location is checked first so that a placard is never mistaken for a tag.
  const loc = param(raw, 'loc');
  if (loc) {
    return { kind: KIND.LOCATION, raw, tag: '', ranch: '', locationCode: normalizeLocation(loc) };
  }

  const short = SHORT_LOC_RE.exec(raw);
  if (short) {
    return { kind: KIND.LOCATION, raw, tag: '', ranch: '', locationCode: normalizeLocation(short[1]) };
  }

  const tag = param(raw, 'tag');
  if (tag) {
    return { kind: KIND.TAG, raw, tag: normalizeTag(tag), ranch: param(raw, 'tab'), locationCode: '' };
  }

  if (BARE_TAG_RE.test(raw)) {
    return { kind: KIND.TAG, raw, tag: raw, ranch: '', locationCode: '' };
  }

  return empty;
}

/**
 * True when a string could be a hand-typed tag. Used to decide whether the
 * keypad's Add button is enabled, so the operator gets the feedback before
 * committing rather than after.
 */
export function looksLikeTag(v) {
  return BARE_TAG_RE.test(String(v == null ? '' : v).trim());
}
