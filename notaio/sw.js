// Offline support: app files are network-first (so updates arrive), libraries and CDN files cache-first.
const V = 'nt-v36';
// Multi-core mode: serve the app with cross-origin isolation headers so WebAssembly threads are allowed.
const COI = new URL(location.href).searchParams.get('coi') === '1';
function iso(r) {
  if (!COI || !r || r.status === 0) return r;
  const h = new Headers(r.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin'); h.set('Cross-Origin-Embedder-Policy', 'require-corp'); h.set('Cross-Origin-Resource-Policy', 'cross-origin');
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}
const SHELL = ['./', 'index.html', 'style.css', 'manifest.json', 'js/app.js', 'js/fx.js', 'js/scene.js', 'fx.css', 'js/db.js', 'js/recorder.js', 'js/audio-import.js', 'js/voices.js', 'js/photo-import.js', 'js/storage.js', 'js/backup.js', 'js/sync.js', 'js/title.js', 'js/transcript-import.js', 'media/awake.mp4', 'js/recorder-worklet.js', 'js/transcribe.js', 'js/asr-worker.js', 'js/speakers.js', 'js/slides.js', 'js/tasks.js', 'icons/icon-192.png', 'icons/icon-180.png', 'icons/znr-logo.png', 'fonts/raleway-latin-wght-normal.woff2', 'fonts/newsreader-latin-wght-normal.woff2', 'fonts/newsreader-latin-wght-italic.woff2'];
async function takeShare(req) {
  try {
    const fd = await req.formData();
    // Samsung Voice Recorder can share the recording and its transcript (.txt) together
    const all = fd.getAll('audio').filter((x) => x && x.size);
    const isTxt = (x) => /^text\//.test(x.type || '') || /\.txt$/i.test(x.name || '');
    const f = all.find((x) => !isTxt(x));
    let txt = ''; for (const x of all.filter(isTxt)) { try { txt += (txt ? '\n' : '') + (await x.text()); } catch {} }
    await caches.delete('nt-share'); const c = await caches.open('nt-share');
    if (f) await c.put('file', new Response(f));
    await c.put('meta', new Response(JSON.stringify({ name: f?.name || '', type: f?.type || '', title: fd.get('title') || '', text: [fd.get('text') || '', txt].filter(Boolean).join('\n') })));
  } catch (err) { console.warn('share', err); }
  return Response.redirect(new URL('./?shared=1', self.registration.scope).href, 303);
}
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('nt-') && k !== V && k !== 'nt-share').map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const req = e.request;
  // Android share sheet (manifest share_target): keep what was shared, then open the app, which picks it up.
  if (req.method === 'POST' && new URL(req.url).pathname.endsWith('/share-target')) { e.respondWith(takeShare(req)); return; }
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const same = url.origin === location.origin;
  if (url.hostname === 'cdn.jsdelivr.net' || (same && url.pathname.includes('/vendor/'))) {
    e.respondWith(caches.open(V).then(async (c) => (await c.match(req)) || fetch(req).then((r) => { if (r.ok) c.put(req, r.clone()); return r; })).then((r) => (same ? iso(r) : r)));
  } else if (same) {
    // 'no-cache': always ask the server, so a new version shows at once (GitHub Pages lets browsers keep files for 10 minutes)
    e.respondWith(fetch(req, { cache: 'no-cache' }).then((r) => { if (r.ok) { const cp = r.clone(); caches.open(V).then((c) => c.put(req, cp)); } return r; }).catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))).then(iso));
  }
});
