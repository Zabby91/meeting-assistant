import { db, buildWav, readPcm, SR } from './db.js';
import { Recorder, wake, captureSnippet } from './recorder.js';
import { importAudioFile } from './audio-import.js';
import { photoTime, placePhotos } from './photo-import.js';
import { autoTitle, titleFromReply, summaryFromReply } from './title.js';
import { makeBackup, inspectBackup, restoreBackup } from './backup.js';
import { initSync, syncNow, syncState, setSync, signIn, fetchAudio, NeedSignInError } from './sync.js';
import { listModels, deleteModels, meetingSizes, deleteOrphans } from './storage.js';
import { wordsFromTsrp, segmentsFromWords, alignPastedText, parseLabeled } from './transcript-import.js';
import { transcribeMeeting, resetWorker, asrModel } from './transcribe.js';
import { detectSpeakers } from './speakers.js';
import { reviewClips, clipPcm, applyReview, identifySpeakers, rememberSpeaker, enrollSample, MATCH } from './voices.js';
import { getSlides, hasDeck, importPdf, importPptx, linkSlides } from './slides.js';
import { buildPrompt, buildTaskPrompt, buildTasksPrompt, parseReply, fmtTime, groupTasks, tasksAsText, buildVerbalePrompt, buildIssuePrompt, issuesFromReply, fixParts, buildFixPrompt, buildAllPrompt, buildUpdatePrompt, splitAllReply, isOwnPrompt, parseFixReply, DOUBT, plain } from './tasks.js';
import { fx } from './fx.js';
import { sceneHtml } from './scene.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('#app');

const MODELS = [
  ['onnx-community/whisper-tiny', 'Veloce (tiny, ~65 MB)'],
  ['onnx-community/whisper-base', 'Equilibrato (base, ~130 MB)'],
  ['onnx-community/whisper-small', 'Preciso (small, ~250 MB, lento)'],
  ['onnx-community/whisper-large-v3-turbo', 'Massimo (turbo, ~1 GB, serve il chip grafico)'],
];
const LANGS = [['auto', 'Rileva da solo'], ['english', 'English'], ['italian', 'Italiano'], ['french', 'Français'], ['german', 'Deutsch'], ['spanish', 'Español']];
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const ANDROID = /Android/i.test(navigator.userAgent);
// Android Chrome offers its own install prompt: keep it for the Install button on Home.
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; if (S.view === 'home') render(); });
window.addEventListener('appinstalled', () => { installPrompt = null; if (S.view === 'home') render(); });
// iPhones start on the lightest, safest setup; it can be raised in Settings once it works.
const settings = Object.assign(IOS ? { model: MODELS[0][0], language: 'italian', neural: false, gpu: false, coi: true, voices: true } : { model: MODELS[1][0], language: 'italian', neural: false, gpu: true, coi: true, voices: true }, JSON.parse(localStorage.getItem('settings') || '{}'));
const saveSettings = () => localStorage.setItem('settings', JSON.stringify(settings));
// If the browser killed the page during transcription last time, step down to a safer setup and say so.
let crashNote = '';
try {
  const c = JSON.parse(localStorage.getItem('crumb') || 'null');
  if (c) {
    localStorage.removeItem('crumb');
    let fix = '';
    if (c.voice) { settings.voices = false; fix = 'Ho disattivato il riconoscimento delle voci salvate, che richiede più memoria di quella concessa dal telefono. La trascrizione non cambia.'; }
    else if (/turbo/.test(c.model || '')) { settings.model = MODELS[2][0]; fix = 'Il modello Massimo è troppo pesante per questo telefono: sono passato a Preciso.'; }
    else if (c.gpu) { settings.gpu = false; fix = 'Ho impostato il Processore su Compatibilità.'; }
    else if (c.threads > 1) { settings.coi = false; fix = 'Ho impostato la Velocità su Un solo core.'; }
    else if (settings.model !== MODELS[0][0]) { settings.model = MODELS[0][0]; fix = 'Sono passato al modello Veloce, che usa meno memoria.'; }
    else fix = 'È già impostata la configurazione più leggera: segnala il problema.';
    saveSettings();
    crashNote = `L'ultima volta il telefono ha chiuso l'app durante: ${c.stage} (${c.model.split('/')[1] || c.model}). ${fix}${c.voice ? '' : ' Apri la riunione e tocca Trascrivi per continuare.'}`;
  }
} catch {}

const S = { view: 'home', m: null, tab: 'record', rec: null, job: null, curSlide: 0, list: [] };

// ---- small UI helpers -------------------------------------------------------
let toastT;
function toast(msg, ms = 2200) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), ms); }
function sheet(html) { $('#sheet-body').innerHTML = html; $('#sheet-body').style.transform = ''; $('#sheet').hidden = false; document.documentElement.classList.add('sheet-open'); hydrate($('#sheet-body')); syncPill(); }
function closeSheet() { $('#sheet').hidden = true; $('#sheet-body').innerHTML = ''; $('#sheet-body').style.transform = ''; document.documentElement.classList.remove('sheet-open'); syncPill(); }
const dismissSheet = () => (S.vc ? vcFinish() : closeSheet());
$('#sheet-bg').onclick = dismissSheet;
// Pull the sheet down to close it (from its top, or anywhere once its content is scrolled to the top). The page behind never moves.
{
  const body = $('#sheet-body'); let y0 = null, dy = 0;
  body.addEventListener('touchstart', (e) => { if (e.touches.length !== 1 || e.target.closest('input, textarea, select')) return; y0 = body.scrollTop <= 0 ? e.touches[0].clientY : null; dy = 0; body.style.transition = 'none'; }, { passive: true });
  body.addEventListener('touchmove', (e) => {
    if (y0 === null) return;
    dy = e.touches[0].clientY - y0;
    if (dy <= 0) { dy = 0; body.style.transform = ''; return; } // scrolling up inside the sheet: let it scroll
    if (e.cancelable) e.preventDefault();
    body.style.transform = `translateY(${dy}px)`;
  }, { passive: false });
  const end = () => {
    if (y0 === null) return; y0 = null;
    body.style.transition = 'transform .2s';
    if (dy > 110) { body.style.transform = 'translateY(100%)'; setTimeout(dismissSheet, 180); } else body.style.transform = '';
  };
  body.addEventListener('touchend', end); body.addEventListener('touchcancel', end);
  $('#sheet-bg').addEventListener('touchmove', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
}

const urls = new Map();
async function blobUrl(key) {
  if (urls.has(key)) return urls.get(key);
  const b = await db.getBlob(key);
  if (!b) return '';
  const u = URL.createObjectURL(b); urls.set(key, u); return u;
}
function hydrate(root = app) { root.querySelectorAll('img[data-blob]').forEach(async (img) => { const u = await blobUrl(img.dataset.blob); if (u) img.src = u; img.removeAttribute('data-blob'); }); }
const spkName = (m, i) => (m.speakers && m.speakers[i]) || 'Persona ' + (i + 1);
const save = () => db.putMeeting(S.m);

function pcmWavUrl(pcm) {
  const dv = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const w = (o, str) => { for (let i = 0; i < str.length; i++) dv.setUint8(o + i, str.charCodeAt(i)); };
  w(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, SR, true); dv.setUint32(28, SR * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) dv.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true);
  return URL.createObjectURL(new Blob([dv.buffer], { type: 'audio/wav' }));
}
// Voice check: one reusable player, so that after the first tap iOS lets the next clips start on their own.
const vcAudio = new Audio();
async function vcShow() {
  const c = S.vc, clip = c.items[c.i];
  if (!clip) return vcFinish();
  const url = pcmWavUrl(await clipPcm(clip));
  if (S.vc !== c) return;
  if (c.url) URL.revokeObjectURL(c.url); c.url = url; vcAudio.src = url;
  const nm = esc(c.v.name);
  sheet(`<h2>È ${nm}?</h2>
    <p class="small dim">Clip ${c.i + 1} di ${c.items.length} · ${esc(clip.title)} a ${fmtTime(clip.t)}${clip.near ? ' · l\'app non era sicura di questa' : ''}</p>
    <button class="wide" data-act="vcplay">▶ Ascolta la clip</button>
    <div class="card small" style="font-weight:400">“${esc(clip.text)}”</div>
    <button class="primary wide" data-act="vcans" data-a="1">Sì, è ${nm}</button>
    <button class="wide" data-act="vcans" data-a="0">No, non è ${nm}</button>
    <button class="ghost wide" data-act="vcans" data-a="">Non so, salta</button>
    <button class="ghost wide" data-act="vcdone">Finisci ora</button>`);
  vcAudio.play().catch(() => {}); // starts by itself once a first tap has unlocked audio
}
async function vcFinish() {
  const c = S.vc; if (!c) return; S.vc = null;
  vcAudio.pause(); if (c.url) URL.revokeObjectURL(c.url);
  const n = c.ans.filter((a) => a.yes !== null).length;
  if (!n) { closeSheet(); return; }
  sheet(`<h2>Salvo le risposte</h2><p class="small dim" id="vcprog">Imparo da ${n} clip. La prima volta scarica il modello delle voci.</p>`);
  try {
    wake.on();
    const r = await applyReview(c.v.id, c.ans, (st) => { const el = $('#vcprog'); if (el) el.textContent = st.phase === 'voicemodel' ? `Scarico il modello delle voci: ${Math.round(st.pct * 100)}%` : `Ascolto le clip: ${Math.round(st.pct * 100)}%`; });
    resetWorker();
    S.menuTab = 'voices'; closeSheet(); render();
    sheet(`<h2>Voce di ${esc(c.v.name)} aggiornata</h2><p class="small">${r.yes} clip aggiunte alla voce di ${esc(c.v.name)}. ${r.no} segnate come non di ${esc(c.v.name)}.</p>
      <p class="small dim">Non è stato tolto nulla dalle riunioni. Un "no" insegna solo all'app come non suona ${esc(c.v.name)}. Per applicare la voce aggiornata a una riunione vecchia, aprila e scegli il numero di persone nel menu.</p>
      <button class="primary wide" data-act="closesheet">OK</button>`);
  } catch (e) { console.error(e); resetWorker(); closeSheet(); toast('Non sono riuscito a salvare le risposte: ' + e.message, 5000); }
  finally { wake.off(); try { localStorage.removeItem('crumb'); } catch {} }
}

