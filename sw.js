// Offline support: app files are network-first (so updates arrive), libraries and CDN files cache-first.
const V = 'ma-v59';
// Multi-core mode: serve the app with cross-origin isolation headers so WebAssembly threads are allowed.
const COI = new URL(location.href).searchParams.get('coi') === '1';
function iso(r) {
  if (!COI || !r || r.status === 0) return r;
  const h = new Headers(r.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin'); h.set('Cross-Origin-Embedder-Policy', 'require-corp'); h.set('Cross-Origin-Resource-Policy', 'cross-origin');
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}
const SHELL = ['./', 'index.html', 'style.css', 'manifest.json', 'js/app.js', 'js/fx.js', 'js/scene.js', 'fx.css', 'js/db.js', 'js/recorder.js', 'js/audio-import.js', 'js/voices.js', 'js/photo-import.js', 'js/storage.js', 'js/backup.js', 'js/sync.js', 'js/title.js', 'js/transcript-import.js', 'media/awake.mp4', 'js/recorder-worklet.js', 'js/transcribe.js', 'js/asr-worker.js', 'js/speakers.js', 'js/slides.js', 'js/tasks.js', 'icons/icon-192.png', 'icons/icon-180.png', 'fonts/montserrat-latin.woff2', 'fonts/montserrat-latin-ext.woff2'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('ma-') && k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const req = e.request; if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const same = url.origin === location.origin;
  if (url.hostname === 'cdn.jsdelivr.net' || (same && url.pathname.includes('/vendor/'))) {
    e.respondWith(caches.open(V).then(async (c) => (await c.match(req)) || fetch(req).then((r) => { if (r.ok) c.put(req, r.clone()); return r; })).then((r) => (same ? iso(r) : r)));
  } else if (same) {
    e.respondWith(fetch(req).then((r) => { if (r.ok) { const cp = r.clone(); caches.open(V).then((c) => c.put(req, cp)); } return r; }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))).then(iso));
  }
});
