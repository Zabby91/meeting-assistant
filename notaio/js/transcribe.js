// Drives the Whisper worker over the stored PCM in windows, saving as it goes (resumable).
import { db, readPcm, SR } from './db.js';

let worker = null, seq = 0;
const waits = new Map();

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./asr-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (e) => {
    const w = waits.get(e.data.id);
    if (!w) return;
    if (e.data.type === 'done') { waits.delete(e.data.id); w.resolve(e.data); }
    else if (e.data.type === 'error') { waits.delete(e.data.id); w.reject(new Error(e.data.message)); }
    else {
      if (e.data.type === 'stage') { try { e.data.stage ? localStorage.setItem('crumb', JSON.stringify({ stage: e.data.stage, model: w.model || 'voice model', threads: e.data.threads || 1, gpu: !!e.data.gpu || e.data.stage.includes('graphics'), voice: /voice/.test(e.data.stage) })) : localStorage.removeItem('crumb'); } catch {} }
      w.onEvent(e.data);
    }
  };
  worker.onerror = (e) => {
    for (const w of waits.values()) w.reject(new Error(navigator.onLine === false ? 'Manca la connessione a internet. I modelli vanno scaricati una volta prima di funzionare offline' : e.message || 'Worker crashed'));
    waits.clear(); worker = null;
  };
  return worker;
}

export function call(msg, onEvent = () => {}, transfer = []) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    waits.set(id, { resolve, reject, onEvent, model: msg.model });
    getWorker().postMessage({ id, ...msg }, transfer);
  });
}

export function resetWorker(reason = 'stopped') {
  try { worker?.terminate(); } catch {}
  worker = null;
  for (const w of waits.values()) w.reject(new Error(reason));
  waits.clear();
}

// English-only meetings use Whisper's English-only variants, which are clearly more accurate at the same size.
export const asrModel = (st) => (st.language === 'english' && !st.model.endsWith('.en') && !/large|turbo/.test(st.model) ? st.model + '.en' : st.model);

const WINDOW_S = 30; // one Whisper pass per window: frequent progress, and no overlap to compute twice

// Find a quiet spot near the end of the window so we do not cut words in half.
function quietCut(pcm, searchS = 6) {
  const hop = SR / 20; // 50 ms
  const startAt = Math.max(0, pcm.length - searchS * SR);
  let best = pcm.length, bestE = Infinity;
  for (let i = startAt; i + hop <= pcm.length; i += hop) {
    let e = 0;
    for (let k = i; k < i + hop; k += 4) e += pcm[k] * pcm[k];
    if (e < bestE) { bestE = e; best = i + hop / 2; }
  }
  return Math.floor(best);
}

// Keep only the stretches with speech-like energy. Whisper invents text on silence and noise,
// and skipping them is also faster. Returns the compacted audio plus a map back to real time.
const FR = 480; // 30 ms
export function speechOnly(pcm) {
  const nf = Math.floor(pcm.length / FR);
  if (nf < 10) return { audio: pcm, pieces: [{ c0: 0, o0: 0, len: pcm.length }], speech: pcm.length / SR };
  const e = new Float32Array(nf);
  for (let f = 0; f < nf; f++) { let s = 0; for (let i = f * FR; i < (f + 1) * FR; i++) s += pcm[i] * pcm[i]; e[f] = s / FR; }
  const sorted = Float32Array.from(e).sort();
  const floor = sorted[Math.floor(nf * 0.1)], top = sorted[Math.floor(nf * 0.95)];
  if (top < 1e-7) return { audio: new Float32Array(0), pieces: [], speech: 0 }; // digital silence
  let keep;
  if (top < floor * 6) keep = new Uint8Array(nf).fill(1); // flat level: cannot tell speech from noise, keep it all
  else {
    const thr = Math.max(floor * 4, top * 0.02, 2e-8);
    const sp = new Uint8Array(nf);
    for (let f = 0; f < nf; f++) sp[f] = e[f] > thr ? 1 : 0;
    keep = new Uint8Array(nf);
    const PAD = 10; // 300 ms either side
    for (let f = 0; f < nf; f++) if (sp[f]) for (let g = Math.max(0, f - PAD); g <= Math.min(nf - 1, f + PAD); g++) keep[g] = 1;
    // only drop gaps longer than 1.5 s, so natural pauses stay
    let f = 0;
    while (f < nf) { if (keep[f]) { f++; continue; } let g = f; while (g < nf && !keep[g]) g++; if (g - f <= 50) for (let k = f; k < g; k++) keep[k] = 1; f = g; }
  }
  const pieces = []; let total = 0;
  for (let f = 0; f < nf; ) { if (!keep[f]) { f++; continue; } let g = f; while (g < nf && keep[g]) g++; const len = (g === nf ? pcm.length : g * FR) - f * FR; pieces.push({ c0: total, o0: f * FR, len }); total += len; f = g; }
  const audio = new Float32Array(total);
  for (const p of pieces) audio.set(pcm.subarray(p.o0, p.o0 + p.len), p.c0);
  // bring quiet recordings up to a level Whisper handles well
  const mags = []; for (let i = 0; i < total; i += 16) mags.push(Math.abs(audio[i]));
  mags.sort((a, b) => a - b);
  const p995 = mags[Math.floor(mags.length * 0.995)] || 0;
  if (p995 > 0 && p995 < 0.25) { const g = Math.min(20, 0.5 / p995); for (let i = 0; i < total; i++) audio[i] = Math.max(-1, Math.min(1, audio[i] * g)); }
  return { audio, pieces, speech: total / SR };
}
function toReal(pieces, tc) {
  const x = tc * SR;
  for (const p of pieces) if (x < p.c0 + p.len) return (p.o0 + Math.max(0, x - p.c0)) / SR;
  const l = pieces[pieces.length - 1]; return (l.o0 + l.len) / SR;
}

