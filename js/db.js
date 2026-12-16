// Tiny IndexedDB wrapper. Everything stays on the device.
const DB_NAME = 'meeting-assistant';
const DB_VERSION = 2;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('meetings')) db.createObjectStore('meetings', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks'); // key: [meetingId, idx] -> ArrayBuffer (Int16 PCM 16 kHz)
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');   // key: string -> Blob
      if (!db.objectStoreNames.contains('voices')) db.createObjectStore('voices', { keyPath: 'id' }); // saved voice prints
    };
    req.onsuccess = () => {
      const db = req.result;
      // iOS closes the connection when the app sits in the background for a while.
      // Forget it so the next call opens a fresh one instead of failing.
      db.onclose = () => { dbp = null; };
      db.onversionchange = () => { db.close(); dbp = null; };
      resolve(db);
    };
    req.onerror = () => { dbp = null; reject(req.error); };
  });
  return dbp;
}

// Start a transaction; if the saved connection was closed behind our back, reopen once and retry.
async function transaction(names, mode = 'readonly') {
  try {
    return (await open()).transaction(names, mode);
  } catch (e) {
    if (e && e.name !== 'InvalidStateError') throw e;
    dbp = null;
    return (await open()).transaction(names, mode);
  }
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  return (await transaction(name, mode)).objectStore(name);
}

// Sync bookkeeping: every saved change gets a time stamp and a nudge, deletions are remembered until synced.
const changed = () => { try { dispatchEvent(new Event('data-changed')); } catch {} };
function noteDeleted(kind, id) {
  try { const d = JSON.parse(localStorage.getItem('syncDeleted') || '{"m":{},"v":{}}'); d[kind][id] = Date.now(); localStorage.setItem('syncDeleted', JSON.stringify(d)); } catch {}
}

export const db = {
  async listMeetings() {
    const all = await wrap((await store('meetings')).getAll());
    return all.sort((a, b) => b.createdAt - a.createdAt);
  },
  async getMeeting(id) { return wrap((await store('meetings')).get(id)); },
  // fromSync: a copy that came from Google Drive, so keep its time stamp and don't sync it straight back
  async putMeeting(m, { fromSync } = {}) {
    if (!fromSync) m.updatedAt = Date.now();
    const r = await wrap((await store('meetings', 'readwrite')).put(m));
    if (!fromSync) changed();
    return r;
  },

  async listVoices() { return (await wrap((await store('voices')).getAll())).sort((a, b) => (b.me ? 1 : 0) - (a.me ? 1 : 0) || a.name.localeCompare(b.name)); },
  async putVoice(v, { fromSync } = {}) {
    if (!fromSync) v.updatedAt = Date.now();
    const r = await wrap((await store('voices', 'readwrite')).put(v));
    if (!fromSync) changed();
    return r;
  },
  async deleteVoice(id, { fromSync } = {}) {
    const r = await wrap((await store('voices', 'readwrite')).delete(id));
    if (!fromSync) { noteDeleted('v', id); changed(); }
    return r;
  },

  async putChunk(meetingId, idx, int16) {
    const buf = int16.buffer.slice(int16.byteOffset, int16.byteOffset + int16.byteLength);
    return wrap((await store('chunks', 'readwrite')).put(buf, [meetingId, idx]));
  },
  async getChunk(meetingId, idx) {
    const buf = await wrap((await store('chunks')).get([meetingId, idx]));
    return buf ? new Int16Array(buf) : null;
  },

  async putBlob(key, blob) {
    // Store as ArrayBuffer + type: more reliable than Blob-in-IndexedDB on iOS.
    const buf = await blob.arrayBuffer();
    return wrap((await store('blobs', 'readwrite')).put({ type: blob.type, buf }, key));
  },
  async deleteBlob(key) { return wrap((await store('blobs', 'readwrite')).delete(key)); },
  async getBlob(key) {
    const v = await wrap((await store('blobs')).get(key));
    if (!v) return null;
    if (v instanceof Blob) return v;
    return new Blob([v.buf], { type: v.type });
  },

  // Drop the decoded audio and the original file; the meeting record, deck pages and photos stay.
  async removeAudio(id) {
    const tx = await transaction(['chunks', 'blobs'], 'readwrite');
    await new Promise((resolve, reject) => {
      tx.objectStore('chunks').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
      tx.objectStore('blobs').delete(id + '/orig');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  },
  async deleteMeeting(id, { fromSync } = {}) {
    const m = await this.getMeeting(id);
    const tx = await transaction(['meetings', 'chunks', 'blobs'], 'readwrite');
    await new Promise((resolve, reject) => {
      tx.objectStore('meetings').delete(id);
      tx.objectStore('chunks').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
      tx.objectStore('blobs').delete(IDBKeyRange.bound(id + '/', id + '/￿'));
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    if (!fromSync && m) { noteDeleted('m', id); changed(); }
    return m;
  },
};

// ---- PCM helpers -----------------------------------------------------------
export const SR = 16000;

// Read samples [from, to) of a meeting as Float32 (-1..1).
export async function readPcm(meeting, from, to) {
  from = Math.max(0, Math.floor(from));
  to = Math.min(meeting.samples, Math.floor(to));
  const out = new Float32Array(Math.max(0, to - from));
  if (!out.length) return out;
  const offs = meeting.chunkOffsets; // start sample of each chunk
  let i = 0;
  // binary search for first chunk
  let lo = 0, hi = offs.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (offs[mid] <= from) lo = mid; else hi = mid - 1; }
  i = lo;
  let pos = from;
  while (pos < to && i < offs.length) {
    const c = await db.getChunk(meeting.id, i);
    if (!c) break;
    const cs = offs[i];
    const a = pos - cs;
    const n = Math.min(c.length - a, to - pos);
    for (let k = 0; k < n; k++) out[pos - from + k] = c[a + k] / 32768;
    pos += n; i++;
  }
  return out;
}

// Build a playable WAV blob from the stored PCM chunks.
export async function buildWav(meeting) {
  const parts = [];
  const n = meeting.samples;
  const h = new DataView(new ArrayBuffer(44));
  const w = (o, s) => { for (let i = 0; i < s.length; i++) h.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); h.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, SR, true); h.setUint32(28, SR * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  w(36, 'data'); h.setUint32(40, n * 2, true);
  parts.push(h.buffer);
  for (let i = 0; i < meeting.chunkOffsets.length; i++) {
    const c = await db.getChunk(meeting.id, i);
    if (c) parts.push(c);
  }
  return new Blob(parts, { type: 'audio/wav' });
}
