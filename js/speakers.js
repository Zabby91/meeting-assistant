// Rough on-device speaker detection: voice features per transcript segment, then clustering.
import { readPcm, SR } from './db.js';
import { call } from './transcribe.js';

// ---- MFCC + pitch features -------------------------------------------------
const NFFT = 512, FRAME = 400, HOP = 160, NMEL = 26, NCEP = 13;
let melFb = null, hamming = null, dctT = null;

function init() {
  if (melFb) return;
  hamming = new Float32Array(FRAME);
  for (let i = 0; i < FRAME; i++) hamming[i] = 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME - 1));
  const mel = (f) => 2595 * Math.log10(1 + f / 700), inv = (m) => 700 * (10 ** (m / 2595) - 1);
  const lo = mel(80), hi = mel(7600);
  const pts = [];
  for (let i = 0; i < NMEL + 2; i++) pts.push(Math.floor(((NFFT + 1) * inv(lo + ((hi - lo) * i) / (NMEL + 1))) / SR));
  melFb = [];
  for (let m = 1; m <= NMEL; m++) {
    const f = [];
    for (let k = pts[m - 1]; k < pts[m]; k++) f.push([k, (k - pts[m - 1]) / Math.max(1, pts[m] - pts[m - 1])]);
    for (let k = pts[m]; k < pts[m + 1]; k++) f.push([k, (pts[m + 1] - k) / Math.max(1, pts[m + 1] - pts[m])]);
    melFb.push(f);
  }
  dctT = [];
  for (let c = 0; c < NCEP; c++) { const r = new Float32Array(NMEL); for (let m = 0; m < NMEL; m++) r[m] = Math.cos((Math.PI * c * (m + 0.5)) / NMEL); dctT.push(r); }
}

