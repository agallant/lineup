// Network-first service worker: always try the network (revalidating the
// HTTP cache) so new deploys show up immediately; fall back to the last
// cached copy only when offline. There is no build-time precache list (file
// names change every build); instead the page tells the worker what it used.
const CACHE = 'lineup-v1';
// On a connection that hangs instead of failing, the cached copy is used after this long.
const PATIENCE_MS = 3000;

// Script and style names change with every build, so old builds would pile up: once everything the
// page listed is stored, this app's other built files go. Previews share the origin's storage, so
// only files under this worker's own scope are touched, and never a preview's from the live site.
async function dropOldBuilds(cache, keep) {
  const assets = new URL('./assets/', self.location.href).href;
  const wanted = new Set(keep.map((u) => new URL(u, self.location.href).href));
  for (const req of await cache.keys()) {
    if (req.url.startsWith(assets) && !wanted.has(req.url)) await cache.delete(req);
  }
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

// The page lists what it loaded (plus files only loaded later, like the audio
// worklet) so one visit is enough for the app to start offline: the files
// fetched before this worker took control never passed through the handler below.
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'precache' || !Array.isArray(data.urls)) return;
  const urls = data.urls.filter(
    (u) => typeof u === 'string' && new URL(u, self.location.href).origin === self.location.origin,
  );
  event.waitUntil(
    caches.open(CACHE).then(async (cache) => {
      const stored = await Promise.all(
        urls.map((u) =>
          cache.add(u).then(
            () => true,
            () => false,
          ),
        ),
      );
      // a visit that could not fetch everything (offline, a deploy half way) keeps what there is
      if (stored.every(Boolean)) await dropOldBuilds(cache, urls);
    }),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  // PR previews live under the live site's scope (/<repo>/pr-preview/pr-N/). The live worker
  // leaves them alone so it never caches or serves a preview's files; a preview's own worker
  // (registered inside pr-preview/) handles them.
  if (
    !self.location.pathname.includes('/pr-preview/') &&
    new URL(req.url).pathname.includes('/pr-preview/')
  )
    return;
  const cached = () => caches.match(req, { ignoreVary: true });
  const network = fetch(req, { cache: 'no-cache' }).then(async (res) => {
    const noStore = /no-store/i.test(res.headers.get('Cache-Control') ?? '');
    if (res.ok && !noStore) {
      const copy = res.clone();
      const cache = await caches.open(CACHE);
      event.waitUntil(cache.put(req, copy));
    }
    return res;
  });
  const slow = new Promise((resolve) => setTimeout(resolve, PATIENCE_MS)).then(cached);
  // the network when it answers in time; a cached copy when it is slow or gone; a slow network is
  // still waited for when there is no copy
  event.respondWith(
    Promise.race([network, slow.then((hit) => hit ?? network)]).catch(async () => {
      return (await cached()) ?? new Response('Offline', { status: 503, statusText: 'Offline' });
    }),
  );
  // a late answer still refreshes the copy for next time
  event.waitUntil(network.catch(() => undefined));
});
