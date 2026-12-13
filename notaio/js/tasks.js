// Task extraction by copy/paste: build a prompt for Claude, parse the reply back into tasks.
import { getSlides, slideAt } from './slides.js';

export function fmtTime(t) {
  t = Math.max(0, Math.floor(t));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return (h ? String(h).padStart(2, '0') + ':' : '') + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}
const fmtFull = (t) => { t = Math.max(0, Math.floor(t)); return [Math.floor(t / 3600), Math.floor((t % 3600) / 60), t % 60].map((v) => String(v).padStart(2, '0')).join(':'); };

export function parseTime(v) {
  if (typeof v === 'number') return v;
  if (!v) return null;
  const mm = String(v).match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!mm) { const n = parseFloat(v); return isNaN(n) ? null : n; }
  return mm[3] !== undefined ? +mm[1] * 3600 + +mm[2] * 60 + +mm[3] : +mm[1] * 60 + +mm[2];
}

const LEGAL = '- The subject is legal: Italian notarial, corporate and civil law. The transcript was made by automatic speech recognition, which often mis-hears legal terms (for example "rogito", "usufrutto", "nuda proprietà", "atto di citazione", "s.r.l.", article numbers, names of parties). Read every line in that light, fix mis-hearings using the context and the documents, and use the correct legal terms. If a term stays doubtful, say so instead of guessing. Words followed by [?] in the transcript are uncertain: if you use them, copy them exactly and keep the [?] right after them.';
// Words Claude was unsure of are stored as {?guess?} until Filippo checks them.
export const DOUBT = /\{\?([\s\S]*?)\?\}/g;
export const plain = (t, mark = true) => String(t || '').replace(DOUBT, mark ? '$1 [?]' : '$1');
function transcriptLines(m, L) {
  L.push('=== TRANSCRIPT ===');
  let last = null;
  for (const s of m.segments || []) {
    const spk = (m.speakers && m.speakers[s.spk]) || 'Persona ' + (s.spk + 1);
    const tag = s.slide ? ` {slide ${s.slide}}` : '';
    // merge consecutive lines of the same speaker and slide to keep the prompt short
    if (last && last.spk === s.spk && last.slide === s.slide && s.start - last.t0 < 30) { L[L.length - 1] += ' ' + plain(s.text); continue; }
    L.push(`[${fmtFull(s.start)}] ${spk}${tag}: ${plain(s.text)}`);
    last = { spk: s.spk, slide: s.slide, t0: s.start };
  }
}
// Third-person minutes (verbale) of the meeting, as plain text.
export function buildVerbalePrompt(m) {
  const L = [];
  L.push('Below is the transcript of a meeting' + named(m) + '. I am Filippo, an Italian notary. Rewrite it as a "verbale" in Italian.');
  L.push('');
  L.push('Rules:');
  L.push('- Report each intervention in the third person, in the order it was made, naming who speaks, in the style of Italian minutes: "Il dott. Rossi dichiara che...", "Il Presidente fa presente che...", "Il socio Bianchi chiede se...".');
  L.push('- Keep everything of substance that was said: statements, questions, answers, figures, dates, decisions and votes. Drop only greetings, repetitions and filler.');
  L.push('- Add nothing that was not said. No comments, no conclusions of your own.');
  L.push('- One paragraph per intervention. Plain text only: no headings, no lists, no bold.');
  L.push(LEGAL);
  L.push('- Speakers called "Persona 1", "Persona 2" have no name yet: keep those labels.');
  L.push('- Reply with the verbale only, no text before or after.');
  L.push('');
  if (m.kind) { L.push('Type of matter: ' + m.kind + '.'); L.push(''); }
  if ((m.about || '').trim()) { L.push('What the meeting is about: ' + m.about.trim().replace(/\s+/g, ' ')); L.push(''); }
  transcriptLines(m, L);
  return L.join('\n');
}
// A question about one critical point, with the meeting attached.
export function buildIssuePrompt(m, it) {
  const L = [it.prompt || it.issue, '', 'I am Filippo, an Italian notary. Answer in Italian. Before answering, ask me anything that is unclear. Quote the rules you rely on, and say plainly when you are not sure.', LEGAL.slice(2), '', 'For context, this is the meeting where the point came up' + (m.kind ? ' (' + m.kind + ')' : '') + '.', ''];
  transcriptLines(m, L);
  return L.join('\n');
}
export function issuesFromReply(text) {
  const clean = text.replace(/[\u201c\u201d]/g, '"');
  const a = clean.indexOf('{'), b = clean.lastIndexOf('}'); if (a < 0 || b < a) return null;
  try {
    const v = JSON.parse(clean.slice(a, b + 1).replace(/,\s*([\]}])/g, '$1')); if (!Array.isArray(v.issues)) return null;
    return v.issues.map((x) => (typeof x === 'string' ? { issue: x.trim(), prompt: x.trim() } : { issue: String(x.issue || x.title || '').trim(), prompt: String(x.prompt || x.issue || '').trim() })).filter((x) => x.issue);
  } catch { return null; }
}
export function buildPrompt(m) {
  const slides = getSlides(m);
  const L = [];
  L.push('Below is the transcript of a meeting I recorded' + named(m) + '. Turn it into my to-do list.');
  L.push('');
  L.push('I am Filippo, an Italian notary (in the transcript I may appear as Filippo, Notaio or an unnamed Persona), and this is a meeting with clients or their advisers. Include every action item: things I or my office must do, things the client or other people must send or do, decisions to follow up on, and points to check in a document.');
  L.push('');
  L.push('Each transcript line looks like: [hh:mm:ss] Speaker {slide N}: text. The {slide N} tag is the document (a page of a PDF, or a photo of a paper) the app believes was being discussed; it can be wrong or missing, so use what people actually say to decide which document a task is about.');
  L.push('');
  L.push('Reply with ONLY a JSON object in a ```json code block, with no text before or after, shaped like this:');
  L.push('{"title": "a short name for this meeting, 3 to 6 words, about its main topic", "summary": ["...", "..."], "issues": [ ...one object per critical point... ], "tasks": [ ...one object per task... ]}');
  L.push(TITLE_RULE);
  L.push('');
  L.push('"summary" is the summary of the meeting: 3 to 6 short sentences in plain Italian, each one a separate string. Say what was discussed, what was decided, and what is still open. No legal jargon beyond what was said, nothing that was not said.');
  L.push('');
  L.push('"issues" are the critical points that came up: legal doubts, risks, things that do not add up, open questions that need study before the deed. Each one: {"issue": "the point in one short Italian sentence", "prompt": "a complete question in Italian that I can send to Claude to study this point: say who is involved, the facts from the meeting, and exactly what I need to know"}. Use an empty list if there are none. Do not invent problems.');
  L.push('');
  L.push('Each task object:');
  L.push('{"task": "clear instruction, starting with a verb", "slide": 7, "time": "00:12:34", "owner": "who should do it, or null", "requested_by": "speaker name or null", "quote": "a few words actually said"}');
  L.push('');
  L.push('Rules:');
  L.push('- "time" must be copied exactly from the [hh:mm:ss] of the transcript line where the task is first raised.');
  L.push('- "slide" is the number of the document the task is about (from the document list below), or null if it is not about one.');
  L.push('- One task per distinct action. Do not merge actions about different documents.');
  L.push(LEGAL);
  L.push('- Write the title, the summary, the issues and the tasks in Italian.');
  L.push('- The title, the summary and the issues must come before the tasks in the JSON. The title must not be a date or the word "meeting" alone.');
  L.push('');
  const people = [...new Set([...(m.attendees || []).map((a) => a.name), ...Object.values(m.speakers || {}).filter((n) => !/^(speaker|persona) \d+$/i.test(n))])];
  if (people.length) { L.push('People in the meeting: ' + people.join(', ') + '. Use these spellings for names.'); L.push(''); }
  if ((m.about || '').trim()) { L.push('What this meeting is about, in my words before it started: ' + m.about.trim().replace(/\s+/g, ' ') + ' Use this to judge which requests matter and who they are for.'); L.push(''); }
  if (m.kind) { L.push('Type of matter: ' + m.kind + '. Look in particular for what this type of deed usually needs.'); L.push(''); }
  if ((m.focus || []).length) { L.push('For this meeting, pay most attention to: ' + m.focus.join(', ').toLowerCase() + '.'); L.push(''); }
  if (slides.length) {
    L.push('=== SLIDES ===');
    for (const s of slides) {
      const body = (s.text || '').split('\n').filter((x) => x && x !== s.title).join(' | ').slice(0, 300);
      L.push(`Slide ${s.n}: ${s.title}${body ? ' — ' + body : ''}`);
    }
    L.push('');
  }
  transcriptLines(m, L);
  return L.join('\n');
}

