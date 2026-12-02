// Service worker: makes the installed app open with no signal.
//
// STRATEGY: network first, cache as fallback.
//
// Cache-first would be faster, but it is the wrong trade here. During
// development you will edit a file, reload, and see the old version — a
// genuinely maddening failure, and easy to mistake for a bug in the code you
// just changed. Network-first means you always get fresh code when there is a
// connection, and the cache only steps in when the network does not answer,
// which at a truck dock is exactly when it is needed.
//
// Every path is relative so this works unchanged at a project subpath such as
// https://you.github.io/tagscan/ as well as at a domain root.

const VERSION = 'tagscan-v1';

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

  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(VERSION).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(async () => {
        const hit = await caches.match(req);
        if (hit) return hit;
        // A navigation to any path should still open the app shell.
        if (req.mode === 'navigate') {
          const shell = await caches.match('./index.html');
          if (shell) return shell;
        }
        return new Response('offline and not cached', {
          status: 503,
          headers: { 'Content-Type': 'text/plain' },
        });
      }),
  );
});
