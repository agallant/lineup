// Network-first service worker: always try the network for pages (revalidating the
// HTTP cache) so new deploys show up immediately; fall back to the last cached copy
// when offline or slow. Built files, whose names carry a hash, come from the cache.
// There is no build-time precache list (file names change every build); instead the page
// tells the worker what it used.
const CACHE = 'lineup-v1';
// On a connection that hangs instead of failing, the cached copy is used after this long.
const PATIENCE_MS = 3000;

// Script and style names change with every build, so old builds would pile up: once everything the
// page listed is stored, this app's other built files go. Previews share the origin's storage, so
// only files under this worker's own scope are touched, and never a preview's from the live site.
// Another open tab may still be running an older build, so files only go when the page that sent the
// list is the one window open (it may have closed meanwhile, leaving just the older one), and only
// files that were there before it began: a window that opens meanwhile keeps what it stores.
async function dropOldBuilds(cache, keep, sender, before) {
  const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (open.length !== 1 || open[0].id !== sender) return;
  const assets = new URL('./assets/', self.location.href).href;
  const wanted = new Set(keep.map((u) => new URL(u, self.location.href).href));
  for (const req of before) {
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
      const before = await cache.keys();
      const stored = await Promise.all(
        urls.map((u) =>
          cache.add(u).then(
            () => true,
            () => false,
          ),
        ),
      );
      // a visit that could not fetch everything (offline, a deploy half way) keeps what there is
      if (stored.every(Boolean)) await dropOldBuilds(cache, urls, event.source?.id, before);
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
  // storage that cannot be read is the same as having no copy
  const cached = () => caches.match(req, { ignoreVary: true }).catch(() => undefined);
  // set once an older page has been shown because the network was slow: the late answer may be a newer
  // build's page, whose scripts nobody asked for, so storing it would break the next offline start
  let gaveUp = false;
  const fetchAndStore = () =>
    fetch(req, { cache: 'no-cache' }).then((res) => {
      const noStore = /no-store/i.test(res.headers.get('Cache-Control') ?? '');
      if (res.ok && !noStore && !(gaveUp && req.mode === 'navigate')) {
        const copy = res.clone();
        // in the background: a full or blocked store must not cost the player the page
        event.waitUntil(
          caches
            .open(CACHE)
            .then((cache) => cache.put(req, copy))
            .catch(() => undefined),
        );
      }
      return res;
    });
  // a built file's name changes whenever its contents do, so a stored one is never out of date (and
  // still there for an older page after its files have left the server)
  if (new URL(req.url).pathname.includes('/assets/')) {
    event.respondWith(cached().then((hit) => hit ?? fetchAndStore()));
    return;
  }
  const network = fetchAndStore();
  const slow = new Promise((resolve) => setTimeout(resolve, PATIENCE_MS)).then(async () => {
    const hit = await cached();
    gaveUp = hit !== undefined;
    return hit ?? network;
  });
  // the network when it answers in time; a stored copy when it is slow or gone; a slow network is
  // still waited for when there is no copy
  event.respondWith(
    Promise.race([network, slow]).catch(
      async () =>
        (await cached()) ?? new Response('Offline', { status: 503, statusText: 'Offline' }),
    ),
  );
  // a late answer still refreshes the copy for next time
  event.waitUntil(network.catch(() => undefined));
});