export function parseReply(text, m) {
  let items = null;
  const clean = text.replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'");
  for (const src of [text, clean]) {
    const fence = src.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const cands = [];
    if (fence) cands.push(fence[1]);
    const oa = src.indexOf('{'), ob = src.lastIndexOf('}');
    if (oa >= 0 && ob > oa) cands.push(src.slice(oa, ob + 1));
    const a = src.indexOf('['), b = src.lastIndexOf(']');
    if (a >= 0 && b > a) cands.push(src.slice(a, b + 1));
    for (const c of cands) {
      try { const v = JSON.parse(c.trim().replace(/,\s*([\]}])/g, '$1')); if (Array.isArray(v)) { items = v; break; } if (v && Array.isArray(v.tasks)) { items = v.tasks; break; } } catch {}
    }
    if (items) break;
  }
  if (!items) {
    // Fallback: plain lines such as "- [00:12:34] (slide 7) Change the title"
    items = [];
    for (const line of text.split('\n')) {
      const s = line.replace(/^[\s\-*•\d.)]+/, '').trim();
      if (s.length < 4) continue;
      const tm = s.match(/\[?(\d{1,2}:\d{2}(?::\d{2})?)\]?/);
      const sl = s.match(/slide\s*#?\s*(\d{1,3})/i);
      if (!tm && !sl) continue;
      items.push({ task: s.replace(/\[?\d{1,2}:\d{2}(?::\d{2})?\]?/, '').replace(/[({\[]\s*slide\s*#?\s*\d{1,3}\s*[)}\]]\s*[:\-–]?/i, '').replace(/^[\s:\-–|]+/, '').trim(), time: tm && tm[1], slide: sl && +sl[1] });
    }
  }
  const out = [];
  let id = (m.tasks || []).reduce((a, t) => Math.max(a, t.id), 0);
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const txt = String(it.task || it.title || it.description || it.text || '').trim();
    if (!txt) continue;
    let t = parseTime(it.time ?? it.timestamp ?? it.t);
    if (t !== null && m.duration) t = Math.min(t, m.duration);
    let slide = it.slide;
    if (typeof slide === 'string') { const n = slide.match(/\d+/); slide = n ? +n[0] : null; }
    if (!Number.isFinite(slide) || slide < 1) slide = null;
    if (slide === null && t !== null && /slide|pagina|chart|grafico|titolo|title/i.test(txt)) slide = slideAt(m, t);
    const owner = it.owner && !/^(null|none|n\/a)$/i.test(it.owner) ? String(it.owner) : null;
    const by = it.requested_by && !/^(null|none|n\/a)$/i.test(it.requested_by) ? String(it.requested_by) : null;
    out.push({ id: ++id, text: txt, slide, t, owner, by, quote: it.quote ? String(it.quote) : null, done: false });
  }
  return out;
}

export function tasksAsText(m) {
  const slides = getSlides(m);
  const groups = groupTasks(m);
  const L = [(m.title || 'Meeting') + ' — to-do'];
  for (const g of groups) {
    const s = slides.find((x) => x.n === g.slide);
    L.push('', g.slide ? `Slide ${g.slide}${s && s.source !== 'photo' ? ': ' + s.title : ''}` : 'General');
    for (const t of g.tasks) L.push(`${t.done ? '[x]' : '[ ]'} ${t.text}${t.owner ? ' (' + t.owner + ')' : ''}${t.t !== null ? ' @' + fmtTime(t.t) : ''}`);
  }
  return L.join('\n');
}

export function groupTasks(m) {
  const by = new Map();
  for (const t of m.tasks || []) { const k = t.slide || 0; if (!by.has(k)) by.set(k, []); by.get(k).push(t); }
  const keys = [...by.keys()].sort((a, b) => (a === 0) - (b === 0) || a - b);
  return keys.map((k) => ({ slide: k || null, tasks: by.get(k).sort((a, b) => (a.t ?? 1e9) - (b.t ?? 1e9)) }));
}

// Prompt asking Claude to carry out one task from the list, after checking its understanding with me.
// Written for Filippo: his documents live in this app, so their text goes in the message and the files are shared from the app.
const WORK_RULES = (many) => [
  "Context: " + LEGAL.slice(2),
  `1. First, tell me ${many ? 'briefly, to-do by to-do, what you understand each one to be' : 'in two or three sentences what you understand the to-do to be'} and what the finished result should look like.${many ? ' Say if some of them belong together or depend on each other, and propose the order to do them in.' : ''}`,
  '2. The documents you need (draft deed, statuto, visura, earlier versions) are either copied as text in this message or attached to this chat as PDF or photos. Check both. Tell me which documents you found and will use. If something you need is in neither place, say exactly what is missing and ask me to attach it instead of working around it. Never invent the content of a document you cannot see.',
  `3. VERY IMPORTANT: ask me questions before doing any of the work. If anything is unclear, or could even potentially be unclear or read in more than one way, ask. Use what you know about this kind of matter and the context above: for example the parties and their exact details, the amounts, the clause or article meant, the type of deed, the deadline, or which document or page is meant. ${many ? 'Group the questions by to-do number, keep' : 'Number the questions, keep'} them specific and short, and it is better to ask one question too many than to guess.`,
  '4. Wait for my answers. Do not guess and do not start until I have replied.',
  `5. Then do the ${many ? 'to-dos one at a time, in the agreed order, and give me for each a result I can use directly. Label each result with its number' : 'to-do and give me a result I can use directly'}. List any assumptions you still had to make.`,
  '',
  'About page numbers: the document or page number attached to a to-do was guessed by the app and may be wrong. Read the documents and the transcript and work out which document, page and clause is really meant. Tell me in step 1 which one you believe it is and why, and if you cannot tell with confidence, ask me.',
  '',
  'Rules for changing a document:',
  '- Never present the changed text as if it were the original. Give me the new wording of each clause you change, in full, ready to copy into the deed.',
  '- For each change, show the old wording and the new wording, and say in one line why.',
  '- Leave everything else exactly as it is. If a change has consequences elsewhere in the document (cross-references, definitions, numbering), point them out.',
  '- If you can create files, also give me the complete new version as a Word file, with the same name plus "v2".',
];
const DOC_WORDS = 6000;
const words = (t) => (t || '').split(/\s+/).filter(Boolean).length;
const isPhoto = (s) => !s || s.source === 'photo' || s.source === 'prephoto';
// Text of the meeting's document for the message: all of it when short, otherwise the pages concerned and their neighbours.
function docLines(m, nums) {
  const slides = getSlides(m), withText = slides.filter((s) => s.text && s.text.trim());
  const L = [], label = m.deckName && !isPhoto(slides[0]) ? `"${m.deckName}"` : 'the document';
  if (!slides.length) return L;
  if (!withText.length) {
    L.push(`Documents: ${slides.length} ${slides.length === 1 ? 'page' : 'pages'} of ${isPhoto(slides[0]) ? 'photographed documents' : label}. I do not have their text here: they should be attached to this chat as PDF or photos. If they are not, ask me for them.`);
    return L;
  }
  const total = withText.reduce((n, s) => n + words(s.text), 0);
  let pick = withText, part = false;
  if (total > DOC_WORDS) {
    const want = new Set(); nums.forEach((n) => [n - 1, n, n + 1].forEach((k) => want.add(k)));
    pick = withText.filter((s) => want.has(s.n)); part = true;
    if (!pick.length) { L.push(`Document: ${label}, ${slides.length} pages. It is too long to copy here: it should be attached to this chat. If it is not, ask me for it.`); return L; }
  }
  L.push(part ? `Text of the pages concerned of ${label} (${slides.length} pages in all; the whole file should be attached to this chat, ask me if it is not and you need the rest):` : `Full text of ${label} (${slides.length} ${slides.length === 1 ? 'page' : 'pages'}, copied by the app, so the layout is lost):`);
  for (const s of pick) L.push(`--- Page ${s.n} ---`, ...s.text.split('\n').filter(Boolean).map((x) => '> ' + x));
  if (withText.length < slides.length) L.push('Some pages have no text here (scans or photos): they should be attached to this chat.');
  return L;
}
const pageRef = (m, n) => { const s = getSlides(m).find((x) => x.n === n); return `page ${n}${s && !isPhoto(s) && s.title ? ' — "' + s.title + '"' : ''}`; };
export function buildTaskPrompt(m, task) {
  const name = (i) => (m.speakers && m.speakers[i]) || 'Persona ' + (i + 1);
  const L = [];
  L.push('I am an Italian notary. I need your help carrying out one to-do from a meeting. Everything you need to know about it is below.');
  L.push('', '## The to-do', task.text);
  if (task.owner) L.push(`Owner: ${task.owner}`);
  if (task.by) L.push(`Requested by: ${task.by}`);
  if (task.quote) L.push(`What was said: "${task.quote}"`);
  L.push('', '## Context');
  L.push(`Meeting: ${m.title || 'Untitled'} (${new Date(m.createdAt).toLocaleDateString([], { dateStyle: 'medium' })})`);
  if (m.kind) L.push('Type of matter: ' + m.kind);
  if ((m.about || '').trim()) L.push('What it was about: ' + m.about.trim().replace(/\s+/g, ' '));
  if (task.slide) {
    L.push(`Document concerned: ${pageRef(m, task.slide)}`);
    const others = (m.tasks || []).filter((t) => t.slide === task.slide && t.id !== task.id);
    if (others.length) { L.push('Other to-dos on the same page (for awareness only, do not do them now):', ...others.map((t) => '- ' + t.text)); }
  }
  const D = docLines(m, task.slide ? [task.slide] : []);
  if (D.length) L.push('', '## Documents', ...D);
  if (task.t !== null && task.t !== undefined && (m.segments || []).length) {
    const near = m.segments.filter((x) => x.end >= task.t - 60 && x.start <= task.t + 90);
    if (near.length) {
      L.push('', '## What was said around that moment', '(automatic transcript, so expect some mis-heard words)');
      for (const x of near) L.push(`[${fmtTime(x.start)}] ${name(x.spk)}: ${plain(x.text)}`);
    }
  }
  L.push('', '## How I want you to work');
  L.push(...WORK_RULES(false));
  L.push('', 'Reply in Italian.');
  return L.join('\n');
}

// Prompts asking Claude to carry out several chosen tasks, from one meeting or from several.
function meetingSection(m, tasks, first) {
  const name = (i) => (m.speakers && m.speakers[i]) || 'Persona ' + (i + 1);
  const L = [];
  L.push(`Meeting: ${m.title || 'Untitled'} (${new Date(m.createdAt).toLocaleDateString([], { dateStyle: 'medium' })})`);
  if (m.kind) L.push('Type of matter: ' + m.kind);
  if (m.about) L.push(`What it was about: ${m.about}`);
  L.push('', 'To-dos:');
  tasks.forEach((t, i) => {
    L.push(`${first + i}. ${t.text}`);
    if (t.owner) L.push(`   Owner: ${t.owner}`);
    if (t.by) L.push(`   Requested by: ${t.by}`);
    if (t.quote) L.push(`   What was said: "${t.quote}"`);
    if (t.slide) L.push(`   Document concerned: ${pageRef(m, t.slide)}`);
    if (t.t !== null && t.t !== undefined) L.push(`   Raised at [${fmtTime(t.t)}] in the transcript`);
  });
  const nums = [...new Set(tasks.filter((t) => t.slide).map((t) => t.slide))].sort((a, b) => a - b);
  const D = docLines(m, nums);
  if (D.length) L.push('', ...D);
  // transcript around each task, merged where the windows overlap
  const wins = tasks.filter((t) => t.t !== null && t.t !== undefined).map((t) => [t.t - 45, t.t + 75]).sort((a, b) => a[0] - b[0]);
  const merged = []; for (const w of wins) { const l = merged[merged.length - 1]; if (l && w[0] <= l[1]) l[1] = Math.max(l[1], w[1]); else merged.push([...w]); }
  if (merged.length && (m.segments || []).length) {
    L.push('', 'What was said around those moments (automatic transcript, so expect some mis-heard words):');
    merged.forEach((w, i) => { if (i) L.push('[…]'); for (const x of m.segments) if (x.end >= w[0] && x.start <= w[1]) L.push(`[${fmtTime(x.start)}] ${name(x.spk)}: ${plain(x.text)}`); });
  }
  return L;
}

// groups: [{ m, tasks }]
export function buildTasksPrompt(groups) {
  groups = groups.filter((g) => g.tasks.length);
  const total = groups.reduce((n, g) => n + g.tasks.length, 0);
  if (total === 1) return buildTaskPrompt(groups[0].m, groups[0].tasks[0]);
  const L = [];
  L.push(`I am an Italian notary. I need your help carrying out ${total} to-dos from ${groups.length > 1 ? groups.length + ' meetings' : 'a meeting'}. Everything you need to know about them is below.`);
  let n = 1;
  groups.forEach((g, i) => { L.push('', groups.length > 1 ? `## Meeting ${i + 1}` : '## Context and to-dos', ...meetingSection(g.m, g.tasks, n)); n += g.tasks.length; });
  L.push('', '## How I want you to work');
  L.push(...WORK_RULES(true));
  L.push('', 'Reply in Italian.');
  return L.join('\n');
}

// ---- One prompt for everything: Claude first corrects the transcript, then writes verbale, summary, issues and to-dos. ----
// Very long meetings are split in parts so that Claude's reply never gets cut off: the earlier parts only correct
// the text, the last one also writes everything else from the whole meeting.
const PART_WORDS = 7000;
export function fixParts(m) {
  const parts = []; let cur = [], n = 0;
  for (const s of m.segments || []) {
    const w = (s.text || '').split(/\s+/).length;
    if (cur.length && n + w > PART_WORDS) { parts.push(cur); cur = []; n = 0; }
    cur.push(s); n += w;
  }
  if (cur.length) parts.push(cur);
  return parts;
}
function fixRules(L) {
  L.push('- Keep every line, in the same order, with its number. Never merge, split, drop or add lines.');
  L.push('- Fix only recognition errors, spelling and punctuation. Keep the speaker\'s own words and style: do not summarise, rephrase or tidy up the content.');
  L.push('- Use the context of the whole meeting, the documents and the names below to fix names, companies, figures and legal terms.');
  L.push('- Numbers: speech recognition mixes digits and words and breaks big numbers ("350 nove mila", "2 miliardi, 735 milioni, 670.475.566"). Rebuild each amount as the speaker said it and write it in digits with Italian separators (359.000; euro 2.735.670.475,56), percentages as 12,5%, dates as 12 dicembre 2026.');
  L.push(LEGAL);
  L.push('- Where you are not sure of a word, name, figure or passage, still write your best guess but wrap it like this: {?best guess?}. Filippo will listen to those spots again and fix them by hand. Use it only for real doubts, never for whole lines. Keep any {?...?} already in the text unless you are now sure.');
  L.push('- Who speaks: each line starts with a speaker code (P1, P2...) guessed from the voice, often wrong (sometimes everyone is P1). Fix it from the content: turn-taking ("Grazie, Presidente", "do la parola a..."), people introducing themselves, answers to questions. Keep the code when the content gives no reason to change it. Use the existing codes; a new speaker gets the next free number. Use codes only, never names.');
  L.push('- Drop nothing, but if a line is clearly invented by the recogniser on silence (for example a lone "Ciao!" or "Grazie." far from any speech, or "Sottotitoli a cura di..."), reply with that line as "#12 P1: [—]".');
}
function contextLines(m, L) {
  if (m.kind) L.push('Type of matter: ' + m.kind + '. Look in particular for what this type of deed usually needs.');
  if ((m.about || '').trim()) L.push('What the meeting is about, in my words before it started: ' + m.about.trim().replace(/\s+/g, ' '));
  if ((m.focus || []).length) L.push('For this meeting, pay most attention to: ' + m.focus.join(', ').toLowerCase() + '.');
  const names = Object.entries(m.speakers || {}).filter(([, x]) => x && !/^(Persona|Speaker) \d+$/i.test(x)).map(([k, x]) => `P${+k + 1} = ${x}`);
  if (names.length) L.push('Speakers already named (keep their codes and these spellings): ' + names.join(', ') + '.');
  if ((m.attendees || []).length) L.push('Expected in the meeting: ' + m.attendees.map((a) => a.name || a).join(', ') + '.');
  const slides = getSlides(m);
  if (slides.length) {
    L.push('', '=== DOCUMENTS (numbered; also for names, figures and terms) ===');
    let n = 0;
    for (const s of slides) { const body = (s.text || '').split('\n').filter((x) => x && x !== s.title).join(' | ').slice(0, 300); const line = `Document ${s.n}: ${s.title || ''}${body ? ' — ' + body : ''}`; n += line.length; if (n > 6000) break; L.push(line); }
  }
}
const lineOf = (s, withTime) => `#${s.id}${withTime ? ' [' + fmtFull(s.start) + ']' : ''} P${s.spk + 1}${withTime && s.slide ? ' {doc ' + s.slide + '}' : ''}: ${s.text}`;
// Only this message counts. With an empty or near-empty transcript Claude used to fill the title from the
// sender's own memory and past chats (Francesco's work), so say it plainly, and only pass a title Filippo typed himself.
const TITLE_RULE = '- "title": take it ONLY from what is said in this transcript (and the documents in this message). Never use your memory of me, my other chats, projects or files: they are not about this meeting. If the transcript is empty or has no real topic (only greetings, silence or noise), write exactly "Riunione senza contenuto". The same goes for the summary, the critical points and the to-dos: use only this message, and leave them empty if nothing was said.';
const named = (m) => (m.title && m.titleManual ? ` ("${m.title}")` : '');
// First line of every prompt: tells Filippo what this is, and lets the app spot it if it is pasted back by mistake.
export const HEAD = 'NOTAIO · DOMANDA PER CLAUDE (incollala in Claude e invia; poi copia la risposta di Claude e incollala in Notaio)';
// The app's own prompt, pasted back instead of Claude's reply?
export const isOwnPrompt = (t) => /NOTAIO · DOMANDA PER CLAUDE/.test(t) || /^=== TRANSCRIPT ===$/m.test(t) || /^Below is the transcript of a meeting/m.test(t);
const INTRO = (m) => 'Below is the transcript of a meeting in Italian' + named(m) + '. I am Filippo, an Italian notary. It was made by automatic speech recognition on a phone, which mis-hears a lot: words run together or split ("Arna Semblea" = "all\'assemblea"), similar-sounding words ("mesi" = "mezzi", "ascenti" = "assenti", "in formo" = "informo", "asionisti" = "azionisti", "sub delegue" = "subdeleghe"), names, numbers and legal terms.';

// Text-only correction for the earlier parts of a very long meeting.
export function buildFixPrompt(m, part, of) {
  const segs = fixParts(m)[part] || [];
  const L = [HEAD, INTRO(m).replace('. I am Filippo', (of > 1 ? `, part ${part + 1} of ${of}` : '') + '. I am Filippo'), '', 'Correct each line so it says what the speaker really said.', 'Rules:'];
  fixRules(L);
  L.push('- Put your whole reply inside ONE single code block (```text ... ```) so I can copy it with one tap: the corrected lines only, one per line, in exactly this form, nothing before or after the code block:', '#12 P2: corrected text of line 12', '');
  contextLines(m, L);
  L.push('', '=== TRANSCRIPT ===');
  for (const s of segs) L.push(lineOf(s, false));
  return L.join('\n');
}

// Everything in one go. part/of only matter for very long meetings (see fixParts).
export function buildAllPrompt(m, part = 0, of = 1) {
  const parts = fixParts(m), mine = parts[part] || [], before = parts.slice(0, part).flat();
  const L = [HEAD, INTRO(m), ''];
  L.push('Do four jobs, in this order, and reply in Italian with the four sections exactly as shown at the end.');
  L.push('');
  L.push('JOB 1, TESTO: correct each transcript line' + (before.length ? ' from #' + mine[0].id + ' on (the lines before it were already corrected: use them only as context, do not repeat them)' : '') + ' so it says what the speaker really said.');
  L.push('Rules:');
  fixRules(L);
  L.push('');
  L.push('JOB 2, VERBALE: from the corrected transcript, write a "verbale" of the whole meeting in Italian.');
  L.push('- Report each intervention in the third person, in the order it was made, in the style of Italian minutes: "Il dott. Rossi dichiara che...", "Il Presidente fa presente che...", "Il socio Bianchi chiede se...".');
  L.push('- Name people by the names or roles they are given in the meeting; otherwise call them Persona 1, Persona 2... matching their codes P1, P2.');
  L.push('- Keep everything of substance: statements, questions, answers, figures, dates, decisions and votes. Drop only greetings, repetitions and filler. Add nothing that was not said.');
  L.push('- One paragraph per intervention. Plain text only: no headings, no lists, no bold.');
  L.push('');
  L.push('JOB 3 and 4, DATI: a JSON object with the title, the summary, the critical points and my to-do list.');
  L.push('{"title": "a short name for this meeting, 3 to 6 words, about its main topic", "summary": ["...", "..."], "issues": [{"issue": "...", "prompt": "..."}], "tasks": [{"task": "...", "slide": 7, "time": "00:12:34", "owner": "...", "requested_by": "...", "quote": "..."}]}');
  L.push(TITLE_RULE);
  L.push('- "summary": 3 to 6 short sentences in plain Italian. What was discussed, what was decided, what is still open. Nothing that was not said.');
  L.push('- "issues": the critical points: legal doubts, risks, things that do not add up, open questions that need study before the deed. "issue" is one short Italian sentence; "prompt" is a complete question in Italian I can send to Claude to study it (who is involved, the facts from the meeting, exactly what I need to know). Empty list if none. Do not invent problems.');
  L.push('- "tasks": every action item for me (I am Filippo, the notary; I may appear as Filippo, Notaio or an unnamed Persona), my office, the clients or anyone else: things to do, send, check or follow up. One task per distinct action, starting with a verb. "time" is copied exactly from the [hh:mm:ss] of the line where it is first raised. "slide" is the number of the document it is about, or null; the {doc N} tag on a line is only the app\'s guess. "owner" and "requested_by" are names, roles or Persona N, or null. "quote" is a few words actually said.');
  L.push('- Write everything in Italian. Words that stay uncertain: write them followed by [?], exactly as in your corrected text.');
  L.push('');
  L.push('IMPORTANT, the reply format: put your WHOLE reply inside ONE single code block (```text at the start, ``` at the very end), so I can copy everything with one tap. Nothing before or after the code block, and no other ``` anywhere inside it (write the JSON as plain text, without its own code block). Inside it, use exactly these section markers, each on its own line:');
  L.push('```text');
  L.push('=== TESTO ===');
  L.push('#12 P2: corrected text of line 12');
  L.push('(one line per transcript line' + (before.length ? ' from #' + mine[0].id : '') + ')');
  L.push('=== VERBALE ===');
  L.push('(the verbale)');
  L.push('=== DATI ===');
  L.push('{ ...the JSON object... }');
  L.push('=== FINE ===');
  L.push('```');
  L.push('');
  contextLines(m, L);
  L.push('', '=== TRANSCRIPT ===');
  for (const s of before) L.push(lineOf({ ...s, text: plain(s.text) }, true));
  if (before.length) L.push('--- lines to correct start here ---');
  for (const s of mine) L.push(lineOf(s, true));
  return L.join('\n');
}
// After the text has been corrected: verbale, summary, critical points and to-dos only, text taken as final.
export function buildUpdatePrompt(m) {
  const L = [HEAD, 'Below is the transcript of a meeting in Italian' + named(m) + '. I am Filippo, an Italian notary.', ''];
  L.push('This transcript has ALREADY BEEN CORRECTED and checked by me: treat it as final. Do not correct it, do not point out possible errors or doubtful words, do not comment on its quality. Words followed by [?] are still uncertain: keep them as they are, followed by [?].');
  L.push('Do these jobs and reply in Italian with the sections exactly as shown at the end.');
  L.push('');
  L.push('JOB 1, VERBALE: from the transcript, write a "verbale" of the whole meeting in Italian.');
  L.push('- Report each intervention in the third person, in the order it was made, in the style of Italian minutes: "Il dott. Rossi dichiara che...", "Il Presidente fa presente che...", "Il socio Bianchi chiede se...".');
  L.push('- Name people by the names or roles they are given in the meeting; otherwise call them Persona 1, Persona 2... matching their codes P1, P2.');
  L.push('- Keep everything of substance: statements, questions, answers, figures, dates, decisions and votes. Drop only greetings, repetitions and filler. Add nothing that was not said.');
  L.push('- One paragraph per intervention. Plain text only: no headings, no lists, no bold.');
  L.push('');
  L.push('JOB 2, DATI: a JSON object with the title, the summary, the critical points and my to-do list.');
  L.push('{"title": "a short name for this meeting, 3 to 6 words, about its main topic", "summary": ["...", "..."], "issues": [{"issue": "...", "prompt": "..."}], "tasks": [{"task": "...", "slide": 7, "time": "00:12:34", "owner": "...", "requested_by": "...", "quote": "..."}]}');
  L.push(TITLE_RULE);
  L.push('- "summary": 3 to 6 short sentences in plain Italian. What was discussed, what was decided, what is still open. Nothing that was not said.');
  L.push('- "issues": the critical points: legal doubts, risks, things that do not add up, open questions that need study before the deed. "issue" is one short Italian sentence; "prompt" is a complete question in Italian I can send to Claude to study it (who is involved, the facts from the meeting, exactly what I need to know). Empty list if none. Do not invent problems.');
  L.push('- "tasks": every action item for me (I am Filippo, the notary; I may appear as Filippo, Notaio or an unnamed Persona), my office, the clients or anyone else: things to do, send, check or follow up. One task per distinct action, starting with a verb. "time" is copied exactly from the [hh:mm:ss] of the line where it is first raised. "slide" is the number of the document it is about, or null; the {doc N} tag on a line is only the app\'s guess. "owner" and "requested_by" are names, roles or Persona N, or null. "quote" is a few words actually said.');
  L.push('- Write everything in Italian.');
  L.push('');
  L.push('IMPORTANT, the reply format: put your WHOLE reply inside ONE single code block (```text at the start, ``` at the very end), so I can copy everything with one tap. Nothing before or after the code block, and no other ``` anywhere inside it (write the JSON as plain text, without its own code block). Inside it, use exactly these section markers, each on its own line:');
  L.push('```text');
  L.push('=== VERBALE ===');
  L.push('(the verbale)');
  L.push('=== DATI ===');
  L.push('{ ...the JSON object... }');
  L.push('=== FINE ===');
  L.push('```');
  L.push('');
  contextLines(m, L);
  L.push('', '=== TRANSCRIPT ===');
  for (const s of m.segments || []) L.push(lineOf({ ...s, text: plain(s.text) }, true).replace(/^#\d+ /, ''));
  return L.join('\n');
}
// Split a combined reply into its sections; missing ones are null.
export function splitAllReply(text) {
  const t = String(text || '').replace(/\r/g, '');
  const out = { testo: null, verbale: null, dati: null };
  const re = /^[ \t>*#`]*={2,}\s*(TESTO|VERBALE|DATI|FINE)\s*={2,}[ \t*`]*$/gim;
  const marks = [...t.matchAll(re)];
  marks.forEach((mk, i) => { const k = mk[1].toLowerCase(); if (k === 'fine') return; const end = i + 1 < marks.length ? marks[i + 1].index : t.length; out[k] = t.slice(mk.index + mk[0].length, end).trim(); });
  if (!marks.length) { // no markers: either lines or JSON
    if (/^\s*#\d+/m.test(t)) out.testo = t;
    if (/"tasks"\s*:/.test(t)) out.dati = t.slice(t.indexOf('{'));
  }
  if (out.verbale) out.verbale = out.verbale.replace(/^```\w*\n?|```\s*$/g, '').trim();
  return out;
}
// Reply "#12 P2: text" lines -> Map(id -> { text, spk }). Tolerates bullets, bold and code fences; the speaker code is optional.
export function parseFixReply(text) {
  const out = new Map();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const mm = raw.replace(/\*\*/g, '').replace(/^[\s>*\-•`]+/, '').match(/^#\s*(\d+)\s*[\].:)\-–]?\s*(?:P\s*(\d{1,2})\s*[:\-–]\s*)?(.+)$/i) || raw.replace(/^[\s>*\-•`]+/, '').match(/^(\d+)\s*[\].:)\-–]?\s*(?:P\s*(\d{1,2})\s*[:\-–]\s*)?(.+)$/i);
    if (mm) out.set(+mm[1], { text: mm[3].trim(), spk: mm[2] ? +mm[2] - 1 : null });
  }
  return out;
}
