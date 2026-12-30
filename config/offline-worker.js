/* global precache */

const scope = self.registration.scope;
const shellUrl = new URL('index.html', scope).href;
const noticesUrl = new URL('image-tool-notices.txt', scope).href;
const assetPrefix = new URL('assets/', scope).href;
const cachePrefix = `anyformat-offline:${encodeURIComponent(scope)}:`;
const cacheName = `${cachePrefix}${precache.revision}`;
const assets = new Map(precache.entries.map(([fileName, integrity]) => [
  new URL(fileName, scope).href, integrity,
]));

self.addEventListener('install', (event) => {
  // addAll commits as a batch. Integrity checks keep a partial deployment or
  // a server's HTML fallback from replacing a working offline installation.
  event.waitUntil(caches.open(cacheName).then((cache) => cache.addAll(
    [...assets].map(([url, integrity]) => new Request(url, {
      // Content-hashed assets can use a fresh HTTP response from a prior
      // install. Always refresh stable paths such as index.html and icons.
      cache: url.startsWith(assetPrefix) && /-[\w-]{6,}\.[\w]+$/.test(url) ? 'default' : 'reload',
      integrity,
      mode: 'same-origin',
      redirect: 'error',
    })),
  )));
});

self.addEventListener('activate', (event) => {
  // The default waiting lifecycle keeps the previous version available to
  // existing tabs until they close. Only this scope's older caches are removed.
  event.waitUntil(caches.keys().then((keys) => Promise.all(
    keys.filter((key) => key.startsWith(cachePrefix) && key !== cacheName)
      .map((key) => caches.delete(key)),
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || request.headers.has('range')) return;

  const url = new URL(request.url);
  if (request.mode === 'navigate') {
    url.search = '';
    if (url.href === scope) url.href = shellUrl;
    else if (url.href !== shellUrl && url.href !== noticesUrl) return;
  } else if (!assets.has(url.href)) {
    return;
  }

  // Runtime requests never add to the cache. Keep the shell and its lazy
  // chunks on the same version even while a newer worker is waiting.
  event.respondWith(caches.match(url.href, { cacheName, ignoreVary: true })
    .then((response) => response ?? fetch(request)));
});
