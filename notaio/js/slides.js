// Deck import (PDF / PPTX), slide photos, and linking transcript segments to slides.
import { db } from './db.js';

export function getSlides(m) {
  if (m.slides && m.slides.length) return m.slides;
  // No deck: every photo taken during the meeting is its own slide.
  return (m.marks || []).filter((k) => k.img).map((k, i) => ({ n: i + 1, title: 'Photo ' + (i + 1), text: '', img: k.img, source: 'photo', t: k.t }));
}
export const hasDeck = (m) => !!(m.slides && m.slides.length);

async function canvasBlob(canvas, q = 0.72) {
  return new Promise((res) => canvas.toBlob(res, 'image/jpeg', q));
}

// Keep the file as it was uploaded, so it can be handed to Claude later (share sheet or download).
async function keepOriginal(m, file) {
  try {
    if (file.size > 60e6) { await db.deleteBlob(`${m.id}/deck`); m.deckFile = null; return; }
    await db.putBlob(`${m.id}/deck`, file);
    m.deckFile = { key: `${m.id}/deck`, name: file.name, type: file.type || (/\.pptx$/i.test(file.name) ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation' : 'application/pdf'), size: file.size };
  } catch (e) { console.warn('could not keep the original document', e); m.deckFile = null; }
}

export async function importPdf(m, file, onProgress = () => {}) {
  const pdfjs = await import('../vendor/pdf.min.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;
  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
  const slides = [];
  for (let n = 1; n <= doc.numPages; n++) {
    onProgress(n / doc.numPages);
    const page = await doc.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: Math.min(2, 900 / base.width) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp, canvas }).promise;
    const key = `${m.id}/slide/${n}`;
    await db.putBlob(key, await canvasBlob(canvas));
    canvas.width = canvas.height = 0;
    const tc = await page.getTextContent();
    const items = tc.items.filter((it) => it.str && it.str.trim());
    // group into lines by y position
    const lines = [];
    for (const it of items) {
      const y = Math.round(it.transform[5]);
      let line = lines.find((l) => Math.abs(l.y - y) < 3);
      if (!line) { line = { y, h: 0, parts: [] }; lines.push(line); }
      line.parts.push(it.str); line.h = Math.max(line.h, it.height || 0);
    }
    lines.sort((a, b) => b.y - a.y);
    const texts = lines.map((l) => ({ h: l.h, s: l.parts.join(' ').replace(/\s+/g, ' ').trim() })).filter((l) => l.s);
    // title = largest text in the top part of the page, else first line
    const top = texts.slice(0, Math.max(1, Math.ceil(texts.length / 2)));
    const big = top.reduce((a, b) => (b.h > a.h * 1.05 ? b : a), top[0] || { s: '' });
    slides.push({ n, title: (big.s || texts[0]?.s || `Slide ${n}`).slice(0, 120), text: texts.map((l) => l.s).join('\n'), img: key, source: 'pdf' });
    page.cleanup();
  }
  await doc.destroy();
  m.slides = slides; m.deckName = file.name;
  await keepOriginal(m, file);
  await db.putMeeting(m);
}

export async function importPptx(m, file) {
  if (!window.JSZip) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'vendor/jszip.min.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
  const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
  const xml = async (p) => { const f = zip.file(p); return f ? new DOMParser().parseFromString(await f.async('string'), 'application/xml') : null; };
  const pres = await xml('ppt/presentation.xml');
  const rels = await xml('ppt/_rels/presentation.xml.rels');
  if (!pres || !rels) throw new Error('Non sembra un file PowerPoint.');
  const relMap = {};
  for (const r of rels.getElementsByTagName('Relationship')) relMap[r.getAttribute('Id')] = r.getAttribute('Target');
  const ids = [...pres.getElementsByTagName('p:sldId')].map((e) => e.getAttribute('r:id'));
  const slides = [];
  for (let i = 0; i < ids.length; i++) {
    let target = relMap[ids[i]] || '';
    target = target.startsWith('/') ? target.slice(1) : 'ppt/' + target;
    const sx = await xml(target);
    if (!sx) continue;
    let title = '';
    const lines = [];
    for (const sp of sx.getElementsByTagName('p:sp')) {
      const ph = sp.getElementsByTagName('p:ph')[0];
      const isTitle = ph && /title/i.test(ph.getAttribute('type') || '');
      const paras = [...sp.getElementsByTagName('a:p')].map((p) => [...p.getElementsByTagName('a:t')].map((t) => t.textContent).join('').trim()).filter(Boolean);
      if (isTitle && !title) title = paras.join(' ');
      lines.push(...paras);
    }
    // text inside tables / graphic frames
    for (const gf of sx.getElementsByTagName('p:graphicFrame')) {
      for (const p of gf.getElementsByTagName('a:p')) { const s = [...p.getElementsByTagName('a:t')].map((t) => t.textContent).join('').trim(); if (s) lines.push(s); }
    }
    slides.push({ n: i + 1, title: (title || lines[0] || `Slide ${i + 1}`).slice(0, 120), text: lines.join('\n'), img: null, source: 'pptx' });
  }
  if (!slides.length) throw new Error('Nessuna pagina trovata in questo file.');
  m.slides = slides; m.deckName = file.name;
  await keepOriginal(m, file);
  await db.putMeeting(m);
}

// ---- linking -----------------------------------------------------------------
const NUMW = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  uno: 1, due: 2, tre: 3, quattro: 4, cinque: 5, sei: 6, sette: 7, otto: 8, nove: 9, dieci: 10, undici: 11, dodici: 12, tredici: 13, quattordici: 14, quindici: 15, sedici: 16, diciassette: 17, diciotto: 18, diciannove: 19, venti: 20 };
const NUM = '(\\d{1,3}|' + Object.keys(NUMW).join('|') + ')';
const RE_ABS = new RegExp('\\b(?:slides?|page|pagina|diapositiva|chart|tavola)\\s+(?:number\\s+|numero\\s+|n\\.?\\s*|#\\s*)?' + NUM + '\\b', 'gi');
const RE_NEXT = /\b(next (slide|page|one)|following slide|move on to the next|prossima (slide|pagina|diapositiva)|slide successiva|pagina successiva|(andiamo|vai|passiamo) (avanti|alla prossima))\b/i;
const RE_PREV = /\b(previous (slide|page)|(go|going) back (one|a) (slide|page)|back to the previous|slide precedente|pagina precedente|torniamo (indietro|alla precedente))\b/i;

