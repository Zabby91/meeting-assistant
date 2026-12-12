// Import an existing recording without loading it all into memory.
// MP4 / M4A (Voice Memos, Teams, Zoom): read the AAC frames straight from the file and decode ~30 s at a time.
// MP3: walk the frames and decode ~30 s at a time.
// Anything else: decode in one go (fine for short files only).
import { db, SR } from './db.js';

const CHUNK = SR * 5;
const FREQS = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

class Writer {
  constructor(m) { this.m = m; if (!m._append) { m.chunkOffsets = []; m.samples = 0; } // _append: add this file after the audio already there
    this.buf = new Int16Array(CHUNK); this.n = 0; }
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
  // when the recording was made (seconds since 1904, UTC), used to place photos by their time
  let created = 0;
  try { const mv = child(dv, { start: 0, end: dv.byteLength }, 'mvhd'); if (mv) { const secs = dv.getUint8(mv.start) === 1 ? Number(dv.getBigUint64(mv.start + 4)) : dv.getUint32(mv.start + 4); if (secs > 3e9) created = (secs - 2082844800) * 1000; } } catch {}
  for (const trak of boxes(dv, 0, dv.byteLength)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(dv, trak, 'mdia'); if (!mdia) continue;
    const hdlr = child(dv, mdia, 'hdlr'); if (!hdlr || fourcc(dv, hdlr.start + 8) !== 'soun') continue;
    const minf = child(dv, mdia, 'minf'), stbl = minf && child(dv, minf, 'stbl'); if (!stbl) continue;
    const stsd = child(dv, stbl, 'stsd'), stsz = child(dv, stbl, 'stsz'), stsc = child(dv, stbl, 'stsc');
    const stco = child(dv, stbl, 'stco'), co64 = child(dv, stbl, 'co64');
    if (!stsd || !stsz || !stsc || !(stco || co64)) continue;
    const fmt = fourcc(dv, stsd.start + 12);
    // Voice Memos keeps its own transcript, with a time for every word, in moov/trak/udta/tsrp
    let tsrp = null;
    try {
      const udta = child(dv, trak, 'udta'), tb = udta && child(dv, udta, 'tsrp');
      if (tb) { const txt = new TextDecoder().decode(new Uint8Array(dv.buffer, dv.byteOffset + tb.start, tb.end - tb.start)); const at = txt.indexOf('{'); if (at >= 0) tsrp = JSON.parse(txt.slice(at, txt.lastIndexOf('}') + 1)); }
    } catch (e) { console.warn('embedded transcript unreadable', e); }
    if (fmt !== 'mp4a') return { n: 0, tsrp, fmt, created }; // e.g. lossless: let the browser decode the file as a whole
    // AudioSpecificConfig lives in esds: ES_Descriptor(03) > DecoderConfigDescriptor(04) > DecoderSpecificInfo(05)
    let aot = 2, freqIdx = 4, chan = 1, rate = 44100, asc = null;
    for (let p = stsd.start + 16; p + 4 < stsd.end && !asc; p++) {
      if (fourcc(dv, p) !== 'esds') continue;
      let q = p + 8; // skip fourcc + version/flags
      const desc = () => { const tag = dv.getUint8(q++); let len = 0, b; do { b = dv.getUint8(q++); len = (len << 7) | (b & 0x7f); } while (b & 0x80); return { tag, len }; };
      try {
        let d = desc();
        if (d.tag === 0x03) {
          const flags = dv.getUint8(q + 2); q += 3;
          if (flags & 0x80) q += 2;
          if (flags & 0x40) q += 1 + dv.getUint8(q);
          if (flags & 0x20) q += 2;
          d = desc();
        }
        if (d.tag === 0x04) { q += 13; d = desc(); }
        if (d.tag === 0x05 && d.len >= 2 && q + d.len <= stsd.end) asc = new Uint8Array(dv.buffer, dv.byteOffset + q, d.len).slice();
      } catch {}
    }
    if (asc) {
      // bit reader over the config
      let bit = 0; const rd = (k) => { let v = 0; for (let i = 0; i < k; i++, bit++) v = (v << 1) | ((asc[bit >> 3] >> (7 - (bit & 7))) & 1); return v; };
      aot = rd(5); if (aot === 31) aot = 32 + rd(6);
      freqIdx = rd(4); rate = freqIdx === 15 ? rd(24) : FREQS[freqIdx] || 44100;
      chan = rd(4) || 1;
    }
    const aotRaw = aot;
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
    if (freqIdx === 15) { const i = FREQS.indexOf(rate); freqIdx = i >= 0 ? i : 4; }
    return { sizes, offs, n: s, aot: aot >= 1 && aot <= 4 ? aot : 2, aotRaw, freqIdx, chan, rate, asc, tsrp, created };
  }
  throw new Error('nessuna traccia audio in questo file');
}

