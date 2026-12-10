// Back up everything that lives only on this phone (meetings, tasks, slides, photos, voices, optionally audio) into one
// .zip file the user can save to Files or iCloud Drive, and restore from such a file. Models are left out: they re-download.
// The zip is written without compression and grown piece by piece, so a long meeting's audio never sits in memory at once.
const DB_NAME = 'meeting-assistant';
const enc = new TextEncoder(), dec = new TextDecoder();

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

export class ZipWriter {
  constructor() { this.blob = new Blob([]); this.pend = []; this.pendN = 0; this.off = 0; this.dir = []; }
  add(name, data) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data), nm = enc.encode(name), crc = crc32(u8);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint32(14, crc, true); h.setUint32(18, u8.length, true); h.setUint32(22, u8.length, true); h.setUint16(26, nm.length, true);
    this.dir.push({ nm, crc, size: u8.length, off: this.off });
    this.push(new Uint8Array(h.buffer)); this.push(nm); this.push(u8);
  }
  push(u8) { this.pend.push(u8); this.pendN += u8.length; this.off += u8.length; if (this.pendN > 8e6) this.flush(); }
  flush() { if (this.pend.length) { this.blob = new Blob([this.blob, ...this.pend]); this.pend = []; this.pendN = 0; } }
  finish() {
    const start = this.off;
    for (const e of this.dir) {
      const h = new DataView(new ArrayBuffer(46));
      h.setUint32(0, 0x02014b50, true); h.setUint16(4, 20, true); h.setUint16(6, 20, true); h.setUint16(8, 0x0800, true);
      h.setUint32(16, e.crc, true); h.setUint32(20, e.size, true); h.setUint32(24, e.size, true); h.setUint16(28, e.nm.length, true); h.setUint32(42, e.off, true);
      this.push(new Uint8Array(h.buffer)); this.push(e.nm);
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, this.dir.length, true); end.setUint16(10, this.dir.length, true);
    end.setUint32(12, this.off - start, true); end.setUint32(16, start, true);
    this.push(new Uint8Array(end.buffer)); this.flush();
    return new Blob([this.blob], { type: 'application/zip' });
  }
}

// Reads the uncompressed zips written above, straight from the file, one entry at a time.
export async function readZip(file) {
  const tailLen = Math.min(file.size, 66000), tail = new DataView(await file.slice(file.size - tailLen).arrayBuffer());
  let p = tail.byteLength - 22; while (p >= 0 && tail.getUint32(p, true) !== 0x06054b50) p--;
  if (p < 0) throw new Error('this is not a backup file');
  const n = tail.getUint16(p + 10, true), size = tail.getUint32(p + 12, true), start = tail.getUint32(p + 16, true);
  const cd = new DataView(await file.slice(start, start + size).arrayBuffer());
  const entries = {}; let o = 0;
  for (let i = 0; i < n; i++) {
    if (cd.getUint32(o, true) !== 0x02014b50) throw new Error('the backup file is damaged');
    if (cd.getUint16(o + 10, true) !== 0) throw new Error('this zip was not made by the app');
    const len = cd.getUint32(o + 20, true), nl = cd.getUint16(o + 28, true), xl = cd.getUint16(o + 30, true), cl = cd.getUint16(o + 32, true), off = cd.getUint32(o + 42, true);
    entries[dec.decode(new Uint8Array(cd.buffer, o + 46, nl))] = { off, len, nl };
    o += 46 + nl + xl + cl;
  }
  const get = async (name) => {
    const e = entries[name]; if (!e) return null;
    const lh = new DataView(await file.slice(e.off, e.off + 30).arrayBuffer());
    const s = e.off + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    return file.slice(s, s + e.len).arrayBuffer();
  };
  return { names: Object.keys(entries), get, json: async (name) => { const b = await get(name); return b ? JSON.parse(dec.decode(b)) : null; } };
}