const key = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// The model sometimes loops, writing the same sentence over and over. Three in a row is never real speech.
export function dropLoops(segs) {
  const out = [];
  for (let i = 0; i < segs.length; ) {
    let j = i; const k = key(segs[i].text);
    while (j < segs.length && key(segs[j].text) === k) j++;
    const run = j - i;
    if (run >= 3) { /* drop the whole run */ } else if (run === 2 && k.split(' ').length >= 3) out.push({ ...segs[i], end: segs[j - 1].end }); else for (let q = i; q < j; q++) out.push(segs[q]);
    i = j;
  }
  // a single line that repeats one short phrase many times inside itself
  return out.filter((s) => { const w = key(s.text).split(' '); if (w.length < 12) return true; return new Set(w).size / w.length > 0.3; });
}

export async function transcribeMeeting(m, settings, onStatus, shouldStop = () => false) {
  m.segments = m.segments || [];
  let pos = m.transcribedSamples || 0;
  let rate = 0; // audio seconds per wall second, smoothed over recent windows
  while (pos < m.samples) {
    if (shouldStop()) return false;
    let tWin = performance.now();
    const last = pos + WINDOW_S * SR >= m.samples;
    let pcm = await readPcm(m, pos, pos + WINDOW_S * SR);
    if (!last) pcm = pcm.subarray(0, quietCut(pcm));
    const n = pcm.length;
    const sp = speechOnly(pcm);
    let segs = [];
    if (sp.speech >= 0.4) {
      const send = sp.audio.buffer === pcm.buffer ? new Float32Array(sp.audio) : sp.audio;
      // watchdog: a window that takes far too long is abandoned instead of freezing the whole job
      let timer = null, timedOut = false;
      const limit = Math.max(120, sp.speech * 5) * 1000;
      try {
        const res = await call(
          { cmd: 'transcribe', audio: send, model: asrModel(settings), language: settings.language, preferGpu: settings.gpu !== false },
          (ev) => {
            if (ev.type === 'download') onStatus({ phase: 'download', pct: ev.loaded / ev.total });
            if (ev.type === 'device') m.asrDevice = ev.device;
            if (ev.type === 'stage' && ev.threads) m.asrThreads = ev.threads;
            if (ev.type === 'stage' && ev.stage === 'transcribing' && !timer) { tWin = performance.now(); onStatus({ phase: 'transcribe' }); }
            if (ev.type === 'stage' && ev.stage === 'transcribing' && !timer) timer = setTimeout(() => { timedOut = true; resetWorker('timeout'); }, limit);
          },
          [send.buffer],
        );
        segs = res.segments;
      } catch (err) {
        if (shouldStop()) return false;
        if (!timedOut) throw err;
        m.skipped = (m.skipped || 0) + 1; // give up on this window only
      } finally { clearTimeout(timer); }
    }
    const lastKey = m.segments.length ? key(m.segments[m.segments.length - 1].text) : '';
    // a lone "Ciao!" or "Grazie." in a window that is almost all silence is the model inventing, not a person talking
    const lone = (t) => sp.speech < 4 && /^(ciao|grazie|grazie mille|ok|okay|sì|si|bene|ecco|thank you|thanks|bye)( a tutti)?$/.test(key(t));
    for (const s of dropLoops(segs.filter((x) => !isJunk(x.text) && !lone(x.text)))) {
      const start = pos / SR + toReal(sp.pieces, s.start), end = Math.min(pos / SR + toReal(sp.pieces, s.end), (pos + n) / SR);
      if (end - start < 0.05) continue;
      const prev = m.segments[m.segments.length - 1];
      if (prev && key(s.text) === key(prev.text) && (key(s.text) === lastKey || key(s.text).split(' ').length >= 4)) continue; // same line again across a window edge
      m.segments.push({ id: prev ? prev.id + 1 : 1, start, end, text: s.text, spk: 0, slide: null });
    }
    pos += n;
    m.transcribedSamples = pos;
    await db.putMeeting(m);
    const r = n / SR / Math.max(0.05, (performance.now() - tWin) / 1000);
    rate = rate ? rate * 0.8 + Math.min(r, rate * 4) * 0.2 : r;
    onStatus({ phase: 'transcribe', pct: pos / m.samples, eta: (m.samples - pos) / SR / Math.max(rate, 0.01), rate, step: n / m.samples });
  }
  return true;
}

// Whisper hallucinates stock phrases on silence. Drop the obvious ones.
function isJunk(t) {
  const s = t.trim().toLowerCase();
  if (!s || /^[\s.\-–…!?,]*$/.test(s)) return true;
  if (/^\[.*\]$|^\(.*\)$/.test(s)) return true; // [BLANK_AUDIO], (music)
  return /^(thanks for watching|thank you for watching|sottotitoli (creati|e revisione|a cura)|subtitles by|grazie per la visione|grazie per l'attenzione e alla prossima|iscriviti al canale)/.test(s) || /amara\.org/.test(s);
}
