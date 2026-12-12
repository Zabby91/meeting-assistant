// Use a transcript that already exists instead of running Whisper:
//  - Voice Memos stores one inside the .m4a, with a time for every word (read by audio-import.js);
//  - or the person pastes plain text, which gets approximate times from where speech occurs in the audio.
import { readPcm, SR } from './db.js';
import { speechOnly } from './transcribe.js';

// Voice Memos JSON -> [{ text, t0, t1 }]
export function wordsFromTsrp(json) {
  const as = json && json.attributedString; if (!as) return [];
  const runs = Array.isArray(as) ? as : as.runs; if (!Array.isArray(runs)) return [];
  const table = Array.isArray(as.attributeTable) ? as.attributeTable : null;
  const words = [];
  for (let i = 0; i < runs.length; i++) {
    if (typeof runs[i] !== 'string') continue;
    const nx = runs[i + 1];
    const attr = typeof nx === 'number' ? table && table[nx] : nx && typeof nx === 'object' ? nx : null;
    const tr = attr && attr.timeRange;
    if (Array.isArray(tr) && tr.length >= 2 && isFinite(tr[0])) words.push({ text: runs[i], t0: +tr[0], t1: +tr[1] });
    else if (words.length) words[words.length - 1].text += runs[i]; // untimed run: glue to the previous word
  }
  return words;
}

