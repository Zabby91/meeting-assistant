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

const LEGAL = '- La materia è giuridica: diritto notarile, societario e civile italiano. La trascrizione è stata fatta con il riconoscimento vocale automatico, che spesso capisce male i termini giuridici (per esempio "rogito", "usufrutto", "nuda proprietà", "atto di citazione", "s.r.l.", numeri di articolo, nomi delle parti). Leggi ogni riga tenendone conto, correggi gli errori di ascolto in base al contesto e ai documenti, e usa i termini giuridici corretti. Se un termine resta dubbio, dillo invece di tirare a indovinare. Le parole seguite da [?] nella trascrizione sono incerte: se le usi, copiale esattamente e lascia [?] subito dopo.';
// Words Claude was unsure of are stored as {?guess?} until Filippo checks them.
export const DOUBT = /\{\?([\s\S]*?)\?\}/g;
export const plain = (t, mark = true) => String(t || '').replace(DOUBT, mark ? '$1 [?]' : '$1');
function transcriptLines(m, L) {
  L.push('=== TRASCRIZIONE ===');
  let last = null;
  for (const s of m.segments || []) {
    const spk = (m.speakers && m.speakers[s.spk]) || 'Persona ' + (s.spk + 1);
    const tag = s.slide ? ` {doc ${s.slide}}` : '';
    // merge consecutive lines of the same speaker and slide to keep the prompt short
    if (last && last.spk === s.spk && last.slide === s.slide && s.start - last.t0 < 30) { L[L.length - 1] += ' ' + plain(s.text); continue; }
    L.push(`[${fmtFull(s.start)}] ${spk}${tag}: ${plain(s.text)}`);
    last = { spk: s.spk, slide: s.slide, t0: s.start };
  }
}
// Third-person minutes (verbale) of the meeting, as plain text.
export function buildVerbalePrompt(m) {
  const L = [];
  L.push('Qui sotto c\'è la trascrizione di una riunione' + named(m) + '. Sono Filippo, notaio italiano. Riscrivila in italiano come "verbale".');
  L.push('');
  L.push('Regole:');
  L.push('- Riporta ogni intervento in terza persona, nell\'ordine in cui è stato fatto, indicando chi parla, nello stile dei verbali: "Il dott. Rossi dichiara che...", "Il Presidente fa presente che...", "Il socio Bianchi chiede se...".');
  L.push('- Mantieni tutto ciò che di sostanziale è stato detto: dichiarazioni, domande, risposte, cifre, date, decisioni e votazioni. Togli solo saluti, ripetizioni e parole di riempimento.');
  L.push('- Non aggiungere nulla che non sia stato detto. Nessun commento, nessuna conclusione tua.');
  L.push('- Un paragrafo per intervento. Solo testo semplice: niente titoli, elenchi o grassetto.');
  L.push(LEGAL);
  L.push('- Chi è indicato come "Persona 1", "Persona 2" non ha ancora un nome: lascia queste etichette.');
  L.push('- Rispondi solo con il verbale, senza testo prima o dopo.');
  L.push('');
  if (m.kind) { L.push('Tipo di pratica: ' + m.kind + '.'); L.push(''); }
  if ((m.about || '').trim()) { L.push('Di cosa tratta la riunione: ' + m.about.trim().replace(/\s+/g, ' ')); L.push(''); }
  transcriptLines(m, L);
  return L.join('\n');
}
// A question about one critical point, with the meeting attached.
export function buildIssuePrompt(m, it) {
  const L = [it.prompt || it.issue, '', 'Sono Filippo, notaio italiano. Rispondi in italiano. Prima di rispondere, chiedimi tutto ciò che non è chiaro. Cita le norme su cui ti basi e di\' chiaramente quando non sei sicuro.', LEGAL.slice(2), '', 'Per contesto, questa è la riunione in cui è emerso il punto' + (m.kind ? ' (' + m.kind + ')' : '') + '.', ''];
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
  L.push('Qui sotto c\'è la trascrizione di una riunione che ho registrato' + named(m) + '. Trasformala nella mia lista di to-do.');
  L.push('');
  L.push('Sono Filippo, notaio italiano (nella trascrizione posso comparire come Filippo, Notaio o una Persona senza nome), e questa è una riunione con clienti o loro consulenti. Includi ogni cosa da fare: quello che io o il mio studio dobbiamo fare, quello che il cliente o altri devono mandare o fare, le decisioni da seguire e i punti da verificare in un documento.');
  L.push('');
  L.push('Ogni riga della trascrizione è così: [hh:mm:ss] Chi parla {doc N}: testo. L\'etichetta {doc N} è il documento (una pagina di un PDF o la foto di un foglio) che l\'app pensa si stesse discutendo; può essere sbagliata o mancare, quindi decidi di quale documento parla un to-do in base a ciò che le persone dicono davvero.');
  L.push('');
  L.push('Rispondi SOLO con un oggetto JSON in un blocco di codice ```json, senza testo prima o dopo, fatto così (lascia i nomi dei campi in inglese, come qui):');
  L.push('{"title": "un nome breve per questa riunione, da 3 a 6 parole, sul tema principale", "summary": ["...", "..."], "issues": [ ...un oggetto per ogni punto critico... ], "tasks": [ ...un oggetto per ogni to-do... ]}');
  L.push(TITLE_RULE);
  L.push('');
  L.push('"summary" è il riassunto della riunione: da 3 a 6 frasi brevi in italiano semplice, ognuna una stringa a parte. Di\' di cosa si è parlato, cosa si è deciso e cosa resta aperto. Niente gergo giuridico oltre a quello usato nella riunione, niente che non sia stato detto.');
  L.push('');
  L.push('"issues" sono i punti critici emersi: dubbi giuridici, rischi, cose che non tornano, questioni aperte da studiare prima dell\'atto. Ognuno: {"issue": "il punto in una frase breve", "prompt": "una domanda completa che posso mandare a Claude per studiare il punto: chi è coinvolto, i fatti emersi nella riunione e cosa devo sapere esattamente"}. Lista vuota se non ce ne sono. Non inventare problemi.');
  L.push('');
  L.push('Ogni oggetto to-do:');
  L.push('{"task": "istruzione chiara, che inizia con un verbo", "slide": 7, "time": "00:12:34", "owner": "chi deve farlo, oppure null", "requested_by": "chi l\'ha chiesto, oppure null", "quote": "poche parole dette davvero"}');
  L.push('');
  L.push('Regole:');
  L.push('- "time" va copiato esattamente dal [hh:mm:ss] della riga della trascrizione in cui il to-do viene fuori la prima volta.');
  L.push('- "slide" è il numero del documento a cui si riferisce il to-do (dall\'elenco dei documenti qui sotto), oppure null se non riguarda un documento.');
  L.push('- Un to-do per ogni azione distinta. Non unire azioni su documenti diversi.');
  L.push(LEGAL);
  L.push('- Scrivi in italiano il titolo, il riassunto, i punti critici e i to-do.');
  L.push('- Nel JSON il titolo, il riassunto e i punti critici vengono prima dei to-do. Il titolo non può essere una data o la sola parola "riunione".');
  L.push('');
  const people = [...new Set([...(m.attendees || []).map((a) => a.name), ...Object.values(m.speakers || {}).filter((n) => !/^(speaker|persona) \d+$/i.test(n))])];
  if (people.length) { L.push('Persone presenti: ' + people.join(', ') + '. Scrivi i nomi così.'); L.push(''); }
  if ((m.about || '').trim()) { L.push('Di cosa tratta la riunione, con parole mie prima che iniziasse: ' + m.about.trim().replace(/\s+/g, ' ') + ' Usalo per capire quali richieste contano e per chi sono.'); L.push(''); }
  if (m.kind) { L.push('Tipo di pratica: ' + m.kind + '. Cerca in particolare ciò che serve di solito per questo tipo di atto.'); L.push(''); }
  if ((m.focus || []).length) { L.push('In questa riunione fai più attenzione a: ' + m.focus.join(', ').toLowerCase() + '.'); L.push(''); }
  if (slides.length) {
    L.push('=== DOCUMENTI ===');
    for (const s of slides) {
      const body = (s.text || '').split('\n').filter((x) => x && x !== s.title).join(' | ').slice(0, 300);
      L.push(`Documento ${s.n}: ${s.title}${body ? ' — ' + body : ''}`);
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
  const L = [(m.title || 'Riunione') + ' — to-do'];
  for (const g of groups) {
    const s = slides.find((x) => x.n === g.slide);
    L.push('', g.slide ? `Documento ${g.slide}${s && s.source !== 'photo' ? ': ' + s.title : ''}` : 'Generale');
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
  "Contesto: " + LEGAL.slice(2),
  `1. Prima dimmi ${many ? 'in breve, to-do per to-do, cosa hai capito che chiede ognuno' : 'in due o tre frasi cosa hai capito che chiede il to-do'} e come deve essere il risultato finito.${many ? ' Di\' se alcuni vanno insieme o dipendono l\'uno dall\'altro, e proponi in che ordine farli.' : ''}`,
  '2. I documenti che ti servono (bozza dell\'atto, statuto, visura, versioni precedenti) sono copiati come testo in questo messaggio oppure allegati a questa chat come PDF o foto. Controlla entrambi. Dimmi quali documenti hai trovato e userai. Se qualcosa che ti serve non c\'è, di\' esattamente cosa manca e chiedimi di allegarlo, invece di arrangiarti. Non inventare mai il contenuto di un documento che non vedi.',
  `3. MOLTO IMPORTANTE: fammi le domande prima di fare qualsiasi lavoro. Se qualcosa non è chiaro, o potrebbe anche solo essere poco chiaro o letto in più modi, chiedi. Usa quello che sai su questo tipo di pratica e il contesto qui sopra: per esempio le parti e i loro dati esatti, gli importi, la clausola o l\'articolo in questione, il tipo di atto, la scadenza, o quale documento o pagina si intende. ${many ? 'Raggruppa le domande per numero di to-do, tienile' : 'Numera le domande, tienile'} precise e brevi: meglio una domanda in più che tirare a indovinare.`,
  '4. Aspetta le mie risposte. Non tirare a indovinare e non iniziare finché non ho risposto.',
  `5. Poi ${many ? 'fai i to-do uno alla volta, nell\'ordine concordato, e dammi per ciascuno un risultato che posso usare subito. Indica su ogni risultato il suo numero' : 'fai il to-do e dammi un risultato che posso usare subito'}. Elenca le ipotesi che hai comunque dovuto fare.`,
  '',
  'Sui numeri di pagina: il documento o la pagina collegati a un to-do sono stati indovinati dall\'app e possono essere sbagliati. Leggi i documenti e la trascrizione e capisci quale documento, pagina e clausola si intende davvero. Dimmi al punto 1 quale pensi che sia e perché; se non ne sei sicuro, chiedimelo.',
  '',
  'Regole per modificare un documento:',
  '- Non presentare mai il testo modificato come se fosse l\'originale. Dammi il nuovo testo di ogni clausola che cambi, per intero, pronto da copiare nell\'atto.',
  '- Per ogni modifica mostra il testo vecchio e quello nuovo, e di\' in una riga perché.',
  '- Lascia tutto il resto esattamente com\'è. Se una modifica ha effetti altrove nel documento (rinvii, definizioni, numerazione), segnalali.',
  '- Se puoi creare file, dammi anche la nuova versione completa come file Word, con lo stesso nome più "v2".',
];
const DOC_WORDS = 6000;
const words = (t) => (t || '').split(/\s+/).filter(Boolean).length;
const isPhoto = (s) => !s || s.source === 'photo' || s.source === 'prephoto';
// Text of the meeting's document for the message: all of it when short, otherwise the pages concerned and their neighbours.
function docLines(m, nums) {
  const slides = getSlides(m), withText = slides.filter((s) => s.text && s.text.trim());
  const L = [], label = m.deckName && !isPhoto(slides[0]) ? `"${m.deckName}"` : 'il documento';
  const ofLabel = label === 'il documento' ? 'del documento' : 'di ' + label;
  if (!slides.length) return L;
  if (!withText.length) {
    L.push(`Documenti: ${slides.length} ${slides.length === 1 ? 'pagina' : 'pagine'} ${isPhoto(slides[0]) ? 'di documenti fotografati' : ofLabel}. Qui non ho il loro testo: dovrebbero essere allegati a questa chat come PDF o foto. Se non ci sono, chiedimeli.`);
    return L;
  }
  const total = withText.reduce((n, s) => n + words(s.text), 0);
  let pick = withText, part = false;
  if (total > DOC_WORDS) {
    const want = new Set(); nums.forEach((n) => [n - 1, n, n + 1].forEach((k) => want.add(k)));
    pick = withText.filter((s) => want.has(s.n)); part = true;
    if (!pick.length) { L.push(`Documento: ${label}, ${slides.length} pagine. È troppo lungo per copiarlo qui: dovrebbe essere allegato a questa chat. Se non c\'è, chiedimelo.`); return L; }
  }
  L.push(part ? `Testo delle pagine interessate ${ofLabel} (${slides.length} pagine in tutto; il file completo dovrebbe essere allegato a questa chat: se non c\'è e ti serve il resto, chiedimelo):` : `Testo completo ${ofLabel} (${slides.length} ${slides.length === 1 ? 'pagina' : 'pagine'}, copiato dall\'app, quindi l\'impaginazione è persa):`);
  for (const s of pick) L.push(`--- Pagina ${s.n} ---`, ...s.text.split('\n').filter(Boolean).map((x) => '> ' + x));
  if (withText.length < slides.length) L.push('Alcune pagine qui non hanno testo (scansioni o foto): dovrebbero essere allegate a questa chat.');
  return L;
}
const pageRef = (m, n) => { const s = getSlides(m).find((x) => x.n === n); return `pagina ${n}${s && !isPhoto(s) && s.title ? ' — "' + s.title + '"' : ''}`; };
export function buildTaskPrompt(m, task) {
  const name = (i) => (m.speakers && m.speakers[i]) || 'Persona ' + (i + 1);
  const L = [];
  L.push('Sono un notaio italiano. Mi serve il tuo aiuto per svolgere un to-do nato da una riunione. Qui sotto trovi tutto quello che serve sapere.');
  L.push('', '## Il to-do', task.text);
  if (task.owner) L.push(`Chi deve farlo: ${task.owner}`);
  if (task.by) L.push(`Chiesto da: ${task.by}`);
  if (task.quote) L.push(`Cosa è stato detto: "${task.quote}"`);
  L.push('', '## Contesto');
  L.push(`Riunione: ${m.title || 'Senza titolo'} (${new Date(m.createdAt).toLocaleDateString('it-IT', { dateStyle: 'medium' })})`);
  if (m.kind) L.push('Tipo di pratica: ' + m.kind);
  if ((m.about || '').trim()) L.push('Di cosa trattava: ' + m.about.trim().replace(/\s+/g, ' '));
  if (task.slide) {
    L.push(`Documento interessato: ${pageRef(m, task.slide)}`);
    const others = (m.tasks || []).filter((t) => t.slide === task.slide && t.id !== task.id);
    if (others.length) { L.push('Altri to-do sulla stessa pagina (solo per sapere, non farli ora):', ...others.map((t) => '- ' + t.text)); }
  }
  const D = docLines(m, task.slide ? [task.slide] : []);
  if (D.length) L.push('', '## Documenti', ...D);
  if (task.t !== null && task.t !== undefined && (m.segments || []).length) {
    const near = m.segments.filter((x) => x.end >= task.t - 60 && x.start <= task.t + 90);
    if (near.length) {
      L.push('', '## Cosa è stato detto intorno a quel momento', '(trascrizione automatica, quindi aspettati qualche parola capita male)');
      for (const x of near) L.push(`[${fmtTime(x.start)}] ${name(x.spk)}: ${plain(x.text)}`);
    }
  }
  L.push('', '## Come voglio che lavori');
  L.push(...WORK_RULES(false));
  L.push('', 'Rispondi in italiano.');
  return L.join('\n');
}

// Prompts asking Claude to carry out several chosen tasks, from one meeting or from several.
function meetingSection(m, tasks, first) {
  const name = (i) => (m.speakers && m.speakers[i]) || 'Persona ' + (i + 1);
  const L = [];
  L.push(`Riunione: ${m.title || 'Senza titolo'} (${new Date(m.createdAt).toLocaleDateString('it-IT', { dateStyle: 'medium' })})`);
  if (m.kind) L.push('Tipo di pratica: ' + m.kind);
  if (m.about) L.push(`Di cosa trattava: ${m.about}`);
  L.push('', 'To-do:');
  tasks.forEach((t, i) => {
    L.push(`${first + i}. ${t.text}`);
    if (t.owner) L.push(`   Chi deve farlo: ${t.owner}`);
    if (t.by) L.push(`   Chiesto da: ${t.by}`);
    if (t.quote) L.push(`   Cosa è stato detto: "${t.quote}"`);
    if (t.slide) L.push(`   Documento interessato: ${pageRef(m, t.slide)}`);
    if (t.t !== null && t.t !== undefined) L.push(`   Emerso a [${fmtTime(t.t)}] nella trascrizione`);
  });
  const nums = [...new Set(tasks.filter((t) => t.slide).map((t) => t.slide))].sort((a, b) => a - b);
  const D = docLines(m, nums);
  if (D.length) L.push('', ...D);
  // transcript around each task, merged where the windows overlap
  const wins = tasks.filter((t) => t.t !== null && t.t !== undefined).map((t) => [t.t - 45, t.t + 75]).sort((a, b) => a[0] - b[0]);
  const merged = []; for (const w of wins) { const l = merged[merged.length - 1]; if (l && w[0] <= l[1]) l[1] = Math.max(l[1], w[1]); else merged.push([...w]); }
  if (merged.length && (m.segments || []).length) {
    L.push('', 'Cosa è stato detto intorno a quei momenti (trascrizione automatica, quindi aspettati qualche parola capita male):');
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
  L.push(`Sono un notaio italiano. Mi serve il tuo aiuto per svolgere ${total} to-do nati da ${groups.length > 1 ? groups.length + ' riunioni' : 'una riunione'}. Qui sotto trovi tutto quello che serve sapere.`);
  let n = 1;
  groups.forEach((g, i) => { L.push('', groups.length > 1 ? `## Riunione ${i + 1}` : '## Contesto e to-do', ...meetingSection(g.m, g.tasks, n)); n += g.tasks.length; });
  L.push('', '## Come voglio che lavori');
  L.push(...WORK_RULES(true));
  L.push('', 'Rispondi in italiano.');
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
  L.push('- Tieni ogni riga, nello stesso ordine, con il suo numero. Non unire, dividere, togliere o aggiungere righe.');
  L.push('- Correggi solo errori di riconoscimento, ortografia e punteggiatura. Tieni le parole e lo stile di chi parla: non riassumere, non riformulare, non ripulire il contenuto.');
  L.push('- Usa il contesto di tutta la riunione, i documenti e i nomi qui sotto per correggere nomi, società, cifre e termini giuridici.');
  L.push('- Numeri: il riconoscimento vocale mescola cifre e parole e spezza i numeri grandi ("350 nove mila", "2 miliardi, 735 milioni, 670.475.566"). Ricostruisci ogni importo come l\'ha detto chi parla e scrivilo in cifre con i separatori italiani (359.000; euro 2.735.670.475,56), le percentuali come 12,5%, le date come 12 dicembre 2026.');
  L.push(LEGAL);
  L.push('- Dove non sei sicuro di una parola, un nome, una cifra o un passaggio, scrivi comunque la tua ipotesi migliore ma racchiudila così: {?ipotesi migliore?}. Filippo riascolterà quei punti e li correggerà a mano. Usalo solo per dubbi veri, mai per righe intere. Lascia i {?...?} già presenti nel testo, a meno che ora tu ne sia sicuro.');
  L.push('- Chi parla: ogni riga inizia con un codice (P1, P2...) indovinato dalla voce, spesso sbagliato (a volte sono tutti P1). Correggilo in base al contenuto: i cambi di turno ("Grazie, Presidente", "do la parola a..."), le persone che si presentano, le risposte alle domande. Tieni il codice se il contenuto non dà motivo di cambiarlo. Usa i codici esistenti; chi parla per la prima volta prende il primo numero libero. Usa solo i codici, mai i nomi.');
  L.push('- Non togliere nulla, ma se una riga è chiaramente inventata dal riconoscimento vocale su un silenzio (per esempio un "Ciao!" o "Grazie." isolato, lontano da ogni discorso, oppure "Sottotitoli a cura di..."), restituisci quella riga come "#12 P1: [—]".');
}
function contextLines(m, L) {
  if (m.kind) L.push('Tipo di pratica: ' + m.kind + '. Cerca in particolare ciò che serve di solito per questo tipo di atto.');
  if ((m.about || '').trim()) L.push('Di cosa tratta la riunione, con parole mie prima che iniziasse: ' + m.about.trim().replace(/\s+/g, ' '));
  if ((m.focus || []).length) L.push('In questa riunione fai più attenzione a: ' + m.focus.join(', ').toLowerCase() + '.');
  const names = Object.entries(m.speakers || {}).filter(([, x]) => x && !/^(Persona|Speaker) \d+$/i.test(x)).map(([k, x]) => `P${+k + 1} = ${x}`);
  if (names.length) L.push('Persone già riconosciute (tieni i loro codici e scrivi i nomi così): ' + names.join(', ') + '.');
  if ((m.attendees || []).length) L.push('Persone attese alla riunione: ' + m.attendees.map((a) => a.name || a).join(', ') + '.');
  const slides = getSlides(m);
  if (slides.length) {
    L.push('', '=== DOCUMENTI (numerati; utili anche per nomi, cifre e termini) ===');
    let n = 0;
    for (const s of slides) { const body = (s.text || '').split('\n').filter((x) => x && x !== s.title).join(' | ').slice(0, 300); const line = `Documento ${s.n}: ${s.title || ''}${body ? ' — ' + body : ''}`; n += line.length; if (n > 6000) break; L.push(line); }
  }
}
const lineOf = (s, withTime) => `#${s.id}${withTime ? ' [' + fmtFull(s.start) + ']' : ''} P${s.spk + 1}${withTime && s.slide ? ' {doc ' + s.slide + '}' : ''}: ${s.text}`;
// Only this message counts. With an empty or near-empty transcript Claude used to fill the title from the
// sender's own memory and past chats (Francesco's work), so say it plainly, and only pass a title Filippo typed himself.
const TITLE_RULE = '- "title": prendilo SOLO da ciò che viene detto in questa trascrizione (e dai documenti in questo messaggio). Non usare mai ciò che ricordi di me, le mie altre chat, progetti o file: non riguardano questa riunione. Se la trascrizione è vuota o non ha un vero argomento (solo saluti, silenzio o rumore), scrivi esattamente "Riunione senza contenuto". Lo stesso vale per il riassunto, i punti critici e i to-do: usa solo questo messaggio e lasciali vuoti se non è stato detto nulla.';
const named = (m) => (m.title && m.titleManual ? ` ("${m.title}")` : '');
// First line of every prompt: tells Filippo what this is, and lets the app spot it if it is pasted back by mistake.
export const HEAD = 'NOTAIO · DOMANDA PER CLAUDE (incollala in Claude e invia; poi copia la risposta di Claude e incollala in Notaio)';
// The app's own prompt, pasted back instead of Claude's reply?
export const isOwnPrompt = (t) => /NOTAIO · DOMANDA PER CLAUDE/.test(t) || /^=== (TRANSCRIPT|TRASCRIZIONE) ===$/m.test(t) || /^(Below is the transcript of a meeting|Qui sotto c'è la trascrizione di una riunione)/m.test(t);
const INTRO = (m) => 'Qui sotto c\'è la trascrizione di una riunione in italiano' + named(m) + '. Sono Filippo, notaio italiano. È stata fatta dal riconoscimento vocale automatico su un telefono, che capisce male molte cose: parole attaccate o spezzate ("Arna Semblea" = "all\'assemblea"), parole dal suono simile ("mesi" = "mezzi", "ascenti" = "assenti", "in formo" = "informo", "asionisti" = "azionisti", "sub delegue" = "subdeleghe"), nomi, numeri e termini giuridici.';

// Text-only correction for the earlier parts of a very long meeting.
export function buildFixPrompt(m, part, of) {
  const segs = fixParts(m)[part] || [];
  const L = [HEAD, INTRO(m).replace('. Sono Filippo', (of > 1 ? `, parte ${part + 1} di ${of}` : '') + '. Sono Filippo'), '', 'Correggi ogni riga in modo che dica ciò che chi parla ha detto davvero.', 'Regole:'];
  fixRules(L);
  L.push('- Metti tutta la risposta in UN SOLO blocco di codice (```text ... ```), così la copio con un tocco: solo le righe corrette, una per riga, esattamente in questa forma, niente prima o dopo il blocco:', '#12 P2: testo corretto della riga 12', '');
  contextLines(m, L);
  L.push('', '=== TRASCRIZIONE ===');
  for (const s of segs) L.push(lineOf(s, false));
  return L.join('\n');
}

// Everything in one go. part/of only matter for very long meetings (see fixParts).
export function buildAllPrompt(m, part = 0, of = 1) {
  const parts = fixParts(m), mine = parts[part] || [], before = parts.slice(0, part).flat();
  const L = [HEAD, INTRO(m), ''];
  L.push('Fai quattro lavori, in quest\'ordine, e rispondi in italiano con le quattro sezioni esattamente come indicato in fondo.');
  L.push('');
  L.push('LAVORO 1, TESTO: correggi ogni riga della trascrizione' + (before.length ? ' dalla #' + mine[0].id + ' in poi (le righe prima sono già state corrette: usale solo come contesto, non ripeterle)' : '') + ' in modo che dica ciò che chi parla ha detto davvero.');
  L.push('Regole:');
  fixRules(L);
  L.push('');
  L.push('LAVORO 2, VERBALE: dalla trascrizione corretta, scrivi in italiano il "verbale" di tutta la riunione.');
  L.push('- Riporta ogni intervento in terza persona, nell\'ordine in cui è stato fatto, nello stile dei verbali: "Il dott. Rossi dichiara che...", "Il Presidente fa presente che...", "Il socio Bianchi chiede se...".');
  L.push('- Chiama le persone con i nomi o i ruoli che hanno nella riunione; altrimenti chiamale Persona 1, Persona 2... secondo i loro codici P1, P2.');
  L.push('- Mantieni tutto ciò che è sostanziale: dichiarazioni, domande, risposte, cifre, date, decisioni e votazioni. Togli solo saluti, ripetizioni e parole di riempimento. Non aggiungere nulla che non sia stato detto.');
  L.push('- Un paragrafo per intervento. Solo testo semplice: niente titoli, elenchi o grassetto.');
  L.push('');
  L.push('LAVORI 3 e 4, DATI: un oggetto JSON con il titolo, il riassunto, i punti critici e la mia lista di to-do (lascia i nomi dei campi in inglese, come qui).');
  L.push('{"title": "un nome breve per questa riunione, da 3 a 6 parole, sul tema principale", "summary": ["...", "..."], "issues": [{"issue": "...", "prompt": "..."}], "tasks": [{"task": "...", "slide": 7, "time": "00:12:34", "owner": "...", "requested_by": "...", "quote": "..."}]}');
  L.push(TITLE_RULE);
  L.push('- "summary": da 3 a 6 frasi brevi in italiano semplice. Di cosa si è parlato, cosa si è deciso, cosa resta aperto. Niente che non sia stato detto.');
  L.push('- "issues": i punti critici: dubbi giuridici, rischi, cose che non tornano, questioni aperte da studiare prima dell\'atto. "issue" è una frase breve; "prompt" è una domanda completa che posso mandare a Claude per studiarlo (chi è coinvolto, i fatti emersi nella riunione, cosa devo sapere esattamente). Lista vuota se non ce ne sono. Non inventare problemi.');
  L.push('- "tasks": ogni cosa da fare per me (sono Filippo, il notaio; posso comparire come Filippo, Notaio o una Persona senza nome), per il mio studio, per i clienti o per chiunque altro: cose da fare, mandare, verificare o seguire. Un to-do per ogni azione distinta, che inizia con un verbo. "time" va copiato esattamente dal [hh:mm:ss] della riga in cui viene fuori la prima volta. "slide" è il numero del documento a cui si riferisce, oppure null; l\'etichetta {doc N} su una riga è solo un\'ipotesi dell\'app. "owner" e "requested_by" sono nomi, ruoli o Persona N, oppure null. "quote" sono poche parole dette davvero.');
  L.push('- Scrivi tutto in italiano. Le parole che restano incerte: scrivile seguite da [?], esattamente come nel testo corretto.');
  L.push('');
  L.push('IMPORTANTE, il formato della risposta: metti TUTTA la risposta in UN SOLO blocco di codice (```text all\'inizio, ``` alla fine), così la copio tutta con un tocco. Niente prima o dopo il blocco e nessun altro ``` al suo interno (scrivi il JSON come testo semplice, senza un suo blocco di codice). Dentro, usa esattamente questi separatori di sezione, ognuno su una riga a sé:');
  L.push('```text');
  L.push('=== TESTO ===');
  L.push('#12 P2: testo corretto della riga 12');
  L.push('(una riga per ogni riga della trascrizione' + (before.length ? ' dalla #' + mine[0].id : '') + ')');
  L.push('=== VERBALE ===');
  L.push('(il verbale)');
  L.push('=== DATI ===');
  L.push('{ ...l\'oggetto JSON... }');
  L.push('=== FINE ===');
  L.push('```');
  L.push('');
  contextLines(m, L);
  L.push('', '=== TRASCRIZIONE ===');
  for (const s of before) L.push(lineOf({ ...s, text: plain(s.text) }, true));
  if (before.length) L.push('--- da qui iniziano le righe da correggere ---');
  for (const s of mine) L.push(lineOf(s, true));
  return L.join('\n');
}
// After the text has been corrected: verbale, summary, critical points and to-dos only, text taken as final.
export function buildUpdatePrompt(m) {
  const L = [HEAD, 'Qui sotto c\'è la trascrizione di una riunione in italiano' + named(m) + '. Sono Filippo, notaio italiano.', ''];
  L.push('Questa trascrizione è GIÀ STATA CORRETTA e controllata da me: considerala definitiva. Non correggerla, non segnalare possibili errori o parole dubbie, non commentarne la qualità. Le parole seguite da [?] sono ancora incerte: lasciale come sono, seguite da [?].');
  L.push('Fai questi lavori e rispondi in italiano con le sezioni esattamente come indicato in fondo.');
  L.push('');
  L.push('LAVORO 1, VERBALE: dalla trascrizione, scrivi in italiano il "verbale" di tutta la riunione.');
  L.push('- Riporta ogni intervento in terza persona, nell\'ordine in cui è stato fatto, nello stile dei verbali: "Il dott. Rossi dichiara che...", "Il Presidente fa presente che...", "Il socio Bianchi chiede se...".');
  L.push('- Chiama le persone con i nomi o i ruoli che hanno nella riunione; altrimenti chiamale Persona 1, Persona 2... secondo i loro codici P1, P2.');
  L.push('- Mantieni tutto ciò che è sostanziale: dichiarazioni, domande, risposte, cifre, date, decisioni e votazioni. Togli solo saluti, ripetizioni e parole di riempimento. Non aggiungere nulla che non sia stato detto.');
  L.push('- Un paragrafo per intervento. Solo testo semplice: niente titoli, elenchi o grassetto.');
  L.push('');
  L.push('LAVORO 2, DATI: un oggetto JSON con il titolo, il riassunto, i punti critici e la mia lista di to-do (lascia i nomi dei campi in inglese, come qui).');
  L.push('{"title": "un nome breve per questa riunione, da 3 a 6 parole, sul tema principale", "summary": ["...", "..."], "issues": [{"issue": "...", "prompt": "..."}], "tasks": [{"task": "...", "slide": 7, "time": "00:12:34", "owner": "...", "requested_by": "...", "quote": "..."}]}');
  L.push(TITLE_RULE);
  L.push('- "summary": da 3 a 6 frasi brevi in italiano semplice. Di cosa si è parlato, cosa si è deciso, cosa resta aperto. Niente che non sia stato detto.');
  L.push('- "issues": i punti critici: dubbi giuridici, rischi, cose che non tornano, questioni aperte da studiare prima dell\'atto. "issue" è una frase breve; "prompt" è una domanda completa che posso mandare a Claude per studiarlo (chi è coinvolto, i fatti emersi nella riunione, cosa devo sapere esattamente). Lista vuota se non ce ne sono. Non inventare problemi.');
  L.push('- "tasks": ogni cosa da fare per me (sono Filippo, il notaio; posso comparire come Filippo, Notaio o una Persona senza nome), per il mio studio, per i clienti o per chiunque altro: cose da fare, mandare, verificare o seguire. Un to-do per ogni azione distinta, che inizia con un verbo. "time" va copiato esattamente dal [hh:mm:ss] della riga in cui viene fuori la prima volta. "slide" è il numero del documento a cui si riferisce, oppure null; l\'etichetta {doc N} su una riga è solo un\'ipotesi dell\'app. "owner" e "requested_by" sono nomi, ruoli o Persona N, oppure null. "quote" sono poche parole dette davvero.');
  L.push('- Scrivi tutto in italiano.');
  L.push('');
  L.push('IMPORTANTE, il formato della risposta: metti TUTTA la risposta in UN SOLO blocco di codice (```text all\'inizio, ``` alla fine), così la copio tutta con un tocco. Niente prima o dopo il blocco e nessun altro ``` al suo interno (scrivi il JSON come testo semplice, senza un suo blocco di codice). Dentro, usa esattamente questi separatori di sezione, ognuno su una riga a sé:');
  L.push('```text');
  L.push('=== VERBALE ===');
  L.push('(il verbale)');
  L.push('=== DATI ===');
  L.push('{ ...l\'oggetto JSON... }');
  L.push('=== FINE ===');
  L.push('```');
  L.push('');
  contextLines(m, L);
  L.push('', '=== TRASCRIZIONE ===');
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
