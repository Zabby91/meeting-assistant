// A name for the meeting worked out on the phone, right after transcription. Claude's reply can later replace it with a better one.
import { hasDeck } from './slides.js';

const STOP = new Set(`the and that this with have from they will what about which when your would there their could should been were just like know think going really yeah okay right well also then than them into over more some very much here want need make made does did doing done still because actually maybe thing things kind sort mean said say says saying look looking get got gets getting can cant dont didnt isnt its it's i'm we're you're that's there's let's lets one two three four five back next slide slides page good great sure thanks thank please sorry yes not for are but you all any our out has had was his her him she who how why where these those each other only even every both being after before again while something anything everything people time today little quite bit lot guys gonna wanna see seen take put use used come came goes went give talk talking point points question questions way much many most
che non per con una uno gli del della delle dei degli nel nella sono come anche più piu questo questa questi queste quello quella essere fare fatto abbiamo avete hanno siamo sei era erano poi però pero quindi allora cioè cioe ecco bene molto tutto tutti tutta tutte cosa cose così cosi dove quando perché perche mentre ancora già gia sempre solo proprio alla alle allo agli dal dalla dai dalle sul sulla sui sulle tra fra mi ti ci vi si lo la le li ne ma se ed io tu lui lei noi voi loro mio tuo suo nostro vostro qui qua adesso ora dopo prima oggi grazie prego scusa okay va vai dai detto dire dico dice fai facciamo possiamo dobbiamo vogliamo deve devo può puo posso volevo c'è ce un il di da in su è e a o ho hai ha`.split(/\s+/));

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// topics, plus the people the app could name: "Revenue, churn and hiring · Renate, Birge"
export function autoTitle(m) {
  const t = topicTitle(m); if (!t) return null;
  const used = new Set((m.segments || []).map((s) => s.spk));
  const who = [...new Set(Object.entries(m.speakers || {}).filter(([k, n]) => used.has(+k) && n && !/^(speaker|persona) \d+$/i.test(n)).map(([, n]) => n))].slice(0, 3);
  return who.length ? `${t} · ${who.join(', ')}` : t;
}
function topicTitle(m) {
  if (hasDeck(m)) {
    const t = ((m.slides[0] && m.slides[0].title) || '').replace(/\s+/g, ' ').trim();
    if (t.length >= 4 && !/^slide \d+$/i.test(t)) return t.slice(0, 60);
    const d = String(m.deckName || '').replace(/\.[a-z0-9]+$/i, '').replace(/[_-]+/g, ' ').trim();
    if (d.length >= 3) return d.slice(0, 60);
  }
  const segs = m.segments || [];
  if (segs.reduce((n, s) => n + s.text.length, 0) < 80) return null;
  // words that come up in many different lines, weighted a little towards longer (more specific) words
  const seen = {}, form = {};
  for (const s of segs) {
    const ws = new Set((s.text.toLowerCase().match(/[\p{L}][\p{L}'’]{3,}/gu) || []).map((w) => w.replace(/[’']s$/, '')).filter((w) => !STOP.has(w)));
    for (const w of ws) { const k = w.replace(/(?<=.{4})(s|es)$/, ''); seen[k] = (seen[k] || 0) + 1; form[k] = form[k] || w; }
  }
  const top = Object.keys(seen).filter((k) => seen[k] >= 2).sort((a, b) => seen[b] * Math.min(b.length, 9) - seen[a] * Math.min(a.length, 9)).slice(0, 3).map((k) => form[k]);
  if (top.length < 2) return null;
  return cap(top.length === 3 ? `${top[0]}, ${top[1]} e ${top[2]}` : `${top[0]} e ${top[1]}`);
}

// The title Claude put in its reply ({"title": "...", "tasks": [...]}), if any.
export function titleFromReply(text) {
  const clean = text.replace(/[“”]/g, '"');
  const cut = clean.search(/"tasks"\s*:/);
  const m = (cut > 0 ? clean.slice(0, cut) : '').match(/"title"\s*:\s*"((?:[^"\\]|\\.){3,90})"/);
  if (!m) return null;
  try { return JSON.parse('"' + m[1] + '"').trim() || null; } catch { return m[1].trim(); }
}

// The summary Claude put in its reply ({"title", "summary": ["...", "..."], "tasks"}): an array of short sentences, or null.
export function summaryFromReply(text) {
  const clean = text.replace(/[“”]/g, '"');
  const a = clean.search(/"summary"\s*:/); if (a < 0) return null;
  const rest = clean.slice(a).replace(/^"summary"\s*:\s*/, '');
  try {
    if (rest[0] === '[') { const v = JSON.parse(rest.slice(0, rest.indexOf(']') + 1)); const out = v.map((x) => String(x).trim()).filter(Boolean); return out.length ? out.slice(0, 10) : null; }
    const m = rest.match(/^"((?:[^"\\]|\\.)*)"/); if (!m) return null;
    const t = JSON.parse('"' + m[1] + '"').trim(); return t ? t.split(/\n+|(?<=[.!?])\s+(?=[A-ZÀ-Ý])/).map((x) => x.trim()).filter(Boolean) : null;
  } catch { return null; }
}