const STOP = new Set('the and for that this with from have will your about what when which were been their there would could should into than then them they also just like more some very only over such make made need want going really think know here well much many most does done each other these those because while where slide slides page next della delle degli dello nella nelle sono come anche questo questa questi queste quello quella essere fare fatto molto tutto tutti ogni cosa così però quindi allora perché dove quando abbiamo avete hanno siamo ancora sempre solo dopo prima deve devono possiamo'.split(' '));
function tokens(s) {
  return (s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').match(/[a-z0-9]{4,}/g) || []).filter((w) => !STOP.has(w));
}

export function linkSlides(m) {
  const slides = getSlides(m), segs = m.segments || [];
  const deck = hasDeck(m);
  const N = deck ? slides.length : 999;
  const valid = (n) => Number.isFinite(n) && n >= 1 && n <= N;
  // explicit events: photos / manual markers / manual corrections
  const ev = [];
  let photoNo = 0;
  for (const k of [...(m.marks || [])].sort((a, b) => a.t - b.t)) {
    if (k.img) photoNo++;
    const n = deck ? k.slide : k.img ? photoNo : k.slide;
    if (valid(n)) ev.push({ t: k.t, slide: n, src: k.img ? 'photo' : 'marker' });
  }
  segs.forEach((s) => { if (s.slideManual && valid(s.slide)) ev.push({ t: s.start, slide: s.slide, src: 'manual' }); });
  ev.sort((a, b) => a.t - b.t);
  const photoOnly = !deck && photoNo > 0;

  // text index for matching (deck with text only)
  let idf = null, slideTok = null;
  if (deck) {
    slideTok = slides.map((s) => new Set(tokens(s.title + ' ' + s.title + ' ' + s.text)));
    const df = {};
    slideTok.forEach((set) => set.forEach((w) => (df[w] = (df[w] || 0) + 1)));
    idf = (w) => Math.log(1 + slides.length / (df[w] || 0.5));
  }
  const textMatch = (i) => {
    if (!deck) return null;
    const ws = new Set();
    for (let j = Math.max(0, i - 1); j <= Math.min(segs.length - 1, i + 1); j++) tokens(segs[j].text).forEach((w) => ws.add(w));
    if (ws.size < 3) return null;
    let best = -1, bs = 0, second = 0;
    slideTok.forEach((set, k) => {
      let sc = 0, hits = 0; ws.forEach((w) => { if (set.has(w)) { sc += idf(w); hits++; } });
      if (hits < 2) sc = 0;
      if (sc > bs) { second = bs; bs = sc; best = k; } else if (sc > second) second = sc;
    });
    return best >= 0 && bs >= 3 && bs >= second * 1.4 ? slides[best].n : null;
  };

  let cur = null, curSrc = null, ei = 0, lastExplicitT = -1e9;
  segs.forEach((s, i) => {
    while (ei < ev.length && ev[ei].t <= s.start + 0.5) { cur = ev[ei].slide; curSrc = ev[ei].src; lastExplicitT = ev[ei].t; ei++; }
    if (s.slideManual) { cur = s.slide; curSrc = 'manual'; s.slideSrc = 'manual'; return; }
    // spoken cues
    let m1, abs = null; RE_ABS.lastIndex = 0;
    while ((m1 = RE_ABS.exec(s.text))) { const n = /^\d/.test(m1[1]) ? +m1[1] : NUMW[m1[1].toLowerCase()]; if (valid(n)) abs = n; }
    if (photoOnly) { /* photos are numbered in the order taken, not by deck slide number: only the photos decide */ }
    else if (abs) { cur = abs; curSrc = 'spoken'; }
    else if (RE_NEXT.test(s.text) && cur && valid(cur + 1)) { cur += 1; curSrc = 'spoken'; }
    else if (RE_PREV.test(s.text) && cur && valid(cur - 1)) { cur -= 1; curSrc = 'spoken'; }
    else if (deck && s.start - lastExplicitT > 45 && (curSrc === null || curSrc === 'text' || curSrc === 'spoken')) {
      // no hard evidence nearby: let slide text decide
      const t = textMatch(i);
      if (t) { cur = t; curSrc = 'text'; }
    }
    s.slide = cur; s.slideSrc = cur ? curSrc : null;
  });
  // when each slide was first on screen
  const first = {};
  segs.forEach((s) => { if (s.slide && first[s.slide] === undefined) first[s.slide] = s.start; });
  m.slideFirst = first;
}

export function slideAt(m, t) {
  const segs = m.segments || [];
  let best = null;
  for (const s of segs) { if (s.start <= t + 0.5) best = s; else break; }
  return best ? best.slide : null;
}