// Preferred path: the browser's own AAC decoder (WebCodecs), given the file's exact decoder settings.
// Streams frame by frame, so memory stays flat however long the recording is.
async function importMp4WebCodecs(m, file, info, onProgress) {
  if (typeof AudioDecoder === 'undefined' || !info.asc) return false;
  const config = { codec: 'mp4a.40.' + (info.aotRaw || 2), sampleRate: info.rate, numberOfChannels: info.chan, description: info.asc };
  try { const sup = await AudioDecoder.isConfigSupported(config); if (!sup.supported) return false; } catch { return false; }
  const w = new Writer(m);
  let out = [], fail = null, got = 0;
  let acc = 0, sum = 0, cnt = 0; // box-filter resampler state
  const dec = new AudioDecoder({
    error: (e) => { fail = e; },
    output: (ad) => {
      try {
        const n = ad.numberOfFrames, ch = ad.numberOfChannels, ratio = ad.sampleRate / SR;
        const a = new Float32Array(n); ad.copyTo(a, { planeIndex: 0, format: 'f32-planar' });
        if (ch > 1) { const b = new Float32Array(n); ad.copyTo(b, { planeIndex: 1, format: 'f32-planar' }); for (let i = 0; i < n; i++) a[i] = (a[i] + b[i]) / 2; }
        const o = new Float32Array(Math.ceil(n / ratio) + 2); let k = 0;
        for (let i = 0; i < n; i++) { sum += a[i]; cnt++; acc += 1; if (acc >= ratio) { acc -= ratio; o[k++] = sum / cnt; sum = 0; cnt = 0; } }
        out.push(o.subarray(0, k)); got += n;
      } catch (e) { fail = e; } finally { ad.close(); }
    },
  });
  dec.configure(config);
  const FRS = 1024, per = 256;
  try {
    for (let i = 0; i < info.n; i += per) {
      const j = Math.min(info.n, i + per);
      let lo = Infinity, hi = 0;
      for (let k = i; k < j; k++) { lo = Math.min(lo, info.offs[k]); hi = Math.max(hi, info.offs[k] + info.sizes[k]); }
      const raw = new Uint8Array(await file.slice(lo, hi).arrayBuffer());
      for (let k = i; k < j; k++) {
        dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round((k * FRS * 1e6) / info.rate), duration: Math.round((FRS * 1e6) / info.rate), data: raw.subarray(info.offs[k] - lo, info.offs[k] - lo + info.sizes[k]) }));
      }
      while (dec.decodeQueueSize > 64 && !fail) await new Promise((r) => setTimeout(r, 4));
      if (fail) throw fail;
      const ready = out; out = [];
      for (const o of ready) await w.push(o);
      if ((i / per) % 8 === 0) onProgress(`Leggo l'audio… ${Math.round((j / info.n) * 100)}%`);
    }
    await dec.flush();
    if (fail) throw fail;
    for (const o of out) await w.push(o);
  } finally { try { dec.close(); } catch {} }
  if (!got) throw new Error('non riesco a decodificare l\'audio');
  await w.done();
  m.importPath = 'webcodecs';
  return true;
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
      onProgress(`Leggo l'audio… ${Math.round((j / info.n) * 100)}%`);
    }
  } finally { try { ctx.close(); } catch {} }
  await w.done();
  m.importPath = 'adts';
}

