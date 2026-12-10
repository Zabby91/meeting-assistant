// Import an existing recording without loading it all into memory.
// MP4 / M4A (Voice Memos, Teams, Zoom): read the AAC frames straight from the file and decode ~30 s at a time.
// Anything else: decode in one go (fine for short files only).
import { db, SR } from './db.js';

const CHUNK = SR * 5;
const FREQS = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

class Writer {
  constructor(m) { this.m = m; m.chunkOffsets = []; m.samples = 0; this.buf = new Int16Array(CHUNK); this.n = 0; }
  async push(f32) {
    for (let i = 0; i < f32.length; i++) {
      const v = Math.max(-1, Math.min(1, f32[i]));
      this.buf[this.n++] = v < 0 ? v * 32768 : v * 32767;
      if (this.n === CHUNK) await this.flush();
    }
  }
  async flush() {
    if (!this.n) return;
    const m = this.m, out = this.buf.slice(0, this.n);
    await db.putChunk(m.id, m.chunkOffsets.length, out);
    m.chunkOffsets.push(m.samples); m.samples += out.length; this.n = 0;
  }
  async done() { await this.flush(); this.m.duration = this.m.samples / SR; await db.putMeeting(this.m); }
}

const AC = () => window.AudioContext || window.webkitAudioContext;
const decode = (ctx, buf) => new Promise((res, rej) => ctx.decodeAudioData(buf, res, rej));

async function to16k(audio) {
  const len = Math.max(1, Math.ceil(audio.duration * SR));
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const off = new OAC(1, len, SR);
  const src = off.createBufferSource(); src.buffer = audio; src.connect(off.destination); src.start();
  return (await off.startRendering()).getChannelData(0);
}

// ---- MP4 parsing ---------------------------------------------------------------
async function readAt(file, pos, len) { return new DataView(await file.slice(pos, pos + len).arrayBuffer()); }
const fourcc = (dv, o) => String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));

function* boxes(dv, start, end) {
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p), hdr = 8;
    const type = fourcc(dv, p + 4);
    if (size === 1) { size = Number(dv.getBigUint64(p + 8)); hdr = 16; } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) return;
    yield { type, start: p + hdr, end: p + size };
    p += size;
  }
}
const child = (dv, b, type) => { for (const c of boxes(dv, b.start, b.end)) if (c.type === type) return c; return null; };

async function parseMp4(file) {
  // find moov among the top-level boxes
  let pos = 0, moov = null, isMp4 = false;
  while (pos + 8 <= file.size) {
    const h = await readAt(file, pos, 16);
    let size = h.getUint32(0), hdr = 8; const type = fourcc(h, 4);
    if (size === 1) { size = Number(h.getBigUint64(8)); hdr = 16; } else if (size === 0) size = file.size - pos;
    if (pos === 0 && !['ftyp', 'moov', 'free', 'mdat', 'wide', 'skip'].includes(type)) return null;
    isMp4 = true;
    if (type === 'moov') { moov = { pos: pos + hdr, len: size - hdr }; break; }
    if (size < hdr) return null;
    pos += size;
  }
  if (!isMp4 || !moov || moov.len > 200e6) return null;
  const dv = await readAt(file, moov.pos, moov.len);
  for (const trak of boxes(dv, 0, dv.byteLength)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(dv, trak, 'mdia'); if (!mdia) continue;
    const hdlr = child(dv, mdia, 'hdlr'); if (!hdlr || fourcc(dv, hdlr.start + 8) !== 'soun') continue;
    const minf = child(dv, mdia, 'minf'), stbl = minf && child(dv, minf, 'stbl'); if (!stbl) continue;
    const stsd = child(dv, stbl, 'stsd'), stsz = child(dv, stbl, 'stsz'), stsc = child(dv, stbl, 'stsc');
    const stco = child(dv, stbl, 'stco'), co64 = child(dv, stbl, 'co64');
    if (!stsd || !stsz || !stsc || !(stco || co64)) continue;
    const fmt = fourcc(dv, stsd.start + 12);
    if (fmt !== 'mp4a') throw new Error(`this file's audio format (${fmt}) is not supported yet`);
    // AudioSpecificConfig lives in esds (decoder specific info, tag 0x05)
    let aot = 2, freqIdx = 4, chan = 1, found = false;
    for (let p = stsd.start + 16; p + 4 < stsd.end && !found; p++) {
      if (fourcc(dv, p) !== 'esds') continue;
      for (let q = p + 8; q + 4 < stsd.end; q++) {
        if (dv.getUint8(q) !== 0x05) continue;
        let r = q + 1; while (dv.getUint8(r) & 0x80) r++; r++; // length (possibly multi-byte)
        const a = dv.getUint8(r), b = dv.getUint8(r + 1);
        const t = a >> 3, fi = ((a & 7) << 1) | (b >> 7), ch = (b >> 3) & 15;
        if (t >= 1 && t <= 5 && fi < 13 && ch >= 1 && ch <= 7) { aot = t; freqIdx = fi; chan = ch; found = true; break; }
      }
    }
    if (aot > 4) aot = 2; // HE-AAC: decode the AAC-LC core
    const n = dv.getUint32(stsz.start + 8), fixed = dv.getUint32(stsz.start + 4);
    const sizes = new Uint32Array(n);
    for (let i = 0; i < n; i++) sizes[i] = fixed || dv.getUint32(stsz.start + 12 + i * 4);
    const nCh = dv.getUint32((stco || co64).start + 4);
    const chOff = (i) => (stco ? dv.getUint32(stco.start + 8 + i * 4) : Number(dv.getBigUint64(co64.start + 8 + i * 8)));
    const nSc = dv.getUint32(stsc.start + 4);
    const offs = new Float64Array(n);
    let s = 0;
    for (let e = 0; e < nSc && s < n; e++) {
      const first = dv.getUint32(stsc.start + 8 + e * 12) - 1, per = dv.getUint32(stsc.start + 12 + e * 12);
      const next = e + 1 < nSc ? dv.getUint32(stsc.start + 8 + (e + 1) * 12) - 1 : nCh;
      for (let c = first; c < next && s < n; c++) { let o = chOff(c); for (let k = 0; k < per && s < n; k++) { offs[s] = o; o += sizes[s]; s++; } }
    }
    return { sizes, offs, n: s, aot, freqIdx, chan, rate: FREQS[freqIdx] };
  }
  throw new Error('no audio track found in this file');
}

