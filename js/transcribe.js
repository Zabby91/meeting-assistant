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
    for (const w of waits.values()) w.reject(new Error(e.message || 'Worker crashed'));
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

export function resetWorker() { try { worker?.terminate(); } catch {} worker = null; waits.clear(); }

const WINDOW_S = 90;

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

export async function transcribeMeeting(m, settings, onStatus, shouldStop = () => false) {
  m.segments = m.segments || [];
  let pos = m.transcribedSamples || 0;
  const t0 = performance.now();
  const startPos = pos;
  while (pos < m.samples) {
    if (shouldStop()) return false;
    const last = pos + WINDOW_S * SR >= m.samples;
    let pcm = await readPcm(m, pos, pos + WINDOW_S * SR);
    if (!last) pcm = pcm.subarray(0, quietCut(pcm));
    const n = pcm.length;
    let peak = 0; for (let i = 0; i < n; i += 16) { const a = Math.abs(pcm[i]); if (a > peak) peak = a; }
    if (peak < 0.004) { pos += n; m.transcribedSamples = pos; onStatus({ phase: 'transcribe', pct: pos / m.samples }); continue; }
    const send = new Float32Array(pcm); // own buffer for transfer
    const res = await call(
      { cmd: 'transcribe', audio: send, model: settings.model, language: settings.language, preferGpu: settings.gpu !== false },
      (ev) => {
        if (ev.type === 'download') onStatus({ phase: 'download', pct: ev.loaded / ev.total });
        if (ev.type === 'device') m.asrDevice = ev.device;
        if (ev.type === 'stage' && ev.threads) m.asrThreads = ev.threads;
      },
      [send.buffer],
    );
    const off = pos / SR;
    for (const s of res.segments) {
      if (isJunk(s.text)) continue;
      const end = Math.min(s.end, n / SR);
      if (end - s.start < 0.05) continue;
      m.segments.push({ id: m.segments.length ? m.segments[m.segments.length - 1].id + 1 : 1, start: off + s.start, end: off + end, text: s.text, spk: 0, slide: null });
    }
    pos += n;
    m.transcribedSamples = pos;
    await db.putMeeting(m);
    const rate = (pos - startPos) / SR / ((performance.now() - t0) / 1000);
    onStatus({ phase: 'transcribe', pct: pos / m.samples, eta: (m.samples - pos) / SR / Math.max(rate, 0.01), rate });
  }
  return true;
}

// Whisper hallucinates stock phrases on silence. Drop the obvious ones.
function isJunk(t) {
  const s = t.trim().toLowerCase();
  if (!s || /^[\s.\-–…!?,]*$/.test(s)) return true;
  if (/^\[.*\]$|^\(.*\)$/.test(s)) return true; // [BLANK_AUDIO], (music)
  return /^(thanks for watching|thank you for watching|sottotitoli (creati|e revisione)|subtitles by)/.test(s);
}
