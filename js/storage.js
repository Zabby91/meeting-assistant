// Where the space on this phone goes: downloaded speech / voice models, and each meeting's audio and photos.
const DB_NAME = 'meeting-assistant';

function openDb() { return new Promise((res, rej) => { const r = indexedDB.open(DB_NAME); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }

async function respSize(r) {
  const n = +(r.headers.get('content-length') || 0);
  if (n) return n;
  try { return (await r.clone().blob()).size; } catch { return 0; }
}

// Models are kept by the speech library in the browser cache, one entry per file.
export async function listModels() {
  const out = {};
  if (!self.caches) return [];
  for (const name of await caches.keys()) {
    if ((name.startsWith('ma-') || name.startsWith('nt-'))) continue; // the app itself
    const c = await caches.open(name);
    for (const req of await c.keys()) {
      const m = req.url.match(/huggingface\.co\/([^/]+\/[^/]+)\/resolve\//);
      const id = m ? m[1] : 'other';
      const r = await c.match(req); if (!r) continue;
      (out[id] = out[id] || { id, bytes: 0, files: 0 }).bytes += await respSize(r); out[id].files++;
    }
  }
  return Object.values(out).sort((a, b) => b.bytes - a.bytes);
}

export async function deleteModels(ids) {
  let n = 0;
  for (const name of await caches.keys()) {
    if ((name.startsWith('ma-') || name.startsWith('nt-'))) continue;
    const c = await caches.open(name);
    for (const req of await c.keys()) {
      const m = req.url.match(/huggingface\.co\/([^/]+\/[^/]+)\/resolve\//);
      if (ids.includes(m ? m[1] : 'other')) { await c.delete(req); n++; }
    }
  }
  return n;
}

// Bytes per meeting: decoded audio (2 bytes per sample) plus the stored files (original recording, deck pages, photos).
export async function meetingSizes() {
  const d = await openDb(), out = {}, orphans = { bytes: 0, keys: [] };
  const ids = new Set(await new Promise((res, rej) => { const r = d.transaction('meetings').objectStore('meetings').getAllKeys(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }));
  const walk = (storeName, fn) => new Promise((res, rej) => {
    const r = d.transaction(storeName).objectStore(storeName).openCursor();
    r.onsuccess = () => { const c = r.result; if (!c) return res(); fn(c.key, c.value); c.continue(); };
    r.onerror = () => rej(r.error);
  });
  const add = (id, kind, n, key, storeName) => {
    if (!ids.has(id)) { orphans.bytes += n; orphans.keys.push([storeName, key]); return; }
    const o = (out[id] = out[id] || { audio: 0, files: 0 }); o[kind] += n;
  };
  await walk('chunks', (k, v) => add(k[0], 'audio', v.byteLength || 0, k, 'chunks'));
  await walk('blobs', (k, v) => add(String(k).split('/')[0], 'files', v instanceof Blob ? v.size : (v.buf ? v.buf.byteLength : 0), k, 'blobs'));
  d.close();
  return { sizes: out, orphans };
}

// Audio or files whose meeting no longer exists (for example after an interrupted import).
export async function deleteOrphans(keys) {
  const d = await openDb();
  await new Promise((res, rej) => { const tx = d.transaction(['chunks', 'blobs'], 'readwrite'); for (const [s, k] of keys) tx.objectStore(s).delete(k); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  d.close();
}