async function importMp4(m, file, info, onProgress) {
  const ctx = new (AC())();
  const w = new Writer(m);
  const FR = 1024, per = Math.max(50, Math.round((30 * info.rate) / FR)); // ~30 s of frames per batch
  let expected = 0; // exact position on the 16 kHz timeline, so timestamps do not drift
  try {
    for (let i = 0; i < info.n; i += per) {
      const j = Math.min(info.n, i + per);
      let lo = Infinity, hi = 0, total = 0;
      for (let k = i; k < j; k++) { lo = Math.min(lo, info.offs[k]); hi = Math.max(hi, info.offs[k] + info.sizes[k]); total += info.sizes[k] + 7; }
      const raw = new Uint8Array(await file.slice(lo, hi).arrayBuffer());
      const adts = new Uint8Array(total);
      let p = 0;
      for (let k = i; k < j; k++) {
        const len = info.sizes[k] + 7;
        adts[p] = 0xff; adts[p + 1] = 0xf1;
        adts[p + 2] = ((info.aot - 1) << 6) | (info.freqIdx << 2) | (info.chan >> 2);
        adts[p + 3] = ((info.chan & 3) << 6) | (len >> 11);
        adts[p + 4] = (len >> 3) & 0xff; adts[p + 5] = ((len & 7) << 5) | 0x1f; adts[p + 6] = 0xfc;
        adts.set(raw.subarray(info.offs[k] - lo, info.offs[k] - lo + info.sizes[k]), p + 7);
        p += len;
      }
      const want = Math.round(((j * FR) / info.rate) * SR) - expected;
      let pcm;
      try { pcm = await to16k(await decode(ctx, adts.buffer)); } catch { pcm = new Float32Array(0); } // a damaged stretch becomes silence
      // fit to the exact expected length: extra samples at the start are decoder warm-up
      const fit = new Float32Array(want);
      if (pcm.length >= want) fit.set(pcm.subarray(pcm.length - want)); else fit.set(pcm, want - pcm.length);
      await w.push(fit);
      expected += want;
      onProgress(`Reading audio… ${Math.round((j / info.n) * 100)}%`);
    }
  } finally { try { ctx.close(); } catch {} }
  await w.done();
}

async function importWhole(m, file, onProgress) {
  if (file.size > 60e6) throw new Error('this file is too large to import in this format. Convert it to M4A or MP4 first');
  const ctx = new (AC())();
  onProgress('Decoding audio…');
  let audio;
  try { audio = await decode(ctx, await file.arrayBuffer()); } finally { try { ctx.close(); } catch {} }
  onProgress('Preparing…');
  const w = new Writer(m);
  await w.push(await to16k(audio));
  await w.done();
}

export async function importAudioFile(m, file, onProgress = () => {}) {
  let info = null;
  try { info = await parseMp4(file); } catch (e) { if (/not supported|no audio/.test(e.message)) throw e; }
  if (info && info.n > 0) return importMp4(m, file, info, onProgress);
  return importWhole(m, file, onProgress);
}