// Words -> transcript lines: break at sentence ends, pauses, or when a line gets long.
export function segmentsFromWords(words) {
  const segs = []; let cur = null;
  const close = () => { if (cur && cur.text.trim()) segs.push({ id: segs.length + 1, start: cur.start, end: Math.max(cur.end, cur.start + 0.2), text: cur.text.replace(/\s+/g, ' ').trim(), spk: 0, slide: null }); cur = null; };
  for (const w of words) {
    if (cur && (w.t0 - cur.end > 1.2 || cur.end - cur.start > 14 || cur.text.length > 220)) close();
    if (!cur) cur = { start: w.t0, end: w.t1, text: '' };
    cur.text += w.text; cur.end = Math.max(cur.end, w.t1);
    if (/[.!?…]["')\]]?\s*$/.test(w.text) && cur.text.trim().length > 12) close();
  }
  close();
  return segs;
}

// Pasted text has no times. Spread its sentences over the stretches of the recording that contain speech,
// in proportion to their length. Good to within a few lines; marked as approximate in the app.
// Transcripts from recorder apps (Samsung Voice Recorder, Google Recorder, Teams...) mark who speaks:
//   "Speaker 1 00:12" / "Interlocutore 2 (01:02:03)" on their own line, then the text;
//   or "[00:12] Speaker 1: text", "Speaker 1 (00:12): text", "Mario Rossi 00:12".
// Returns { blocks: [{ who, t, text }], names } or null when the text has no such labels.
const T = '(\\d{1,2}:\\d{2}(?::\\d{2})?)';
const GEN = '((?:speaker|interlocutore|relatore|oratore|parlante|persona|voce|altoparlante|partecipante|participant)\\s*\\d{1,2})';
const NAME = "([A-ZÀ-Ý][\\wÀ-ÿ'.]*(?:\\s+[A-ZÀ-Ý][\\wÀ-ÿ'.]*){0,3})";
const RX = [
  new RegExp('^' + GEN + '\\s*[(\\[]?' + T + '?[)\\]]?\\s*[:\\-–·]?\\s*(.*)$', 'i'), // Speaker 1 00:12 [text]
  new RegExp('^[(\\[]?' + T + '[)\\]]?\\s*[-–·]?\\s*' + GEN + '\\s*[:\\-–]?\\s*(.*)$', 'i'), // 00:12 Speaker 1 [text]
  new RegExp('^[(\\[]?' + T + '[)\\]]?\\s*[-–·]?\\s*' + NAME + '\\s*(?::\\s*(.*))?$'), // [00:12] Mario Rossi: text
  new RegExp('^' + NAME + '\\s*[(\\[]?' + T + '[)\\]]?\\s*(?:[:\\-–]\\s*(.*))?$'), // Mario Rossi 00:12 [: text]
];
const secs = (t) => { if (!t) return null; const p = t.split(':').map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]; };
export function parseLabeled(text) {
  const lines = text.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const blocks = []; let heads = 0;
  for (const l of lines) {
    let h = null, mm;
    if ((mm = l.match(RX[0]))) h = { who: mm[1], t: secs(mm[2]), rest: mm[3] };
    else if ((mm = l.match(RX[1]))) h = { who: mm[2], t: secs(mm[1]), rest: mm[3] };
    else if ((mm = l.match(RX[2])) && (mm[3] || l.length < 50)) h = { who: mm[2], t: secs(mm[1]), rest: mm[3] || '' };
    else if ((mm = l.match(RX[3]))) h = { who: mm[1], t: secs(mm[2]), rest: mm[3] || '' };
    if (h) { heads++; blocks.push({ who: h.who.replace(/\s+/g, ' ').trim(), t: h.t, text: h.rest || '' }); }
    else if (blocks.length) blocks[blocks.length - 1].text += (blocks[blocks.length - 1].text ? ' ' : '') + l;
  }
  const full = blocks.filter((b) => b.text.trim());
  if (heads < 2 || full.length < 2 || new Set(full.map((b) => b.who.toLowerCase())).size < 1) return null;
  return full;
}
// Split text into short tappable units (sentences; very long ones cut every 35 words).
function unitsOf(text) {
  const sents = text.replace(/\n+/g, ' ').match(/[^.!?…]+[.!?…]+["')\]]*|[^.!?…]+$/g)?.map((s) => s.trim()).filter(Boolean) || [];
  const units = [];
  for (const s of sents) { if (s.length <= 240) units.push(s); else { const w = s.split(' '); for (let i = 0; i < w.length; i += 35) units.push(w.slice(i, i + 35).join(' ')); } }
  return units;
}

export async function alignPastedText(m, text, onProgress = () => {}) {
  const lab = parseLabeled(text);
  if (lab) return alignLabeled(m, lab, onProgress);
  const clean = text.replace(/\r/g, '').trim();
  // optional leading timestamps such as "12:34" or "[01:02:03]" are honoured when present on most lines
  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean);
  const stamped = lines.map((l) => l.match(/^\[?(\d{1,2}):(\d{2})(?::(\d{2}))?\]?\s*[-–:]?\s*(.*)$/));
  if (lines.length >= 3 && stamped.filter(Boolean).length >= lines.length * 0.6) {
    const segs = []; let last = null;
    lines.forEach((l, i) => {
      const s = stamped[i];
      if (s && s[4]) { const t = s[3] !== undefined ? +s[1] * 3600 + +s[2] * 60 + +s[3] : +s[1] * 60 + +s[2]; last = { id: segs.length + 1, start: t, end: t + 2, text: s[4], spk: 0, slide: null }; segs.push(last); }
      else if (s && !s[4]) { /* a bare time line: applies to the next text line */ lines[i + 1] = l + ' ' + (lines[i + 1] || ''); stamped[i + 1] = lines[i + 1].match(/^\[?(\d{1,2}):(\d{2})(?::(\d{2}))?\]?\s*[-–:]?\s*(.*)$/); }
      else if (last) last.text += ' ' + l;
    });
    segs.forEach((s, i) => { s.end = Math.min(m.duration, segs[i + 1] ? Math.max(s.start + 0.5, segs[i + 1].start) : s.start + 10); });
    return { segments: segs.filter((s) => s.start <= m.duration + 1), approx: false };
  }
  const units = unitsOf(clean).map((u) => ({ text: u, spk: 0 }));
  if (!units.length) return { segments: [], approx: true };
  return { segments: await spread(m, units, onProgress), approx: true };
}

// Labelled transcript: keep who speaks (as Persona 1, 2... unless the app had real names), and the times when given.
async function alignLabeled(m, blocks, onProgress) {
  const ids = new Map(), names = {};
  for (const b of blocks) {
    const k = b.who.toLowerCase();
    if (!ids.has(k)) { const i = ids.size; ids.set(k, i); if (!new RegExp('^' + GEN + '$', 'i').test(b.who)) names[i] = b.who; }
    b.spk = ids.get(k);
  }
  const timed = blocks.filter((b) => b.t !== null).length >= blocks.length * 0.8;
  let segments;
  if (timed) {
    segments = [];
    blocks.forEach((b, i) => {
      const t0 = b.t ?? (segments.length ? segments[segments.length - 1].end : 0);
      const nb = blocks.slice(i + 1).find((x) => x.t !== null);
      const t1 = Math.max(t0 + 1, nb ? nb.t : Math.min(m.duration || t0 + 10, t0 + Math.max(4, b.text.length / 14)));
      const us = unitsOf(b.text), tot = us.reduce((n, u) => n + u.length + 8, 0) || 1;
      let acc = 0;
      for (const u of us) { const a = t0 + ((t1 - t0) * acc) / tot; acc += u.length + 8; segments.push({ id: segments.length + 1, start: a, end: t0 + ((t1 - t0) * acc) / tot, text: u, spk: b.spk, slide: null }); }
    });
    if (m.duration) segments = segments.filter((s) => s.start <= m.duration + 1);
  } else {
    const units = []; for (const b of blocks) for (const u of unitsOf(b.text)) units.push({ text: u, spk: b.spk });
    segments = await spread(m, units, onProgress);
  }
  // the speakers came with the text: speaker detection must not move them
  for (const s of segments) s.spkManual = true;
  return { segments, approx: !timed, labeled: true, names };
}

// Spread text units over the stretches of the recording that contain speech, in proportion to their length.
async function spread(m, units, onProgress) {
  // where is there speech?
  const pieces = []; let speech = 0;
  for (let pos = 0; pos < m.samples; pos += 30 * SR) {
    const pcm = await readPcm(m, pos, pos + 30 * SR);
    for (const p of speechOnly(pcm).pieces) { pieces.push({ a: (pos + p.o0) / SR, len: p.len / SR, c: speech }); speech += p.len / SR; }
    if ((pos / (30 * SR)) % 20 === 0) { onProgress(pos / m.samples); await new Promise((r) => setTimeout(r)); }
  }
  if (!speech) { pieces.push({ a: 0, len: m.duration, c: 0 }); speech = m.duration; }
  const real = (c) => { let lo = 0, hi = pieces.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (pieces[mid].c <= c) lo = mid; else hi = mid - 1; } const p = pieces[lo]; return p.a + Math.min(p.len, c - p.c); };
  const total = units.reduce((n, u) => n + u.text.length + 8, 0);
  let acc = 0;
  return units.map((u, i) => { const c0 = (acc / total) * speech; acc += u.text.length + 8; const c1 = (acc / total) * speech; return { id: i + 1, start: real(c0), end: Math.max(real(c0) + 0.3, real(c1)), text: u.text, spk: u.spk, slide: null }; });
}