const openDb = () => new Promise((res, rej) => { const r = indexedDB.open(DB_NAME); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export async function makeBackup({ audio }, onProgress = () => {}) {
  const d = await openDb(), zip = new ZipWriter();
  try {
    const meetings = await req(d.transaction('meetings').objectStore('meetings').getAll());
    const voices = await req(d.transaction('voices').objectStore('voices').getAll());
    zip.add('manifest.json', enc.encode(JSON.stringify({ app: 'meeting-assistant', format: 1, createdAt: Date.now(), audio: !!audio, meetings: meetings.length, voices: voices.length })));
    zip.add('voices.json', enc.encode(JSON.stringify(voices)));
    const total = meetings.reduce((n, m) => n + 1 + (audio && !m.textOnly ? (m.chunkOffsets || []).length : 0), 0); let done = 0;
    for (const m of meetings) {
      const dir = `meetings/${m.id}/`;
      const keys = await req(d.transaction('blobs').objectStore('blobs').getAllKeys(IDBKeyRange.bound(m.id + '/', m.id + '/￿')));
      const index = [];
      for (const key of keys) {
        if (!audio && key === m.id + '/orig') continue;
        const v = await req(d.transaction('blobs').objectStore('blobs').get(key)); if (!v) continue;
        const buf = v instanceof Blob ? await v.arrayBuffer() : v.buf, name = `${dir}files/${index.length}`;
        index.push({ key, type: v.type || '', name }); zip.add(name, buf);
      }
      zip.add(dir + 'files.json', enc.encode(JSON.stringify(index)));
      const hasAudio = !!audio && !m.textOnly && (m.samples || 0) > 0;
      if (hasAudio) for (let i = 0; i < m.chunkOffsets.length; i++) {
        const c = await req(d.transaction('chunks').objectStore('chunks').get([m.id, i]));
        if (c) zip.add(`${dir}audio/${i}`, c);
        if (++done % 20 === 0) onProgress(done / total);
      }
      const copy = { ...m }; delete copy._append;
      if (!hasAudio && (m.samples || 0) > 0) { copy.textOnly = true; delete copy.origAudio; delete copy.origBytes; }
      zip.add(dir + 'meeting.json', enc.encode(JSON.stringify(copy)));
      onProgress(++done / total);
    }
    return { blob: zip.finish(), meetings: meetings.length, voices: voices.length };
  } finally { d.close(); }
}

// What a backup file holds, before restoring it.
export async function inspectBackup(file) {
  const z = await readZip(file), man = await z.json('manifest.json');
  if (!man || man.app !== 'meeting-assistant') throw new Error('this is not a backup made by this app');
  return man;
}

// Adds the meetings and voices of a backup to this phone. Meetings already here are kept unless replace is set.
export async function restoreBackup(file, { replace }, onProgress = () => {}) {
  const z = await readZip(file), man = await z.json('manifest.json');
  if (!man || man.app !== 'meeting-assistant') throw new Error('this is not a backup made by this app');
  const d = await openDb(), out = { added: 0, replaced: 0, kept: 0, voices: 0 };
  try {
    const have = new Set(await req(d.transaction('meetings').objectStore('meetings').getAllKeys()));
    const ids = [...new Set(z.names.filter((n) => n.endsWith('/meeting.json')).map((n) => n.split('/')[1]))];
    let done = 0;
    for (const id of ids) {
      const dir = `meetings/${id}/`, m = await z.json(dir + 'meeting.json');
      if (!m) continue;
      if (have.has(id) && !replace) { out.kept++; onProgress(++done / ids.length); continue; }
      if (have.has(id)) await new Promise((res, rej) => { const tx = d.transaction(['chunks', 'blobs'], 'readwrite'); tx.objectStore('chunks').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])); tx.objectStore('blobs').delete(IDBKeyRange.bound(id + '/', id + '/￿')); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
      for (const f of (await z.json(dir + 'files.json')) || []) { const buf = await z.get(f.name); if (buf) await req(d.transaction('blobs', 'readwrite').objectStore('blobs').put({ type: f.type, buf }, f.key)); }
      if (!m.textOnly) for (let i = 0; i < (m.chunkOffsets || []).length; i++) { const buf = await z.get(`${dir}audio/${i}`); if (buf) await req(d.transaction('chunks', 'readwrite').objectStore('chunks').put(buf, [id, i])); }
      await req(d.transaction('meetings', 'readwrite').objectStore('meetings').put(m));
      have.has(id) ? out.replaced++ : out.added++;
      onProgress(++done / ids.length);
    }
    const mine = await req(d.transaction('voices').objectStore('voices').getAll());
    for (const v of (await z.json('voices.json')) || []) {
      if (mine.some((x) => x.id === v.id || x.name.toLowerCase() === String(v.name).toLowerCase())) continue;
      if (v.me && mine.some((x) => x.me)) v.me = false;
      await req(d.transaction('voices', 'readwrite').objectStore('voices').put(v)); out.voices++;
    }
    return out;
  } finally { d.close(); }
}