// ---- MP3 -----------------------------------------------------------------------
// MP3 has no index, so walk the frames from the start and decode ~30 s at a time.
// Memory stays flat, so a recording of several hours (100 MB and more) imports like a short one.
const MP3_BR = { 13: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 12: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384], 11: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  23: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], 22: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], 21: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256] };
const MP3_SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
// Frame header at b[p]: { len (bytes), spf (samples), rate } or null.
function mp3Frame(b, p) {
  if (b[p] !== 0xff || (b[p + 1] & 0xe0) !== 0xe0) return null;
  const ver = (b[p + 1] >> 3) & 3, lay = 4 - ((b[p + 1] >> 1) & 3), bri = b[p + 2] >> 4, sri = (b[p + 2] >> 2) & 3, pad = (b[p + 2] >> 1) & 1;
  if (ver === 1 || lay === 4 || bri === 0 || bri === 15 || sri === 3) return null;
  const br = MP3_BR[(ver === 3 ? 10 : 20) + lay][bri] * 1000, rate = MP3_SR[ver][sri];
  const spf = lay === 1 ? 384 : lay === 2 || ver === 3 ? 1152 : 576;
  const len = lay === 1 ? (Math.floor((12 * br) / rate) + pad) * 4 : Math.floor(((spf / 8) * br) / rate) + pad;
  return len > 4 ? { len, spf, rate, key: (b[p + 1] & 0xfe) << 8 | (b[p + 2] & 0x0c) } : null;
}
async function importMp3(m, file, onProgress) {
  let pos = 0;
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) pos = 10 + ((head[6] & 127) << 21 | (head[7] & 127) << 14 | (head[8] & 127) << 7 | (head[9] & 127)); // ID3v2 tag
  const WIN = 1 << 20;
  let win = null, w0 = 0; // current window of the file and where it starts
  const need = async (p, n) => { if (!win || p < w0 || p + n > w0 + win.length) { w0 = p; win = new Uint8Array(await file.slice(p, p + Math.max(WIN, n)).arrayBuffer()); } return p + n <= w0 + win.length; };
  const at = async (p) => ((await need(p, 4)) ? mp3Frame(win, p - w0) : null);
  // Find the first real frame: three good headers in a row with the same format.
  let first = null, junk = 0;
  for (; pos < file.size - 4 && junk < 400000; pos++, junk++) {
    const f = await at(pos); if (!f) continue;
    const g = await at(pos + f.len); if (!g || g.key !== f.key) continue;
    const h = await at(pos + f.len + g.len); if (h && h.key === f.key) { first = f; break; }
  }
  if (!first) return false;
  const ctx = new (AC())();
  const w = new Writer(m);
  const rate = first.rate, PER = 30 * rate, KEEP = 10; // KEEP: frames decoded again before each batch (MP3 frames lean on the ones before)
  let done = 0, expected = 0, batchStart = pos, batchSamples = 0;
  const tail = []; // start offsets of the last frames, for the overlap
  let lead = pos;
  const flush = async (end) => {
    if (!batchSamples) return;
    done += batchSamples;
    const want = Math.round((done / rate) * SR) - expected;
    let pcm;
    try { pcm = await to16k(await decode(ctx, await file.slice(lead, end).arrayBuffer())); } catch { pcm = new Float32Array(0); } // a damaged stretch becomes silence
    const fit = new Float32Array(want);
    if (pcm.length >= want) fit.set(pcm.subarray(pcm.length - want)); else fit.set(pcm, want - pcm.length);
    await w.push(fit); expected += want;
    lead = tail.length ? tail[0] : end; batchStart = end; batchSamples = 0;
    onProgress(`Leggo l'audio… ${Math.min(99, Math.round((end / file.size) * 100))}%`);
  };
  try {
    let bad = 0;
    while (pos < file.size - 4) {
      const f = await at(pos);
      if (!f || f.rate !== rate) { // junk between frames or a tag at the end: look for the next frame
        if (++bad > 2000000) break;
        pos++; continue;
      }
      if (pos + f.len > file.size) break;
      tail.push(pos); if (tail.length > KEEP) tail.shift();
      pos += f.len; batchSamples += f.spf;
      if (batchSamples >= PER) await flush(pos);
    }
    await flush(Math.min(pos, file.size));
  } finally { try { ctx.close(); } catch {} }
  if (!done) return false;
  await w.done();
  m.importPath = 'mp3';
  return true;
}

async function importWhole(m, file, onProgress) {
  if (file.size > 60e6) throw new Error('file troppo grande per questo formato. Convertilo prima in MP3, M4A o MP4');
  const ctx = new (AC())();
  onProgress('Decodifico l\'audio…');
  let audio;
  try { audio = await decode(ctx, await file.arrayBuffer()); } finally { try { ctx.close(); } catch {} }
  onProgress('Preparing…');
  const w = new Writer(m);
  await w.push(await to16k(audio));
  await w.done();
}

// Returns the transcript embedded in the file (Voice Memos), or null.
export async function importAudioFile(m, file, onProgress = () => {}) {
  let info = null;
  try { info = await parseMp4(file); } catch (e) { if (/not supported|no audio/.test(e.message)) throw e; }
  const tsrp = (info && info.tsrp) || null;
  if (!m._append) {
    if (info && info.created) m.fileCreated = info.created;
    if (file.lastModified) m.fileModified = file.lastModified;
  }
  if (info && info.n > 0) {
    try { if (await importMp4WebCodecs(m, file, info, onProgress)) return tsrp; } catch (e) { console.warn('WebCodecs import failed, using fallback', e); }
    await importMp4(m, file, info, onProgress);
    return tsrp;
  }
  if (!info && (/\.mp3$/i.test(file.name || '') || /mpeg|mp3/i.test(file.type || '') || file.size > 60e6)) {
    try { if (await importMp3(m, file, onProgress)) return tsrp; } catch (e) { console.warn('MP3 import failed, decoding in one go', e); if (file.size > 60e6) throw e; if (m.samples && !m._append) { m.chunkOffsets = []; m.samples = 0; } }
  }
  await importWhole(m, file, onProgress);
  return tsrp;
}
