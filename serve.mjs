// Minimal static server for testing www/ in a browser before building an APK.
//
//   node tools/serve.mjs            → http://localhost:8080
//
// The camera needs a secure context, and a plain http:// address on your LAN
// is not one. To test on a real phone WITHOUT any certificate, use adb to make
// the phone's own localhost point at this server:
//
//   adb reverse tcp:8080 tcp:8080
//
// Then open http://localhost:8080 in Chrome ON THE PHONE. localhost counts as
// a secure context, so getUserMedia works. (BarcodeDetector still will not
// exist in desktop Chrome on Windows — that path can only be tested on the
// phone, or through the APK's ML Kit scanner.)

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extname, resolve, sep } from 'node:path';

// fileURLToPath, not URL.pathname: on Windows the latter yields "/D:/..." with
// forward slashes, which is not a usable path and makes every request 404.
const ROOT = resolve(fileURLToPath(new URL('../www/', import.meta.url)));
const PORT = Number(process.env.PORT || 8080);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let rel = decodeURIComponent(url.pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  rel = rel.replace(/^[/\\]+/, ''); // make it relative before resolving

  // Keep requests inside www/ regardless of what the path claims.
  const target = resolve(ROOT, rel);
  if (target !== ROOT && !target.startsWith(ROOT + sep)) {
    res.writeHead(403).end('forbidden');
    return;
  }

  try {
    const body = await readFile(target);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(target)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    }).end(body);
  } catch {
    res.writeHead(404).end(`not found: ${rel}`);
  }
}).listen(PORT, () => {
  console.log(`serving ${ROOT} on http://localhost:${PORT}`);
  console.log('for a phone: adb reverse tcp:%d tcp:%d, then open localhost:%d there', PORT, PORT, PORT);
});
