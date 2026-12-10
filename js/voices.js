// Saved voices: voice prints kept on the phone and matched against the speakers of every new meeting.
import { db, readPcm, SR } from './db.js';
import { call } from './transcribe.js';

// Cosine similarity needed to accept a match. Higher = fewer wrong names, more misses.
export const MATCH = 0.82;

const norm = (v) => { const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
function meanVec(vs) { const o = new Array(vs[0].length).fill(0); for (const v of vs) { const u = norm(v); for (let i = 0; i < o.length; i++) o[i] += u[i]; } return norm(o); }

async function embed(clips, onStatus = () => {}) {
  const res = await call({ cmd: 'embed', clips }, (ev) => {
    if (ev.type === 'download') onStatus({ phase: 'voicemodel', pct: ev.loaded / ev.total });
    if (ev.type === 'progress') onStatus({ phase: 'voices', pct: ev.done / ev.total });
  });
  return res.embeddings;
}

// Pick the clearest stretches of each speaker: the longest lines, a few seconds each.
async function clipsFor(m, spk) {
  let segs = m.segments.filter((s) => s.spk === spk && s.end - s.start >= 1.5);
  if (segs.length < 2) segs = m.segments.filter((s) => s.spk === spk && s.end - s.start >= 0.8);
  segs = [...segs].sort((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 6);
  const clips = [];
  for (const s of segs) { const c = await readPcm(m, s.start * SR, Math.min(s.end, s.start + 6) * SR); if (c.length >= SR * 0.8) clips.push(c); }
  return clips;
}

// One voice print per speaker of the meeting (cached on the meeting).
export async function speakerVectors(m, spks, onStatus) {
  m.spkVecs = m.spkVecs || {};
  const need = spks.filter((k) => !m.spkVecs[k]);
  const all = [], owner = [];
  for (const k of need) for (const c of await clipsFor(m, k)) { all.push(c); owner.push(k); }
  if (all.length) {
    const embs = await embed(all, onStatus);
    for (const k of need) { const mine = embs.filter((_, i) => owner[i] === k); if (mine.length) m.spkVecs[k] = meanVec(mine); }
  }
  return m.spkVecs;
}

// Name the meeting's speakers from the saved voices. Returns how many were recognised.
export async function identifySpeakers(m, onStatus = () => {}) {
  const voices = (await db.listVoices()).filter((v) => v.vec);
  m.speakerVoice = {}; m.voiceScore = {}; delete m.meSpk;
  if (!voices.length || !(m.segments || []).length) return 0;
  const spks = [...new Set(m.segments.map((s) => s.spk))];
  m.spkVecs = {};
  const vecs = await speakerVectors(m, spks, onStatus);
  const pairs = [];
  for (const k of spks) if (vecs[k]) for (const v of voices) pairs.push({ k, v, score: cos(vecs[k], v.vec) });
  pairs.sort((a, b) => b.score - a.score);
  const usedK = new Set(), usedV = new Set(); let n = 0;
  m.speakers = m.speakers || {};
  for (const p of pairs) {
    if (p.score < MATCH) break;
    if (usedK.has(p.k) || usedV.has(p.v.id)) continue;
    usedK.add(p.k); usedV.add(p.v.id); n++;
    m.speakers[p.k] = p.v.name; m.speakerVoice[p.k] = p.v.id; m.voiceScore[p.k] = +p.score.toFixed(2);
    if (p.v.me) m.meSpk = p.k;
  }
  // best near-miss per unmatched speaker, shown as a hint for tuning
  m.voiceNear = {};
  for (const p of pairs) if (!usedK.has(p.k) && m.voiceNear[p.k] === undefined) m.voiceNear[p.k] = { name: p.v.name, score: +p.score.toFixed(2) };
  return n;
}

async function upsert(name, vec, me) {
  const voices = await db.listVoices();
  let v = voices.find((x) => x.name.toLowerCase() === name.toLowerCase());
  if (v && v.vec) { const n = Math.min(v.n || 1, 8); v.vec = norm(v.vec.map((x, i) => x * n + vec[i])); v.n = (v.n || 1) + 1; }
  else v = Object.assign(v || { id: 'v' + Date.now().toString(36), name }, { vec, n: 1 });
  v.updatedAt = Date.now();
  if (me) { v.me = true; for (const o of voices) if (o.me && o.id !== v.id) { o.me = false; await db.putVoice(o); } }
  await db.putVoice(v);
  return v;
}

// Save a speaker of this meeting as a voice for all future meetings.
export async function rememberSpeaker(m, spk, name, me, onStatus) {
  const vecs = await speakerVectors(m, [spk], onStatus);
  if (!vecs[spk]) throw new Error('not enough clear speech from this person yet');
  const v = await upsert(name, vecs[spk], me);
  m.speakerVoice = m.speakerVoice || {}; m.speakerVoice[spk] = v.id;
  if (me) m.meSpk = spk;
  return v;
}

// Save a voice from a freshly recorded sample.
export async function enrollSample(name, pcm, me, onStatus) {
  const clips = [];
  for (let i = 0; i + SR * 3 <= pcm.length; i += SR * 5) clips.push(pcm.slice(i, Math.min(pcm.length, i + SR * 5)));
  if (!clips.length) throw new Error('the sample is too short');
  return upsert(name, meanVec(await embed(clips, onStatus)), me);
}