function fftMag(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

function pitchOf(x, at) {
  // Autocorrelation pitch estimate on a 40 ms frame, 70-350 Hz.
  const N = 640; if (at + N > x.length) return 0;
  let e = 0; for (let i = 0; i < N; i++) e += x[at + i] * x[at + i];
  if (e < 1e-4) return 0;
  let best = 0, bestLag = 0;
  for (let lag = 46; lag <= 228; lag++) {
    let s = 0; for (let i = 0; i < N - lag; i += 2) s += x[at + i] * x[at + i + lag];
    s = (s * 2) / e;
    if (s > best) { best = s; bestLag = lag; }
  }
  return best > 0.35 ? SR / bestLag : 0;
}

export function voiceFeatures(x) {
  init();
  const frames = [];
  const re = new Float32Array(NFFT), im = new Float32Array(NFFT);
  for (let at = 0; at + FRAME <= x.length; at += HOP) {
    re.fill(0); im.fill(0);
    let e = 0;
    for (let i = 0; i < FRAME; i++) { const v = (x[at + i] - 0.97 * (at + i ? x[at + i - 1] : 0)) * hamming[i]; re[i] = v; e += v * v; }
    fftMag(re, im);
    const c = new Float32Array(NCEP);
    const logm = new Float32Array(NMEL);
    for (let m = 0; m < NMEL; m++) { let s = 0; for (const [k, w] of melFb[m]) s += w * (re[k] * re[k] + im[k] * im[k]); logm[m] = Math.log(s + 1e-10); }
    for (let k = 0; k < NCEP; k++) { let s = 0; for (let m = 0; m < NMEL; m++) s += dctT[k][m] * logm[m]; c[k] = s; }
    frames.push({ e, c });
  }
  if (frames.length < 10) return null;
  // keep the louder (voiced-ish) half of the frames
  const es = frames.map((f) => f.e).sort((a, b) => a - b);
  const thr = es[Math.floor(es.length * 0.4)];
  const keep = frames.filter((f) => f.e >= thr);
  const mean = new Float32Array(NCEP - 1), sd = new Float32Array(NCEP - 1);
  for (const f of keep) for (let k = 1; k < NCEP; k++) mean[k - 1] += f.c[k] / keep.length;
  for (const f of keep) for (let k = 1; k < NCEP; k++) sd[k - 1] += (f.c[k] - mean[k - 1]) ** 2 / keep.length;
  const ps = [];
  for (let at = 0; at + 640 <= x.length; at += 480) { const p = pitchOf(x, at); if (p) ps.push(p); }
  ps.sort((a, b) => a - b);
  const f0 = ps.length >= 3 ? Math.log2(ps[ps.length >> 1]) : NaN;
  return { mean, sd: sd.map(Math.sqrt), f0 };
}

// ---- clustering --------------------------------------------------------------
function dist(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2; return Math.sqrt(s); }

function kmeans(X, k, seed = 1) {
  let rnd = seed; const rand = () => ((rnd = (rnd * 1664525 + 1013904223) >>> 0) / 4294967296);
  const cents = [X[Math.floor(rand() * X.length)]];
  while (cents.length < k) { // k-means++
    const d = X.map((x) => Math.min(...cents.map((c) => dist(x, c))) ** 2);
    let r = rand() * d.reduce((a, b) => a + b, 0), i = 0;
    while (i < d.length - 1 && (r -= d[i]) > 0) i++;
    cents.push(X[i]);
  }
  let lab = new Array(X.length).fill(0), C = cents.map((c) => Array.from(c));
  for (let it = 0; it < 40; it++) {
    let changed = false;
    X.forEach((x, i) => { let b = 0, bd = Infinity; C.forEach((c, j) => { const d = dist(x, c); if (d < bd) { bd = d; b = j; } }); if (lab[i] !== b) { lab[i] = b; changed = true; } });
    C = C.map((c, j) => { const mem = X.filter((_, i) => lab[i] === j); if (!mem.length) return c; return c.map((_, d) => mem.reduce((s, x) => s + x[d], 0) / mem.length); });
    if (!changed) break;
  }
  let inertia = 0; X.forEach((x, i) => (inertia += dist(x, C[lab[i]]) ** 2));
  return { lab, C, inertia };
}

function silhouette(X, lab, k) {
  if (k < 2) return 0;
  const idx = X.length > 250 ? X.map((_, i) => i).filter((i) => i % Math.ceil(X.length / 250) === 0) : X.map((_, i) => i);
  let tot = 0;
  for (const i of idx) {
    const sums = new Array(k).fill(0), cnt = new Array(k).fill(0);
    for (const j of idx) if (j !== i) { sums[lab[j]] += dist(X[i], X[j]); cnt[lab[j]]++; }
    const a = cnt[lab[i]] ? sums[lab[i]] / cnt[lab[i]] : 0;
    let b = Infinity; for (let c = 0; c < k; c++) if (c !== lab[i] && cnt[c]) b = Math.min(b, sums[c] / cnt[c]);
    if (b === Infinity) continue;
    tot += (b - a) / Math.max(a, b, 1e-9);
  }
  return tot / idx.length;
}

export function cluster(X, wantK = 0) {
  if (X.length < 2) return { lab: X.map(() => 0), C: X.length ? [Array.from(X[0])] : [], k: 1 };
  const run = (k) => { let best = null; for (let s = 1; s <= 5; s++) { const r = kmeans(X, k, s * 7919); if (!best || r.inertia < best.inertia) best = r; } return best; };
  if (wantK) { const k = Math.min(wantK, X.length); return { ...run(k), k }; }
  let best = { ...run(1), k: 1 }, bestS = 0.12; // need a clear separation to claim >1 speaker
  for (let k = 2; k <= Math.min(6, Math.floor(X.length / 3)); k++) {
    const r = run(k);
    const sizes = new Array(k).fill(0); r.lab.forEach((l) => sizes[l]++);
    if (Math.min(...sizes) < Math.max(2, X.length * 0.03)) continue;
    const s = silhouette(X, r.lab, k);
    if (s > bestS + 0.01) { bestS = s; best = { ...r, k }; }
  }
  return best;
}

// ---- main entry --------------------------------------------------------------
export async function detectSpeakers(m, { count = 0, neural = false } = {}, onStatus = () => {}) {
  const segs = m.segments;
  const vecs = new Array(segs.length).fill(null);
  let usedNeural = false;
  if (neural) {
    try {
      const clips = [], map = [];
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i]; if (s.end - s.start < 0.8) continue;
        clips.push(await readPcm(m, s.start * SR, Math.min(s.end, s.start + 8) * SR)); map.push(i);
      }
      const res = await call({ cmd: 'embed', clips }, (ev) => {
        if (ev.type === 'download') onStatus({ phase: 'download', pct: ev.loaded / ev.total });
        if (ev.type === 'progress') onStatus({ phase: 'speakers', pct: ev.done / ev.total });
      });
      res.embeddings.forEach((e, j) => { const n = Math.hypot(...e) || 1; vecs[map[j]] = e.map((v) => v / n); });
      usedNeural = true;
    } catch (err) { console.warn('Neural speaker model failed, using basic voice features', err); }
  }
  if (!usedNeural) {
    const feats = [];
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      const pcm = await readPcm(m, s.start * SR, Math.min(s.end, s.start + 12) * SR);
      feats.push(pcm.length >= SR * 0.5 ? voiceFeatures(pcm) : null);
      if (i % 10 === 0) { onStatus({ phase: 'speakers', pct: i / segs.length }); await new Promise((r) => setTimeout(r)); }
    }
    // z-score each dimension; pitch gets extra weight (strong cue when present)
    const ok = feats.filter(Boolean);
    if (ok.length) {
      const f0s = ok.map((f) => f.f0).filter((v) => !isNaN(v));
      const f0m = f0s.length ? f0s.reduce((a, b) => a + b, 0) / f0s.length : 0;
      const raw = feats.map((f) => (f ? [...f.mean, ...Array.from(f.sd).map((v) => v * 0.5), isNaN(f.f0) ? f0m : f.f0] : null));
      const D = raw.find(Boolean).length;
      const mu = new Array(D).fill(0), sg = new Array(D).fill(0), n = ok.length;
      raw.forEach((r) => r && r.forEach((v, d) => (mu[d] += v / n)));
      raw.forEach((r) => r && r.forEach((v, d) => (sg[d] += (v - mu[d]) ** 2 / n)));
      raw.forEach((r, i) => { if (r) vecs[i] = r.map((v, d) => ((v - mu[d]) / (Math.sqrt(sg[d]) || 1)) * (d === D - 1 ? 2.5 : d >= 12 ? 0.5 : 1)); });
    }
  }
  // cluster on the longer segments, then assign the rest
  const longIdx = segs.map((s, i) => i).filter((i) => vecs[i] && segs[i].end - segs[i].start >= 1.5);
  const baseIdx = longIdx.length >= 4 ? longIdx : segs.map((s, i) => i).filter((i) => vecs[i]);
  if (!baseIdx.length) { segs.forEach((s) => (s.spk = 0)); return 1; }
  const res = cluster(baseIdx.map((i) => vecs[i]), count);
  // order speakers by first appearance
  const order = []; baseIdx.forEach((i, j) => { if (!order.includes(res.lab[j])) order.push(res.lab[j]); });
  const C = order.map((o) => res.C[o]);
  let prev = 0;
  segs.forEach((s, i) => {
    if (s.spkManual) { prev = s.spk; return; }
    if (!vecs[i]) { s.spk = prev; return; }
    let b = 0, bd = Infinity; C.forEach((c, j) => { const d = dist(vecs[i], c); if (d < bd) { bd = d; b = j; } });
    s.spk = b; prev = b;
  });
  // smooth: a very short segment sandwiched between the same speaker follows them
  for (let i = 1; i < segs.length - 1; i++) {
    const s = segs[i];
    if (!s.spkManual && s.end - s.start < 1.2 && segs[i - 1].spk === segs[i + 1].spk && s.start - segs[i - 1].end < 1) s.spk = segs[i - 1].spk;
  }
  m.speakers = m.speakers || {};
  for (let j = 0; j < C.length; j++) if (!m.speakers[j]) m.speakers[j] = 'Speaker ' + (j + 1);
  m.speakerMethod = usedNeural ? 'neural' : 'basic';
  return C.length;
}