// ---- audio player -------------------------------------------------------------
const audio = $('#audio');
const P = { id: null, url: null };
let audioBusy = null;
function ensureAudio(silent) {
  if (!audioBusy) audioBusy = ensureAudio2(silent).finally(() => (audioBusy = null));
  return audioBusy;
}
async function ensureAudio2(silent) {
  const m = S.m;
  if (!m || !m.samples || m.textOnly || (P.id === m.id && P.url)) return;
  if (P.url) URL.revokeObjectURL(P.url);
  if (!silent) toast('Preparo l\'audio…');
  const orig = m.origAudio ? await db.getBlob(m.origAudio) : null;
  P.url = URL.createObjectURL(orig || (await buildWav(m))); P.id = m.id;
  audio.src = P.url;
  await new Promise((res) => { audio.onloadedmetadata = res; audio.onerror = res; setTimeout(res, 4000); });
  $('#seek').max = m.duration;
  $('#seek').value = 0;
}
// end: stop by itself there (short clips when checking a doubtful word); any other jump plays on.
async function jump(t, end = null) {
  S.clipEnd = null;
  if (!S.m || !S.m.samples || S.rec) return;
  if (S.m._audioMissing) return toast('L\'audio è sull\'altro dispositivo. Apri il menu della riunione per scaricarlo da Google Drive', 4000);
  if (S.m.textOnly) return toast('L\'audio di questa riunione è stato eliminato');
  // play() must start inside the tap on iOS, so kick it off before any long await when possible
  if (P.id !== S.m.id) await ensureAudio();
  if (!S.m) return;
  audio.currentTime = Math.max(0, t);
  S.clipEnd = end;
  try { await audio.play(); } catch { toast('Tocca ▶ per ascoltare'); }
}
audio.addEventListener('timeupdate', () => { if (S.clipEnd !== null && S.clipEnd !== undefined && audio.currentTime >= S.clipEnd) { S.clipEnd = null; audio.pause(); } });
function unloadAudio() { audio.pause(); audio.removeAttribute('src'); audio.load(); if (P.url) URL.revokeObjectURL(P.url); P.url = null; P.id = null; }
$('#pp').onclick = async () => { await ensureAudio(); audio.paused ? audio.play() : audio.pause(); };
$('#back10').onclick = () => { audio.currentTime = Math.max(0, audio.currentTime - 10); };
$('#rate').onclick = (e) => { const r = [1, 1.5, 2, 0.75]; const n = r[(r.indexOf(audio.playbackRate) + 1) % r.length]; audio.playbackRate = n; e.target.textContent = n + '×'; };
$('#seek').oninput = async (e) => { await ensureAudio(); audio.currentTime = +e.target.value; };
audio.onplay = audio.onpause = () => { $('#pp').textContent = audio.paused ? '▶' : '❚❚'; const b = $('.bplay'); if (b) b.innerHTML = audio.paused ? BPI.play : BPI.pause; };
audio.ontimeupdate = () => {
  $('#seek').value = audio.currentTime; $('#ptime').textContent = fmtTime(audio.currentTime);
  if (S.view === 'meeting' && S.tab === 'transcript') markNow();
};
let nowId = null;
function markNow() {
  const t = audio.currentTime, segs = S.m.segments || [];
  let cur = null; for (const s of segs) { if (s.start <= t + 0.05) cur = s; else break; }
  if (!cur || cur.id === nowId) return;
  nowId = cur.id;
  app.querySelectorAll('.seg.now').forEach((e) => e.classList.remove('now'));
  const el = $(`.seg[data-id="${cur.id}"]`);
  if (el) { el.classList.add('now'); if (!audio.paused) el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
}

// ---- rendering ----------------------------------------------------------------
const ICON = {
  back: '<svg class="i" viewBox="0 0 24 24"><path d="m15 6-6 6 6 6"/></svg>',
  more: '<svg class="i" viewBox="0 0 24 24"><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></svg>',
  mic: '<svg class="i" viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg>',
  cam: '<svg class="i" viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>',
  dots: '<svg class="i" viewBox="0 0 24 24"><circle cx="8" cy="8" r="1.3"/><circle cx="16" cy="8" r="1.3"/><circle cx="8" cy="16" r="1.3"/><circle cx="16" cy="16" r="1.3"/></svg>',
  plus: '<svg class="i" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  cal: '<svg class="i" viewBox="0 0 24 24"><rect x="4" y="5" width="16" height="15" rx="3"/><path d="M4 10h16M9 3v4M15 3v4"/></svg>',
  doc: '<svg class="i" viewBox="0 0 24 24"><path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5"/></svg>',
  people: '<svg class="i" viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a6.5 6.5 0 0 1 3.5 5.5"/></svg>',
  slide: '<svg class="i" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="12" rx="2"/><path d="M8 21h8M12 17v4"/></svg>',
  clock: '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2"/></svg>',
  group: '<svg class="i" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="6" rx="2"/><rect x="4" y="14" width="16" height="6" rx="2"/></svg>',
  person: '<svg class="i" viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>',
  arrow: '<svg class="i" viewBox="0 0 24 24"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
};
const initials = (n) => { const w = String(n).trim().split(/\s+/); return /^(Speaker|Persona)$/i.test(w[0]) && w[1] ? 'P' + w[1] : (w[0][0] || '?').toUpperCase() + (w[1] ? w[1][0].toUpperCase() : ''); };
const avatar = (m, i) => `<span class="av c${i % 6}">${esc(initials(spkName(m, i)))}</span>`;
const spkIds = (m) => { const ids = [...new Set((m.segments || []).map((s) => s.spk))]; return ids.length ? ids.sort((a, b) => a - b) : []; };
const greeting = () => ''; // the hourly message is written by fx.js (fx.hello)

function render() {
  $('#playerbar').hidden = !(S.view === 'meeting' && S.m && S.m.samples > 0 && !S.m.textOnly && !S.rec);
  syncPill();
  const live = S.view === 'meeting' && !!S.rec && S.tab === 'record';
  document.body.classList.toggle('live', live);
  if (S.view !== 'home') { document.body.classList.remove('night'); document.body.style.background = ''; document.documentElement.style.background = ''; }
  const tc = $('meta[name=theme-color]'); if (tc) tc.content = live ? '#0B0B0C' : '#141516';
  if (S.view === 'home') return renderHome();
  sipOff = true; // the opening is only for arriving on Home
  if (S.view === 'alltasks') return renderAllTasks();
  if (S.view === 'allmeetings') return renderAllMeetings();
  renderMeeting();
}

// "Sipario": the opening of the Home. It plays once, when the app opens on Home: the logo shows in the middle of the
// screen, glides to its corner, then the page rises. A re-render in the first seconds carries on from where it was.
let sipStart = 0, sipOff = false;
async function renderHome() {
  S.list = await db.listMeetings();
  const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const mBytes = S.list.reduce((n, m) => n + (m.textOnly ? 0 : (m.samples || 0) * 2 + (m.origBytes || 0)) + (m.marks || []).filter((k) => k.img).length * 3e5, 0);
  const mSize = mBytes >= 1e9 ? (mBytes / 1e9).toFixed(1) + ' GB' : mBytes >= 5e5 ? Math.round(mBytes / 1e6) + ' MB' : '';
  if (S.view !== 'home') return; // the user already moved on while this was loading
  const open = S.list.reduce((n, m) => n + (m.tasks || []).filter((t) => !t.done).length, 0);
  // Cards up top: meetings that still have open tasks, else the latest ones.
  // Meetings prepared ahead but not recorded yet come first, right after the + card.
  const planned = S.list.filter((m) => !m.samples && !(m.segments || []).length);
  // Every meeting is in the carousel (newest first), so he can scroll through them all.
  const cards = [...planned, ...S.list.filter((m) => !planned.includes(m))].slice(0, 30);
  document.body.classList.remove('night');
  setTimeout(paintSky);
  const today = new Date();
  const dateLbl = today.toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long' });
  // Next planned meeting (today or later), shown as the outlined card.
  const next = planned.filter((m) => m.when && new Date(m.when).getTime() > Date.now() - 36e5).sort((x, y) => new Date(x.when) - new Date(y.when))[0] || planned[0];
  const nextCard = next ? `<button class="nextcard" data-act="open" data-id="${next.id}"><span class="lab">${next.when ? 'Prossima · ' + new Date(next.when).toLocaleString('it-IT', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : 'Da registrare'}</span><b>${esc(next.title)}</b><span class="sub">${[next.kind || '', (next.attendees || []).length ? `${next.attendees.length} ${next.attendees.length === 1 ? 'persona' : 'persone'}` : '', hasDeck(next) ? 'documento caricato' : ''].filter(Boolean).join(' · ') || 'Pronta da registrare'}</span></button>` : '';
  const recent = S.list.filter((m) => m !== next).slice(0, 5);
  const meName = ((await db.listVoices().catch(() => [])).find((v) => v.me) || {}).name;
  if (S.view !== 'home') return;
  if (!sipStart && !sipOff) sipStart = performance.now();
  const sipT = sipOff ? 1e9 : performance.now() - sipStart, sip = sipT < 2800;
  app.innerHTML = `<div class="page home${sip ? ' sip' : ''}"${sip ? ` style="--sip-t:-${(sipT / 1000).toFixed(2)}s"` : ''}>
    ${skyLayers()}<div class="homebar"><img class="brandlogo" data-act="logonod" src="icons/znr-logo.png" alt="ZNR Notai" width="96" height="48"><button class="iconbtn sqbtn" data-act="homemenu" aria-label="Menu: voci e impostazioni">${ICON.dots}</button></div>
    <div class="lab datelab">${esc(dateLbl)}</div>
    ${dayHeader(S.list, meName)}
    ${crashNote ? `<div class="warn">${esc(crashNote)}</div>` : ''}
    ${standalone ? '' : ANDROID
      ? (installPrompt ? `<div class="warn">Installa l'app per usarla al meglio, poi aprila dalla sua icona.<br><button class="primary" style="margin-top:10px" data-act="install">Installa l'app</button></div>`
        : `<div class="warn">Per installarla: tocca <b>⋮</b> in alto, poi <b>Installa app</b>.</div>`)
      : `<div class="warn">Per installarla: tocca <b>Condividi</b>, poi <b>Aggiungi alla schermata Home</b>.</div>`}
    ${nextCard}
    <div class="stats">
      <button class="stat" data-act="alltasks"><big>${open}</big><span>${open === 1 ? 'to-do aperto' : 'to-do aperti'} ›</span></button>
      <button class="stat" data-act="allmeetings"><big>${S.list.length}</big><span>${S.list.length === 1 ? 'riunione' : 'riunioni'}${mSize ? ' · ' + mSize : ''} ›</span></button>
    </div>
    <button class="planrow" data-act="plan">${ICON.plus}<span>Prepara una riunione</span></button>
    ${recent.length ? '<div class="lab sechead2">Recenti</div>' : ''}
    <div class="reclist">${recent.map(meetingRow).join('') || (next ? '' : '<p class="dim center" style="margin-top:28px">Tocca il microfono per iniziare.</p>')}</div>
    ${recent.length ? '<p class="small dim" style="margin:6px 0 0;font-weight:400">Per eliminare una riunione, scorrila a sinistra.</p>' : ''}
    ${S.list.length > 5 ? `<button class="wide" data-act="allmeetings">Vedi tutte le ${S.list.length} riunioni</button>` : ''}
    <div class="micdock"><button class="micbig" data-act="new" aria-label="Inizia a registrare">${ICON.mic}</button></div></div>`;
  if (sip) { // where the logo starts: the middle of the screen, whatever its size (closed or open Fold)
    const bar = $('.homebar'), logo = $('.brandlogo'), r = bar.getBoundingClientRect(), z = r.width / bar.offsetWidth || 1; // z: the open Fold shows the app enlarged
    logo.style.setProperty('--dx', ((innerWidth / 2 - r.left) / z - logo.offsetWidth / 2).toFixed(0) + 'px');
    logo.style.setProperty('--dy', ((innerHeight * .42 - r.top) / z - bar.offsetHeight / 2).toFixed(0) + 'px');
  }
  dayStart();
}

// The four-dot menu on Home: Voices and Settings live here.
async function homeMenu(tab = S.menuTab || 'voices') {
  S.menuTab = tab;
  const voices = await db.listVoices();
  voices.sort((x, y) => (y.me ? 1 : 0) - (x.me ? 1 : 0));
  let usage = 0;
  try { usage = (await navigator.storage.estimate()).usage || 0; } catch {}
  const I = MI;
  const bars = (n) => `<span class="vmeter">${[0, 1, 2, 3, 4].map((k) => `<i class="${k < Math.min(n, 5) ? 'on' : ''}"></i>`).join('')}</span>`;
  const toggle = (k, label, sub = '') => `<label class="mrow"><span class="mic2 ${k}">${I[k]}</span><span class="mtx"><b>${label}</b>${sub ? `<small>${sub}</small>` : ''}</span><input type="checkbox" class="mtog" data-set="${k}" ${settings[k] ? 'checked' : ''}></label>`;
  const pick = (k, icon, label, opts, val) => `<label class="mrow"><span class="mic2 ${icon}">${I[icon]}</span><span class="mtx"><b>${label}</b></span><span class="mval">${esc((opts.find(([v]) => String(v) === String(val)) || opts[0])[1].replace(/ \(.*/, ''))}</span><span class="mchev">›</span><select data-set="${k}" class="mpick">${opts.map(([v, l]) => `<option value="${v}" ${String(v) === String(val) ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`;
  const link = (act, icon, label, sub = '', right = '') => `<button class="mrow" data-act="${act}"><span class="mic2 ${icon}">${I[icon]}</span><span class="mtx"><b>${label}</b>${sub}</span>${right}<span class="mchev">›</span></button>`;
  const group = (title, rows) => `<div class="mgtitle">${title}</div><div class="mgroup">${rows.join('')}</div>`;
  const ss = syncState();
  const body = tab === 'voices' ? `
    <label class="mcardrow"><span class="mtx"><b>Riconosci le voci salvate</b><small>Riconosce la tua voce nelle nuove riunioni</small></span><input type="checkbox" class="mtog" data-set="voices" ${settings.voices ? 'checked' : ''}></label>
    ${voices.map((v, i) => `<div class="vcard${v.me ? ' me' : ''}" style="--vc:${VCOL[i % VCOL.length][0]};--vt:${VCOL[i % VCOL.length][1]}">
      <div class="vtop"><span class="vav">${esc((v.name || '?').trim().charAt(0).toUpperCase())}</span><span><b>${esc(v.name)}${v.me ? ' · tu' : ''}</b><span class="vsub">${bars(v.n || 1)} ${v.n || 1} ${(v.n || 1) > 1 ? 'campioni' : 'campione'}</span></span></div>
      <div class="vbtns"><button data-act="voicerename" data-id="${v.id}">${I.pen}Rinomina</button><button data-act="voicecheck" data-id="${v.id}">${I.ear}Verifica</button><button class="del" data-act="voicedel" data-id="${v.id}">${I.bin}Elimina</button></div></div>`).join('')}
    <div class="vadd">+ Per aggiungere una persona: apri una riunione, tocca il suo nome e scegli Ricorda questa voce</div>
    <button class="vme" data-act="voiceme">${ICON.mic}${voices.some((v) => v.me) ? 'Migliora la mia voce (15 s)' : 'Aggiungi la mia voce (15 s)'}</button>
    <p class="small dim mnote">Tocca Verifica per ascoltare e confermare la persona. Le voci restano sul telefono.</p>` : `
    ${group('TRASCRIZIONE', [pick('model', 'wave', 'Qualità', MODELS, settings.model), pick('language', 'globe', 'Lingua', LANGS, settings.language), pick('neural', 'ppl', 'Riconoscimento persone', [['0', 'Base (immediato, nessun download)'], ['1', 'Migliore (modello voci, ~100 MB da scaricare)']], settings.neural ? '1' : '0')])}
    ${group('PRESTAZIONI', [toggle('gpu', 'Usa il chip grafico', 'Più veloce. Disattiva se la trascrizione non riesce'), toggle('coi', 'Più core', self.crossOriginIsolated ? 'Attivo' : settings.coi ? 'Parte dopo che l\'app si ricarica una volta' : 'Disattiva se la trascrizione non riesce')])}
    ${group('I TUOI DATI', [link('storage', 'disk', 'Spazio', usage ? `<small>${(usage / 1e6).toFixed(0)} MB in tutto, modelli compresi</small>` : ''),
      link('syncsheet', 'cloud', 'Google Drive', ss.on ? `<small>${ss.error ? 'Da controllare' : ss.last ? `Sincronizzato ${ago(ss.last)}` : 'Attivo'}</small>` : '<small>Sincronizza tra i tuoi dispositivi</small>', `<span class="mstat ${ss.on ? (ss.error ? 'warn' : 'on') : ''}">${ss.on ? (ss.error ? '● Controlla' : '● Attivo') : 'No'}</span>`),
      link('backup', 'box', 'Backup e ripristino')])}
    <p class="small dim mnote">Tutto resta su questo telefono.</p>`;
  sheet(`<h2>Menu</h2><div class="tabs menutabs"><button class="${tab === 'voices' ? 'on' : ''}" data-act="menutab" data-tab="voices">Voci${voices.length ? ` (${voices.length})` : ''}</button><button class="${tab === 'settings' ? 'on' : ''}" data-act="menutab" data-tab="settings">Impostazioni</button></div><div class="menubody">${body}</div>`);
}
const VCOL = [['#D7F2EC', '#0E8A7C'], ['#FDEFD0', '#C98A0B'], ['#FBE0EE', '#B5236B'], ['#E6E0FA', '#6A4BC4'], ['#E0EEFD', '#1F55D6'], ['#FFE3DC', '#D9502F']];
const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const MI = {
  pen: svg('<path d="M4 20h4L19 9l-4-4L4 16z"/>'), ear: svg('<path d="M7 9a5 5 0 0 1 10 0c0 4-4 4-4 8a3 3 0 0 1-6 0"/><path d="M10 10a2 2 0 0 1 4 0"/>'), bin: svg('<path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13"/>'),
  wave: svg('<path d="M4 12h2M8 8v8M12 5v14M16 8v8M20 12h-2"/>'), globe: svg('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c3 3 3 14 0 17M12 3.5c-3 3-3 14 0 17"/>'),
  ppl: svg('<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.5a3.5 3.5 0 0 1 0 7M18 14.5a6.5 6.5 0 0 1 3.5 5.5"/>'),
  gpu: svg('<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>'), coi: svg('<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>'),
  disk: svg('<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>'), cloud: svg('<path d="M7 18a4 4 0 0 1-.5-8A6 6 0 0 1 18 9a4.5 4.5 0 0 1 0 9z"/>'),
  box: svg('<path d="M4 8l8-4 8 4v8l-8 4-8-4z"/><path d="M4 8l8 4 8-4M12 12v8"/>'),
  redo: svg('<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5"/>'), copy: svg('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>'),
  mute: svg('<path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M17 9l4 6M21 9l-4 6"/>'), doc: svg('<path d="M6 3h9l4 4v14H6z"/><path d="M14 3v5h5"/>'),
  cam: svg('<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>'), paste: svg('<rect x="6" y="4" width="12" height="17" rx="2"/><path d="M9 4V3h6v1"/>'),
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4-4"/>'), plus: svg('<path d="M12 5v14M5 12h14"/>'), phone: svg('<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>'),
  laptop: svg('<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>'), check: svg('<path d="m5 12 5 5 9-10"/>'),
};
// Polished sheet pieces (design picks 2026-12-10): rows with icon, title, subtitle and chevron.
const pAct = (act, ic, label, sub = '', cls = '', data = '') => `<button class="pact ${cls}" data-act="${act}" ${data}><span class="pai">${MI[ic]}</span><span class="mtx"><b>${label}</b>${sub ? `<small>${sub}</small>` : ''}</span>${cls.includes('danger') ? '' : '<span class="mchev">›</span>'}</button>`;

// Home-screen app on iPhone: Google sign-in lasts an hour and renewing it needs a tap, so offer one on Home.
function syncPill() {
  let el = $('#syncpill');
  const show = S.view === 'home' && !S.rec && !S.job && syncState().needsTap && $('#sheet').hidden;
  if (!show) { if (el) el.hidden = true; return; }
  if (!el) {
    el = document.createElement('button'); el.id = 'syncpill'; el.dataset.act = 'syncnow';
    el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:calc(10px + env(safe-area-inset-top));z-index:15;border:0;border-radius:999px;padding:9px 16px;background:#8C1F26;color:#fff;font:600 14px Raleway,system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.4);width:auto';
    document.body.appendChild(el);
  }
  el.textContent = '↻ Tocca per sincronizzare con Google Drive'; el.hidden = false;
}
function syncLabel() {
  const s = syncState();
  if (!s.on || !s.signedInOnce) return 'Sincronizzazione con Google Drive: disattiva';
  if (s.error) return 'Sincronizzazione con Google Drive: da controllare';
  return `Sincronizzazione con Google Drive: attiva${s.last ? `, ultima ${ago(s.last)}` : ''}`;
}
function ago(t) { const m = Math.round((Date.now() - t) / 60e3); return m < 1 ? 'adesso' : m < 60 ? `${m} min fa` : m < 1440 ? `${Math.round(m / 60)} h fa` : new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' }); }
const syncHero = (title, sub) => `<div class="syhero"><span class="syd">${MI.phone}</span><i></i><span class="syc">${MI.cloud}</span><i></i><span class="syd">${MI.laptop}</span></div><div class="sytitle"><b>${title}</b><p>${sub}</p></div>`;
function syncSheet() {
  const s = syncState();
  if (!s.on || !s.signedInOnce) return sheet(`<div class="menubody">${syncHero('Le tue riunioni, su ogni dispositivo', 'Conservate in una cartella nascosta del tuo Google Drive che vede solo questa app. Gratis, usa il tuo spazio Drive.')}
    <div class="mgroup syinfo">${[['doc', 'Riunioni, to-do, documenti e foto'], ['wave', 'Voci salvate'], ['mute', 'Audio, scaricato sugli altri dispositivi quando lo tocchi']].map(([k, t]) => `<div class="mrow"><span class="mic2">${MI[k]}</span><span class="mtx"><b>${t}</b></span></div>`).join('')}</div>
    ${s.builtInClientId ? '' : `<p class="small dim">Google client ID (dai passaggi di configurazione)</p><input id="syncid" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="….apps.googleusercontent.com" value="${esc(s.clientId)}">`}
    <button class="vme blue" data-act="syncstart">${MI.cloud}Accedi con Google e attiva la sincronizzazione</button>
    <p class="small dim mnote">Google potrebbe dire che l'app non è verificata, perché è un'app privata tua. Tocca Continua.</p>
    ${s.error ? `<p class="small">${esc(s.error)}</p>` : ''}
    <button class="sylink" data-act="closesheet">Non ora</button></div>`);
  const n = (S.list || []).length;
  sheet(`<div class="menubody">${syncHero(s.running ? 'Sincronizzo…' : s.error ? 'Sincronizzazione da controllare' : 'Le tue riunioni, su ogni dispositivo', s.error ? esc(s.error) : 'Sincronizzate tramite una cartella nascosta del tuo Google Drive. Gratis.')}
    <div class="systats"><span><b>${n}</b><small>${n === 1 ? 'riunione' : 'riunioni'}</small></span><span><b id="syncprog">${s.running ? '…' : s.last ? ago(s.last).replace(' fa', '') : '–'}</b><small>${s.last && !s.running ? 'dall\'ultima' : 'ultima sincr.'}</small></span><span><b>${s.audio ? 'Tutto' : 'Su richiesta'}</b><small>download audio</small></span></div>
    <div class="mgroup"><label class="mrow"><span class="mic2 gpu">${MI.wave}</span><span class="mtx"><b>Scarica tutto l'audio</b><small>${s.audio ? 'Ogni registrazione arriva su questo dispositivo' : 'No: scaricalo per singola riunione, risparmia spazio'}</small></span><input type="checkbox" class="mtog" data-syncaudio="1" ${s.audio ? 'checked' : ''}></label></div>
    <button class="vme" data-act="syncnow">${MI.redo}${s.signedIn ? 'Sincronizza ora' : 'Accedi a Google e sincronizza'}</button>
    <p class="small dim mnote">Sincronizza all'apertura, poco dopo ogni modifica e quando tocchi Sincronizza ora, mai durante la registrazione. Se una riunione cambia su due dispositivi, vince la modifica più recente. Eliminare una riunione la elimina ovunque. Le registrazioni vanno sempre su Drive; gli altri dispositivi le prendono con Scarica audio.</p>
    <button class="sylink" data-act="syncoff">Disattiva la sincronizzazione su questo dispositivo</button></div>`);
}

const hourNow = () => { const d = new Date(); return d.getHours() + d.getMinutes() / 60; };
// ---- Home: the sun path (design option 2) -------------------------------------
// A dotted arc for the day (6:00 to 22:00). The sun sits at the real time, today's meetings are dots on it
// (filled once recorded). After 20:00 and before 6:00 the Home turns to night: a moon crosses the arc and fireflies glow.
// Sky through the whole 24 hours (top of screen, the colour it fades into, the page base). The sun is out 9:00 to 19:00;
// after that there is no sun or moon: the sky darkens until the small hours, then brightens again towards 9:00.
const SKY = [[0, '#0B1236', '#121A45', '#0E1640'], [2.5, '#0A1032', '#111840', '#0D143B'], [5, '#16205A', '#202D6E', '#18225C'], [6.5, '#2E3E8C', '#4556A8', '#34449A'],
  [7.75, '#8C9BE0', '#C3CCF2', '#DDE3F8'], [8.5, '#D9D6F2', '#F1F1FB', '#FFFFFF'], [9, '#FFE3CC', '#EEF3FF', '#FFFFFF'], [10, '#FFEBD9', '#F2F6FF', '#FFFFFF'], [11, '#E4EEFF', '#F7FAFF', '#FFFFFF'],
  [12, '#D6E6FF', '#FFFFFF', '#FFFFFF'], [13, '#CFE2FF', '#FFFFFF', '#FFFFFF'], [14, '#D6E6FF', '#FFFFFF', '#FFFFFF'], [15, '#E2EAFF', '#FFF8F0', '#FFFFFF'], [16, '#FFE8D2', '#FFF4EA', '#FFFFFF'],
  [17, '#FFD9BC', '#FFF0E6', '#FFFFFF'], [18, '#FFC2A8', '#ECE4FF', '#FFFFFF'], [19, '#9C8FD8', '#C9C0EE', '#E4E0F7'], [19.75, '#4A4F9E', '#5E64B0', '#4E559F'], [21, '#26306E', '#2E3A80', '#283270'],
  [23, '#141C4C', '#1A2458', '#161E50'], [24, '#0B1236', '#121A45', '#0E1640']];
const hex2 = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
function skyFor(h) {
  const mix = (a, b, t) => '#' + hex2(a).map((v, i) => Math.round(v * (1 - t) + hex2(b)[i] * t).toString(16).padStart(2, '0')).join('');
  h = ((h % 24) + 24) % 24;
  for (let i = 0; i < SKY.length - 1; i++) { const [h0, ...c0] = SKY[i], [h1, ...c1] = SKY[i + 1]; if (h <= h1) { const t = (h - h0) / (h1 - h0); return c0.map((c, k) => mix(c, c1[k], t)); } }
  return SKY[0].slice(1);
}
const lum = (c) => { const [r, g, b] = hex2(c); return (0.299 * r + 0.587 * g + 0.114 * b) / 255; };
const isNight = () => lum(skyFor(hourNow())[0]) < 0.5; // white text once the sky is dark
const sunUp = () => { const h = hourNow(); return h >= 9 && h < 19; };
function paintSky() {
  document.body.style.background = ''; document.documentElement.style.background = '';
  const tc = $('meta[name=theme-color]'); if (tc) tc.content = '#141516';
}
// ---- Home header "Giornata": the sun path in ZNR colours, 8:00 to 19:00 ----------
// The sun sits at the real time on a dotted arc, today's meetings are dots on it, one small scene per hour (js/scene.js).
// Behind it the sky is a stack of dark brand gradients that cross-fade with the hour (opacity only). Dragging the sun
// sideways shows the whole day; letting go brings it back to now. At night: no sun, stars.
const DAY0 = 8, DAY1 = 19;
const SKYL = [[6.5, 8, '#4A1A24', '#241619'], [8, 10.5, '#7A1C22', '#2E1719'], [10.5, 13.5, '#9A2328', '#3A1A1C'], [13.5, 16, '#8A3020', '#36201A'], [16, 18, '#B04A45', '#4A1F2A'], [18, 19.6, '#17161A', '#151516']];
const arcP = (u) => { u = Math.max(0, Math.min(1, u)); return [20 + 310 * u, (1 - u) ** 2 * 110 + 2 * (1 - u) * u * -20 + u * u * 110]; };
const hmIt = (t) => `${Math.floor(t)}:${String(Math.floor((t % 1) * 60)).padStart(2, '0')}`;
const clamp01 = (v) => Math.min(1, Math.max(0, v));
let dayItems = [], dayScene = null, dayAnim = 0, dayDrag = false, dayLast = 0;
function dayHeader(list, meName) {
  const h = hourNow(), today = new Date().toDateString();
  const hourOf = (t) => { const d = new Date(t); return d.getHours() + d.getMinutes() / 60; };
  dayItems = []; dayScene = null;
  for (const m of list) {
    if (m.samples > 0 && new Date(m.createdAt).toDateString() === today) dayItems.push({ id: m.id, title: m.title || '', h: hourOf(m.createdAt), done: true });
    else if (!m.samples && m.when && new Date(m.when).toDateString() === today) dayItems.push({ id: m.id, title: m.title || '', h: hourOf(m.when), done: false });
  }
  dayItems.sort((a, b) => a.h - b.h);
  const dots = dayItems.filter((x) => x.h >= DAY0 && x.h <= DAY1).map((x) => { const [px, py] = arcP((x.h - DAY0) / (DAY1 - DAY0)); return `<button class="md ${x.done ? 'done' : ''}" data-act="open" data-id="${x.id}" style="left:${(px / 3.5).toFixed(2)}%;top:${py.toFixed(1)}px" aria-label="${esc(x.title)}"></button>`; }).join('');
  const next = dayItems.find((x) => !x.done && x.h >= h);
  const legend = next ? `Prossima: <b>${esc(next.title)}</b> alle ${hmIt(next.h)}` : dayItems.length ? "Nessun'altra riunione oggi." : 'Oggi nessuna riunione.';
  const greet = h < 5 ? 'Buonasera' : h < 13 ? 'Buongiorno' : h < 18 ? 'Buon pomeriggio' : 'Buonasera';
  return `<h1 class="greet">${greet}, <em>${esc(meName || 'Notaio')}</em></h1>
    <div class="sunpath withscene" id="sunpath"><div id="scenebox"></div>
      <svg viewBox="0 0 350 140" preserveAspectRatio="none" aria-hidden="true"><path class="arc" d="M20 110 Q175 -20 330 110"/></svg>
      ${dots}<span class="hl" style="left:5.714%">8</span><span class="hl" style="left:50%">13:30</span><span class="hl" style="left:94.286%">19</span>
      <span class="orb" id="orb"><span class="sun"><i></i></span><span class="tip" id="suntip"></span></span></div>
    <p class="sunlegend">${legend}</p>`;
}
const skyLayers = () => `<div class="skyl" id="skyl" aria-hidden="true">${SKYL.map((l) => `<i style="background:linear-gradient(180deg, ${l[2]} 0, ${l[3]} 340px, #141516 560px)"></i>`).join('')}</div>`;
// Show the header as it is at hour h (sky, sun, scene).
function setDay(h) {
  const sp = $('#sunpath'); if (!sp) return;
  const day = h >= DAY0 && h < DAY1;
  document.querySelectorAll('#skyl i').forEach((el, i) => { el.style.opacity = clamp01((h - SKYL[i][0]) / (SKYL[i][1] - SKYL[i][0])); });
  const [x, y] = arcP((h - DAY0) / (DAY1 - DAY0)), W = sp.offsetWidth, sx = x / 350 * W, tip = $('#suntip');
  $('#orb').style.transform = `translate(${sx.toFixed(1)}px, ${y.toFixed(1)}px)`;
  sp.classList.toggle('nosun', !day && !dayDrag);
  const key = day ? Math.floor(h) : 'n';
  if (key !== dayScene) { dayScene = key; $('#scenebox').innerHTML = sceneHtml(!day, key); }
  const near = dayItems.find((m) => Math.abs(m.h - h) < .35);
  tip.textContent = near ? `${hmIt(near.h)} · ${near.title.length > 24 ? near.title.slice(0, 23) + '…' : near.title}` : hmIt(h);
  tip.style.transform = `translateX(${Math.min(Math.max(-sx, -tip.offsetWidth / 2), W - sx - tip.offsetWidth).toFixed(1)}px)`;
}
// The colour at the top of the sky at hour h, for the phone's status bar.
function skyTop(h) {
  let c = hex2('#141516');
  for (const [a, b, top] of SKYL) { const t = clamp01((h - a) / (b - a)), k = hex2(top); c = c.map((v, i) => v * (1 - t) + k[i] * t); }
  return '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
}
function paintTheme() { const tc = $('meta[name=theme-color]'); if (tc && S.view === 'home') tc.content = skyTop(hourNow()); }
function sunTo(from, to, ms) {
  cancelAnimationFrame(dayAnim); const t0 = performance.now();
  const step = (t) => { const k = Math.min(1, (t - t0) / ms); setDay(from + (to - from) * (1 - (1 - k) ** 3)); if (k < 1) dayAnim = requestAnimationFrame(step); };
  dayAnim = requestAnimationFrame(step);
}
// After Home is drawn: the sun, the sky and the scene are already at the current time (no travel from 8:00; Francesco, 2026-12-12).
function dayStart() { cancelAnimationFrame(dayAnim); paintTheme(); setDay(hourNow()); }
function dragDay(e, sp) { const r = sp.getBoundingClientRect(); dayLast = DAY0 + clamp01(((e.clientX - r.left) / r.width * 350 - 20) / 310) * (DAY1 - DAY0); setDay(dayLast); }
document.addEventListener('pointerdown', (e) => {
  const sp = e.target.closest && e.target.closest('#sunpath'); if (!sp || e.target.closest('.md')) return;
  dayDrag = true; cancelAnimationFrame(dayAnim); sp.classList.add('drag'); dragDay(e, sp);
});
document.addEventListener('pointermove', (e) => { if (!dayDrag) return; const sp = $('#sunpath'); if (sp) dragDay(e, sp); });
const dayDrop = () => { if (!dayDrag) return; dayDrag = false; const sp = $('#sunpath'); if (sp) { sp.classList.remove('drag'); sunTo(dayLast, hourNow(), 900); } };
document.addEventListener('pointerup', dayDrop); document.addEventListener('pointercancel', dayDrop);
setInterval(() => { if (S.view === 'home' && !dayDrag && !document.hidden && $('#sunpath')) { setDay(hourNow()); paintTheme(); } }, 60000);

// A meeting prepared ahead shows when it is planned for; a recorded one shows when it was recorded.
const mWhen = (m) => { const t = !m.samples && !(m.segments || []).length && m.when ? new Date(m.when).getTime() : NaN; return new Date(isNaN(t) ? m.createdAt : t); };
// Blue card for the carousel on the home screen.
function mcard(m, i) {
  const nOpen = (m.tasks || []).filter((t) => !t.done).length;
  const when = mWhen(m);
  const day = when.toDateString() === new Date().toDateString() ? when.toLocaleTimeString([], { timeStyle: 'short' }) : when.toLocaleDateString([], { day: 'numeric', month: 'short' });
  const bars = [20, 36, 52, 28, 44, 18, 34].map((h) => `<i style="height:${h}px"></i>`).join('');
  const n = nOpen ? `<big>${nOpen}</big> / ${nOpen === 1 ? 'to-do aperto' : 'to-do aperti'}` : m.segments?.length ? 'Trascritta' : m.duration ? 'Da trascrivere' : (m.attendees || []).length ? `Pronta · ${m.attendees.length} ${m.attendees.length === 1 ? 'persona' : 'persone'}` : 'Pronta da registrare';
  return `<button class="mcard ${i ? 'alt' : ''}" data-act="open" data-id="${m.id}"><span class="when"><span>${day}${m.duration ? ' · ' + fmtTime(m.duration) : ''}</span><span>${Object.keys(m.speakers || {}).length || ''}</span></span>
    <span class="bars" aria-hidden="true">${bars}</span><span><b>${esc(m.title)}</b><span class="n" style="display:block">${n}</span></span></button>`;
}
function dtile(m) {
  const d = mWhen(m), today = d.toDateString() === new Date().toDateString();
  const k = [...String(m.id)].reduce((a, c) => a + c.charCodeAt(0), 0) % 3;
  const label = today ? d.toLocaleTimeString([], { timeStyle: 'short' }) : (Math.abs(Date.now() - d) < 6 * 864e5 ? d.toLocaleDateString([], { weekday: 'short' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' }));
  return `<span class="dtile t${k}">${esc(label)}</span>`;
}
function meetingRow(m) {
  const ids = Object.keys(m.speakers || {}).map(Number).slice(0, 3);
  const nOpen = (m.tasks || []).filter((t) => !t.done).length;
  const when = mWhen(m).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const info = [m.kind || '', when, m.duration ? fmtTime(m.duration) : 'non registrata', m.tasks?.length ? `${nOpen} ${nOpen === 1 ? 'to-do aperto' : 'to-do aperti'}` : m.segments?.length ? 'trascritta' : ''].filter(Boolean).join(' · ');
  return `<button class="meeting" data-act="open" data-id="${m.id}">${dtile(m)}<span class="grow"><b>${esc(m.title)}</b><span class="dim">${info}</span></span>
    ${ids.length ? `<span class="avs">${ids.map((i) => avatar(m, i)).join('')}</span>` : ''}</button>`;
}

function subHeader(title, sub) {
  return `<div class="top"><div class="row"><button class="iconbtn" data-act="home" aria-label="Indietro">${ICON.back}</button>
    <div class="ttl"><b>${esc(title)}</b><span>${esc(sub)}</span></div></div></div>`;
}

// Every meeting, newest first, with a filter box.
async function renderAllMeetings() {
  S.list = await db.listMeetings();
  if (S.view !== 'allmeetings') return;
  const n = S.list.length, secs = S.list.reduce((t, m) => t + (m.duration || 0), 0);
  const hrs = secs >= 3600 ? `${Math.floor(secs / 3600)} h ${Math.round((secs % 3600) / 60)} min` : `${Math.round(secs / 60)} min`;
  app.innerHTML = `<div class="page allmeet"><div class="athero amhero">
      <div class="row"><button class="iconbtn" data-act="home" aria-label="Indietro">${ICON.back}</button><b class="amttl">Tutte le riunioni</b></div>
      <div class="amstat"><big>${n}</big><span>${n === 1 ? 'riunione' : 'riunioni'}${secs ? ' · ' + hrs + ' registrate' : ''}</span></div>
      ${n > 3 ? `<label class="amsearch">${MI.search}<input type="text" id="mfilter" placeholder="Cerca titoli, persone, parole" value="${esc(S.mfilter || '')}"></label>` : ''}</div>
    <div id="mlist">${allMeetingsRows()}</div></div>`;
}
const AMCOL = ['#C8202E', '#C9A24B', '#0E8A7C', '#6A4BC4', '#B5236B', '#6B6F78'];
function dayLabel(t) {
  const d = new Date(t), today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = diff === 0 ? 'Oggi' : diff === 1 ? 'Ieri' : diff > 1 && diff < 7 ? d.toLocaleDateString([], { weekday: 'short' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
  return `${day} · ${time}`;
}
function amCard(m, i) {
  const ids = Object.keys(m.speakers || {}).map(Number).slice(0, 3);
  const tot = (m.tasks || []).length, done = (m.tasks || []).filter((t) => t.done).length;
  const status = tot ? `<span class="ambar"><i style="width:${Math.round((done / tot) * 100)}%"></i></span><span class="amn">${done}/${tot} to-do</span>`
    : `<span class="amn grow">${m.segments?.length ? 'Trascritta' : m.samples ? 'Registrata' : 'Non ancora registrata'}</span>`;
  return `<button class="meeting amcard" data-act="open" data-id="${m.id}" style="--c:${AMCOL[i % AMCOL.length]}"><span class="amtop"><span>${esc(dayLabel(m.createdAt))}</span><span>${m.duration ? fmtTime(m.duration) : ''}</span></span>
    <b>${esc(m.title)}</b><span class="ambot">${status}${ids.length ? `<span class="avs">${ids.map((k) => avatar(m, k)).join('')}</span>` : ''}</span></button>`;
}
function allMeetingsRows() {
  const q = (S.mfilter || '').trim().toLowerCase();
  const hit = (m) => !q || m.title.toLowerCase().includes(q) || Object.values(m.speakers || {}).some((n) => n.toLowerCase().includes(q)) || (m.tasks || []).some((t) => t.text.toLowerCase().includes(q)) || (m.segments || []).some((x) => x.text.toLowerCase().includes(q));
  return S.list.map((m, i) => (hit(m) ? amCard(m, i) : '')).join('') || '<p class="dim center" style="margin-top:28px">Nessun risultato.</p>';
}

// Open tasks from every meeting, grouped by meeting.
// Shared task list look (Open Tasks and a meeting's Tasks tab): rows with chips, ordered by Time, Slide or Person.
const hasT = (t) => t.t !== null && t.t !== undefined;
const atViewNow = () => { const v = S.atView || localStorage.getItem('atView') || 'time'; return ['time', 'slide', 'person'].includes(v) ? v : 'time'; };
function taskRow(m, t, local, show = {}) {
  const sl = t.slide ? getSlides(m).find((x) => x.n === t.slide) : null;
  const sTitle = sl && sl.title && !/^slide \d+$/i.test(sl.title) && sl.source !== 'photo' && sl.source !== 'prephoto' ? ' · ' + esc(sl.title.length > 22 ? sl.title.slice(0, 21) + '…' : sl.title) : '';
  const slideBtn = t.slide && show.slide !== false ? `<button class="atc blue" data-act="${local ? 'viewslide' : 'slidein'}" data-mid="${m.id}" data-n="${t.slide}">Doc. ${t.slide}${sTitle}</button>` : '';
  return `<div class="task atrow ${t.done ? 'done' : ''}"><input type="checkbox" data-act="${local ? 'toggle' : 'toggleall'}" data-mid="${local ? '' : m.id}" data-id="${t.id}" ${t.done ? 'checked' : ''} aria-label="Fatto">
    <div class="grow"><div class="tx" role="button" data-act="taskedit" data-mid="${m.id}" data-id="${t.id}">${esc(t.text)}</div>${local && t.quote ? `<div class="atq">“${esc(t.quote)}”${t.by ? ` · ${esc(t.by)}` : ''}</div>` : ''}<div class="atchips">
      ${!local && show.meeting !== false ? `<button class="atc" data-act="opentasks" data-id="${m.id}">${esc(m.title.length > 26 ? m.title.slice(0, 25) + '…' : m.title)}</button>` : ''}
      ${slideBtn}
      ${hasT(t) && show.time !== false ? `<button class="atc ink" data-act="${local ? 'jump' : 'jumpin'}" data-mid="${m.id}" data-t="${Math.max(0, t.t - 3)}">▶ ${fmtTime(t.t)}</button>` : ''}
      ${t.owner && show.owner !== false ? `<span class="atc">Per ${esc(t.owner)}</span>` : ''}
      ${local ? `<button class="atc ink" data-act="taskprompt" data-id="${t.id}">✦ Chiedi a Claude</button>` : ''}</div></div></div>`;
}
function taskInner(m, tasks, v, isMe, local) {
  const sub = (label, n, extra = '', act = '') => `<div class="atsub" ${act}>${extra}<span class="grow">${label}</span><span>${n}</span></div>`;
  const row = (t, show) => taskRow(m, t, local, { meeting: false, ...show });
  let inner = '';
  if (v === 'time') {
    const xs = [...tasks].sort((p, q) => (p.t ?? 1e9) - (q.t ?? 1e9));
    inner = xs.map((t) => `<div class="attime"><button data-act="${local ? 'jump' : 'jumpin'}" data-mid="${m.id}" data-t="${hasT(t) ? Math.max(0, t.t - 3) : 0}" ${hasT(t) ? '' : 'disabled'}>${hasT(t) ? fmtTime(t.t) : '–'}</button>${row(t, { time: false })}</div>`).join('');
  } else if (v === 'slide') {
    const slides = getSlides(m);
    const nums = [...new Set(tasks.filter((t) => t.slide).map((t) => t.slide))].sort((p, q) => p - q);
    for (const n of nums) {
      const sl = slides.find((x) => x.n === n), ys = tasks.filter((t) => t.slide === n).sort((p, q) => (p.t ?? 1e9) - (q.t ?? 1e9));
      const thumb = sl && sl.img ? `<img class="atthumb" data-blob="${sl.img}" alt="">` : `<span class="atthumb ph">${n}</span>`;
      inner += sub(`Pagina ${n}${sl && sl.title && !/^slide \d+$/i.test(sl.title) && sl.source !== 'photo' ? ' · ' + esc(sl.title) : ''} ›`, ys.length, thumb, `role="button" data-act="${local ? 'viewslide' : 'slidein'}" data-mid="${m.id}" data-n="${n}"`) + ys.map((t) => row(t, { slide: false })).join('');
    }
    const other = tasks.filter((t) => !t.slide);
    if (other.length) inner += sub('Senza pagina', other.length) + other.map((t) => row(t, { slide: false })).join('');
  } else {
    const groups = new Map();
    for (const t of tasks) { const k = isMe(t.owner) ? 'Tu' : t.owner.trim(); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
    const keys = [...groups.keys()].sort((p, q) => (p === 'Tu' ? -1 : q === 'Tu' ? 1 : groups.get(q).length - groups.get(p).length));
    for (const k of keys) {
      const ys = groups.get(k).sort((p, q) => (p.t ?? 1e9) - (q.t ?? 1e9));
      const avc = k === 'Tu' ? '3 meav' : [...k].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % 6;
      inner += sub(esc(k), ys.length, `<span class="av c${avc}">${esc(initials(k))}</span>`) + ys.map((t) => row(t, { owner: false })).join('');
    }
  }
  return inner;
}
const meChecker = (voices) => { const meName = (voices.find((x) => x.me) || {}).name; return (o) => !o || /^(me|you|io|tu|notaio|il notaio|filippo)$/i.test(o) || (meName && o.toLowerCase() === meName.toLowerCase()); };
const viewSwitch = (v) => `<div class="atviews">${[['time', 'Ora', ICON.clock], ['slide', 'Pagina', ICON.slide], ['person', 'Persona', ICON.person]].map(([k, l, ic]) => `<button class="${v === k ? 'on' : ''}" data-act="atview" data-v="${k}">${ic}${l}</button>`).join('')}</div>`;

const atClosed = () => { try { return new Set(JSON.parse(localStorage.getItem('atClosed') || '[]')); } catch { return new Set(); } };
async function renderAllTasks() {
  S.list = await db.listMeetings();
  const voices = await db.listVoices().catch(() => []);
  if (S.view !== 'alltasks') return;
  const v = atViewNow(), isMe = meChecker(voices);
  const keep = (t) => S.showDone || !t.done;
  const open = S.list.reduce((n, m) => n + (m.tasks || []).filter((t) => !t.done).length, 0);
  const done = S.list.reduce((n, m) => n + (m.tasks || []).filter((t) => t.done).length, 0);
  const nMeet = S.list.filter((m) => (m.tasks || []).some((t) => !t.done)).length;
  let body = '';
  for (const m of S.list) {
    const ts = (m.tasks || []).filter(keep); if (!ts.length) continue;
    const shut = atClosed().has(m.id);
    body += `<div class="atgroup ${shut ? 'shut' : ''}"><div class="athead" role="button" data-act="atfold" data-id="${m.id}" aria-expanded="${!shut}"><span class="grow"><b>${esc(m.title)}</b><span>${new Date(m.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span></span><span class="n">${ts.filter((t) => !t.done).length} ${S.showDone ? '' : 'aperti'}</span><span class="chev" aria-hidden="true">⌄</span></div>
      <div class="atbody">${taskInner(m, ts, v, isMe, false)}<button class="atopen" data-act="opentasks" data-id="${m.id}">Apri questa riunione ›</button></div></div>`;
  }
  app.innerHTML = `<div class="page alltasks">
    <div class="athero">
      <div class="row"><button class="iconbtn" data-act="home" aria-label="Indietro">${ICON.back}</button></div>
      <div class="atcount"><big>${open}</big><span>${open === 1 ? 'to-do aperto' : 'to-do aperti'}<small>${[nMeet ? `da ${nMeet} ${nMeet === 1 ? 'riunione' : 'riunioni'}` : '', done ? `${done} fatti` : ''].filter(Boolean).join(' · ')}</small></span></div>
      ${viewSwitch(v)}
    </div>
    ${body || `<p class="dim center" style="margin-top:40px">${done ? 'Tutto fatto.' : 'Ancora nessun to-do. Compaiono qui quando una riunione ha la sua lista.'}</p>`}
    ${open ? `<button class="primary wide" data-act="multiprompt">Chiedi a Claude di fare più to-do</button>` : ''}
    <button class="wide addtodo" data-act="taskadd">+ Aggiungi un to-do</button>
    ${done ? `<button class="wide" data-act="showdone">${S.showDone ? 'Nascondi i to-do fatti' : `Mostra ${done} ${done === 1 ? 'to-do fatto' : 'to-do fatti'}`}</button>` : ''}</div>`;
  hydrate();
}

// Meeting page = a "portal" of big tiles (Riquadri, his pick 2026-12-12). Each tile opens its section on its own page
// with a big "Riunione" back button. On the open Fold (wide screen) the tiles stay on the left and the section shows on the right.
const WIDE = matchMedia('(min-width: 860px)');
WIDE.addEventListener?.('change', () => { if (S.view === 'meeting' && !S.rec) render(); });
const SEC = { record: 'Registrazione', transcript: 'Trascrizione', verbale: 'Verbale', summary: 'Riassunto', tasks: 'To-do', slides: 'Documenti', people: 'Persone' };
const TI = {
  verbale: '<svg class="i" viewBox="0 0 24 24"><path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h6"/></svg>',
  tasks: '<svg class="i" viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="4"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/></svg>',
  summary: '<svg class="i" viewBox="0 0 24 24"><path d="M5 6h2M5 12h2M5 18h2M10 6h9M10 12h9M10 18h6"/></svg>',
  transcript: '<svg class="i" viewBox="0 0 24 24"><path d="M5 6h14M5 10h14M5 14h10M5 18h7"/></svg>',
  record: '<svg class="i" viewBox="0 0 24 24"><path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 10v4"/></svg>',
  slides: ICON.doc, people: ICON.people,
  chev: '<svg class="i" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>',
};
function portalHtml(m, wide) {
  const segs = m.segments || [], has = segs.length > 0;
  const nT = (m.tasks || []).filter((t) => !t.done).length, nAll = (m.tasks || []).length;
  const nd = doubtCount(m), nS = (m.summary || []).length, nI = (m.issues || []).length;
  const nDoc = getSlides(m).length + (hasDeck(m) ? (m.marks || []).filter((k) => k.img).length : 0);
  const nP = spkIds(m).length, dur = m.duration || (m.samples || 0) / SR;
  const done = !!(m.verbale || nS || nAll);
  const sel = (k) => wide && S.tab === k ? ' sel' : '';
  const later = 'arriva con Claude';
  const tiles = [
    ['tasks', nAll ? nT : '–', nAll ? (nT === 1 ? 'da fare' : 'da fare') + (nAll - nT ? ` · ${nAll - nT} ${nAll - nT === 1 ? 'fatto' : 'fatti'}` : '') : done ? 'nessun to-do' : 'arrivano con Claude', !nAll && !done],
    ['summary', nS || '–', nS ? (nS === 1 ? 'punto' : 'punti') + (nI ? ` · ${nI} ${nI === 1 ? 'critico' : 'critici'}` : '') : later, !nS],
    ['transcript', !has ? '–' : nd || segs.length, !has ? (m.samples ? 'da trascrivere' : 'ancora vuoto') : nd ? `<span class="red">${nd === 1 ? 'parola in rosso' : 'parole in rosso'}</span>` : 'righe', !has],
    ['record', dur ? (dur >= 60 ? Math.round(dur / 60) + '′' : Math.round(dur) + '″') : '–', m.textOnly ? 'solo trascrizione, audio tolto' : dur ? (dur >= 60 ? 'minuti' : 'secondi') : 'nessun audio', !dur],
    ['slides', nDoc || '–', nDoc ? (nDoc === 1 ? 'pagina o foto' : 'pagine e foto') : 'tocca per aggiungere', !nDoc],
    ['people', nP || '–', nP ? (nP === 1 ? 'persona' : 'persone') : 'dopo la trascrizione', !nP],
  ];
  let next = '';
  if (S.job) next = jobHtml();
  else if (!has && m.samples && !m.textOnly && ANDROID && !(m.transcribedSamples > 0)) next = `<button class="mnext rec" data-act="samsung"><b>Trascrizione precisa</b><small>Con il Registratore Samsung: italiano corretto e chi parla</small></button>`;
  else if (!has && m.samples && !m.textOnly) next = `<button class="mnext rec" data-act="process"><b>${(m.transcribedSamples || 0) > 0 ? `Riprendi la trascrizione (${Math.round((m.transcribedSamples / m.samples) * 100)}%)` : 'Trascrivi ora'}</b><small>Il telefono scrive la trascrizione della riunione</small></button>`;
  else if (has && !done) next = `<button class="mnext ai" data-act="allsheet"><b>✦ Fai tutto con Claude</b><small>Trascrizione, verbale, riassunto e to-do in un colpo</small></button>`;
  else if (has && nd) next = `<button class="mnext soft" data-act="doubtgo"><b>${nd} ${nd === 1 ? 'parola da controllare' : 'parole da controllare'}</b><small>Tocca, riascolta e correggi</small></button>`;
  else if (done) next = `<p class="mok">✓ Claude ha sistemato tutto</p>`;
  const tasks = m.tasks || [], open = tasks.filter((t) => !t.done);
  const vfirst = (m.verbale || '').split(/\n+/).find((x) => x.trim()) || '';
  const quoteSeg = (open[0] && open[0].t != null && segs.find((x) => x.start >= open[0].t - 0.5)) || segs[0];
  const canPlay = m.samples > 0 && !m.textOnly, ids = spkIds(m);
  const cut = (t, n) => t.length > n ? t.slice(0, n - 2) + '…' : t;
  return `${next}<div class="nbento">
    <button class="nb todo${sel('tasks')}${nAll ? '' : ' wait'}" data-act="tab" data-tab="tasks"><b>To-do</b><big>${nAll ? nT : '–'}</big><small>${nAll ? (nT ? 'da fare' : 'tutti fatti') + (nAll - nT && nT ? ` · ${nAll - nT} ${nAll - nT === 1 ? 'fatto' : 'fatti'}` : '') : done ? 'nessun to-do' : 'arrivano con Claude'}</small>
      <span class="tl">${open.slice(0, 3).map((t) => `<span>${esc(cut(plain(t.text, false), 44))}</span>`).join('')}</span></button>
    <button class="nb verb${sel('verbale')}${m.verbale ? '' : ' wait'}" data-act="tab" data-tab="verbale"><b>Verbale</b><span class="vp">${m.verbale ? esc(cut(plain(vfirst, false), 110)) : has ? 'Arriva con Claude' : 'Prima serve la trascrizione'}</span></button>
    <div class="nb rec${sel('record')}" role="button" tabindex="0" data-act="tab" data-tab="record">${canPlay ? `<span class="bplay" data-act="bplay" aria-label="Ascolta o metti in pausa">${audio.paused === false ? BPI.pause : BPI.play}</span>` : ''}<span><b>${dur ? (dur >= 60 ? Math.round(dur / 60) + ' min' : Math.round(dur) + ' s') : '–'}</b><small>${m.textOnly ? 'Audio tolto' : 'Ascolta'}</small></span></div>
    <button class="nb nrow${sel('summary')}${nS ? '' : ' wait'}" data-act="tab" data-tab="summary"><span class="ic">${TI.summary}</span><span class="q"><b>Riassunto</b><small>${nS ? esc(cut(plain(m.summary[0], false), 80)) : later}${nI ? ` · <span class="red">${nI} ${nI === 1 ? 'punto critico' : 'punti critici'}</span>` : ''}</small></span><span class="chev">${TI.chev}</span></button>
    <button class="nb nrow${sel('transcript')}${has ? '' : ' wait'}" data-act="tab" data-tab="transcript"><span class="ic">${TI.transcript}</span><span class="q"><b>Trascrizione</b><small>${!has ? (m.samples ? 'da trascrivere' : 'ancora vuota') : nd ? `<span class="red">${nd} ${nd === 1 ? 'parola in rosso' : 'parole in rosso'}</span>` : quoteSeg ? `${esc(spkName(m, quoteSeg.spk))}: ${esc(cut(plain(quoteSeg.text, false), 70))}` : ''}</small></span><span class="chev">${TI.chev}</span></button>
    <button class="nb half${sel('slides')}${nDoc ? '' : ' wait'}" data-act="tab" data-tab="slides"><span class="ic">${TI.slides}</span><span><b>Documenti</b><small>${nDoc ? nDoc + (nDoc === 1 ? ' pagina o foto' : ' pagine e foto') : 'tocca per aggiungere'}</small></span></button>
    <button class="nb half${sel('people')}${nP ? '' : ' wait'}" data-act="tab" data-tab="people"><span class="ic">${TI.people}</span><span><b>Persone</b><small>${nP ? `${nP} ${nP === 1 ? 'persona' : 'persone'}` : 'dopo la trascrizione'}</small></span></button>
  </div>`;
}
const BPI = {
  play: '<svg class="i" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor" stroke="none"/></svg>',
  pause: '<svg class="i" viewBox="0 0 24 24"><path d="M8 5h3v14H8zM13 5h3v14h-3z" fill="currentColor" stroke="none"/></svg>',
};
function tabPeople() {
  const m = S.m, ids = spkIds(m), segs = m.segments || [];
  if (!ids.length) return `<p class="dim center" style="margin-top:40px">Le persone compaiono quando c'è la trascrizione della riunione.</p>`;
  const secs = {}; for (const s of segs) secs[s.spk] = (secs[s.spk] || 0) + Math.max(0, (s.end ?? s.start) - s.start);
  return `<p class="small dim">Tocca Cambia per dare il nome giusto. Il nome cambia in tutta la trascrizione.</p>
    ${ids.map((i) => `<div class="mperson">${avatar(m, i)}<span class="tx"><b>${esc(spkName(m, i))}</b><small>${secs[i] >= 60 ? Math.round(secs[i] / 60) + ' min di parlato' : segs.filter((s) => s.spk === i).length + ' frasi'}</small></span><button data-act="pplname" data-spk="${i}">Cambia</button></div>`).join('')}`;
}
function renderMeeting() {
  const m = S.m;
  if (S.tab === 'record' && !S.rec && !m.samples && !(m.segments || []).length) return renderPrep(m);
  const wide = WIDE.matches && !S.rec;
  if (wide && S.tab === 'home') S.tab = m.verbale ? 'verbale' : (m.segments || []).length ? 'transcript' : 'record';
  if (!SEC[S.tab] && S.tab !== 'home') S.tab = 'home';
  const ids = spkIds(m);
  const sub = [new Date(m.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), m.duration ? fmtTime(m.duration) : ''].filter(Boolean).join(' · ');
  const head = `<div class="row mtop"><button class="mback" data-act="home" ${S.rec ? 'disabled' : ''}>${ICON.back}Riunioni</button><span class="grow"></span>
      <button class="iconbtn" data-act="menu" aria-label="Altro">${ICON.more}</button></div>
    <div class="mhead" data-act="rename">${m.kind ? `<div class="mkind">${esc(m.kind)}</div>` : ''}<h1>${esc(m.title)}</h1><div class="msub">${esc(sub)}</div>
      ${ids.length ? `<div class="mwho">${ids.map((i) => `<span>${esc(spkName(m, i))}</span>`).join('')}</div>` : ''}</div>`;
  const body = () => ({ record: tabRecord, transcript: tabTranscript, verbale: () => tabVerbale(m), slides: tabSlides, summary: tabSummary, tasks: tabTasks, people: tabPeople }[S.tab])();
  if (S.rec) app.innerHTML = `<div class="page"><div class="top">${head}</div>${body()}</div>`;
  else if (wide) app.innerHTML = `<div class="page mwide"><div class="mcol">${head}${portalHtml(m, true)}</div><div class="msec"><h2 class="msech">${SEC[S.tab]}</h2>${body()}</div></div>`;
  else if (S.tab === 'home') app.innerHTML = `<div class="page mportal">${head}${portalHtml(m, false)}</div>`;
  else app.innerHTML = `<div class="page msecpage"><div class="top"><div class="row mtop"><button class="mback" data-act="tab" data-tab="home">${ICON.back}Riunione</button><span class="grow"></span>
      <button class="iconbtn" data-act="menu" aria-label="Altro">${ICON.more}</button></div><h2 class="msech">${SEC[S.tab]}</h2><div class="msub">${esc(m.title)}</div></div>${body()}</div>`;
  hydrate();
  if (S.tab === 'transcript') tsMount();
  nowId = null;
  if (S.tab === 'transcript' && P.id === m.id) markNow();
}

// "Get ready" page for a meeting that has not been recorded yet (design option 2: blue header).
// Type of matter: one tap on Get ready. It goes into the to-do prompt and shows on the meeting.
const KINDS = [['Societario', ['Costituzione', 'Assemblea', 'Aumento di capitale', 'Cessione quote', 'Fusione o scissione']], ['Privati', ['Compravendita', 'Mutuo', 'Donazione', 'Successione']]];
const FOCUS = ['Decisioni', 'Documenti da raccogliere', 'Scadenze', 'Cifre da verificare'];
function renderPrep(m) {
  const deck = hasDeck(m), photos = deck && m.slides[0]?.source === 'prephoto';
  const att = m.attendees || [];
  const others = (S.voices || []).filter((v) => !v.me);
  const whenTxt = m.when ? new Date(m.when).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Scegli la data';
  const col = (n) => { let h = 0; for (const c of n) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 6; };
  app.innerHTML = `<div class="page prep">
    <div class="prephead">
      <div class="row"><button class="iconbtn" data-act="home" aria-label="Indietro">${ICON.back}</button><span class="grow"></span>
        <label class="when">${ICON.cal}<span>${esc(whenTxt)}</span><input type="datetime-local" data-field="when" value="${esc(m.when || '')}" aria-label="Quando è la riunione"></label>
        <button class="iconbtn" data-act="menu" aria-label="Altro">${ICON.more}</button></div>
      <div class="eyebrow">${m.planned ? 'Prossima riunione' : 'Nuova riunione'}</div>
      <textarea class="ptitle" data-field="title" rows="1" placeholder="Nome della riunione" aria-label="Nome della riunione">${esc(/^(Upcoming meeting|Prossima riunione)$/.test(m.title) && !m.titleManual ? '' : m.title)}</textarea>
      <div class="kinds">${KINDS.map(([g, ks]) => `<span class="klab">${g}</span><div>${ks.map((k) => `<button class="${m.kind === k ? 'on' : ''}" data-act="kind" data-k="${k}" aria-pressed="${m.kind === k}">${k}</button>`).join('')}</div>`).join('')}</div>
      <div class="about"><label for="pabout">Di cosa si tratta</label>
        <textarea id="pabout" data-field="about" rows="3" placeholder="Scrivi due righe: la pratica, le parti, cosa serve.">${esc(m.about || '')}</textarea></div>
      <div class="focus">${FOCUS.map((f) => `<button class="${(m.focus || []).includes(f) ? 'on' : ''}" data-act="focus" data-f="${f}">${f}</button>`).join('')}</div>
    </div>
    <div class="preprows">
      <div class="prow" id="prep-people">
        <div class="row"><span class="avs">${att.length ? att.slice(0, 4).map((a) => `<span class="av c${col(a.name)}">${esc(initials(a.name))}</span>`).join('') : `<span class="pico">${ICON.people}</span>`}</span>
          <span class="grow"><b>${att.length ? `${att.length} ${att.length === 1 ? 'persona' : 'persone'}` : 'Chi partecipa'}</b><span class="small dim">${att.length ? esc(att.map((a) => a.name).join(', ')) : 'Facoltativo. Aiuta a riconoscere voci e nomi nella lista'}</span></span></div>
        <div class="chips">${others.map((v) => `<button class="${att.some((a) => a.voiceId === v.id) ? 'on' : ''}" data-act="attvoice" data-id="${v.id}">${esc(v.name)}</button>`).join('')}${att.filter((a) => !a.voiceId).map((a) => `<button class="on" data-act="attdel" data-name="${esc(a.name)}">${esc(a.name)} ✕</button>`).join('')}</div>
        <div class="row"><input type="text" id="attname" placeholder="Aggiungi un nome" autocomplete="off"><button data-act="attadd">Aggiungi</button></div>
      </div>
      <div class="prow" id="prep-slides">
        <div class="row"><span class="pico">${ICON.doc}</span><span class="grow"><b>${deck && !photos ? esc(m.deckName) : 'Documento (PDF)'}</b><span class="small dim">${deck && !photos ? `${m.slides.length} pagine caricate` : 'Bozza d\'atto, statuto, visura… Il PDF funziona meglio'}</span></span><button class="link" data-act="deck">${deck && !photos ? 'Cambia' : 'Carica'}</button></div>
        <div class="row"><span class="pico dash">${ICON.cam}</span><span class="grow"><b>Foto dei documenti</b><span class="small dim">${photos ? `${m.slides.length} ${m.slides.length === 1 ? 'foto scattata' : 'foto scattate'}` : 'Facoltative, o scattale durante la riunione'}</span></span><button class="link" data-act="prephotos">Aggiungi</button></div>
      </div>
      <div class="prepmore"><button class="ghost" data-act="audiofile">Usa un file audio esistente</button><button class="ghost" data-act="sample">Prova con un esempio di 11 secondi</button></div>
    </div>
    <div class="micdock"><button class="micbig" data-act="rec" aria-label="Inizia a registrare">${ICON.mic}</button>${m.planned ? '<button class="later" data-act="home">Salva per dopo</button>' : ''}</div>
  </div>`;
  hydrate();
  app.querySelectorAll('.prep textarea').forEach(grow);
}
const grow = (t) => { t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; };
let prepT;
document.addEventListener('input', (e) => {
  const k = e.target.dataset?.field; if (!k || !S.m) return;
  const v = e.target.value;
  if (k === 'title') { S.m.title = v.trim() || (S.m.planned ? 'Prossima riunione' : S.m.title); S.m.titleManual = !!v.trim(); }
  else S.m[k] = v;
  if (e.target.tagName === 'TEXTAREA') grow(e.target);
  if (k === 'when') { const s = e.target.parentNode.querySelector('span'); if (s) s.textContent = v ? new Date(v).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Scegli la data'; }
  clearTimeout(prepT); prepT = setTimeout(save, 400);
});

function jobHtml() {
  const j = S.job; if (!j) return '';
  const label = { download: 'Scarico il modello vocale (solo la prima volta)', transcribe: 'Trascrivo sul telefono', speakers: 'Riconosco chi parla', voicemodel: 'Scarico il modello delle voci (solo la prima volta)', voices: 'Riconosco le voci salvate', link: 'Collego i documenti' }[j.phase] || 'Al lavoro';
  return `<div class="card" id="job"><b>${label}…</b><progress id="jobbar" value="${j.pct || 0}" max="1"></progress>
    <p class="small dim"><span id="jobeta">${jobEta()}</span>Tieni l'app aperta e lo schermo acceso.</p>
    <button class="wide" data-act="stopjob">Pausa</button></div>`;
}
// Between two real updates, keep the bar and the countdown moving at the measured speed.
function jobNow() {
  const j = S.job; if (!j || j.phase !== 'transcribe' || !j.eta) return { pct: j?.pct || 0, eta: 0 };
  const dt = (performance.now() - (j.at || performance.now())) / 1000;
  const total = j.eta / Math.max(1e-6, 1 - j.pct); // wall seconds for the whole job at this speed
  return { pct: Math.min(j.pct + dt / total, j.pct + (j.step || 0) * 0.95, 0.999), eta: Math.max(1, j.eta - dt) };
}
function jobEta() {
  const j = S.job; if (!j || j.phase !== 'transcribe') return '';
  if (!j.eta) return 'Avvio… ';
  const n = jobNow();
  return `${Math.floor(n.pct * 100)}% · circa ${fmtTime(n.eta)} rimanenti (${j.rate.toFixed(1)}× il tempo reale). `;
}
setInterval(() => {
  if (!S.job || S.job.phase !== 'transcribe') return;
  const bar = $('#jobbar'), eta = $('#jobeta'); if (!bar || !eta) return;
  bar.value = jobNow().pct; eta.textContent = jobEta();
}, 1000);

function snapsHtml(m) {
  const ph = (m.marks || []).filter((k) => k.img);
  if (!ph.length) return '';
  return `<div class="snaps">${ph.map((k) => `<div class="snap" data-act="viewsnap" data-t="${k.t}"><img data-blob="${k.img}" alt=""><span>${fmtTime(k.t)}</span></div>`).join('')}</div>`;
}

function tabRecord() {
  const m = S.m, deck = hasDeck(m);
  if (S.rec) {
    return `<div class="stage"><span class="ring r1"></span><span class="ring r2"></span><span class="ring r3"></span>
        <div class="clock"><div class="timer" id="timer">${fmtTime(S.rec.seconds)}</div><div class="lbl">In registrazione</div></div></div>
      <div class="meter"><i id="meter"></i></div>
      <div class="livesheet">
        <div id="recwarn"></div>
        ${deck ? `<div class="card" style="margin-top:0"><p class="small dim center" style="margin-top:0">Pagina di cui si parla (facoltativo). Tocca l'anteprima per sceglierla.</p>
          <div class="stepper"><button data-act="slide-" aria-label="Pagina precedente">−</button><button class="curpg" id="cur" data-act="recpick" aria-label="Scegli la pagina">${curPageHtml()}</button><button data-act="slide+" aria-label="Pagina successiva">+</button></div></div>` : ''}
        <h2 style="margin-top:4px">Documenti fotografati</h2>
        <div id="snaps">${snapsHtml(m) || '<p class="small dim">Tocca Foto documento per fotografare una pagina.</p>'}</div>
        <p class="small dim center" style="margin-top:20px">${wake.supported ? 'Lo schermo resta acceso durante la registrazione.' : ANDROID ? 'Imposta lo spegnimento dello schermo al massimo: questo telefono non riesce a tenerlo acceso da solo.' : 'Imposta Blocco automatico su Mai: questo iPhone non riesce a tenere lo schermo acceso da solo.'} ${ANDROID ? 'Tieni l\'app aperta e lo schermo acceso fino alla fine.' : 'Non bloccare il telefono e non cambiare app: iOS ferma il microfono.'}</p>
      </div>
      <div class="livebar"><button class="snapbtn" data-act="snap">Foto documento<span class="sq">${ICON.cam}</span></button><button class="stopbtn" data-act="stop" aria-label="Ferma la registrazione"><i></i></button></div>`;
  }
  if (!m.samples) {
    return `<div class="stage"><span class="ring r1"></span><span class="ring r2"></span><span class="ring r3"></span>
        <button class="recbtn" data-act="rec">${ICON.mic}Registra</button></div>
      <p class="center dim" style="margin-top:-6px">Tocca per iniziare a registrare.</p>
      <div class="card" id="prep-people"><b>Chi ci sarà?</b><p class="small dim">Facoltativo. L'app cerca le voci di queste persone e usa i loro nomi nella lista.</p>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin:8px 0">${(S.voices || []).filter((v) => !v.me).map((v) => `<button class="${(m.attendees || []).some((a) => a.voiceId === v.id) ? 'primary' : ''}" data-act="attvoice" data-id="${v.id}">${esc(v.name)}</button>`).join('')}
          ${(m.attendees || []).filter((a) => !a.voiceId).map((a) => `<button class="primary" data-act="attdel" data-name="${esc(a.name)}">${esc(a.name)} ✕</button>`).join('')}</div>
        <div class="row"><input type="text" id="attname" placeholder="Aggiungi un nome" autocomplete="off"><button data-act="attadd">Aggiungi</button></div>
        ${(S.voices || []).some((v) => !v.me) ? '' : '<p class="small dim">Scrivi i nomi di chi partecipa.</p>'}</div>
      <div class="card" id="prep-slides"><b>Documenti</b><p class="small dim">${deck ? `${esc(m.deckName)} · ${m.slides.length} pagine caricate.` : 'Facoltativo: carica ora un PDF (bozza d\'atto, statuto, visura) o fotografa i documenti prima. Puoi anche fotografarli durante la riunione, o aggiungerli dopo.'}</p>
        <button class="wide" data-act="deck">${deck ? 'Sostituisci il documento' : 'Carica un documento (PDF / PPTX)'}</button>
        <button class="wide" data-act="prephotos">${deck && m.slides[0]?.source === 'prephoto' ? 'Aggiungi altre foto' : 'Scatta o scegli foto dei documenti'}</button></div>
      <button class="ghost wide" data-act="audiofile">Usa invece un file audio esistente</button>
      <button class="ghost wide" data-act="sample">Prova con un esempio di 11 secondi</button>`;
  }
  if (m.textOnly) return `<div class="card"><b>${m._audioMissing ? 'Audio sull\'altro dispositivo' : 'Solo trascrizione'}</b><p class="dim small">${m._audioMissing ? `Questa riunione di ${fmtTime(m.duration)} è arrivata da Google Drive senza audio. Trascrizione, persone, to-do e documenti ci sono tutti.` : `L'audio di questa riunione di ${fmtTime(m.duration)} è stato eliminato per risparmiare spazio. Trascrizione, persone, to-do e documenti restano.`}</p>${snapsHtml(m)}
      ${m._audioMissing ? `<button class="wide" data-act="syncaudio1">Scarica l'audio da Google Drive</button>` : ''}
      <button class="primary wide" data-act="tab" data-tab="transcript">Apri la trascrizione</button></div>
    <button class="wide" data-act="addphotos">Aggiungi foto o screenshot di documenti</button>
    ${!deck ? `<button class="wide" data-act="deck">Carica un documento (PDF / PPTX)</button>` : ''}`;
  const done = m.transcribedSamples >= m.samples;
  const started = (m.transcribedSamples || 0) > 0;
  return `<div class="card"><b>Registrazione salvata</b><p class="dim small">${fmtTime(m.duration)} di audio · ${(m.marks || []).filter((k) => k.img).length} foto di documenti${deck ? ` · documento di ${m.slides.length} pagine` : ''}</p>${snapsHtml(m)}</div>
    ${S.job ? jobHtml() : done
      ? `<div class="card"><b>Trascrizione pronta${m.transcriptSource === 'voicememos' ? ' (da Memo Vocali)' : m.transcriptSource === 'pasted' ? (m.approxTimes ? ' (incollato, orari approssimativi)' : ' (incollato)') : ''}</b><p class="dim small">${m.segments.length} righe · ${Object.keys(m.speakers || {}).length || 1} persone riconosciute${m.asrDevice ? ` · elaborato su ${m.asrDevice === 'webgpu' ? 'GPU' : (m.asrThreads || 1) + ' core'}` : ''}</p>
          <button class="primary wide" data-act="tab" data-tab="tasks">Crea la lista dei to-do</button></div>`
      : ANDROID && !started ? `<button class="primary wide" data-act="samsung">Trascrizione precisa con il Registratore Samsung</button>
         <button class="wide" data-act="pastetranscript">Incolla una trascrizione che ho già</button>
         <button class="wide" data-act="process">Trascrivi su questo telefono (meno preciso)</button>`
      : `<button class="primary wide" data-act="process">${started ? `Riprendi la trascrizione (${Math.round((m.transcribedSamples / m.samples) * 100)}% fatto)` : 'Trascrivi ora'}</button>
         <p class="small dim center">Per riunioni lunghe, collega il caricatore.</p>
         ${ANDROID ? '<button class="wide" data-act="samsung">Trascrizione precisa con il Registratore Samsung</button>' : ''}
         <button class="wide" data-act="pastetranscript">Incolla una trascrizione che ho già</button>`}
    ${m.lastError ? `<div class="warn">L'ultimo tentativo non è riuscito: ${esc(m.lastError)}</div>` : ''}
    ${S.job ? '' : `<button class="wide" data-act="addmore">Aggiungi altra registrazione</button>`}
    <button class="wide" data-act="addphotos">Aggiungi foto o screenshot di documenti</button>
    ${!deck ? `<button class="wide" data-act="deck">Carica un documento (PDF / PPTX)</button>` : ''}`;
}

function slideChip(s) { return `<button class="sl ${s.slide ? '' : 'none'}" data-act="segslide" data-id="${s.id}">${s.slide ? 'Pag. ' + s.slide : '+ pagina'}</button>`; }

// Put Claude's corrected lines into the transcript (originals kept for undo). Lines marked [—] were invented on silence.
function applyFix(m, map) {
  let n = 0, moved = 0, gone = 0;
  for (const s of m.segments || []) {
    const r = map.get(s.id); if (!r) continue;
    if (s.raw === undefined) { s.raw = s.text; s.rawSpk = s.spk; }
    if (/^\[\s*[—–-]\s*\]$/.test(r.text)) { s.drop = true; gone++; } else { s.text = r.text; delete s.drop; }
    if (r.spk !== null && r.spk >= 0 && r.spk < 30 && r.spk !== s.spk) { s.spk = r.spk; s.spkManual = true; moved++; }
    n++;
  }
  if (gone) { m.dropped = [...(m.dropped || []), ...m.segments.filter((s) => s.drop)]; m.segments = m.segments.filter((s) => !s.drop); }
  m.speakers = m.speakers || {};
  for (const s of m.segments) if (!m.speakers[s.spk]) m.speakers[s.spk] = 'Persona ' + (s.spk + 1);
  return { n, moved, gone, nd: doubtCount(m) };
}
// All doubtful words in transcript order, and the fix sheet for one of them (with "next" to step through them).
function doubtList(m) { const L = []; for (const s of m.segments || []) [...s.text.matchAll(DOUBT)].forEach((_, k) => L.push({ id: s.id, k })); return L; }
// Where in the audio a doubtful word probably is: its place in the line, spread over the line's time.
function doubtClip(s, mm) {
  const before = plain(s.text.slice(0, mm.index), false).length, all = Math.max(1, plain(s.text, false).length);
  const end = s.end > s.start ? s.end : s.start + 5;
  const tw = s.start + (end - s.start) * Math.min(1, (before + mm[1].length / 2) / all);
  return [Math.max(0, Math.max(s.start - 0.5, tw - 2.2)), tw + 1.8];
}
function openDoubt(id, k, play = true) {
    const m = S.m, s = m.segments.find((x) => x.id === id); if (!s) return;
    const mm = [...s.text.matchAll(DOUBT)][k]; if (!mm) return;
    const L = doubtList(m), pos = L.findIndex((d) => d.id === id && d.k === k);
    document.querySelector(`.doubt[data-id="${id}"][data-k="${k}"]`)?.scrollIntoView({ block: 'center' });
    const [c0, c1] = doubtClip(s, mm);
    if (play) jump(c0, c1); else audio.pause();
    S.doubtAt = { id: s.id, k };
    const ctx = esc(plain(s.text.slice(0, mm.index), false)) + `<b class="doubt">${esc(mm[1])}</b>` + esc(plain(s.text.slice(mm.index + mm[0].length), false));
    sheet(`<h2>Da controllare <span class="dim small">${pos + 1} di ${L.length}</span></h2><p class="small dim">Claude non è sicuro della parte in rosso. Ascolta e correggi se serve.</p>
      <div class="wsquote">“${ctx}”<small>${fmtTime(s.start)} · ${esc(spkName(m, s.spk))}</small></div>
      <button class="wide" data-act="doubtclip" data-a="${c0}" data-b="${c1}">▶ ${play ? 'Riascolta' : 'Ascolta'} il pezzo</button>
      <label class="small dim" for="doubtfix">Testo giusto (l'audio si ferma quando scrivi)</label><input id="doubtfix" type="text" value="${esc(mm[1])}" autocomplete="off">
      <div class="row"><button data-act="doubtok">È giusto</button><button class="primary grow" data-act="doubtsave">Salva</button></div>
      ${L.length > 1 ? `<div class="row"><button class="grow" data-act="doubtskip" data-d="-1">‹ Precedente</button><button class="grow" data-act="doubtskip" data-d="1">Prossimo ›</button></div>` : ''}`);
}
// One copy, one paste: Claude corrects the text, then writes verbale, summary, critical points and to-dos.
// The domanda was pasted back instead of Claude's answer: say it plainly, right under the box.
function ownPromptWarn() {
  const box = $('#allreply'); if (!box) return;
  $('#allwarn')?.remove();
  box.insertAdjacentHTML('beforebegin', `<div id="allwarn" class="warn"><b>Questa è la domanda, non la risposta di Claude.</b> Torna in Claude, aspetta che finisca di rispondere, tocca il tasto Copia sul riquadro della risposta, poi torna qui e tocca Incolla.</div>`);
  $('#allwarn').scrollIntoView({ block: 'center' });
}
const isFixed = (m) => (m.segments || []).some((s) => s.raw !== undefined) || !!(m.dropped || []).length;
function allCard() {
  return `<div class="allcard"><p>Claude <b>corregge la trascrizione</b>, poi scrive <b>verbale</b>, <b>riassunto</b>, <b>punti critici</b> e <b>to-do</b>. Tutto in una volta.</p>
    <button class="primary wide" data-act="allsheet">✦ Fai tutto con Claude</button></div>`;
}
// Transcript text with Claude's doubtful words in red; tapping one opens the fix sheet.
function bubText(s) {
  let k = 0, out = '', at = 0;
  for (const mm of s.text.matchAll(DOUBT)) {
    out += esc(s.text.slice(at, mm.index)) + `<span class="doubt" data-act="doubt" data-id="${s.id}" data-k="${k++}">${esc(mm[1])}</span>`;
    at = mm.index + mm[0].length;
  }
  return out + esc(s.text.slice(at));
}
// "[?]" that Claude kept in the verbale or summary shows in red too
const markQ = (t) => esc(t).replace(/\s*\[\?\]/g, ' <span class="doubtq">[?]</span>');
const doubtCount = (m) => (m.segments || []).reduce((n, s) => n + [...s.text.matchAll(DOUBT)].length, 0);
function tabTranscript() {
  const m = S.m, segs = m.segments || [];
  if (!segs.length) return `<p class="dim center" style="margin-top:40px">${m.samples ? 'Non ancora trascritta. Vai su Registra e tocca Trascrivi.' : 'Prima registra la riunione.'}</p>${S.job ? jobHtml() : ''}`;
  const sw = '';
  const slides = getSlides(m), tasks = (m.tasks || []).filter((t) => t.t !== null && t.t !== undefined);
  let prevSlide = null, prevSpk = null, prevEnd = -1;
  const out = segs.map((s, i) => {
    let h = '';
    if (s.slide && s.slide !== prevSlide) {
      const sl = slides.find((x) => x.n === s.slide);
      h += `<button class="slidecard" data-act="viewslide" data-n="${s.slide}">${sl && sl.img ? `<img data-blob="${sl.img}" alt="">` : `<div class="ph">${sl ? esc((sl.text || '').slice(0, 160)) : ''}</div>`}Pagina ${s.slide}${sl && sl.source !== 'photo' && sl.title ? ' · ' + esc(sl.title) : ''}</button>`;
      prevSpk = null;
    }
    prevSlide = s.slide || prevSlide;
    const cont = s.spk === prevSpk && s.start - prevEnd < 20;
    prevSpk = s.spk; prevEnd = s.end ?? s.start;
    const next = segs[i + 1] ? segs[i + 1].start : Infinity;
    const mine = tasks.filter((t) => t.t >= s.start - 0.5 && t.t < next - 0.5);
    h += `<div class="seg c${s.spk % 6}${cont ? ' cont' : ''}${m.meSpk === s.spk ? ' me' : ''}" data-id="${s.id}">${avatar(m, s.spk)}<div class="bw">
      <div class="meta">${cont ? `<button class="who chg" data-act="segspk" data-id="${s.id}" aria-label="Cambia persona">⇄</button>·` : `<button class="who" data-act="segspk" data-id="${s.id}">${esc(spkName(m, s.spk))}</button>·`}
        <button class="t" data-act="jump" data-t="${s.start}">${fmtTime(s.start)}</button>·${slideChip(s)}</div>
      <div class="bub" data-act="jump" data-t="${s.start}">${bubText(s)}</div>
      ${mine.map((t) => `<button class="taskchip" data-act="tab" data-tab="tasks"><i>✓</i>${esc(t.text)}</button>`).join('')}</div></div>`;
    return h;
  }).join('');
  const fixed = segs.some((s) => s.raw !== undefined) || !!(m.dropped || []).length;
  const nd = doubtCount(m);
  const fixBar = S.job ? '' : `${nd ? `<button class="doubtbar" data-act="doubtnext"><b>${nd}</b> ${nd === 1 ? 'punto da controllare' : 'punti da controllare'}<span>Tocca le parole in rosso, riascolta e correggi</span></button>` : ''}<div class="fixbar"><button class="atc ink" data-act="allsheet">✦ ${fixed ? 'Aggiorna verbale, riassunto e to-do' : m.verbale || (m.summary || []).length ? 'Rifai tutto con Claude' : 'Fai tutto con Claude'}</button>${fixed ? `<button class="atc" data-act="fixundo">Torna alla trascrizione originale</button>` : ''}</div>`;
  return sw + tsHtml() + `${S.job ? jobHtml() : ''}${fixBar}<p class="small dim">Tocca una frase per riascoltarla. Tocca un nome per cambiarlo.</p>` + out;
}

// ---- transcript search: highlights every match in the bubbles, arrows step through them ----
const TS = { q: '', id: null, i: 0, hits: [] };
const SEARCH_ICO = '<svg class="i" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>';
// lower case and no accents, one character in for one character out, so positions still match the text
const tsFold = (t) => { let o = ''; for (let k = 0; k < t.length; k++) { const c = t[k], d = (c.normalize('NFD')[0] || c).toLowerCase(); o += d.length === 1 ? d : c; } return o; };
function tsHtml() {
  return `<div class="tsearch"><span class="tsi">${SEARCH_ICO}</span><input type="search" id="tq" placeholder="Cerca nella trascrizione" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" aria-label="Cerca nella trascrizione">
    <span class="tqn" id="tqn"></span><button class="tqb" data-act="tqprev" aria-label="Precedente"><svg class="i" viewBox="0 0 24 24"><path d="m6 15 6-6 6 6"/></svg></button><button class="tqb" data-act="tqnext" aria-label="Successivo"><svg class="i" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button><button class="tqb tqx" data-act="tqclear" aria-label="Cancella ricerca">✕</button></div>`;
}
// After the transcript is drawn: put the bar in the sticky header and bring back the last search of this meeting.
function tsMount() {
  const bar = $('.tsearch'); if (!bar) return;
  const top = $('.page > .top'); if (top) top.appendChild(bar);
  if (TS.id !== S.m.id) Object.assign(TS, { q: '', id: S.m.id, i: 0 });
  $('#tq').value = TS.q;
  tsApply(false);
}
function tsApply(scroll) {
  app.querySelectorAll('mark.tq').forEach((k) => { const p = k.parentNode; k.replaceWith(document.createTextNode(k.textContent)); p.normalize(); });
  app.querySelectorAll('.seg.tqhit').forEach((e) => e.classList.remove('tqhit'));
  TS.hits = [];
  const q = tsFold(TS.q.trim());
  const bar = $('.tsearch'); if (bar) bar.classList.toggle('on', !!TS.q);
  if (q.length >= 2) {
    for (const bub of app.querySelectorAll('.seg .bub')) {
      const w = document.createTreeWalker(bub, NodeFilter.SHOW_TEXT), nodes = [];
      while (w.nextNode()) nodes.push(w.currentNode);
      let found = false;
      for (const n of nodes) {
        const f = tsFold(n.data), at = [];
        for (let k = f.indexOf(q); k >= 0; k = f.indexOf(q, k + q.length)) at.push(k);
        if (!at.length) continue;
        found = true;
        const frag = document.createDocumentFragment(); let last = 0;
        for (const k of at) {
          if (k > last) frag.appendChild(document.createTextNode(n.data.slice(last, k)));
          const mk = document.createElement('mark'); mk.className = 'tq'; mk.textContent = n.data.slice(k, k + q.length);
          frag.appendChild(mk); last = k + q.length;
        }
        if (last < n.data.length) frag.appendChild(document.createTextNode(n.data.slice(last)));
        n.replaceWith(frag);
      }
      if (found) bub.closest('.seg').classList.add('tqhit');
    }
    TS.hits = [...app.querySelectorAll('mark.tq')];
  }
  if (TS.i >= TS.hits.length) TS.i = 0;
  tsShow(scroll);
}
function tsShow(scroll) {
  const n = $('#tqn'), q = TS.q.trim();
  if (n) n.textContent = !q ? '' : q.length < 2 ? '' : TS.hits.length ? `${TS.i + 1} di ${TS.hits.length}` : 'Nessun risultato';
  if (n) n.classList.toggle('none', q.length >= 2 && !TS.hits.length);
  app.querySelectorAll('mark.tq.cur').forEach((k) => k.classList.remove('cur'));
  const k = TS.hits[TS.i]; if (!k) return;
  k.classList.add('cur');
  if (scroll) {
    // centre the match in the space under the sticky header
    const top = $('.page > .top'), h = top ? top.getBoundingClientRect().bottom : 0, r = k.getBoundingClientRect();
    window.scrollBy({ top: r.top - h - (innerHeight - h) / 2 + r.height / 2, behavior: 'smooth' });
    const box = k.closest('.msec'); if (box && box.scrollHeight > box.clientHeight) k.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }
}
function tsStep(d) { if (!TS.hits.length) return; TS.i = (TS.i + d + TS.hits.length) % TS.hits.length; tsShow(true); }
document.addEventListener('input', (e) => { if (e.target.id === 'tq') { TS.q = e.target.value; TS.i = 0; tsApply(true); } });
document.addEventListener('keydown', (e) => { if (e.target.id === 'tq' && e.key === 'Enter') { e.preventDefault(); tsStep(e.shiftKey ? -1 : 1); } });

// Page picker with a small preview of each page (number underneath).
function pagePick(slides, act, attrs, sel) {
  return `<div class="pick pages">${slides.map((s) => `<button class="pg${sel === s.n ? ' primary' : ''}" data-act="${act}" ${attrs} data-n="${s.n}">${slideThumb(s, 'pgimg')}<span>${s.n}</span></button>`).join('')}</div>`;
}
function curPageHtml() {
  const s = S.curSlide ? getSlides(S.m).find((x) => x.n === S.curSlide) : null;
  return S.curSlide ? `${slideThumb(s, 'pgimg')}<span>Pagina ${S.curSlide}</span>` : `<span class="pgnone">Scegli</span><span>Nessuna</span>`;
}
function slideThumb(s, cls = '') {
  return s && s.img ? `<img class="${cls}" data-blob="${s.img}" alt="">` : `<div class="ph ${cls}">${s ? esc((s.text || '').slice(0, 160)) : ''}</div>`;
}

function tabSlides() {
  const m = S.m, slides = getSlides(m), deck = hasDeck(m);
  const photos = (m.marks || []).filter((k) => k.img);
  const nTasks = (n) => (m.tasks || []).filter((t) => t.slide === n).length;
  if (!slides.length) return `<div class="slempty"><h3>Aggiungi i documenti</h3><p class="small dim">Così ogni frase si collega alla pagina giusta.</p>
    <div class="sltiles"><button class="sltile blue" data-act="deck"><span class="pai">${MI.doc}</span><span><b>Carica un PDF</b><small>Bozza d'atto, statuto, visura</small></span></button>
    ${S.rec ? '' : `<button class="sltile" data-act="${m.samples ? 'addphotos' : 'deck'}"><span class="pai">${MI.cam}</span><span><b>Foto o screenshot</b><small>${m.samples ? 'Messe in ordine di orario' : 'Fotografa i documenti durante la registrazione'}</small></span></button>`}</div>
    <p class="small dim slnote">Puoi anche incollare un file copiato da un messaggio.</p></div>`;
  let h = `<button class="wide" data-act="deck">${deck ? 'Sostituisci il documento' : 'Carica un documento (PDF / PPTX)'}</button>
    ${m.samples && !S.rec ? `<button class="wide" data-act="addphotos">Aggiungi foto o screenshot di documenti</button>` : ''}`;
  if (deck) h += `<p class="small dim">${esc(m.deckName)} · ${slides.length} pagine${slides[0].source === 'pptx' ? ' · dei file PowerPoint si vede solo il testo; esporta in PDF per vedere le pagine' : ''}</p>`;
  if (!slides.length) return h + `<p class="dim center" style="margin-top:30px">Nessun documento. Carica un PDF o fai una foto.</p>`;
  if (deck && photos.length) {
    h += `<h2>Foto dalla riunione</h2><p class="small dim">Tocca una foto per dire che pagina è.</p><div class="snaps">${photos.map((k) => `<div class="snap" data-act="viewsnap" data-t="${k.t}"><img data-blob="${k.img}" alt=""><span>${fmtTime(k.t)} · ${k.slide ? 'P' + k.slide : '?'}</span></div>`).join('')}</div><h2>Documento</h2>`;
  }
  h += `<div class="slidegrid">${slides.map((s) => {
    const first = deck ? m.slideFirst?.[s.n] : s.t;
    const nt = nTasks(s.n);
    return `<button class="slide" data-act="viewslide" data-n="${s.n}">${slideThumb(s)}<div class="cap"><b>${s.n}. ${esc(s.title)}</b><span class="dim">${first !== undefined ? '▶ ' + fmtTime(first) : 'non discusso'}${nt ? ` · ${nt} to-do` : ''}</span></div></button>`;
  }).join('')}</div>`;
  return h;
}

function tabVerbale(m) {
  if (!m.verbale && !(m.segments || []).length) return `<p class="dim center" style="margin-top:40px">Prima serve la trascrizione della riunione.</p>`;
  if (m.verbale) return `<div class="sumcard verb"><div class="lab">Verbale</div>${m.verbale.split(/\n+/).filter((x) => x.trim()).map((x) => `<p>${markQ(x.trim())}</p>`).join('')}</div>
    <button class="primary wide" data-act="copyverbale">Copia il verbale</button>`;
  return allCard();
}
function tabSummary() {
  const m = S.m, sm = m.summary || [];
  if (!(m.segments || []).length) return `<p class="dim center" style="margin-top:40px">Prima serve la trascrizione della riunione.</p>`;
  if (!sm.length) return allCard();
  const is = m.issues || [];
  return `<div class="sumcard"><div class="lab">Riassunto</div>${sm.map((x) => `<p>${markQ(x)}</p>`).join('')}</div>
    <button class="wide" data-act="copysummary">Copia il riassunto</button>
    <div class="lab issuelab">Punti critici${is.length ? ' · ' + is.length : ''}</div>
    ${is.length ? is.map((x, i) => `<div class="issue"><p>${esc(x.issue)}</p><button class="atc ink" data-act="issueprompt" data-i="${i}">✦ Chiedi a Claude</button></div>`).join('') : '<p class="dim small">Nessun punto critico trovato.</p>'}`;
}
// To-dos added by hand survive a new list from Claude.
const withManual = (prev, tasks) => { let id = tasks.reduce((a, x) => Math.max(a, x.id), 0); return [...tasks, ...prev.filter((x) => x.manual).map((x) => ({ ...x, id: ++id }))]; };

function tabTasks() {
  const m = S.m;
  const noText = !(m.segments || []).length;
  if (noText && !(m.tasks || []).length) return `<p class="dim center" style="margin-top:40px">Prima serve la trascrizione della riunione per la lista di Claude.</p><button class="wide addtodo" data-act="taskadd">+ Aggiungi un to-do</button>`;
  const has = (m.tasks || []).length > 0 || (m.summary || []).length > 0;
  const stepsHtml = noText ? '' : allCard();
  if (!has) return `<button class="wide addtodo" data-act="taskadd">+ Aggiungi un to-do</button>` + stepsHtml;
  const open = m.tasks.filter((t) => !t.done).length;
  const v = atViewNow(), isMe = meChecker(S.voices || []);
  return `${m.tasks.length ? `<div class="mtasks"><div class="mthead"><div class="atcount"><big>${open}</big><span>to-do aperti su ${m.tasks.length}<small>Tocca l'orario per riascoltare</small></span></div>${viewSwitch(v)}</div>
    <div class="atgroup">${taskInner(m, m.tasks, v, isMe, true)}</div></div>
    <button class="primary wide" data-act="multiprompt">Chiedi a Claude di farli</button>
    <button class="wide" data-act="copytasks">Copia i to-do</button>` : '<p class="dim center">Nessun to-do in questa riunione.</p>'}
    <button class="wide addtodo" data-act="taskadd">+ Aggiungi un to-do</button>
    ${noText ? '' : `<button class="ghost wide" data-act="allsheet">${isFixed(m) ? 'Aggiorna con Claude' : 'Rifai tutto con Claude'}</button>`}`;
}

// ---- recording ----------------------------------------------------------------
function tick() {
  if (!S.rec || S.tab !== 'record') return;
  const t = $('#timer'), mt = $('#meter'), w = $('#recwarn');
  if (t) fx.timer(t, fmtTime(S.rec.seconds));
  if (mt) mt.style.width = Math.min(100, S.rec.level * 160) + '%';
  if (w) {
    const msg = S.rec.interrupted ? `<div class="warn">Registrazione in pausa. Tocca lo schermo per riprendere.</div>` : '';
    if (w.innerHTML !== msg) w.innerHTML = msg;
  }
}

// Once audio is added after an imported file, the original file no longer covers the whole meeting: play from the app's own copy.
async function dropOriginal(m) {
  if (!m.origAudio) return;
  try { await db.deleteBlob(m.origAudio); } catch {}
  delete m.origAudio; delete m.origBytes;
}
async function startRec() {
  const m = S.m;
  m.chunkOffsets = m.chunkOffsets || []; m.samples = m.samples || 0; m.marks = m.marks || [];
  if (m.textOnly) return toast('L\'audio di questa riunione è stato eliminato. Inizia una nuova riunione.');
  if (S.job) return toast('Aspetta che finisca l\'elaborazione');
  const more = m.samples > 0;
  if (more) { closeSheet(); unloadAudio(); }
  const rec = new Recorder(m, tick);
  try { await rec.start(); } catch (e) { toast('Microfono non disponibile: ' + e.message, 5000); return; }
  if (!m.recStartedAt) m.recStartedAt = Date.now();
  // each sitting remembers where it starts in the audio and on the clock (used to place photos by time)
  if (!(m.parts || []).length) m.parts = more ? [{ at: 0, wall: m.origAudio || m.fileCreated ? 0 : m.recStartedAt || 0 }] : [];
  if (more) { await dropOriginal(m); rememberSpeakers(m); }
  m.parts.push({ at: m.samples / SR, wall: Date.now() });
  S.rec = rec; S.curSlide = 0; S.tickT = setInterval(tick, 1000); m.status = 'recording'; if (m.planned) { delete m.planned; m.createdAt = Date.now(); } await save();
  try { navigator.storage.persist?.(); } catch {}
  render();
}

async function stopRec() {
  if (!confirm('Fermare la registrazione?')) return;
  closeCamera();
  await S.rec.stop(); S.rec = null;
  S.m.status = 'recorded'; await save();
  fx.saved(S.m.title);
  clearInterval(S.tickT);
  unloadAudio(); render(); ensureAudio(true);
  if (S.m.samples > SR) processMeeting();
}

// camera for slide photos (kept inside the app so the recording continues)
const cam = { stream: null, n: 0 };
async function openCamera() {
  try {
    cam.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
  } catch (e) { $('#file-photo').click(); return; } // fall back to the system camera
  const v = $('#camv'); v.srcObject = cam.stream; $('#camera').hidden = false; cam.n = 0; $('#camcount').textContent = '';
  try { await v.play(); } catch {}
  // some iOS versions suspend the audio graph when the camera starts
  try { if (S.rec && S.rec.ctx.state !== 'running') await S.rec.ctx.resume(); } catch {}
}
function closeCamera() {
  cam.stream?.getTracks().forEach((t) => t.stop()); cam.stream = null; $('#camv').srcObject = null; $('#camera').hidden = true;
  if (S.rec && S.tab === 'record') { const el = $('#snaps'); if (el) { el.innerHTML = snapsHtml(S.m); hydrate(el); } }
}
async function addPhoto(blob, t) {
  const m = S.m; m.marks = m.marks || [];
  const key = `${m.id}/snap/${Date.now()}`;
  await db.putBlob(key, blob);
  m.marks.push({ t, img: key, slide: hasDeck(m) && S.curSlide ? S.curSlide : null });
  m.marks.sort((a, b) => a.t - b.t);
  await save();
}
$('#camshot').onclick = async () => {
  const v = $('#camv'); if (!v.videoWidth) return;
  const t = S.rec ? S.rec.seconds : 0;
  const sc = Math.min(1, 1600 / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement('canvas'); c.width = v.videoWidth * sc; c.height = v.videoHeight * sc;
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  const f = $('#camflash'); f.style.opacity = 0.8; setTimeout(() => (f.style.opacity = 0), 80);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.8));
  await addPhoto(blob, t);
  cam.n++; $('#camcount').textContent = cam.n + ' saved';
  if (navigator.vibrate) navigator.vibrate(20);
};
$('#camclose').onclick = closeCamera;
async function shrink(file) {
  const bmp = await createImageBitmap(file).catch(() => null); if (!bmp) return null;
  const sc = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * sc); c.height = Math.round(bmp.height * sc);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
  return new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
}
// Photos of the slides taken before the meeting: they become the deck (slide 1, 2, 3… in the order taken).
async function prePhotos(m, files) {
  toast(`Aggiungo ${files.length} ${files.length > 1 ? 'pagine' : 'pagina'}…`, 60000);
  const timed = []; for (const f of files) timed.push({ f, t: (await photoTime(f)).t });
  timed.sort((a, b) => a.t - b.t);
  if (!(hasDeck(m) && m.slides[0]?.source === 'prephoto')) { m.slides = []; m.deckName = 'Foto scattate prima della riunione'; }
  let n = 0;
  for (const x of timed) {
    const blob = await shrink(x.f); if (!blob) continue;
    const num = m.slides.length + 1, key = `${m.id}/pre/${Date.now()}-${num}`;
    await db.putBlob(key, blob);
    m.slides.push({ n: num, title: 'Slide ' + num, text: '', img: key, source: 'prephoto' }); n++;
  }
  await save(); render();
  toast(n ? `${m.slides.length} foto pronte` : 'Non riesco a leggere queste immagini', 3000);
}
// Photos or screenshots taken outside the app: placed on the recording by the time they were taken.
$('#file-photos').onchange = async (e) => {
  const files = [...e.target.files]; e.target.value = ''; if (!files.length) return;
  const m = S.m; if (!m) return;
  if (!m.samples) return prePhotos(m, files);
  toast(`Aggiungo ${files.length} foto…`, 60000);
  const info = []; for (const f of files) info.push(await photoTime(f));
  const place = placePhotos(m, info.map((x) => x.t));
  m.marks = m.marks || [];
  let n = 0;
  for (let i = 0; i < files.length; i++) {
    const bmp = await createImageBitmap(files[i]).catch(() => null);
    if (!bmp) continue; // e.g. a format this browser cannot show
    const sc = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas'); c.width = Math.round(bmp.width * sc); c.height = Math.round(bmp.height * sc);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
    const key = `${m.id}/snap/${Date.now()}-${i}`;
    await db.putBlob(key, blob);
    let t = place.secs[i]; while (m.marks.some((x) => x.img && x.t === t)) t += 0.01; // keep times unique
    m.marks.push({ t, img: key, slide: null, at: info[i].t, src: info[i].src }); n++;
  }
  m.marks.sort((a, b) => a.t - b.t);
  if ((m.segments || []).length) linkSlides(m);
  await save();
  const outside = files.length - place.inside, guessed = info.filter((x) => x.src === 'file').length;
  closeSheet(); render();
  if (!n) return toast('Non riesco a leggere queste immagini', 4000);
  if (outside > 0 || guessed > 0) sheet(`<h2>${n} foto aggiunte</h2><p class="small dim">${outside > 0 ? `${outside} ${outside > 1 ? 'non sembrano scattate' : 'non sembra scattata'} durante questa registrazione, quindi ${outside > 1 ? 'stanno' : 'sta'} all'inizio o alla fine. ` : ''}${guessed > 0 ? `${guessed} senza orario di scatto nel file o nel nome: ho usato la data del file. ` : ''}Per spostare una foto, apri la scheda Documenti, porta la registrazione al momento giusto, tocca la foto e scegli Sposta.</p><button class="primary wide" data-act="closesheet">OK</button>`);
  else toast(`${n} foto collocate sulla registrazione`, 3000);
};
$('#file-photo').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const t = S.rec ? S.rec.seconds : 0;
  // downscale large camera photos
  const img = await createImageBitmap(f).catch(() => null);
  let blob = f;
  if (img) { const sc = Math.min(1, 1600 / Math.max(img.width, img.height)); const c = document.createElement('canvas'); c.width = img.width * sc; c.height = img.height * sc; c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.8)); }
  await addPhoto(blob, t); toast('Foto salvata a ' + fmtTime(t));
  try { if (S.rec && S.rec.ctx.state !== 'running') await S.rec.ctx.resume(); } catch {}
  render();
};

// ---- processing ---------------------------------------------------------------
// When audio is added to a meeting, speakers are detected again over the whole thing. Keep who-said-what for the lines
// that were already there (including manual fixes), and give the new lines the matching earlier speaker where voices agree.
function rememberSpeakers(m) { if ((m.segments || []).length && !m.keepSpk) { m.keepSpk = {}; for (const s of m.segments) m.keepSpk[s.id] = s.spk; m.keepNames = { ...(m.speakers || {}) }; } }
function restoreSpeakers(m) {
  const keep = m.keepSpk; if (!keep) return;
  const votes = {};
  for (const s of m.segments) if (keep[s.id] !== undefined) { const v = (votes[s.spk] = votes[s.spk] || {}); v[keep[s.id]] = (v[keep[s.id]] || 0) + (s.end - s.start); }
  let next = Math.max(-1, ...Object.values(keep)) + 1;
  const map = {}, names = { ...(m.keepNames || {}) };
  for (const s of m.segments) {
    if (keep[s.id] !== undefined) { s.spk = keep[s.id]; continue; }
    if (map[s.spk] === undefined) { const v = votes[s.spk]; map[s.spk] = v ? +Object.keys(v).sort((a, b) => v[b] - v[a])[0] : next++; }
    s.spk = map[s.spk];
    if (!names[s.spk]) names[s.spk] = 'Persona ' + (s.spk + 1);
  }
  m.speakers = names; delete m.keepSpk; delete m.keepNames; delete m.spkVecs;
}
// The user said who would be in the meeting: that tells us how many voices to look for (them plus the user).
// It never names anyone: only the user's own voice is named automatically, everyone else is picked by hand.
async function expectedSpeakers(m) {
  const a = m.attendees || []; if (!a.length) return 0;
  const me = (await db.listVoices().catch(() => [])).find((v) => v.me);
  const meListed = me && a.some((x) => x.voiceId === me.id || x.name.toLowerCase() === me.name.toLowerCase());
  return Math.min(6, a.length + (meListed ? 0 : 1));
}
async function processMeeting() {
  const m = S.m; if (S.job) return;
  const job = (S.job = { phase: 'download', pct: 0, stop: false, id: m.id });
  m.lastError = null;
  const upd = (st) => { Object.assign(job, st); if (st.eta !== undefined) job.at = performance.now(); if (S.m === m) { const el = $('#job'); if (el) { el.outerHTML = jobHtml(); } } };
  render();
  await wake.on();
  const vis = () => { if (document.visibilityState === 'visible' && S.job) wake.on(); };
  document.addEventListener('visibilitychange', vis);
  try {
    const ok = await transcribeMeeting(m, settings, upd, () => job.stop);
    if (ok) {
      upd({ phase: 'speakers', pct: 0 });
      await detectSpeakers(m, { count: m.keepSpk ? 0 : m.speakerCount || (await expectedSpeakers(m)), neural: settings.neural }, upd);
      restoreSpeakers(m);
      const recognised = await recognise(m, upd);
      if (recognised) {
        try { const vs = (await db.listVoices()).filter((v) => !v.me).map((v) => v.name); fx.hello([...new Set(Object.values(m.speakers || {}))].filter((n) => vs.includes(n))); } catch {}
      }
      upd({ phase: 'link', pct: 1 });
      linkSlides(m);
      m.status = 'ready';
      // name the meeting from what was said, unless the user named it
      if (!m.titleManual && m.titleFrom !== 'claude') { const t = autoTitle(m); if (t) { m.title = t; m.titleFrom = 'auto'; } }
      await db.putMeeting(m);
    }
  } catch (e) {
    console.error(e); m.lastError = job.stop ? null : e.message;
    if (self.crossOriginIsolated && !job.stop && navigator.onLine !== false) m.lastError += '. Se succede ancora, vai in Impostazioni dalla schermata principale e disattiva Più core.';
    await db.putMeeting(m); resetWorker();
  }
  document.removeEventListener('visibilitychange', vis);
  try { localStorage.removeItem('crumb'); } catch {}
  S.job = null; await wake.off();
  if (S.m === m) render();
}

// Name speakers from the saved voices. Never fatal: the transcript is fine without it.
async function recognise(m, upd = () => {}) {
  m.voiceError = null;
  if (!settings.voices) return 0;
  try {
    if (!(await db.listVoices()).length) return 0;
    upd({ phase: 'voices', pct: 0 });
    return await identifySpeakers(m, upd);
  } catch (e) { console.error(e); m.voiceError = e.message; resetWorker(); return 0; }
  finally { try { localStorage.removeItem('crumb'); } catch {} }
}

async function redoSpeakers(count) {
  const m = S.m; m.speakerCount = count; closeSheet(); toast('Riconosco chi parla…', 60000);
  m.segments.forEach((s) => delete s.spkManual);
  const keepNames = m.speakers; m.speakers = {};
  const n = await detectSpeakers(m, { count, neural: settings.neural });
  for (let i = 0; i < n; i++) if (keepNames[i] && !/^(Speaker|Persona) \d+$/.test(keepNames[i])) m.speakers[i] = keepNames[i];
  await recognise(m, (st) => { if (st.phase === 'voicemodel') toast(`Scarico il modello delle voci… ${Math.round(st.pct * 100)}%`, 60000); });
  await save(); toast(`${n} speaker${n > 1 ? 's' : ''} found`); render();
}

// ---- actions ------------------------------------------------------------------
const actions = {
  tqnext() { tsStep(1); }, tqprev() { tsStep(-1); }, tqclear() { TS.q = ''; TS.i = 0; $('#tq').value = ''; tsApply(false); },
  async new() {
    const m = { id: 'm' + Date.now().toString(36), title: 'Riunione ' + new Date().toLocaleDateString([], { day: 'numeric', month: 'short' }) + ', ' + new Date().toLocaleTimeString([], { timeStyle: 'short' }), createdAt: Date.now(), samples: 0, chunkOffsets: [], duration: 0, segments: [], speakers: {}, slides: [], marks: [], tasks: [], status: 'new' };
    S.voices = await db.listVoices().catch(() => []);
    await db.putMeeting(m); S.m = m; S.view = 'meeting'; S.tab = 'record'; render();
  },
  async open(el, id) {
    const m = await db.getMeeting(id || el.dataset.id); if (!m) return;
    S.voices = await db.listVoices().catch(() => []);
    S.from = S.view === 'alltasks' || S.view === 'allmeetings' ? S.view : null; // Back returns to the list we came from
    S.m = m; S.view = 'meeting';
    S.tab = S.m.samples || S.m.segments?.length ? 'home' : 'record';
    if (S.job && S.job.id !== S.m.id) { /* a job for another meeting keeps running */ }
    render(); window.scrollTo(0, 0);
    if (S.m.samples) ensureAudio(true);
  },
  home() { if (S.rec) return; unloadAudio(); S.view = S.m && S.from ? S.from : 'home'; S.from = null; S.m = null; render(); window.scrollTo(0, 0); },
  alltasks() { S.view = 'alltasks'; render(); window.scrollTo(0, 0); },
  atfold(el) { const c = atClosed(), id = el.dataset.id; c.has(id) ? c.delete(id) : c.add(id); try { localStorage.setItem('atClosed', JSON.stringify([...c])); } catch {} const g = el.closest('.atgroup'); g.classList.toggle('shut', c.has(id)); el.setAttribute('aria-expanded', !c.has(id)); },
  atview(el) { S.atView = el.dataset.v; try { localStorage.setItem('atView', S.atView); } catch {} render(); },
  allmeetings() { S.view = 'allmeetings'; S.mfilter = ''; render(); window.scrollTo(0, 0); },
  showdone() { S.showDone = !S.showDone; render(); },
  async opentasks(el) { await actions.open(el); S.tab = 'tasks'; render(); },
  // Tap a task's text to change it (works inside a meeting and in Open tasks).
  // Add a to-do by hand (meeting Tasks tab, or Open tasks with a meeting picker). Marked manual so a new Claude list keeps it.
  async taskadd(el) {
    const local = S.view === 'meeting' && S.m;
    const ms = local ? [S.m] : (await db.listMeetings()).sort((a, b) => b.createdAt - a.createdAt);
    if (!ms.length) return toast('Prima crea una riunione');
    const m = ms[0], nSlides = getSlides(m).length, dur = m.duration || 0;
    const now = local && audio.src && audio.currentTime > 0 ? fmtTime(audio.currentTime) : '';
    sheet(`<h2>Nuovo to-do</h2>
      ${local ? '' : `<p class="small dim" style="margin-bottom:4px">Riunione</p><select id="te-meet" style="width:100%">${ms.map((x) => `<option value="${x.id}">${esc(x.title)}</option>`).join('')}</select>`}
      <p class="small dim" style="margin-bottom:4px">Cosa fare</p>
      <textarea id="te-text" rows="3" style="width:100%"></textarea>
      <p class="small dim" style="margin-bottom:4px">Chi deve farlo (vuoto se sei tu)</p>
      <input type="text" id="te-owner" autocomplete="off">
      ${local && nSlides ? `<p class="small dim" style="margin-bottom:4px">Numero della pagina (vuoto se non riguarda una pagina)</p><input type="number" id="te-slide" inputmode="numeric" min="1" max="${nSlides}">` : ''}
      ${local && dur ? `<p class="small dim" style="margin-bottom:4px">Momento della registrazione (vuoto se nessuno)</p><input type="text" id="te-time" inputmode="numeric" placeholder="12:34" value="${now}" autocomplete="off">` : ''}
      <button class="primary wide" data-act="taskaddsave">Aggiungi</button>
      <button class="ghost wide" data-act="closesheet">Annulla</button>`);
    setTimeout(() => $('#te-text')?.focus(), 250);
  },
  async taskaddsave() {
    const local = S.view === 'meeting' && S.m;
    const m = local ? S.m : await db.getMeeting($('#te-meet').value); if (!m) return;
    const text = $('#te-text').value.trim(); if (!text) return toast('Scrivi il testo del to-do');
    let t = null;
    const tv = ($('#te-time')?.value || '').trim();
    if (tv) {
      const p = tv.split(/[:.,]/).map((x) => parseInt(x, 10));
      if (!p.length || p.some((x) => !Number.isFinite(x) || x < 0)) return toast('Scrivi il momento come 12:34');
      t = p.reduce((a, x) => a * 60 + x, 0); if (p.length === 1) t *= 60;
      t = Math.min(t, m.duration || t);
    }
    let slide = null;
    if ($('#te-slide')) { const n = parseInt($('#te-slide').value, 10); slide = Number.isFinite(n) && n >= 1 && n <= getSlides(m).length ? n : null; }
    m.tasks = m.tasks || [];
    const id = m.tasks.reduce((a, x) => Math.max(a, x.id), 0) + 1;
    m.tasks.push({ id, text, slide, t, owner: $('#te-owner').value.trim() || null, by: null, quote: null, done: false, manual: true });
    await db.putMeeting(m); closeSheet(); toast('To-do aggiunto'); render();
  },
  async taskedit(el) {
    const local = S.view === 'meeting' && S.m && S.m.id === el.dataset.mid;
    const m = local ? S.m : await db.getMeeting(el.dataset.mid), t = m && (m.tasks || []).find((x) => x.id == el.dataset.id); if (!t) return;
    const nSlides = getSlides(m).length;
    sheet(`<h2>Modifica to-do</h2>
      <textarea id="te-text" rows="4" style="width:100%">${esc(t.text)}</textarea>
      <p class="small dim" style="margin-bottom:4px">Chi deve farla (vuoto se sei tu)</p>
      <input type="text" id="te-owner" value="${esc(t.owner || '')}" autocomplete="off">
      ${nSlides ? `<p class="small dim" style="margin-bottom:4px">Numero della pagina (vuoto se non riguarda una pagina)</p><input type="number" id="te-slide" inputmode="numeric" min="1" max="${nSlides}" value="${t.slide || ''}">` : ''}
      <button class="primary wide" data-act="tasksave" data-mid="${m.id}" data-id="${t.id}">Salva</button>
      <button class="wide danger" data-act="taskdel" data-mid="${m.id}" data-id="${t.id}">Elimina to-do</button>
      <button class="ghost wide" data-act="closesheet">Annulla</button>`);
  },
  async tasksave(el) {
    const local = S.view === 'meeting' && S.m && S.m.id === el.dataset.mid;
    const m = local ? S.m : await db.getMeeting(el.dataset.mid), t = m && (m.tasks || []).find((x) => x.id == el.dataset.id); if (!t) return;
    const text = $('#te-text').value.trim(); if (!text) return toast('Scrivi il testo del to-do');
    t.text = text; t.owner = $('#te-owner').value.trim() || null;
    if ($('#te-slide')) { const n = parseInt($('#te-slide').value, 10); t.slide = Number.isFinite(n) && n >= 1 && n <= getSlides(m).length ? n : null; }
    t.edited = true;
    await db.putMeeting(m); closeSheet(); render();
  },
  async taskdel(el) {
    if (!confirm('Eliminare questo to-do?')) return;
    const local = S.view === 'meeting' && S.m && S.m.id === el.dataset.mid;
    const m = local ? S.m : await db.getMeeting(el.dataset.mid); if (!m) return;
    m.tasks = (m.tasks || []).filter((x) => x.id != el.dataset.id);
    await db.putMeeting(m); closeSheet(); render();
  },
  async toggleall(el) {
    const m = await db.getMeeting(el.dataset.mid), t = m && m.tasks.find((x) => x.id == el.dataset.id); if (!t) return;
    t.done = el.checked; await db.putMeeting(m);
    el.closest('.task')?.classList.toggle('done', t.done); if (!S.showDone && t.done) setTimeout(() => S.view === 'alltasks' && render(), 700);
  },
  async slidein(el) { await actions.open(el, el.dataset.mid); S.tab = 'tasks'; render(); actions.viewslide(el); },
  async jumpin(el) { await actions.open(el, el.dataset.mid); S.tab = 'tasks'; render(); await jump(+el.dataset.t); },
  tab(el) { S.tab = el.dataset.tab; render(); window.scrollTo(0, 0); $('.msec')?.scrollTo?.(0, 0); },
  async bplay() { await ensureAudio(); audio.paused ? audio.play() : audio.pause(); },
  doubtgo() { S.tab = 'transcript'; render(); window.scrollTo(0, 0); actions.doubtnext?.(); },
  pplname(el) {
    const m = S.m, i = +el.dataset.spk;
    sheet(`<h2>Come si chiama?</h2><p class="small dim">Ora: ${esc(spkName(m, i))}. Il nome cambia in tutta la trascrizione di questa riunione.</p>
      <div class="row"><input type="text" id="spkname" list="attlist" value="${esc(m.speakers?.[i] && !/^Persona \d+$/.test(m.speakers[i]) ? m.speakers[i] : '')}" placeholder="Nome e cognome" autocomplete="off"><datalist id="attlist">${(m.attendees || []).map((a) => `<option value="${esc(a.name)}">`).join('')}</datalist></div>
      <button class="primary wide" data-act="spkrename" data-spk="${i}">Salva</button>`);
    setTimeout(() => $('#spkname')?.focus(), 200);
  },
  rename() {
    sheet(`<h2>Nome della riunione</h2><input type="text" id="nm" value="${esc(S.m.title)}"><button class="primary wide" data-act="rename2">Salva</button>`);
  },
  async rename2() { const v = $('#nm').value.trim(); if (v) { S.m.title = v; S.m.titleManual = true; await save(); } closeSheet(); render(); },
  // What takes space on the phone, with a way to free it.
  async storage() {
    sheet('<h2>Spazio</h2><p class="small dim">Misuro…</p>');
    const mb = (n) => (!n ? '0 MB' : n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? Math.round(n / 1e6) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB');
    const [models, ms, list] = [await listModels().catch(() => []), await meetingSizes().catch(() => ({ sizes: {}, orphans: { bytes: 0, keys: [] } })), await db.listMeetings()];
    S.orphans = ms.orphans.keys;
    const inUse = new Set([asrModel(settings)]); if (settings.voices || settings.neural) inUse.add('Xenova/wavlm-base-plus-sv');
    const label = (id) => (id === 'Xenova/wavlm-base-plus-sv' ? 'Modello riconoscimento voci' : id === 'other' ? 'Altri file scaricati' : 'Modello vocale: ' + id.split('/')[1].replace('whisper-', ''));
    const mTot = models.reduce((n, x) => n + x.bytes, 0);
    const rows = list.map((m) => { const z = ms.sizes[m.id] || { audio: 0, files: 0 }; return { m, n: z.audio + z.files }; }).sort((a, b) => b.n - a.n);
    const meetTot = rows.reduce((n, x) => n + x.n, 0);
    const unused = models.filter((x) => !inUse.has(x.id));
    const COL = ['#1F55D6', '#7C9DEB', '#6A4BC4', '#0E8A7C', '#5E6B0E', '#B5236B'];
    const parts = models.map((x, i) => [label(x.id).replace('Modello vocale: ', 'Voce · '), x.bytes, COL[i % COL.length]]).concat(meetTot ? [['Riunioni', meetTot, '#F7B32B']] : []);
    const all = parts.reduce((n, x) => n + x[1], 0) + (ms.orphans.bytes || 0);
    const R = 62, C = 2 * Math.PI * R; let off = 0;
    const arcs = parts.map(([, v, c]) => { const l = all ? (C * v) / all : 0; const a = `<circle cx="80" cy="80" r="${R}" fill="none" stroke="${c}" stroke-width="18" stroke-dasharray="${Math.max(0, l - 3).toFixed(1)} ${C.toFixed(1)}" stroke-dashoffset="${(-off).toFixed(1)}" transform="rotate(-90 80 80)"/>`; off += l; return a; }).join('');
    const tot = mb(all).split(' ');
    sheet(`<div class="menubody"><h2>Spazio</h2>
      <div class="stdonut"><span class="string"><svg width="160" height="160" viewBox="0 0 160 160" aria-hidden="true"><circle cx="80" cy="80" r="${R}" fill="none" stroke="#E9ECF2" stroke-width="18"/>${arcs}</svg><span><b>${tot[0]}</b><small>${tot[1] || ''} in tutto</small></span></span>
        <div class="stleg">${parts.map(([n, v, c]) => `<span><i style="background:${c}"></i><span>${esc(n)}</span><b>${mb(v)}</b></span>`).join('') || '<span>Ancora niente salvato</span>'}</div></div>
      <div class="mgtitle">MODELLI · SI RISCARICANO QUANDO SERVONO</div>
      <div class="mgroup">${models.length ? models.map((x, i) => `<div class="mrow"><span class="mic2" style="background:${COL[i % COL.length]}">${MI.wave}</span><span class="mtx"><b>${esc(label(x.id).replace('Modello vocale: ', 'Voce · '))}</b><small>${mb(x.bytes)}${inUse.has(x.id) ? ' · in uso' : ''}</small></span><button class="stdel" data-act="modeldel" data-id="${esc(x.id)}" aria-label="Elimina">${MI.bin}</button></div>`).join('') : '<div class="mrow"><span class="mtx"><small>Nessuno scaricato.</small></span></div>'}</div>
      ${unused.length ? `<button class="vme" data-act="modeldel" data-id="${esc(unused.map((x) => x.id).join(','))}">Elimina i ${unused.length} che non uso (${mb(unused.reduce((n, x) => n + x.bytes, 0))})</button>` : ''}
      <div class="mgtitle">RIUNIONI · ${mb(meetTot)}</div>
      <div class="mgroup">${rows.length ? rows.slice(0, 30).map((x) => { const au = !x.m.textOnly && (ms.sizes[x.m.id]?.audio || 0) > 0; return `<div class="mrow" role="button" data-act="open" data-id="${x.m.id}"><span class="mic2 disk" style="background:#F7B32B">${MI.doc}</span><span class="mtx"><b>${esc(x.m.title)}</b><small>${x.m.textOnly ? 'Solo trascrizione' : au ? 'Con audio' : 'Senza audio'}</small></span><span class="mval">${mb(x.n)}</span>${au ? `<button class="stslim" data-act="slimask" data-id="${x.m.id}" aria-label="Elimina l'audio">${MI.mute}Audio</button>` : '<span class="mchev">›</span>'}</div>`; }).join('') : '<div class="mrow"><span class="mtx"><small>Ancora nessuna riunione.</small></span></div>'}</div>
      ${ms.orphans.bytes > 1e5 ? `<button class="vme" data-act="orphandel">Libera ${mb(ms.orphans.bytes)} rimasti da importazioni eliminate o interrotte</button>` : ''}
      <p class="small dim mnote">Elimina audio cancella solo la registrazione. Trascrizione e to-do restano.</p></div>`);
  },
  async modeldel(el) { await deleteModels(el.dataset.id.split(',')); resetWorker('stopped'); toast('Eliminato'); actions.storage(); },
  async orphandel() { await deleteOrphans(S.orphans || []); toast('Liberato'); actions.storage(); },
  // Same as "Remove audio, keep text" in a meeting's menu, but straight from the Storage list.
  async slimask(el) {
    const m = await db.getMeeting(el.dataset.id); if (!m) return;
    sheet(`<h2>Eliminare l'audio di "${esc(m.title)}"?</h2>
      <p class="small"><b>Resta:</b> la trascrizione, chi ha detto cosa, la lista dei to-do, i documenti e le foto.</p>
      <p class="small"><b>Sparisce per sempre:</b> la registrazione. Niente più ascolto, niente tocco su una riga o un to-do per sentirla, niente nuova trascrizione o riconoscimento delle persone, e niente voci salvate o verificate da questa riunione.</p>
      <button class="wide danger" data-act="slimdo" data-id="${m.id}">Elimina l'audio</button>
      <button class="wide" data-act="storage">Annulla</button>`);
  },
  async slimdo(el) {
    const id = el.dataset.id, m = await db.getMeeting(id); if (!m) return;
    if ((S.job && S.job.id === id) || (S.rec && S.m && S.m.id === id)) return toast('Aspetta che finisca la registrazione o l\'elaborazione di quella riunione');
    if (P.id === id) unloadAudio();
    await db.removeAudio(id);
    m.textOnly = true; delete m.origAudio; delete m.origBytes; await db.putMeeting(m);
    if (S.m && S.m.id === id) Object.assign(S.m, { textOnly: true }), delete S.m.origAudio, delete S.m.origBytes;
    toast('Audio eliminato, trascrizione conservata'); render(); actions.storage();
  },
  slim() {
    sheet(`<h2>Eliminare l'audio e tenere la trascrizione?</h2>
      <p class="small"><b>Resta:</b> la trascrizione, chi ha detto cosa, la lista dei to-do, i documenti e le foto, e a quale documento si riferisce ogni riga.</p>
      <p class="small"><b>Sparisce per sempre:</b> la registrazione. Non potrai più ascoltarla, toccare una riga o un to-do per sentire quel momento, trascriverla di nuovo, rifare il riconoscimento delle persone o salvare una voce da questa riunione. Controlla prima la trascrizione e i nomi, perché dopo non potrai riascoltare per correggerli.</p>
      <p class="small dim">Le voci già salvate restano. Ma la verifica delle voci usa clip di riunioni che hanno ancora l'audio: se vuoi, verifica prima le voci di questa riunione.</p>
      <p class="small dim">${ANDROID ? 'Se la registrazione viene dall\'app registratore, l\'originale resta lì finché non lo elimini.' : 'Se la registrazione viene da Memo Vocali, l\'originale resta in Memo Vocali o in File finché non lo elimini.'}</p>
      <button class="wide danger" data-act="slim2">Elimina l'audio</button>
      <button class="wide" data-act="closesheet">Annulla</button>`);
  },
  // ---- Google Drive sync ----
  syncsheet() { syncSheet(); },
  async syncstart() {
    const inp = $('#syncid');
    if (inp) { const v = inp.value.trim(); if (!/\.apps\.googleusercontent\.com$/.test(v)) return toast('Non sembra un Google client ID. Finisce con .apps.googleusercontent.com', 4000); setSync({ clientId: v }); }
    if (S.rec || S.job) return toast('Aspetta che finisca la registrazione o l\'elaborazione');
    setSync({ on: true }); signIn();
  },
  async syncnow() {
    if (!syncState().signedIn) { if (S.rec || S.job) return toast('Aspetta che finisca la registrazione o l\'elaborazione'); const st = syncState(); return signIn({ silent: st.signedInOnce && !st.error }); }
    try {
      const r = await syncNow({ progress: (p) => { const e = $('#syncprog'); if (e) e.textContent = `Syncing… ${Math.round(p * 100)}%`; } });
      if (r) toast(r.up + r.down + r.deleted ? `Sincronizzato: ${r.up} inviati, ${r.down} ricevuti${r.deleted ? `, ${r.deleted} eliminati` : ''}` : 'Tutto aggiornato', 2500);
    } catch (e) { console.error(e); if (!(e instanceof NeedSignInError)) toast('Sincronizzazione non riuscita: ' + e.message, 5000); }
    if (!$('#sheet').hidden && $('#syncprog')) syncSheet();
  },
  syncaudio(el) { const on = el.type === 'checkbox' ? el.checked : el.value === '1'; setSync({ audio: on }); if (on && syncState().signedIn) actions.syncnow(); else syncSheet(); },
  syncoff() { if (!confirm('Smettere di sincronizzare su questo dispositivo? Le riunioni restano qui e su Google Drive.')) return; setSync({ on: false }); syncSheet(); },
  async syncaudio1() {
    if (!syncState().on) return toast('Prima attiva la sincronizzazione con Google Drive (Menu > Impostazioni)');
    if (!syncState().signedIn) return signIn();
    toast('Scarico l\'audio…', 60000);
    try { const ok = await fetchAudio(S.m.id); toast(ok ? 'Audio scaricato' : 'L\'audio non è ancora su Google Drive. Apri l\'app sul dispositivo che l\'ha registrato e sincronizza', 5000); }
    catch (e) { console.error(e); toast('Non sono riuscito a scaricare l\'audio: ' + e.message, 5000); }
  },
  async slim2() {
    const m = S.m; if (S.job && S.job.id === m.id) return toast('Aspetta che finisca l\'elaborazione');
    unloadAudio(); await db.removeAudio(m.id);
    m.textOnly = true; delete m.origAudio; delete m.origBytes; await save(); closeSheet(); render(); toast('Audio eliminato, trascrizione conservata');
  },
  async voicecheck(el) {
    const v = (await db.listVoices()).find((x) => x.id === el.dataset.id); if (!v) return;
    if (S.job) return toast('Aspetta che finisca l\'elaborazione in corso');
    const items = await reviewClips(v);
    if (!items.length) return sheet(`<h2>Ancora niente da verificare per ${esc(v.name)}</h2><p class="small dim">Le clip vengono da riunioni in cui l'app ha riconosciuto (o quasi) ${esc(v.name)} e che hanno ancora l'audio su questo telefono. Registra o importa una riunione con ${esc(v.name)}, poi torna qui.</p><button class="primary wide" data-act="closesheet">OK</button>`);
    audio.pause();
    S.vc = { v, items, i: 0, ans: [], url: null };
    await vcShow();
  },
  vcplay() { vcAudio.currentTime = 0; vcAudio.play().catch(() => toast('Non riesco a riprodurre questa clip')); },
  async vcans(el) {
    const c = S.vc; if (!c) return;
    vcAudio.pause();
    c.ans.push({ clip: c.items[c.i], yes: el.dataset.a === '1' ? true : el.dataset.a === '0' ? false : null });
    c.i++; await vcShow();
  },
  vcdone() { vcFinish(); },
  // Everything lives only inside this app on the phone: let the user keep a copy in Files / iCloud Drive.
  async backup() {
    const list = await db.listMeetings();
    const aBytes = list.reduce((n, m) => n + (m.textOnly ? 0 : (m.samples || 0) * 2 + (m.origBytes || 0)), 0);
    const sz = aBytes >= 1e9 ? (aBytes / 1e9).toFixed(1) + ' GB' : Math.round(aBytes / 1e6) + ' MB';
    sheet(`<div class="menubody"><div class="syhero"><span class="syc">${MI.box}</span></div><div class="sytitle"><b>Backup e ripristino</b><p>Un solo file con ${list.length === 1 ? 'la tua riunione' : `le tue ${list.length} riunioni`}, to-do, documenti, foto e voci salvate. Salvalo su Drive o nei file del telefono. I modelli restano fuori, si riscaricano.</p></div>
      <div class="mgroup">${pAct('backup2', 'box', 'Backup senza audio', 'Piccolo e veloce. Le riunioni ripristinate hanno solo la trascrizione')}
      ${aBytes > 1e5 ? pAct('backup2', 'wave', `Backup con audio`, `Circa ${sz}. Tieni l'app aperta mentre lavora`, '', 'data-audio="1"') : ''}
      ${pAct('restore', 'redo', 'Ripristina da un file di backup')}</div>
      <button class="sylink" data-act="closesheet">Chiudi</button></div>`);
  },
  async backup2(el) {
    if (S.job || S.rec) return toast('Aspetta che finisca la registrazione o l\'elaborazione');
    const audioToo = !!el.dataset.audio;
    sheet(`<h2>Preparo il backup</h2><p class="small dim" id="bkprog">Avvio…</p>`);
    try {
      await wake.on();
      const r = await makeBackup({ audio: audioToo }, (p) => { const e = $('#bkprog'); if (e) e.textContent = `${Math.round(p * 100)}%`; });
      const d = new Date(), name = `notaio-backup-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}${audioToo ? '-con-audio' : ''}.zip`;
      S.backupFile = new File([r.blob], name, { type: 'application/zip' });
      const mb = S.backupFile.size >= 1e6 ? Math.round(S.backupFile.size / 1e6) + ' MB' : Math.max(1, Math.round(S.backupFile.size / 1e3)) + ' KB';
      sheet(`<h2>Backup pronto</h2><p class="small">${r.meetings} ${r.meetings === 1 ? 'riunione' : 'riunioni'} e ${r.voices} ${r.voices === 1 ? 'voce salvata' : 'voci salvate'}, ${mb}.</p>
        <button class="primary wide" data-act="backupsave">${ANDROID ? 'Salva o condividi' : 'Salva in File'}</button>
        <p class="small dim">${ANDROID ? 'Nel menu di condivisione scegli Drive, oppure File per tenerlo sul telefono.' : 'Nel menu di condivisione scegli Salva su File, poi iCloud Drive o iPhone.'} Il backup non resta dentro l'app: se chiudi senza salvare va perso.</p>
        <button class="ghost wide" data-act="closesheet">Chiudi</button>`);
    } catch (e) { console.error(e); closeSheet(); toast('Non sono riuscito a creare il backup: ' + e.message, 6000); }
    finally { wake.off(); }
  },
  async backupsave() {
    const f = S.backupFile; if (!f) return;
    try {
      if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f] }); return; }
    } catch (e) { if (e.name === 'AbortError') return; console.warn(e); }
    const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  },
  restore() {
    let inp = $('#file-backup');
    if (!inp) { inp = document.createElement('input'); inp.type = 'file'; inp.id = 'file-backup'; inp.accept = '.zip,application/zip'; inp.hidden = true; document.body.appendChild(inp); inp.onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) restoreAsk(f); }; }
    inp.click();
  },
  async restore2(el) {
    const f = S.restoreFile; if (!f) return;
    if (S.job || S.rec) return toast('Aspetta che finisca la registrazione o l\'elaborazione');
    sheet(`<h2>Ripristino</h2><p class="small dim" id="bkprog">Avvio…</p>`);
    try {
      await wake.on();
      const r = await restoreBackup(f, { replace: !!el.dataset.replace }, (p) => { const e = $('#bkprog'); if (e) e.textContent = `${Math.round(p * 100)}%`; });
      S.restoreFile = null; if (S.view !== 'home') { unloadAudio(); S.m = null; S.view = 'home'; } render();
      sheet(`<h2>Ripristino completato</h2><p class="small">${r.added} ${r.added === 1 ? 'riunione aggiunta' : 'riunioni aggiunte'}${r.replaced ? `, ${r.replaced} sostituite` : ''}${r.kept ? `, ${r.kept} già sul telefono lasciate com'erano` : ''}. ${r.voices} ${r.voices === 1 ? 'voce salvata aggiunta' : 'voci salvate aggiunte'}.</p><button class="primary wide" data-act="closesheet">OK</button>`);
    } catch (e) { console.error(e); closeSheet(); toast('Ripristino non riuscito: ' + e.message, 6000); }
    finally { wake.off(); }
  },
  menu() {
    const m = S.m, has = (m.segments || []).length > 0, can = has && !m.textOnly;
    const dur = m.duration || (m.samples || 0) / SR, nSp = spkIds(m).length, nT = (m.tasks || []).length;
    const cur = m.speakerCount || 0;
    sheet(`<div class="menubody"><div class="phero">
      <b class="pht">${esc(m.title)}</b>
      <div class="pstats"><span><b>${dur ? fmtTime(dur) : '–'}</b><small>${dur ? 'durata' : 'non registrata'}</small></span><span><b>${nSp}</b><small>${nSp === 1 ? 'persona' : 'persone'}</small></span><span><b>${nT}</b><small>to-do</small></span></div>
      ${can ? `<div class="phl">NUMERO DI PERSONE SBAGLIATO?</div><div class="pchips">${[0, 1, 2, 3, 4, 5, 6].map((n) => `<button class="${cur === n ? 'on' : ''}" data-act="spkcount" data-n="${n}">${n || 'Auto'}</button>`).join('')}</div>` : ''}</div>
      <div class="plist">
      ${can ? pAct('retranscribe', 'redo', 'Trascrivi di nuovo', 'Usa le impostazioni attuali') : ''}
      ${has ? pAct('copytranscript', 'copy', 'Copia la trascrizione', 'Incollalo in Claude o nelle tue note') : ''}
      ${m.samples && !m.textOnly ? pAct('hear', 'ear', 'Controlla l\'audio', 'Ascolta 20 s come li sente l\'app') : ''}
      ${has && m.samples && !m.textOnly ? pAct('slim', 'mute', 'Elimina l\'audio, tieni la trascrizione', 'Libera spazio. Non si potrà più ascoltare') : ''}
      ${pAct('delete', 'bin', 'Elimina la riunione', '', 'danger')}</div></div>`);
  },
  // Diagnostic: plays the audio the transcription actually receives, from the current player position.
  async hear() {
    const m = S.m, t = audio.currentTime || 0;
    audio.pause(); closeSheet();
    const pcm = await readPcm(m, t * SR, (t + 20) * SR);
    const dv = new DataView(new ArrayBuffer(44 + pcm.length * 2));
    const w = (o, str) => { for (let i = 0; i < str.length; i++) dv.setUint8(o + i, str.charCodeAt(i)); };
    w(0, 'RIFF'); dv.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, SR, true); dv.setUint32(28, SR * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++) dv.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 32767, true);
    const a = new Audio(URL.createObjectURL(new Blob([dv.buffer], { type: 'audio/wav' })));
    a.onended = () => URL.revokeObjectURL(a.src);
    toast(`Ascolto 20 s da ${fmtTime(t)} come li sente l'app`, 4000);
    await a.play();
  },
  spkcount(el) { redoSpeakers(+el.dataset.n); },
  async retranscribe() { if (!confirm('Scartare la trascrizione attuale e trascrivere di nuovo?')) return; closeSheet(); const m = S.m; m.segments = []; m.transcribedSamples = 0; m.speakers = {}; delete m.transcriptSource; delete m.approxTimes; await save(); S.tab = 'record'; processMeeting(); },
  async copytranscript() { await copy((S.m.segments || []).map((s) => `[${fmtTime(s.start)}] ${spkName(S.m, s.spk)}: ${plain(s.text)}`).join('\n')); closeSheet(); },
  async delete() { if (!confirm('Eliminare questa riunione, la registrazione e i to-do?')) return; if (S.job && S.job.id === S.m.id) S.job.stop = true; closeSheet(); unloadAudio(); await db.deleteMeeting(S.m.id); S.m = null; S.view = 'home'; render(); },

  rec: startRec, stop: stopRec,
  snap: openCamera,
  'slide+'() { stepSlide(1); }, 'slide-'() { stepSlide(-1); },
  recpick() { if (!S.rec || !hasDeck(S.m)) return; sheet(`<h2>Di quale pagina si parla?</h2>${pagePick(S.m.slides, 'recpick2', '', S.curSlide)}`); },
  recpick2(el) { closeSheet(); if (S.rec) stepSlide(+el.dataset.n - (S.curSlide || 0)); },
  deck() {
    sheet(`<h2>Aggiungi un documento</h2>
      <button class="primary wide" data-act="deckfile">Scegli un file (PDF o PowerPoint)</button>
      <button class="wide" data-act="deckpaste">Incolla un file che ho copiato</button>
      <p class="small dim">Nel messaggio tieni premuto sul file, tocca Copia, poi torna qui.</p>
      <button class="ghost wide" data-act="closesheet">Annulla</button>`);
  },
  deckfile() { closeSheet(); $('#file-deck').click(); },
  // First ask the browser for the clipboard directly; if it will not hand over a file, show a box to paste into.
  async deckpaste() {
    let files = [];
    try {
      for (const it of await navigator.clipboard.read()) for (const t of it.types) {
        if (/pdf|presentationml|^image\//.test(t)) { const b = await it.getType(t); files.push(new File([b], /pdf/.test(t) ? 'Documento incollato.pdf' : /presentationml/.test(t) ? 'Documento incollato.pptx' : 'pasted.png', { type: t })); break; }
      }
    } catch {}
    if (files.length && (await usePasted(files))) return;
    pasteZone();
  },
  audiofile() { S.appendFile = false; $('#file-audio').click(); },
  addmore() {
    const m = S.m;
    sheet(`<h2>Aggiungi altra registrazione</h2>
      <p class="small dim">Il nuovo audio si aggiunge in fondo. Quello che c'è già resta.</p>
      <button class="primary wide" data-act="rec">Registra ancora adesso</button>
      <button class="wide" data-act="audiomore">Aggiungi un altro file audio</button>
      <button class="ghost wide" data-act="closesheet">Annulla</button>`);
  },
  audiomore() { closeSheet(); S.appendFile = true; $('#file-audio').click(); },
  async sample() {
    toast('Scarico l\'esempio…', 30000);
    const r = await fetch('https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/jfk.wav');
    if (!r.ok) throw new Error('sample download failed');
    await importAudioFile(S.m, new File([await r.blob()], 'sample.wav'), (t) => toast(t, 60000));
    render(); processMeeting();
  },
  process() { closeSheet(); return processMeeting(); },
  async issueprompt(el) {
    const it = (S.m.issues || [])[+el.dataset.i]; if (!it) return;
    await copy(buildIssuePrompt(S.m, it));
    sheet(`<h2>Domanda copiata</h2><p class="small dim">Apri Claude, incolla e invia.</p><a href="https://claude.ai/new" target="_blank" rel="noopener"><button class="primary wide">Apri Claude</button></a>`);
  },
  ttview(el) { S.ttView = el.dataset.v; render(); window.scrollTo(0, 0); },
  async copyverbprompt() { await copy(buildVerbalePrompt(S.m)); },
  async pasteverb() { try { $('#verbreply').value = await navigator.clipboard.readText(); } catch { toast('Tieni premuto nel riquadro e scegli Incolla'); } },
  async saveverb() {
    const t = ($('#verbreply').value || '').replace(/^```\w*\n?|```\s*$/g, '').trim();
    if (t.length < 20) return toast('Incolla qui la risposta di Claude');
    S.m.verbale = t; await save(); toast('Verbale salvato'); render(); window.scrollTo(0, 0);
  },
  allsheet(el) {
    const full = el?.dataset?.full === '1';
    if (isFixed(S.m) && !full) {
      sheet(`<h2>Aggiorna con Claude</h2><p class="small dim">La trascrizione è già corretta e resta com'è. Claude riscrive solo verbale, riassunto, punti critici e to-do.</p>
      <div class="steps3"><div class="step"><span class="num">1</span><div class="grow"><b>Copia la riunione</b><button class="primary wide" data-act="updcopy">Copia</button></div></div>
      <div class="step"><span class="num">2</span><div class="grow"><b>Incollala in Claude e invia</b><a href="https://claude.ai/new" target="_blank" rel="noopener"><button class="wide">Apri Claude</button></a></div></div>
      <div class="step"><span class="num">3</span><div class="grow"><b>Copia tutta la risposta e incollala qui</b><textarea id="allreply" placeholder="Risposta di Claude"></textarea>
        <div class="row"><button data-act="allpaste">Incolla</button><button class="primary grow" data-act="allsave">Fatto</button></div></div></div></div>
      <button class="ghost wide" data-act="allsheet" data-full="1">Voglio che Claude riscriva la trascrizione da zero</button>`);
      return;
    }
    const parts = fixParts(S.m), n = parts.length;
    const done = (p) => p.every((x) => x.raw !== undefined);
    const copyBtns = n === 1 ? `<button class="primary wide" data-act="allcopy" data-p="0">Copia</button>`
      : `<p class="small dim">Riunione lunga: ${n} parti, una alla volta, in ordine. L'ultima scrive anche verbale, riassunto e to-do.</p>` + parts.map((p, i) => `<button class="${done(p) && i < n - 1 ? '' : 'primary '}wide" data-act="allcopy" data-p="${i}">${done(p) && i < n - 1 ? '✓ ' : ''}Copia parte ${i + 1}</button>`).join('');
    sheet(`<h2>Fai tutto con Claude</h2><p class="small dim">Una sola risposta riempie tutto: trascrizione corretta, chi parla, verbale, riassunto, punti critici e to-do.</p>
      <div class="steps3"><div class="step"><span class="num">1</span><div class="grow"><b>Copia la riunione</b>${copyBtns}</div></div>
      <div class="step"><span class="num">2</span><div class="grow"><b>Incollala in Claude e invia</b><small class="dim">Può metterci qualche minuto.</small><a href="https://claude.ai/new" target="_blank" rel="noopener"><button class="wide">Apri Claude</button></a></div></div>
      <div class="step"><span class="num">3</span><div class="grow"><b>Copia tutta la risposta e incollala qui</b><textarea id="allreply" placeholder="Risposta di Claude"></textarea>
        <div class="row"><button data-act="allpaste">Incolla</button><button class="primary grow" data-act="allsave">Fatto</button></div></div></div></div>`);
  },
  async allcopy(el) {
    const n = fixParts(S.m).length, p = +el.dataset.p;
    linkSlides(S.m);
    await copy(p === n - 1 ? buildAllPrompt(S.m, p, n) : buildFixPrompt(S.m, p, n));
  },
  async updnow() { await actions.updcopy(); actions.allsheet(); },
  async updno() { delete S.m.fixedSinceUpdate; await save(); closeSheet(); toast('Va bene, nulla da aggiornare'); },
  async updcopy() { linkSlides(S.m); await copy(buildUpdatePrompt(S.m)); },
  async allpaste() {
    let t = '';
    try { t = await navigator.clipboard.readText(); } catch { return toast('Tieni premuto nel riquadro e scegli Incolla'); }
    if (isOwnPrompt(t)) return ownPromptWarn();
    $('#allreply').value = t; $('#allwarn')?.remove();
  },
  async allsave() {
    const txt = $('#allreply').value.trim(); if (txt.length < 20) return toast('Prima incolla la risposta di Claude');
    if (isOwnPrompt(txt)) { $('#allreply').value = ''; return ownPromptWarn(); }
    const m = S.m, sec = splitAllReply(txt), got = [];
    // 1. corrected text first, so the rest refers to it
    let fx = null;
    if (sec.testo) { fx = applyFix(m, parseFixReply(sec.testo)); if (fx.n) got.push(fx.n + ' frasi corrette'); }
    if (sec.verbale && sec.verbale.length > 20) { m.verbale = sec.verbale; got.push('verbale'); }
    if (sec.dati || sec.verbale) delete m.fixedSinceUpdate;
    if (sec.dati) {
      const d = sec.dati, prev = m.tasks || [];
      m.tasks = [];
      const tasks = parseReply(d, m), sm = summaryFromReply(d), is = issuesFromReply(d), ct = titleFromReply(d);
      // keep ticks on to-dos that come back with the same text
      for (const t of tasks) if (prev.some((o) => o.done && o.text === t.text)) t.done = true;
      m.tasks = tasks.length || !prev.length ? withManual(prev, tasks) : prev;
      if (sm) { m.summary = sm; got.push('riassunto'); }
      if (is) { m.issues = is; got.push(is.length + (is.length === 1 ? ' punto critico' : ' punti critici')); }
      if (tasks.length) got.push(tasks.length + ' to-do');
      if (ct && !m.titleManual) { m.title = ct; m.titleFrom = 'claude'; }
    }
    if (!got.length) return toast('Non trovo la risposta di Claude. Copiala tutta e riprova.', 4500);
    await save(); closeSheet();
    const left = fixParts(m).length > 1 && !sec.dati ? 'Ora copia la parte successiva' : '';
    // doubtful words come first: open the review straight away
    if (fx && fx.nd) {
      S.tab = 'transcript'; render(); window.scrollTo(0, 0);
      const first = doubtList(m)[0];
      setTimeout(() => openDoubt(first.id, first.k, false), 300);
      toast(['Fatto: ' + got.join(', '), left, 'Ora controlla le parole incerte'].filter(Boolean).join('. '), 2200);
      return;
    }
    S.tab = sec.dati ? 'summary' : 'transcript'; render(); window.scrollTo(0, 0);
    toast(['Fatto: ' + got.join(', '), left].filter(Boolean).join('. '), 5000);
  },
  // ---- doubtful words: listen again, then confirm or correct; the correction reaches verbale, summary, to-dos ----
  doubt(el) { openDoubt(+el.dataset.id, +el.dataset.k); },
  doubtskip(el) {
    audio.pause();
    const d = +(el?.dataset?.d || 1), L = doubtList(S.m), i = L.findIndex((x) => x.id === S.doubtAt?.id && x.k === S.doubtAt?.k);
    if (!L.length) return; const j = (i + d + L.length) % L.length; openDoubt(L[j].id, L[j].k);
  },
  doubtclip(el) { jump(+el.dataset.a, +el.dataset.b); },
  doubtok() { audio.pause(); return actions.doubtsave(null, true); },
  async doubtsave(el, keep = false) {
    audio.pause();
    const m = S.m, at = S.doubtAt; if (!at) return;
    const s = m.segments.find((x) => x.id === at.id); if (!s) return;
    const mm = [...s.text.matchAll(DOUBT)][at.k]; if (!mm) return;
    const old = mm[1], nw = keep ? old : ($('#doubtfix').value || '').trim();
    if (!nw) return toast('Scrivi il testo giusto');
    s.text = s.text.slice(0, mm.index) + nw + s.text.slice(mm.index + mm[0].length);
    // the same words in what Claude wrote from the transcript (it keeps "[?]" after uncertain words)
    const re = new RegExp(old.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\s*\\[\\?\\])?', 'g');
    const where = new Set();
    const fix = (t, label) => { if (typeof t !== 'string' || !re.test(t)) return t; re.lastIndex = 0; where.add(label); return t.replace(re, nw); };
    if (m.verbale) m.verbale = fix(m.verbale, 'verbale');
    if (m.summary) m.summary = m.summary.map((x) => fix(x, 'riassunto'));
    if (m.tasks) for (const t of m.tasks) t.text = fix(t.text, 'to-do');
    if (m.issues) for (const it of m.issues) { it.issue = fix(it.issue, 'punti critici'); it.prompt = fix(it.prompt, 'punti critici'); }
    S.doubtAt = null;
    await save(); closeSheet(); render();
    // straight on to the next doubtful word, if any
    const L = doubtList(m), pos = doubtList(m).findIndex((d) => d.id > at.id || (d.id === at.id && d.k >= at.k));
    const changed = !keep && nw !== old;
    if (changed) m.fixedSinceUpdate = (m.fixedSinceUpdate || 0) + 1;
    if (L.length) setTimeout(() => openDoubt(L[pos < 0 ? 0 : pos].id, L[pos < 0 ? 0 : pos].k), 350);
    // last one checked: offer to bring verbale, summary and to-dos up to date
    else if (m.fixedSinceUpdate) { const n = m.fixedSinceUpdate; await save(); return setTimeout(() => sheet(`<h2>Tutto controllato</h2>
      <p class="small dim">Hai corretto ${n === 1 ? 'una parola' : n + ' parole'}. Vuoi aggiornare verbale, riassunto e to-do con Claude?</p>
      <button class="primary wide" data-act="updnow">Sì, copia per Claude</button>
      <button class="wide" data-act="updno">No, non serve</button>`), 350); }
    toast(where.size ? `${keep ? 'Confermato' : 'Corretto'} anche in: ${[...where].join(', ')}` : changed && (m.verbale || (m.summary || []).length) ? 'Corretto nella trascrizione. Se cambia il senso, rifai verbale o riassunto' : keep ? 'Confermato' : 'Corretto', 4000);
  },
  doubtnext() {
    const s = (S.m.segments || []).find((x) => /\{\?[\s\S]*?\?\}/.test(x.text)); if (!s) return;
    const el = document.querySelector(`.doubt[data-id="${s.id}"]`);
    if (el) { el.scrollIntoView({ block: 'center' }); actions.doubt(el); }
  },
  async fixundo() {
    if (!confirm('Tornare alla trascrizione originale, senza le correzioni di Claude?')) return;
    const m = S.m;
    if (m.dropped) { m.segments = [...m.segments, ...m.dropped].sort((a, b) => a.start - b.start); delete m.dropped; }
    for (const s of m.segments || []) { delete s.drop; if (s.raw !== undefined) { s.text = s.raw; delete s.raw; if (s.rawSpk !== undefined) { s.spk = s.rawSpk; delete s.rawSpk; } } }
    await save(); render();
  },
  async copyverbale() { await copy(S.m.verbale || ''); },
  async redoverbale() { if (!confirm('Rifare il verbale?')) return; delete S.m.verbale; await save(); render(); },
  async copysummary() { await copy((S.m.summary || []).join('\n')); },
  async kind(el) { const k = el.dataset.k; S.m.kind = S.m.kind === k ? null : k; await save(); render(); },
  async install() { const p = installPrompt; if (!p) return; installPrompt = null; p.prompt(); try { await p.userChoice; } catch {} render(); },
  // Samsung's own transcription (Galaxy AI, on the phone, Italian, with speakers) is far better than Whisper in the browser.
  samsung() {
    sheet(`<h2>Trascrizione precisa</h2>
      <p class="small dim">Il Registratore vocale di Samsung trascrive in italiano molto meglio di questa app, riconosce chi parla e lavora sul telefono, senza internet.</p>
      <ol class="sgsteps small">
        <li><b>Registra</b> la riunione con l'app <b>Registratore vocale</b> di Samsung.</li>
        <li>Apri la registrazione e tocca <b>Trascrivi</b>. Scegli <b>Italiano</b>.</li>
        <li>Tocca <b>Condividi</b>, scegli <b>audio e trascrizione</b>, poi <b>Notaio</b>.</li>
      </ol>
      <p class="small dim">Se Notaio non compare: in Notaio importa l'audio, poi nel Registratore copia la trascrizione e qui tocca <b>Incolla una trascrizione</b>.</p>
      <p class="small dim">La prima volta il telefono può chiedere di scaricare la lingua italiana: tocca Scarica. In Impostazioni › Galaxy AI puoi attivare "Elabora i dati solo sul dispositivo", così nulla esce dal telefono.</p>
      <button class="primary wide" data-act="pastetranscript">Ho la trascrizione: incollala</button>
      <button class="wide" data-act="closesheet">OK</button>`);
  },
  pastetranscript() {
    sheet(`<h2>Incolla la trascrizione</h2><p class="small dim">${ANDROID ? 'Per esempio dal Registratore Samsung: apri la registrazione, mostra la trascrizione e condividila con Notaio (o copiala e incollala qui). Chi parla viene tenuto.' : 'Per esempio da Memo Vocali: apri la registrazione, tocca •••, Mostra trascrizione, poi Copia trascrizione.'} Se nella trascrizione non ci sono orari, ogni riga riceve un orario approssimativo.</p>
      <textarea id="pasted" placeholder="Incolla qui la trascrizione"></textarea>
      <div class="row"><button data-act="pastetranscript1">Incolla</button><button class="primary grow" data-act="pastetranscript2">Usa questa trascrizione</button></div>`);
  },
  async pastetranscript1() { try { $('#pasted').value = await navigator.clipboard.readText(); } catch { toast('Tieni premuto nel riquadro e scegli Incolla'); } },
  async pastetranscript2() {
    const txt = $('#pasted').value.trim(); if (txt.length < 20) return toast('Prima incolla la trascrizione');
    const m = S.m; closeSheet(); toast('Colloco la trascrizione sulla registrazione…', 60000);
    const r = await alignPastedText(m, txt);
    if (!r.segments.length) return toast('Non riesco a leggere questa trascrizione', 4000);
    if (S.job && S.job.id === m.id) { S.job.stop = true; resetWorker('stopped'); }
    m.segments = r.segments; m.transcribedSamples = m.samples; m.transcriptSource = r.labeled ? 'recorder' : 'pasted'; m.approxTimes = r.approx; m.speakers = { ...(r.names || {}) }; m.lastError = null;
    if (r.labeled) for (const x of r.segments) if (!m.speakers[x.spk]) m.speakers[x.spk] = 'Persona ' + (x.spk + 1);
    await db.putMeeting(m);
    toast(r.labeled ? `${r.segments.length} righe aggiunte, con chi parla` : `${r.segments.length} righe aggiunte. Riconosco chi parla…`, 4000);
    setTimeout(() => processMeeting(), S.job ? 600 : 0);
  },
  stopjob() { wake.off(); if (S.job) { S.job.stop = true; resetWorker('stopped'); toast('In pausa. Tocca Trascrivi per continuare da qui.'); } },

  jump(el) { jump(+el.dataset.t); },
  segspk(el) {
    const m = S.m, s = m.segments.find((x) => x.id == el.dataset.id); if (!s) return;
    const pick = el.dataset.sent === undefined ? null : +el.dataset.sent; // null = the whole bubble
    const ids = [...new Set([...Object.keys(m.speakers || {}).map(Number), ...m.segments.map((x) => x.spk)])].sort((a, b) => a - b);
    const sents = sentencesOf(plain(s.text, false));
    const sc = {}; for (const x of (m.voiceAll || {})[s.spk] || []) sc[x.name.toLowerCase()] = x.score;
    const sdata = pick === null ? '' : `data-sent="${pick}"`;
    const pbar = (n) => { const v = sc[String(n).toLowerCase()]; return v === undefined ? '<span class="wsno">Nessuna voce salvata</span>' : `<span class="wsbar"><span><i style="width:${Math.max(3, Math.round(v * 100))}%"></i></span><b>${Math.round(v * 100)}%</b></span>`; };
    sheet(`<div class="menubody whosaid"><h2>Chi l'ha detto?</h2>
      ${sents.length > 1 ? `<p class="small dim">Tocca una frase per cambiare solo quella.</p>
        <div class="sentpick"><button class="${pick === null ? 'on' : ''}" data-act="segspk" data-id="${s.id}">Tutto il fumetto</button>
        ${sents.map((t, i) => `<button class="${pick === i ? 'on' : ''} sent" data-act="segspk" data-id="${s.id}" data-sent="${i}">${esc(t)}</button>`).join('')}</div>` : `<div class="wsquote">“${esc(plain(s.text, false))}”<small>${fmtTime(s.start)} · ora: ${esc(spkName(m, s.spk))}</small></div>`}
      ${(() => {
        const mine = spkName(m, s.spk).toLowerCase();
        const cand = new Map();
        for (const v of S.voices || []) cand.set(v.name.toLowerCase(), v.name);
        for (const a of m.attendees || []) if (!cand.has(a.name.toLowerCase())) cand.set(a.name.toLowerCase(), a.name);
        const list = [...cand].filter(([k]) => k !== mine).sort((x, y) => (sc[y[0]] ?? -1) - (sc[x[0]] ?? -1));
        return list.length ? `<div class="mgtitle" id="spkpickt">CHI È ${esc(spkName(m, s.spk)).toUpperCase()}? TOCCA PER DARE IL NOME A TUTTE LE SUE RIGHE</div>
          <div id="spkpicks">${list.map(([k, n], j) => `<button class="spkchip ${j === 0 && sc[k] !== undefined ? 'best' : ''}" data-act="spkpick" data-spk="${s.spk}" data-name="${esc(n)}"><span class="vav c${[...k].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % 6}">${esc(initials(n))}</span><span class="spkn">${esc(n)}</span>${sc[k] !== undefined ? `<span class="spkpc">${Math.round(sc[k] * 100)}%</span>` : ''}</button>`).join('')}</div>` : '';
      })()}
      <div class="mgtitle">${(S.voices || []).length ? 'OPPURE SPOSTA QUESTA RIGA A UN\'ALTRA PERSONA' : 'PERSONE IN QUESTA RIUNIONE'}</div>
      ${ids.map((i) => `<button class="wsp c${i % 6} ${i === s.spk ? 'on' : ''}" data-act="spkset" data-id="${s.id}" data-spk="${i}" ${sdata}><span class="vav">${esc(initials(spkName(m, i)))}</span><span class="mtx"><b>${esc(spkName(m, i))}</b>${pbar(spkName(m, i))}</span></button>`).join('')}
      <div class="wsacts"><button data-act="spkset" data-id="${s.id}" data-spk="new" ${sdata}>${MI.plus}Nuova persona</button><button data-act="wsmore">${MI.pen}Rinomina</button><button data-act="wsmore">${MI.wave}Ricorda</button></div>
      <details id="wsdet" style="margin-top:12px"><summary class="small dim" style="padding:8px 0">Rinomina ${esc(spkName(m, s.spk))} o ricorda questa voce</summary>
      <div class="row"><input type="text" id="spkname" list="attlist" value="${esc(spkName(m, s.spk))}"><datalist id="attlist">${(m.attendees || []).map((a) => `<option value="${esc(a.name)}">`).join('')}</datalist><button class="primary" data-act="spkrename" data-spk="${s.spk}">Salva</button></div>
      ${m.voiceScore?.[s.spk] ? `<p class="small dim">Riconosciuta dalle voci salvate (somiglianza ${Math.round(m.voiceScore[s.spk] * 100)}%).</p>` : m.voiceNear?.[s.spk] ? `<p class="small dim">Voce salvata più vicina: ${esc(m.voiceNear[s.spk].name)} (somiglianza ${Math.round(m.voiceNear[s.spk].score * 100)}%). L'app non dà da sola il nome alle altre persone: tocca un nome qui sopra per confermare.</p>` : ''}
      ${m.voiceError ? `<p class="small dim">Riconoscimento delle voci non riuscito: ${esc(m.voiceError)}</p>` : ''}
      <p class="small dim" id="voicediag">Dettaglio voci: ${!settings.voices ? 'il riconoscimento delle voci salvate è disattivato (menu a quattro punti, Voci).' : !m.voiceRun ? 'le voci salvate non sono ancora state confrontate per questa riunione. Scegli il numero di persone nel menu ⋯ per farlo.' : !(m.voiceAll || {})[s.spk] ? `nessun campione di voce utilizzabile per questa persona. Confrontata con: ${esc(m.voiceRun.voices.join(', ') || 'nessuna voce salvata')}.` : esc(m.voiceAll[s.spk].sort((x, y) => y.score - x.score).map((x) => `${x.name} ${Math.round(x.score * 100)}%${x.blocked ? ' (esclusa da un "no" nella verifica)' : ''}`).join(', ')) + (m.speakerGuess?.[s.spk] ? '. Nominata come unica persona rimasta in elenco.' : '.')}</p>
      <button class="wide" data-act="spkremember" data-spk="${s.spk}">Ricorda questa voce per le prossime riunioni</button>
      <button class="wide" data-act="spkremember" data-spk="${s.spk}" data-me="1">Sono io: ricorda la mia voce</button></details></div>`);
  },
  wsmore() { const d = $('#wsdet'); if (d) { d.open = true; d.scrollIntoView({ behavior: 'smooth', block: 'start' }); setTimeout(() => $('#spkname')?.focus(), 300); }
  },
  // The user says who a speaker is: every line of that speaker takes the name.
  async spkpick(el) {
    const m = S.m, k = +el.dataset.spk, name = el.dataset.name;
    m.speakers = m.speakers || {}; m.speakers[k] = name;
    const v = (S.voices || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
    m.speakerVoice = { ...(m.speakerVoice || {}) }; if (v) m.speakerVoice[k] = v.id; else delete m.speakerVoice[k];
    if (v && v.me) m.meSpk = k; else if (m.meSpk === k) delete m.meSpk;
    await save(); closeSheet(); render(); toast(`Nome: ${name}`);
  },
  async spkrename(el) { const v = $('#spkname').value.trim(); if (v) { S.m.speakers = S.m.speakers || {}; S.m.speakers[el.dataset.spk] = v; await save(); } closeSheet(); render(); },
  async spkremember(el) {
    if (S.m.textOnly) return toast('L\'audio di questa riunione è stato eliminato: le voci non si possono salvare');
    const m = S.m, spk = +el.dataset.spk, me = el.dataset.me === '1';
    let name = $('#spkname').value.trim();
    if (!name || /^(Speaker|Persona) \d+$/.test(name)) { if (me) name = 'Filippo'; else return toast('Prima scrivi il nome della persona'); }
    closeSheet(); toast('Salvo la voce…', 120000);
    try {
      await wake.on();
      const v = await rememberSpeaker(m, spk, name, me, (st) => { if (st.phase === 'voicemodel') toast(`Scarico il modello delle voci… ${Math.round(st.pct * 100)}%`, 120000); });
      m.speakers[spk] = v.name; await save();
      toast(`La voce di ${v.name} è salvata per le prossime riunioni`, 3500);
    } catch (e) { console.error(e); resetWorker(); toast('Non sono riuscito a salvare la voce: ' + e.message, 6000); }
    finally { try { localStorage.removeItem('crumb'); } catch {} if (!S.rec && !S.job) wake.off(); }
    render();
  },
  voiceme() {
    S.menuTab = 'voices';
    sheet(`<div class="menubody"><h2>Aggiungi la mia voce</h2><p class="small dim" style="font-weight:400;margin-top:-4px">Tocca Inizia e leggi il testo ad alta voce.</p>
      <label class="vnamerow"><span class="mtx"><small>Il tuo nome</small></span><input type="text" id="vname" value="Filippo" placeholder="Il tuo nome"></label>
      <div class="readcard"><span>READ THIS</span><p>“This morning I went through the numbers for the third quarter. Then I called the team to plan next week, and we agreed to share the deck by Friday, after one more review of the slides.”</p></div>
      <div class="vprog"><span><i id="vfill"></i></span><b><span id="vtimer">15</span> s</b></div>
      <div class="meter vlevel"><i id="vmeter"></i></div>
      <button class="vme" data-act="voicerec">${ICON.mic}Inizia</button></div>`);
  },
  async voicerec(el) {
    const name = $('#vname').value.trim() || 'Filippo';
    el.disabled = true; el.textContent = 'Listening…';
    try {
      const pcm = await captureSnippet(15, (left, lvl) => { const t = $('#vtimer'), mt = $('#vmeter'), f = $('#vfill'); if (f) f.style.width = Math.min(100, ((15 - left) / 15) * 100) + '%'; if (t) t.textContent = Math.ceil(left); if (mt) mt.style.width = Math.min(100, lvl * 160) + '%'; });
      el.textContent = 'Salvo…'; toast('Analizzo la tua voce…', 120000);
      await enrollSample(name, pcm, true, (st) => { if (st.phase === 'voicemodel') toast(`Scarico il modello delle voci… ${Math.round(st.pct * 100)}%`, 120000); });
      toast('La tua voce è salvata', 3000);
    } catch (e) { console.error(e); resetWorker(); toast('Non sono riuscito a salvare la voce: ' + e.message, 6000); }
    finally { try { localStorage.removeItem('crumb'); } catch {} }
    closeSheet(); render(); homeMenu('voices');
  },
  async voicedel(el) { if (!confirm('Eliminare questa voce salvata?')) return; await db.deleteVoice(el.dataset.id); render(); homeMenu('voices'); },
  homemenu() { homeMenu(); },
  logonod(el) { el.classList.remove('nod'); void el.offsetWidth; el.classList.add('nod'); },
  menutab(el) { homeMenu(el.dataset.tab); },
  async voicerename(el) {
    const v = (await db.listVoices()).find((x) => x.id === el.dataset.id); if (!v) return;
    sheet(`<h2>Rinomina ${esc(v.name)}</h2><p class="small dim">Il nuovo nome vale per le nuove riunioni e sostituisce ${esc(v.name)} in quelle già sul telefono.</p>
      <input type="text" id="vrname" value="${esc(v.name)}" placeholder="Nome" autocomplete="off">
      <div class="row" style="margin-top:12px"><button class="grow" data-act="homemenu">Annulla</button><button class="primary grow" data-act="voicerename2" data-id="${v.id}">Salva</button></div>`);
    const inp = $('#vrname'); inp.focus(); inp.select();
  },
  async voicerename2(el) {
    const v = (await db.listVoices()).find((x) => x.id === el.dataset.id); if (!v) return;
    const name = $('#vrname').value.trim(); const old = v.name;
    if (!name) return toast('Scrivi un nome');
    if (name !== old) {
      v.name = name; await db.putVoice(v);
      let n = 0;
      for (const m of await db.listMeetings()) {
        let ch = false;
        for (const k of Object.keys(m.speakers || {})) if (m.speakers[k] === old) { m.speakers[k] = name; ch = true; }
        for (const a of m.attendees || []) if (a.voiceId === v.id || a.name === old) { a.name = name; ch = true; }
        if (ch) { await db.putMeeting(m); n++; if (S.m?.id === m.id) S.m = m; }
      }
      toast(n ? `Rinominata ${name} in ${n} ${n === 1 ? 'riunione' : 'riunioni'}` : `Rinominata ${name}`, 3000);
    }
    render(); homeMenu('voices');
  },
  async plan() {
    await actions.new();
    S.m.title = 'Prossima riunione'; S.m.planned = true; await save(); render();
  },
  async spkset(el) {
    const m = S.m; let s = m.segments.find((x) => x.id == el.dataset.id); if (!s) return;
    let spk = el.dataset.spk;
    m.speakers = m.speakers || {};
    if (spk === 'new') { spk = Math.max(-1, ...Object.keys(m.speakers).map(Number), ...m.segments.map((x) => x.spk)) + 1; m.speakers[spk] = 'Speaker ' + (spk + 1); }
    if (el.dataset.sent !== undefined) s = splitSentence(m, s, +el.dataset.sent); // only that sentence
    s.spk = +spk; s.spkManual = true; await save(); closeSheet(); render();
    const node = $(`.seg[data-id="${s.id}"]`); if (node) node.scrollIntoView({ block: 'center' });
  },

  segslide(el) {
    const slides = getSlides(S.m);
    if (!slides.length) return toast('Prima carica un documento o fotografane uno');
    const cur = S.m.segments.find((x) => x.id == el.dataset.id);
    sheet(`<h2>Di quale pagina parla questa riga?</h2>${pagePick(slides, 'segslide2', `data-id="${el.dataset.id}"`, cur && cur.slide)}
      <p class="small dim">Vale anche per le frasi che seguono.</p>`);
  },
  async segslide2(el) { const s = S.m.segments.find((x) => x.id == el.dataset.id); s.slide = +el.dataset.n; s.slideManual = true; linkSlides(S.m); await save(); closeSheet(); render(); },

  viewslide(el) {
    const m = S.m, n = +el.dataset.n, s = getSlides(m).find((x) => x.n === n);
    const first = hasDeck(m) ? m.slideFirst?.[n] : s?.t;
    const ts = (m.tasks || []).filter((t) => t.slide === n);
    sheet(`<h2>Pagina ${n}${s && s.source !== 'photo' ? ': ' + esc(s.title) : ''}</h2>${s ? (s.img ? `<img class="full" data-blob="${s.img}" alt="">` : `<div class="card small" style="white-space:pre-line">${esc(s.text)}</div>`) : '<p class="dim">Nessuna immagine per questa pagina.</p>'}
      ${first !== undefined ? `<button class="primary wide" data-act="jumpclose" data-t="${first}">▶ Ascolta da ${fmtTime(first)}</button>` : ''}
      ${ts.map((t) => `<div class="task"><div class="grow">${esc(t.text)}</div>${t.t !== null ? `<button class="jump" data-act="jumpclose" data-t="${Math.max(0, t.t - 3)}">▶ ${fmtTime(t.t)}</button>` : ''}</div>`).join('')}
      ${s && s.source === 'photo' ? `<button class="wide" data-act="viewsnap" data-t="${s.t}">Sposta o elimina questa foto</button>` : ''}`);
  },
  jumpclose(el) { closeSheet(); jump(+el.dataset.t); },
  viewsnap(el) {
    const m = S.m, k = m.marks.find((x) => x.img && x.t == el.dataset.t); if (!k) return;
    sheet(`<h2>Foto a ${fmtTime(k.t)}</h2><img class="full" data-blob="${k.img}" alt="">
      ${S.rec || m.textOnly ? '' : `<button class="primary wide" data-act="jumpclose" data-t="${k.t}">▶ Ascolta da qui</button>
        <p class="small dim">Momento sbagliato? Vai al punto giusto della registrazione, metti in pausa, poi:</p>
        <button class="wide" data-act="snapmove" data-t="${k.t}">Sposta questa foto a ${fmtTime(audio.currentTime || 0)}</button>
        ${m.marks.filter((x) => x.img).length > 1 ? `<button class="wide" data-act="snapmove" data-t="${k.t}" data-all="1">Spostala lì e sposta tutte le foto dello stesso intervallo</button>` : ''}`}
      ${hasDeck(m) ? `<p class="small dim">Quale pagina è?</p>${pagePick(m.slides, 'snapslide', `data-t="${k.t}"`, k.slide)}` : ''}
      <button class="wide danger" data-act="snapdel" data-t="${k.t}">Elimina la foto</button>`);
  },
  async snapmove(el) {
    const m = S.m, k = m.marks.find((x) => x.img && x.t == el.dataset.t); if (!k) return;
    const d = (audio.currentTime || 0) - k.t;
    for (const x of m.marks) if (x === k || (el.dataset.all && x.img)) x.t = Math.max(0, Math.min(m.duration, x.t + d));
    m.marks.sort((a, b) => a.t - b.t); linkSlides(m); await save(); closeSheet(); render(); toast('Foto spostata');
  },
  addphotos() { $('#file-photos').click(); },
  prephotos() { $('#file-photos').click(); },
  async attvoice(el) {
    const m = S.m, v = (S.voices || []).find((x) => x.id === el.dataset.id); if (!v) return;
    m.attendees = m.attendees || [];
    const i = m.attendees.findIndex((a) => a.voiceId === v.id);
    if (i >= 0) m.attendees.splice(i, 1); else m.attendees.push({ name: v.name, voiceId: v.id });
    await save(); render();
  },
  async attadd() {
    const m = S.m, name = $('#attname').value.trim(); if (!name) return;
    m.attendees = m.attendees || [];
    const v = (S.voices || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!m.attendees.some((a) => a.name.toLowerCase() === name.toLowerCase())) m.attendees.push(v ? { name: v.name, voiceId: v.id } : { name });
    await save(); render();
  },
  async focus(el) { const f = el.dataset.f, m = S.m; m.focus = (m.focus || []).includes(f) ? m.focus.filter((x) => x !== f) : [...(m.focus || []), f]; await save(); render(); },
  async attdel(el) { S.m.attendees = (S.m.attendees || []).filter((a) => a.name !== el.dataset.name); await save(); render(); },
  async snapslide(el) { const k = S.m.marks.find((x) => x.img && x.t == el.dataset.t); k.slide = +el.dataset.n; linkSlides(S.m); await save(); closeSheet(); render(); },
  async snapdel(el) { S.m.marks = S.m.marks.filter((x) => !(x.img && x.t == el.dataset.t)); linkSlides(S.m); await save(); closeSheet(); render(); },

  async copyprompt() { linkSlides(S.m); await copy(buildPrompt(S.m)); },
  async pastereply() { try { $('#reply').value = await navigator.clipboard.readText(); } catch { toast('Tieni premuto nel riquadro e scegli Incolla'); } },
  async parsereply() {
    const txt = $('#reply').value.trim(); if (!txt) return toast('Prima incolla la risposta di Claude');
    const prev0 = S.m.tasks || [], prev = prev0.filter((x) => !x.manual); S.m.tasks = [];
    const tasks = parseReply(txt, S.m);
    const sm = summaryFromReply(txt);
    if (!tasks.length && !sm) { S.m.tasks = prev0; return toast('Non trovo la risposta di Claude. Copiala tutta e riprova.', 4500); }
    if (prev.length && !confirm(`Sostituire i ${prev.length} to-do di prima? Quelli scritti a mano restano.`)) { S.m.tasks = prev0; return; }
    const ct = titleFromReply(txt); if (ct && !S.m.titleManual) { S.m.title = ct; S.m.titleFrom = 'claude'; }
    if (sm) S.m.summary = sm;
    const is = issuesFromReply(txt); if (is) S.m.issues = is;
    S.m.tasks = withManual(prev0, tasks); await save(); toast(sm ? 'Riassunto e ' + tasks.length + ' to-do creati' : tasks.length + ' to-do creati'); if (sm) S.tab = 'summary'; render(); window.scrollTo(0, 0);
  },
  async toggle(el) { const t = S.m.tasks.find((x) => x.id == el.dataset.id); t.done = el.checked; await save(); el.closest('.task').classList.toggle('done', t.done); },
  // Pick several tasks and copy one prompt that asks Claude to handle them together.
  // from a meeting: its open tasks. From Open tasks: the open tasks of every meeting, grouped by meeting.
  async multiprompt() {
    const all = S.view === 'alltasks';
    const ms = all ? (await db.listMeetings()).filter((m) => (m.tasks || []).some((t) => !t.done)) : [S.m];
    const rows = (m) => [...(m.tasks || [])].filter((t) => !t.done).sort((a, b) => (a.t ?? 1e9) - (b.t ?? 1e9));
    if (!ms.some((m) => rows(m).length)) return toast('Nessun to-do aperto da inviare');
    S.mpMeetings = ms;
    sheet(`<h2>Quali to-do deve fare Claude?</h2>
      <p class="small dim">Scegli i to-do, poi copia il messaggio per Claude.</p>
      <div class="row" style="gap:8px;margin:8px 0"><button data-act="mpall" data-v="1">Seleziona tutti</button><button data-act="mpall" data-v="">Nessuno</button></div>
      <div id="mplist">${ms.map((m) => `${all ? `<p class="small" style="margin:14px 0 2px"><b>${esc(m.title)}</b></p>` : ''}${rows(m).map((t) => `<label class="task" style="display:flex;gap:10px;align-items:flex-start;padding:8px 0"><input type="checkbox" class="mpick" value="${t.id}" data-mid="${m.id}"><span class="grow">${esc(t.text)}<span class="small dim">${t.slide ? ` · Doc. ${t.slide}` : ''}${t.owner ? ` · Per ${esc(t.owner)}` : ''}</span></span></label>`).join('')}`).join('')}</div>
      <button class="primary wide" data-act="multiprompt2" id="mpgo">Copia il messaggio</button>
      <button class="ghost wide" data-act="closesheet">Annulla</button>`);
  },
  mpall(el) { document.querySelectorAll('#mplist .mpick').forEach((c) => (c.checked = !!el.dataset.v)); },
  async multiprompt2() {
    const picks = [...document.querySelectorAll('#mplist .mpick:checked')].map((c) => c.dataset.mid + '|' + c.value);
    if (!picks.length) return toast('Spunta almeno un to-do');
    const groups = (S.mpMeetings || []).map((m) => ({ m, tasks: (m.tasks || []).filter((t) => picks.includes(m.id + '|' + t.id)).sort((a, b) => (a.t ?? 1e9) - (b.t ?? 1e9)) })).filter((g) => g.tasks.length);
    const n = groups.reduce((k, g) => k + g.tasks.length, 0);
    await copy(buildTasksPrompt(groups));
    await promptSheet(groups, `Messaggio per ${n} to-do copiato`);
  },
  async taskprompt(el) {
    const t = S.m.tasks.find((x) => x.id == el.dataset.id); if (!t) return;
    await copy(buildTaskPrompt(S.m, t));
    await promptSheet([{ m: S.m, tasks: [t] }], 'Messaggio copiato');
  },
  async sharedocs() {
    const fs = S.docFiles || []; if (!fs.length) return;
    try {
      if (navigator.canShare && navigator.canShare({ files: fs })) { await navigator.share({ files: fs }); return; }
    } catch (e) { if (e.name === 'AbortError') return; console.warn(e); }
    actions.savedocs();
  },
  savedocs() {
    for (const f of S.docFiles || []) { const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }
    toast('Salvati nei Download del telefono', 4000);
  },
  closesheet() { closeSheet(); },
  async copytasks() { await copy(tasksAsText(S.m)); },
};

// Sentences of a transcript line, for per-sentence speaker fixes.
function sentencesOf(text) {
  return (text.match(/[^.!?…]+(?:[.!?…]+["')\]]*|$)/g) || [text]).map((t) => t.trim()).filter(Boolean);
}
// Cut one sentence out of a line into its own line. Times are shared out by length. Returns the new line.
function splitSentence(m, seg, idx) {
  const sents = sentencesOf(seg.text);
  if (sents.length < 2 || !sents[idx]) return seg;
  const parts = [sents.slice(0, idx).join(' '), sents[idx], sents.slice(idx + 1).join(' ')];
  const total = parts.reduce((n, t) => n + t.length, 0) || 1, dur = seg.end - seg.start;
  let nextId = m.segments.reduce((a, x) => Math.max(a, x.id), 0), t = seg.start, target = null;
  const out = [];
  parts.forEach((txt, i) => {
    if (!txt) return;
    const end = i === 2 ? seg.end : t + (dur * txt.length) / total;
    const ns = { ...seg, id: out.length ? ++nextId : seg.id, start: t, end, text: txt };
    if (out.length) delete ns.slideManual; // only the first piece keeps a manual slide anchor
    out.push(ns); if (i === 1) target = ns; t = end;
  });
  m.segments.splice(m.segments.indexOf(seg), 1, ...out);
  if (m.spkVecs) m.spkVecs = {}; // voice prints are recomputed from the corrected lines
  return target;
}

function stepSlide(d) {
  const m = S.m, n = Math.max(1, Math.min(m.slides.length, (S.curSlide || 0) + d));
  if (n === S.curSlide) return;
  S.curSlide = n;
  m.marks.push({ t: S.rec.seconds, slide: n }); save();
  const el = $('#cur'); if (el) { el.innerHTML = curPageHtml(); hydrate(el); }
}

// The documents of the chosen to-dos as files, to hand to Claude: the uploaded PDF when we have it, otherwise the page photos.
const MAX_PICS = 10;
async function docFiles(groups) {
  const out = [];
  for (const g of groups) {
    const m = g.m, slides = getSlides(m), base = (m.title || 'riunione').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 30) || 'riunione';
    const keys = [];
    if (m.deckFile) {
      const b = await db.getBlob(m.deckFile.key);
      if (b) out.push(new File([b], m.deckFile.name, { type: m.deckFile.type || b.type || 'application/pdf' }));
      else for (const s of slides) if (s.img) keys.push([s.n, s.img]);
      for (const k of m.marks || []) if (k.img) keys.push([null, k.img]);
    } else for (const s of slides) if (s.img) keys.push([s.n, s.img]);
    // too many pages: the ones the to-dos are about (and their neighbours) come first
    let pick = keys;
    if (keys.length > MAX_PICS) {
      const want = new Set(); g.tasks.forEach((t) => { if (t.slide) [t.slide - 1, t.slide, t.slide + 1].forEach((n) => want.add(n)); });
      pick = [...keys.filter((k) => want.has(k[0])), ...keys.filter((k) => !want.has(k[0]))].slice(0, MAX_PICS).sort((p, q) => (p[0] ?? 1e9) - (q[0] ?? 1e9));
    }
    let i = 0;
    for (const [n, key] of pick) { const b = await db.getBlob(key); if (b) out.push(new File([b], `${base}-${n ? 'pag-' + n : 'foto-' + ++i}.jpg`, { type: 'image/jpeg' })); }
  }
  return out;
}
async function promptSheet(groups, title) {
  let fs = []; try { fs = await docFiles(groups); } catch (e) { console.warn(e); }
  S.docFiles = fs;
  const open = `<a href="https://claude.ai/new" target="_blank" rel="noopener"><button class="primary wide">Apri Claude</button></a>`;
  if (!fs.length) return sheet(`<h2>${title}</h2><p class="small dim">Apri Claude, incolla e invia.</p>${open}<button class="wide" data-act="closesheet">Fatto</button>`);
  const what = fs.length === 1 ? (/\.jpg$/.test(fs[0].name) ? '1 foto' : esc(fs[0].name)) : `${fs.length} file`;
  let can = false; try { can = !!(navigator.canShare && navigator.canShare({ files: fs })); } catch {}
  sheet(`<h2>${title}</h2>
    <div class="steps3">
      <div class="step"><span class="num">1</span><div class="grow"><b>Manda i documenti a Claude</b><small class="dim">${what}. ${can ? 'Nel menu scegli Claude.' : 'Li salvo sul telefono: in Claude tocca + e sceglili.'}</small>
        <button class="primary wide" data-act="${can ? 'sharedocs' : 'savedocs'}">${can ? 'Invia i documenti' : 'Salva sul telefono'}</button>${can ? '' : open}</div></div>
      <div class="step"><span class="num">2</span><div class="grow"><b>Incolla il messaggio e invia</b><small class="dim">È già copiato. Nella chat di Claude tieni premuto e tocca Incolla.</small></div></div>
    </div>
    ${can ? '<button class="link" data-act="savedocs">Claude non è nel menu? Salva i documenti sul telefono</button>' : ''}
    <button class="wide" data-act="closesheet">Fatto</button>`);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copiato'); }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove(); toast(ok ? 'Copiato' : 'Copia non riuscita');
  }
}

document.addEventListener('click', (e) => {
  if (S.rec?.interrupted) S.rec.ctx.resume().catch(() => {});
  const el = e.target.closest('[data-act]'); if (!el) return;
  if (Date.now() - swipe.justSwiped < 400) return; // the tap that ends a swipe is not a tap
  const fn = actions[el.dataset.act]; if (!fn) return;
  // start the keep-awake helper inside the tap for anything that leads to recording or transcribing
  if (['rec', 'process', 'audiofile', 'sample', 'retranscribe', 'stop', 'spkcount', 'spkremember', 'voicerec', 'voicecheck'].includes(el.dataset.act)) wake.arm();
  if (el.tagName !== 'INPUT') e.preventDefault();
  Promise.resolve(fn(el)).catch((err) => { console.error(err); toast('Errore: ' + err.message, 4000); });
});
// Swipe a meeting row to the left to delete it (home and All meetings).
const swipe = { el: null, x: 0, y: 0, dx: 0, on: false, justSwiped: 0 };
document.addEventListener('touchstart', (e) => {
  const el = e.target.closest('.meeting'); if (!el || e.touches.length !== 1) return;
  Object.assign(swipe, { el, x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, on: false });
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (!swipe.el) return;
  const dx = e.touches[0].clientX - swipe.x, dy = e.touches[0].clientY - swipe.y;
  if (!swipe.on) { if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) { swipe.el = null; return; } if (dx < -14 && -dx > Math.abs(dy) * 1.5) swipe.on = true; else return; }
  swipe.dx = Math.max(0, -dx); // distance swiped to the left
  swipe.el.style.transition = 'none';
  swipe.el.style.transform = `translateX(${-swipe.dx}px)`;
  swipe.el.classList.toggle('swipe-del', swipe.dx > 110);
}, { passive: true });
const swipeEnd = async () => {
  const el = swipe.el; swipe.el = null; if (!el || !swipe.on) return;
  swipe.justSwiped = Date.now();
  const reset = () => { el.style.transition = 'transform .2s'; el.style.transform = ''; el.classList.remove('swipe-del'); };
  if (swipe.dx <= 110) return reset();
  const m = await db.getMeeting(el.dataset.id);
  if (!m || (S.job && S.job.id === m.id) || !confirm(`Eliminare "${m.title}", la registrazione e i to-do? Non si può annullare.`)) return reset();
  fx.poof(el);
  el.style.transition = 'transform .2s, opacity .2s'; el.style.transform = 'translateX(-110%)'; el.style.opacity = '0';
  await db.deleteMeeting(m.id);
  setTimeout(render, 450);
};
document.addEventListener('touchend', swipeEnd);
addEventListener('fx-refresh', () => { if (S.view === 'home') render(); });
fx.level(() => S.rec?.level || 0);
document.addEventListener('touchcancel', () => { if (swipe.el) { swipe.el.style.transform = ''; swipe.el.classList.remove('swipe-del'); swipe.el = null; } });

document.addEventListener('input', (e) => { if (e.target.id === 'mfilter') { S.mfilter = e.target.value; const l = $('#mlist'); if (l) l.innerHTML = allMeetingsRows(); } });
// fixing a doubtful word: stop the playback while typing
document.addEventListener('focusin', (e) => { if (e.target.id === 'doubtfix' && !audio.paused) audio.pause(); });
document.addEventListener('keydown', (e) => { if (e.target.id === 'doubtfix' && !audio.paused) audio.pause(); });
document.addEventListener('change', (e) => {
  if (e.target.dataset?.syncaudio) return actions.syncaudio(e.target);
  const k = e.target.dataset?.set; if (!k) return;
  settings[k] = e.target.type === 'checkbox' ? e.target.checked : k === 'neural' || k === 'gpu' || k === 'coi' || k === 'voices' ? e.target.value === '1' : e.target.value; saveSettings();
  // the large model needs the graphics chip: switch it on, and warn on iPhone where memory is tight
  if (k === 'model' && /turbo/.test(e.target.value)) { if (!settings.gpu) { settings.gpu = true; saveSettings(); } toast(IOS ? 'Su iPhone potrebbe chiudersi: se succede torno a Preciso da solo' : 'Scarica circa 1 GB la prima volta: meglio col Wi-Fi', 4000); }
  if (e.target.classList.contains('mpick')) homeMenu('settings');
  if (k === 'coi') registerSW(true);
});

$('#file-deck').onchange = async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importDeckFile(f); };
// What kind of deck file is this? Pasted files can arrive without a proper name, so also look at the first bytes.
async function deckKind(f) {
  if (/\.pptx$/i.test(f.name || '') || /presentationml/.test(f.type)) return 'pptx';
  if (/\.pdf$/i.test(f.name || '') || f.type === 'application/pdf') return 'pdf';
  try { const b = new Uint8Array(await f.slice(0, 4).arrayBuffer()); if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'pdf'; if (b[0] === 0x50 && b[1] === 0x4b && !/\.(docx|xlsx|zip|key|pages|numbers)$/i.test(f.name || '')) return 'pptx'; } catch {}
  return null;
}
// A deck (or slide pictures) that was copied elsewhere, for example from a message. Returns true if something was used.
async function usePasted(files) {
  const m = S.m, list = [...files];
  for (const f of list) if (await deckKind(f)) { closeSheet(); await importDeckFile(f.name ? f : new File([f], 'Pasted deck', { type: f.type })); return true; }
  const imgs = list.filter((f) => /^image\//.test(f.type));
  if (imgs.length) {
    closeSheet();
    const named = imgs.map((f, i) => (f.name ? f : new File([f], `pasted-${i + 1}.png`, { type: f.type })));
    if (!m.samples) await prePhotos(m, named); else { toast('È un\'immagine, non un documento. Usa Aggiungi foto o screenshot di documenti.', 4500); }
    return true;
  }
  return false;
}
function pasteZone(note) {
  sheet(`<h2>Incolla il documento</h2>
    <p class="small dim">${note || ''}Tieni premuto nel riquadro qui sotto, poi tocca <b>Incolla</b>.</p>
    <div id="pastezone" contenteditable="true" style="min-height:110px;border:2px dashed currentColor;border-radius:16px;padding:14px;opacity:.75;-webkit-user-select:text;user-select:text"></div>
    <p class="small dim">Se non succede nulla, l'app di provenienza non ha copiato il file vero e proprio. In quel caso salva il file sul telefono e usa Scegli un file.</p>
    <button class="wide" data-act="deckfile">Scegli invece un file</button>
    <button class="ghost wide" data-act="closesheet">Annulla</button>`);
  const z = $('#pastezone');
  z.addEventListener('paste', async (e) => {
    e.preventDefault();
    const dt = e.clipboardData, files = [...(dt?.files || [])];
    for (const it of dt?.items || []) if (it.kind === 'file' && !files.length) { const f = it.getAsFile(); if (f) files.push(f); }
    if (!(await usePasted(files))) { z.textContent = ''; toast(files.length ? 'Questo file non è un PDF o un PowerPoint' : 'Negli appunti non c\'è un file, solo testo o un link', 4500); }
  });
  z.addEventListener('beforeinput', (e) => { if (e.inputType !== 'insertFromPaste') e.preventDefault(); });
}
async function restoreAsk(f) {
  try {
    const man = await inspectBackup(f); S.restoreFile = f;
    sheet(`<h2>Ripristinare questo backup?</h2>
      <p class="small">Creato il ${new Date(man.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}: ${man.meetings} ${man.meetings === 1 ? 'riunione' : 'riunioni'}, ${man.voices} ${man.voices === 1 ? 'voce salvata' : 'voci salvate'}, ${man.audio ? 'con audio' : 'senza audio (le riunioni tornano con la sola trascrizione)'}.</p>
      <p class="small dim">Non viene eliminato nulla da questo telefono. Le riunioni del backup si aggiungono a quelle che hai.</p>
      <button class="primary wide" data-act="restore2">Ripristina, tenendo la mia versione delle riunioni che ho già</button>
      <button class="wide" data-act="restore2" data-replace="1">Ripristina, e sostituiscile con la versione del backup</button>
      <button class="ghost wide" data-act="closesheet">Annulla</button>`);
  } catch (e) { toast('Non riesco a leggere questo file: ' + e.message, 6000); }
}
async function importDeckFile(f) {
  const m = S.m, kind = await deckKind(f);
  try {
    if (kind === 'pptx') { toast('Leggo il PowerPoint…', 60000); await importPptx(m, f); }
    else if (kind === 'pdf') { await importPdf(m, f, (p) => toast(`Carico le pagine… ${Math.round(p * 100)}%`, 60000)); }
    else return toast('Scegli un file PDF o PPTX');
    if ((m.segments || []).length) linkSlides(m);
    await db.putMeeting(m);
    toast(`${m.slides.length} pagine caricate`);
  } catch (err) { console.error(err); toast('Non riesco a leggere questo file: ' + err.message, 5000); }
  if (S.m === m) render();
}
// A second (third…) audio file for the same meeting, added after what is already there.
async function appendFile(m, f) {
  if (S.job) return toast('Aspetta che finisca l\'elaborazione');
  const before = m.samples, hadAll = (m.transcribedSamples || 0) >= before && (m.segments || []).length > 0;
  try {
    await wake.on(); unloadAudio();
    if (!(m.parts || []).length) m.parts = [{ at: 0, wall: m.origAudio || m.fileCreated ? 0 : m.recStartedAt || 0 }];
    await dropOriginal(m); rememberSpeakers(m);
    m._append = true;
    let tsrp; try { tsrp = await importAudioFile(m, f, (s) => toast(s, 120000)); } finally { delete m._append; }
    m.parts.push({ at: before / SR, wall: 0 });
    const off = before / SR;
    const segs = tsrp ? segmentsFromWords(wordsFromTsrp(tsrp)).filter((x) => x.start < m.duration - off + 1) : [];
    if (hadAll && segs.length && segs.reduce((n, x) => n + x.text.length, 0) > 20) {
      let id = m.segments.reduce((n, x) => Math.max(n, +x.id || 0), 0);
      for (const x of segs) m.segments.push({ ...x, id: ++id, start: x.start + off, end: x.end + off });
      m.transcribedSamples = m.samples;
      toast(`Aggiunti ${fmtTime(m.duration - off)} con la trascrizione di Memo Vocali. Riconosco chi parla…`, 5000);
    } else toast(`Aggiunti ${fmtTime(m.duration - off)} di audio`, 3000);
    m.status = 'recorded'; await db.putMeeting(m);
    render(); ensureAudio(true);
    processMeeting();
  } catch (err) { console.error(err); delete m._append; await db.putMeeting(m); wake.off(); render(); toast('Non sono riuscito ad aggiungere questo file audio: ' + (err?.message || err), 5000); }
}
$('#file-audio').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) importInto(S.m, f); };
async function importInto(m, f) {
  const append = !!S.appendFile && m.samples > 0 && !m.textOnly; S.appendFile = false;
  if (append) return appendFile(m, f);
  try {
    await wake.on();
    const tsrp = await importAudioFile(m, f, (s) => toast(s, 120000));
    // Date the meeting by when it was recorded (stamped inside the file, else the file's date), not by when it was imported.
    { const now = Date.now(), ok = (t) => t > 14e11 && t < now - 120e3;
      const t = ok(m.fileCreated) ? m.fileCreated : ok(m.fileModified - m.duration * 1000) ? m.fileModified - m.duration * 1000 : 0;
      if (t) {
        const d = new Date(t);
        if (!m.titleManual && /^(Meeting|Riunione) \d/.test(m.title)) m.title = 'Riunione ' + d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ', ' + d.toLocaleTimeString([], { timeStyle: 'short' });
        m.createdAt = t; await db.putMeeting(m);
      } }
    if (f.size < 400e6) { try { await db.putBlob(`${m.id}/orig`, f); m.origAudio = `${m.id}/orig`; m.origBytes = f.size; await db.putMeeting(m); } catch (e) { console.warn('could not keep original file', e); } }
    render(); ensureAudio(true);
    // A Voice Memos recording carries its own transcript with word timings: use it and skip Whisper.
    const segs = tsrp ? segmentsFromWords(wordsFromTsrp(tsrp)).filter((x) => x.start < m.duration + 1) : [];
    if (segs.length >= 1 && segs.reduce((n, x) => n + x.text.length, 0) > 20) {
      m.segments = segs; m.transcribedSamples = m.samples; m.transcriptSource = 'voicememos'; await db.putMeeting(m);
      toast(`Trovata la trascrizione di Memo Vocali (${segs.length} righe). Riconosco chi parla…`, 5000);
      processMeeting();
    } else {
      wake.off(); toast('Audio importato', 1500);
      sheet(`<h2>Audio importato</h2><p class="small dim">Come vuoi ottenere la trascrizione?</p>
        ${ANDROID ? `<button class="primary wide" data-act="samsung">Trascrizione precisa con il Registratore Samsung</button>
        <button class="wide" data-act="pastetranscript">Incolla una trascrizione che ho già</button>
        <button class="wide" data-act="process">Trascrivi su questo telefono (meno preciso)</button>` : `<button class="primary wide" data-act="process">Trascrivi su questo telefono</button>
        <button class="wide" data-act="pastetranscript">Incolla una trascrizione che ho già</button>
        <p class="small dim">Suggerimento: le registrazioni di Memo Vocali con trascrizione vengono riconosciute da sole.</p>`}`);
    }
  }
  catch (err) { console.error(err); toast('Non riesco a leggere questo file audio: ' + (err?.message || err), 5000); }
}

// Shared from another app (Android share sheet, see manifest share_target and sw.js): a recording, a transcript, or both.
async function receiveShare() {
  const u = new URL(location.href); if (!u.searchParams.has('shared')) return false;
  history.replaceState(null, '', u.pathname);
  let file = null, text = '';
  try {
    const c = await caches.open('nt-share');
    const meta = await c.match('meta'); const info = meta ? await meta.json() : {};
    const fr = await c.match('file'); if (fr) file = new File([await fr.blob()], info.name || 'shared-audio', { type: info.type || '' });
    text = [info.title, info.text].filter(Boolean).join('\n').trim();
    await caches.delete('nt-share');
  } catch (e) { console.warn('share', e); }
  if (!file && text.length < 20) { toast('Niente da importare da questa condivisione', 4000); return false; }
  await actions.new();
  const m = S.m;
  if (file) await importInto(m, file);
  if (text.length >= 20) {
    if (file && m.segments?.length) return true; // the file already carried its own transcript
    closeSheet(); actions.pastetranscript(); $('#pasted').value = text;
    if (file && m.samples && parseLabeled(text)) await actions.pastetranscript2(); // recorder transcript with speakers: use it at once
  }
  return true;
}

window.addEventListener('beforeunload', (e) => { if (S.rec || S.job) { e.preventDefault(); e.returnValue = ''; } });
window.addEventListener('pagehide', () => { if (S.rec) S.rec.flush(); });
// Service worker: offline support, and in multi-core mode the isolation headers that allow threads.
async function registerSW(reloadAfter) {
  if (!('serviceWorker' in navigator) || !(location.protocol === 'https:' || location.hostname === 'localhost')) return;
  try {
    const want = settings.coi ? '1' : '0';
    const reg = await navigator.serviceWorker.register('sw.js?coi=' + want);
    await navigator.serviceWorker.ready;
    const mismatch = (want === '1') !== !!self.crossOriginIsolated;
    // one automatic reload so the new mode takes effect (never while recording or transcribing)
    if (mismatch && !S.rec && !S.job && (reloadAfter || sessionStorage.getItem('coiTried') !== want)) {
      sessionStorage.setItem('coiTried', want);
      const go = () => { if (S.view === 'home' && !S.rec && !S.job) location.reload(); };
      const sw = reg.installing || reg.waiting;
      if (sw) sw.addEventListener('statechange', () => { if (sw.state === 'activated') go(); }); else if (reg.active) go();
    }
  } catch (e) { console.warn('service worker', e); }
}
registerSW(false);
window.__S = S; // for debugging
const syncBoot = initSync({
  busy: (id) => (S.rec && S.m?.id === id) || S.job?.id === id,
  onStatus: () => { syncPill(); const e = $('#syncprog'); if (e && !syncState().running) syncSheet(); else if (!$('#sheet').hidden && $('[data-act="syncstart"]') && syncState().signedInOnce) syncSheet(); },
  onChange: async (ids) => {
    if (S.m && ids.includes(S.m.id)) { const m = await db.getMeeting(S.m.id); if (m) S.m = m; else { S.m = null; S.view = 'home'; } }
    const typing = document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    if (!typing && $('#sheet').hidden) render();
  },
});
if (!syncBoot.redirecting) { render(); receiveShare(); }
