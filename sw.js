// Service worker: makes the installed app open with no signal.
//
// STRATEGY: network first, with a short timeout, cache as fallback.
//
// Plain cache-first would be fastest, but during development it serves stale
// code after an edit — a maddening failure that looks like a bug in whatever
// you just changed. Plain network-first fixes that but behaves badly on a weak
// connection: with no signal the fetch fails instantly and the cache answers,
// but with one bar every request hangs until it gives up, and the app takes
// several seconds to open. A customer's office with weak Wi-Fi is the worst
// case of all.
//
// So: give the network a moment, then stop waiting and serve the cached copy.
// The network request is NOT cancelled — it keeps going and refreshes the cache
// for next launch. Fresh code on a decent connection, instant launches
// everywhere else.
//
// Every path is relative so this works unchanged at a project subpath such as
// https://you.github.io/tagscan/ as well as at a domain root.

const VERSION = 'tagscan-v2';
const NET_TIMEOUT_MS = 1500;

const PRECACHE = [
  './',
  './index.html',
  './app.css',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './js/config.js',
  './js/parse.js',
  './js/store.js',
  './js/scanner.js',
  './js/sync.js',
  './js/app.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      // addAll fails the whole install if any single file 404s, which would
      // leave the app with no offline copy at all. Fetch them individually.
      .then((cache) => Promise.all(PRECACHE.map((url) => cache.add(url).catch(() => null))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never cache the API or CDNs

  event.respondWith(respond(req, event));
});

async function respond(req, event) {
  // Start both straight away; neither is awaited until we know which to use.
  const cachedPromise = caches.match(req);

  const networkPromise = fetch(req).then((res) => {
    if (res && res.ok) {
      const copy = res.clone();
      // Keep the refresh alive past the response we send, so a slow fetch
      // still updates the cache for next time.
      event.waitUntil(caches.open(VERSION).then((cache) => cache.put(req, copy)));
    }
    return res;
  });
  networkPromise.catch(() => {}); // an unhandled rejection here is not a failure

  let timer;
  const timedOut = new Promise((resolve) => {
    timer = setTimeout(() => resolve('timeout'), NET_TIMEOUT_MS);
  });

  const outcome = await Promise.race([
    networkPromise.then(() => 'network', () => 'failed'),
    timedOut,
  ]);
  clearTimeout(timer);

  if (outcome === 'network') return networkPromise;

  // Either the network failed, or it is taking too long to wait for.
  const hit = await cachedPromise;
  if (hit) return hit;

  // Nothing cached. A slow answer still beats an error page, so wait it out.
  try {
    return await networkPromise;
  } catch {
    if (req.mode === 'navigate') {
      const shell = await caches.match('./index.html');
      if (shell) return shell;
    }
    return new Response('offline and not cached', {
      status: 503,
      headers: { 'Content-Type': 'text/plain' },
    });
  }
}
