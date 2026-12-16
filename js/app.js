import { db, buildWav, readPcm, SR } from './db.js';
import { Recorder, wake, captureSnippet } from './recorder.js';
import { importAudioFile } from './audio-import.js';
import { photoTime, placePhotos } from './photo-import.js';
import { autoTitle, titleFromReply } from './title.js';
import { makeBackup, inspectBackup, restoreBackup } from './backup.js';
import { initSync, syncNow, syncState, setSync, signIn, fetchAudio, NeedSignInError } from './sync.js';
import { listModels, deleteModels, meetingSizes, deleteOrphans } from './storage.js';
import { wordsFromTsrp, segmentsFromWords, alignPastedText } from './transcript-import.js';
import { transcribeMeeting, resetWorker, asrModel } from './transcribe.js';
import { detectSpeakers } from './speakers.js';
import { reviewClips, clipPcm, applyReview, identifySpeakers, rememberSpeaker, enrollSample, MATCH } from './voices.js';
import { getSlides, hasDeck, importPdf, importPptx, linkSlides } from './slides.js';
import { buildPrompt, buildTaskPrompt, buildTasksPrompt, parseReply, fmtTime, groupTasks, tasksAsText } from './tasks.js';
import { fx } from './fx.js';
import { sceneHtml } from './scene.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const app = $('#app');

const MODELS = [
  ['onnx-community/whisper-tiny', 'Fast (tiny, ~65 MB)'],
  ['onnx-community/whisper-base', 'Balanced (base, ~130 MB)'],
  ['onnx-community/whisper-small', 'Accurate (small, ~250 MB, slow)'],
];
const LANGS = [['auto', 'Auto-detect'], ['english', 'English'], ['italian', 'Italiano'], ['french', 'Français'], ['german', 'Deutsch'], ['spanish', 'Español']];
const langName = (k) => (LANGS.find((x) => x[0] === k) || LANGS[0])[1];
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const ANDROID = /Android/i.test(navigator.userAgent);
// Android Chrome offers its own install prompt: keep it for the Install button on Home.
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; if (S.view === 'home') render(); });
window.addEventListener('appinstalled', () => { installPrompt = null; if (S.view === 'home') render(); });
// iPhones start on the lightest, safest setup; it can be raised in Settings once it works.
const settings = Object.assign(IOS ? { model: MODELS[0][0], language: 'auto', neural: false, gpu: false, coi: true, voices: true } : { model: MODELS[1][0], language: 'auto', neural: false, gpu: true, coi: true, voices: true }, JSON.parse(localStorage.getItem('settings') || '{}'));
const saveSettings = () => localStorage.setItem('settings', JSON.stringify(settings));
// If the browser killed the page during transcription last time, step down to a safer setup and say so.
let crashNote = '';
try {
  const c = JSON.parse(localStorage.getItem('crumb') || 'null');
  if (c) {
    localStorage.removeItem('crumb');
    let fix = '';
    if (c.voice) { settings.voices = false; fix = 'I turned off saved-voice recognition, which needs more memory than this phone gave it. The transcript itself is not affected.'; }
    else if (c.gpu) { settings.gpu = false; fix = 'I switched Processor to Compatibility.'; }
    else if (c.threads > 1) { settings.coi = false; fix = 'I switched Speed to Single-core.'; }
    else if (settings.model !== MODELS[0][0]) { settings.model = MODELS[0][0]; fix = 'I switched to the Fast model, which needs less memory.'; }
    else fix = 'It is already on the lightest setup, so please report this.';
    saveSettings();
    crashNote = `Last time the app was stopped by the phone while ${c.stage} (${c.model.split('/')[1] || c.model}). ${fix}${c.voice ? '' : ' Open the meeting and tap Transcribe to continue.'}`;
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
const spkName = (m, i) => (m.speakers && m.speakers[i]) || 'Speaker ' + (i + 1);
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
  sheet(`<h2>Is this ${nm}?</h2>
    <p class="small dim">Clip ${c.i + 1} of ${c.items.length} · ${esc(clip.title)} at ${fmtTime(clip.t)}${clip.near ? ' · the app was not sure about this one' : ''}</p>
    <button class="wide" data-act="vcplay">▶ Play the clip</button>
    <div class="card small" style="font-weight:400">“${esc(clip.text)}”</div>
    <button class="primary wide" data-act="vcans" data-a="1">Yes, that's ${nm}</button>
    <button class="wide" data-act="vcans" data-a="0">No, that's not ${nm}</button>
    <button class="ghost wide" data-act="vcans" data-a="">Not sure, skip</button>
    <button class="ghost wide" data-act="vcdone">Finish now</button>`);
  vcAudio.play().catch(() => {}); // starts by itself once a first tap has unlocked audio
}
async function vcFinish() {
  const c = S.vc; if (!c) return; S.vc = null;
  vcAudio.pause(); if (c.url) URL.revokeObjectURL(c.url);
  const n = c.ans.filter((a) => a.yes !== null).length;
  if (!n) { closeSheet(); return; }
  sheet(`<h2>Saving your answers</h2><p class="small dim" id="vcprog">Learning from ${n} clip${n > 1 ? 's' : ''}. The first time, this downloads the voice model.</p>`);
  try {
    wake.on();
    const r = await applyReview(c.v.id, c.ans, (st) => { const el = $('#vcprog'); if (el) el.textContent = st.phase === 'voicemodel' ? `Downloading the voice model: ${Math.round(st.pct * 100)}%` : `Listening to the clips: ${Math.round(st.pct * 100)}%`; });
    resetWorker();
    S.menuTab = 'voices'; closeSheet(); render();
    sheet(`<h2>${esc(c.v.name)}'s voice updated</h2><p class="small">${r.yes} clip${r.yes === 1 ? '' : 's'} added to ${esc(c.v.name)}'s voice. ${r.no} marked as not ${esc(c.v.name)}.</p>
      <p class="small dim">Nothing was removed from your meetings. A "no" only teaches the app what ${esc(c.v.name)} does not sound like. To apply the sharper voice to an old meeting, open it and choose a speaker count in the menu.</p>
      <button class="primary wide" data-act="closesheet">OK</button>`);
  } catch (e) { console.error(e); resetWorker(); closeSheet(); toast('Could not save the answers: ' + e.message, 5000); }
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
  if (!silent) toast('Preparing audio…');
  const orig = m.origAudio ? await db.getBlob(m.origAudio) : null;
  P.url = URL.createObjectURL(orig || (await buildWav(m))); P.id = m.id;
  audio.src = P.url;
  await new Promise((res) => { audio.onloadedmetadata = res; audio.onerror = res; setTimeout(res, 4000); });
  $('#seek').max = m.duration;
  $('#seek').value = 0;
}
async function jump(t) {
  if (!S.m || !S.m.samples || S.rec) return;
  if (S.m._audioMissing) return toast('The audio is on your other device. Open the meeting menu to download it from Google Drive', 4000);
  if (S.m.textOnly) return toast('The audio of this meeting was removed');
  // play() must start inside the tap on iOS, so kick it off before any long await when possible
  if (P.id !== S.m.id) await ensureAudio();
  if (!S.m) return;
  audio.currentTime = Math.max(0, t);
  try { await audio.play(); } catch { toast('Tap ▶ to play'); }
}
function unloadAudio() { audio.pause(); audio.removeAttribute('src'); audio.load(); if (P.url) URL.revokeObjectURL(P.url); P.url = null; P.id = null; }
$('#pp').onclick = async () => { await ensureAudio(); audio.paused ? audio.play() : audio.pause(); };
$('#back10').onclick = () => { audio.currentTime = Math.max(0, audio.currentTime - 10); };
$('#rate').onclick = (e) => { const r = [1, 1.5, 2, 0.75]; const n = r[(r.indexOf(audio.playbackRate) + 1) % r.length]; audio.playbackRate = n; e.target.textContent = n + '×'; };
$('#seek').oninput = async (e) => { await ensureAudio(); audio.currentTime = +e.target.value; };
audio.onplay = audio.onpause = () => { $('#pp').textContent = audio.paused ? '▶' : '❚❚'; const b = $('.bplay'); if (b) b.innerHTML = audio.paused ? BI.play : BI.pause; };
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
const initials = (n) => { const w = String(n).trim().split(/\s+/); return /^Speaker$/i.test(w[0]) && w[1] ? 'S' + w[1] : (w[0][0] || '?').toUpperCase() + (w[1] ? w[1][0].toUpperCase() : ''); };
const avatar = (m, i) => `<span class="av c${i % 6}">${esc(initials(spkName(m, i)))}</span>`;
const spkIds = (m) => { const ids = [...new Set((m.segments || []).map((s) => s.spk))]; return ids.length ? ids.sort((a, b) => a - b) : []; };
const greeting = () => ''; // the hourly message is written by fx.js (fx.hello)

function render() {
  $('#playerbar').hidden = !(S.view === 'meeting' && S.m && S.m.samples > 0 && !S.m.textOnly && !S.rec);
  syncPill();
  const live = S.view === 'meeting' && !!S.rec && S.tab === 'record';
  document.body.classList.toggle('live', live);
  if (S.view !== 'home') { document.body.classList.remove('night'); document.body.style.background = ''; document.documentElement.style.background = ''; }
  const tc = $('meta[name=theme-color]'); if (tc) tc.content = live ? '#1F55D6' : S.view === 'home' && isNight() ? '#14204A' : '#FFFFFF';
  if (S.view === 'home') return renderHome();
  if (S.view === 'alltasks') return renderAllTasks();
  if (S.view === 'allmeetings') return renderAllMeetings();
  renderMeeting();
}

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
  const night = isNight();
  document.body.classList.toggle('night', night);
  setTimeout(paintSky);
  app.innerHTML = `<div class="page home${night ? ' night' : ''}">
    <div class="homebar"><div class="hello">${new Date().toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} · ${greeting()}</div><button class="iconbtn sqbtn" data-act="homemenu" aria-label="Menu: voices and settings">${ICON.dots}</button></div>
    <h1>Your<br><span class="lt">Meetings</span></h1>
    ${sunPath(S.list)}
    ${crashNote ? `<div class="warn">${esc(crashNote)}</div>` : ''}
    ${standalone ? '' : ANDROID
      ? (installPrompt ? `<div class="warn">Install the app for best results, then open it from its icon.<br><button class="primary" style="margin-top:10px" data-act="install">Install the app</button></div>`
        : `<div class="warn">Install for best results: in Chrome tap <b>⋮</b> then <b>Add to Home screen</b> (or <b>Install app</b>), and open the app from its icon.</div>`)
      : `<div class="warn">Install for best results: tap <b>Share</b> then <b>Add to Home Screen</b>, and open the app from its icon.</div>`}
    <div class="carousel"><button class="mcard plan" data-act="plan" aria-label="Prepare a future meeting"><span class="plus">${ICON.plus}</span><span>Prepare a meeting</span></button>${cards.map((m, i) => mcard(m, i)).join('')}${S.list.length > 30 ? `<button class="mcard plan" data-act="allmeetings"><span>See all ${S.list.length}</span></button>` : ''}</div>
    <div class="stats">
      <button class="stat" data-act="alltasks"><big>${open}</big><span>open task${open === 1 ? '' : 's'} ›</span></button>
      <button class="stat teal" data-act="allmeetings"><big>${S.list.length}</big><span>meeting${S.list.length === 1 ? '' : 's'}${mSize ? ' · ' + mSize : ''} ›</span></button>
    </div>
    ${S.list.length ? '<div class="sechead">Recent</div><p class="small dim" style="margin:-4px 0 6px;font-weight:400">Swipe a meeting to the left to delete it.</p>' : ''}
    ${S.list.slice(0, 5).map(meetingRow).join('') || '<p class="dim center" style="margin-top:28px">No meetings yet. Tap the microphone to start one.</p>'}
    ${S.list.length > 5 ? `<button class="wide" data-act="allmeetings">See all ${S.list.length} meetings</button>` : ''}
    <div class="micdock"><button class="micbig" data-act="new" aria-label="Start recording">${ICON.mic}</button></div></div>`;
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
    <label class="mcardrow"><span class="mtx"><b>Recognise saved voices</b><small>Names people automatically in new meetings</small></span><input type="checkbox" class="mtog" data-set="voices" ${settings.voices ? 'checked' : ''}></label>
    ${voices.map((v, i) => `<div class="vcard${v.me ? ' me' : ''}" style="--vc:${VCOL[i % VCOL.length][0]};--vt:${VCOL[i % VCOL.length][1]}">
      <div class="vtop"><span class="vav">${esc((v.name || '?').trim().charAt(0).toUpperCase())}</span><span><b>${esc(v.name)}${v.me ? ' · you' : ''}</b><span class="vsub">${bars(v.n || 1)} ${v.n || 1} sample${(v.n || 1) > 1 ? 's' : ''}</span></span></div>
      <div class="vbtns"><button data-act="voicerename" data-id="${v.id}">${I.pen}Rename</button><button data-act="voicecheck" data-id="${v.id}">${I.ear}Check</button><button class="del" data-act="voicedel" data-id="${v.id}">${I.bin}Remove</button></div></div>`).join('')}
    <div class="vadd">+ Add someone: open a transcript, tap their name, type who it is and choose Remember this voice</div>
    <button class="vme" data-act="voiceme">${ICON.mic}${voices.some((v) => v.me) ? 'Improve my voice (15 s)' : 'Add my voice (15 s)'}</button>
    <p class="small dim mnote">Tap Check to listen to a few clips and confirm whether they are that person. Each answer makes recognition more exact. Voices are stored only on your devices.</p>` : `
    ${group('TRANSCRIPTION', [pick('model', 'wave', 'Quality', MODELS, settings.model), pick('language', 'globe', 'Language', LANGS, settings.language), pick('neural', 'ppl', 'Speaker detection', [['0', 'Basic (instant, no download)'], ['1', 'Better (voice model, ~100 MB download)']], settings.neural ? '1' : '0')])}
    ${group('PERFORMANCE', [toggle('gpu', 'Use graphics chip', 'Faster. Turn off if transcription fails'), toggle('coi', 'Multi-core', self.crossOriginIsolated ? 'Active' : settings.coi ? 'Starts after the app reloads once' : 'Turn off if transcription fails')])}
    ${group('YOUR DATA', [link('storage', 'disk', 'Storage', usage ? `<small>${(usage / 1e6).toFixed(0)} MB in total, models included</small>` : ''),
      link('syncsheet', 'cloud', 'Google Drive', ss.on ? `<small>${ss.error ? 'Needs attention' : ss.last ? `Synced ${ago(ss.last)}` : 'On'}</small>` : '<small>Sync between your devices</small>', `<span class="mstat ${ss.on ? (ss.error ? 'warn' : 'on') : ''}">${ss.on ? (ss.error ? '● Check' : '● On') : 'Off'}</span>`),
      link('backup', 'box', 'Back up or restore')])}
    <p class="small dim mnote">Everything is processed on this phone. Models are downloaded once, then work offline.</p>`;
  sheet(`<h2>Menu</h2><div class="tabs menutabs"><button class="${tab === 'voices' ? 'on' : ''}" data-act="menutab" data-tab="voices">Voices${voices.length ? ` (${voices.length})` : ''}</button><button class="${tab === 'settings' ? 'on' : ''}" data-act="menutab" data-tab="settings">Settings</button></div><div class="menubody">${body}</div>`);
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
    el.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);top:calc(10px + env(safe-area-inset-top));z-index:15;border:0;border-radius:999px;padding:9px 16px;background:#1F55D6;color:#fff;font:600 14px Montserrat,system-ui,sans-serif;box-shadow:0 4px 14px rgba(31,85,214,.35);width:auto';
    document.body.appendChild(el);
  }
  el.textContent = '↻ Tap to sync with Google Drive'; el.hidden = false;
}
function syncLabel() {
  const s = syncState();
  if (!s.on || !s.signedInOnce) return 'Sync with Google Drive: off';
  if (s.error) return 'Sync with Google Drive: needs attention';
  return `Sync with Google Drive: on${s.last ? `, last ${ago(s.last)}` : ''}`;
}
function ago(t) { const m = Math.round((Date.now() - t) / 60e3); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' }); }
const syncHero = (title, sub) => `<div class="syhero"><span class="syd">${MI.phone}</span><i></i><span class="syc">${MI.cloud}</span><i></i><span class="syd">${MI.laptop}</span></div><div class="sytitle"><b>${title}</b><p>${sub}</p></div>`;
function syncSheet() {
  const s = syncState();
  if (!s.on || !s.signedInOnce) return sheet(`<div class="menubody">${syncHero('Your meetings, on every device', 'Kept in a hidden folder in your own Google Drive that only this app can see. Free, it uses your Drive space.')}
    <div class="mgroup syinfo">${[['doc', 'Meetings, tasks, slides and photos'], ['wave', 'Saved voices'], ['mute', 'Audio, downloaded on other devices when you tap it']].map(([k, t]) => `<div class="mrow"><span class="mic2">${MI[k]}</span><span class="mtx"><b>${t}</b></span></div>`).join('')}</div>
    ${s.builtInClientId ? '' : `<p class="small dim">Google client ID (from the setup steps)</p><input id="syncid" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="….apps.googleusercontent.com" value="${esc(s.clientId)}">`}
    <button class="vme blue" data-act="syncstart">${MI.cloud}Sign in with Google and turn on sync</button>
    <p class="small dim mnote">Google may say the app isn't verified, because it is your own private app. Tap Continue.</p>
    ${s.error ? `<p class="small">${esc(s.error)}</p>` : ''}
    <button class="sylink" data-act="closesheet">Not now</button></div>`);
  const n = (S.list || []).length;
  sheet(`<div class="menubody">${syncHero(s.running ? 'Syncing…' : s.error ? 'Sync needs attention' : 'Your meetings, on every device', s.error ? esc(s.error) : 'Synced through a hidden folder in your Google Drive. Free.')}
    <div class="systats"><span><b>${n}</b><small>meeting${n === 1 ? '' : 's'}</small></span><span><b id="syncprog">${s.running ? '…' : s.last ? ago(s.last).replace(' ago', '') : '–'}</b><small>${s.last && !s.running ? 'since sync' : 'last sync'}</small></span><span><b>${s.audio ? 'All' : 'On tap'}</b><small>audio download</small></span></div>
    <div class="mgroup"><label class="mrow"><span class="mic2 gpu">${MI.wave}</span><span class="mtx"><b>Download all audio</b><small>${s.audio ? 'Every recording comes to this device' : 'Off: fetch it per meeting, saves space'}</small></span><input type="checkbox" class="mtog" data-syncaudio="1" ${s.audio ? 'checked' : ''}></label></div>
    <button class="vme" data-act="syncnow">${MI.redo}${s.signedIn ? 'Sync now' : 'Sign in to Google and sync'}</button>
    <p class="small dim mnote">Syncs when the app opens, shortly after every change, and when you tap Sync now, never while recording. If a meeting changed on two devices, the latest change wins. Deleting a meeting deletes it everywhere. Recordings always go up to Drive; other devices get them with Download audio.</p>
    <button class="sylink" data-act="syncoff">Turn off sync on this device</button></div>`);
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
  const sky = S.view === 'home' ? skyFor(hourNow()) : null;
  document.body.style.background = sky ? `linear-gradient(180deg, ${sky[0]} 0, ${sky[1]} 340px, ${sky[2]} 560px) no-repeat, ${sky[2]}` : '';
  document.documentElement.style.background = sky ? sky[0] : '';
  const tc = $('meta[name=theme-color]'); if (tc && sky) tc.content = sky[0];
}
function sunPath(list) {
  const now = new Date(), h = now.getHours() + now.getMinutes() / 60, night = isNight();
  const P = (u) => { u = Math.max(0, Math.min(1, u)); const x = (1 - u) ** 2 * 20 + 2 * (1 - u) * u * 175 + u * u * 330, y = (1 - u) ** 2 * 110 + 2 * (1 - u) * u * -20 + u * u * 110; return [x, y]; };
  const dayU = (hh) => (hh - 9) / 10; // the arc runs from 9:00 to 19:00
  const today = now.toDateString();
  const hourOf = (t) => { const d = new Date(t); return d.getHours() + d.getMinutes() / 60; };
  const items = [];
  for (const m of list) {
    if (m.samples > 0 && new Date(m.createdAt).toDateString() === today) items.push({ m, h: hourOf(m.createdAt), done: true });
    else if (!m.samples && m.when && new Date(m.when).toDateString() === today) items.push({ m, h: hourOf(m.when), done: false });
  }
  items.sort((a, b) => a.h - b.h);
  const dots = items.map(({ m, h: mh, done }) => { const [x, y] = P(dayU(mh)); return `<circle class="${done ? 'done' : ''}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5.5"><title>${esc(m.title)}</title></circle>`; }).join('');
  const [ox, oy] = P(dayU(h));
  const orb = sunUp() ? '<span class="sun"><i></i></span>' : '';
  const extras = night
    ? [[18, 92], [42, 112], [68, 98], [90, 118]].map(([l, t], i) => `<i class="fly" style="left:${l}%;top:${t}px;animation-delay:${i * .6}s"></i>`).join('')
    : '';
  const fmt = (mh) => `${String(Math.floor(mh)).padStart(2, '0')}:${String(Math.round((mh % 1) * 60)).padStart(2, '0')}`;
  const next = items.find((x) => !x.done && x.h >= h);
  const legend = items.length
    ? items.slice(0, 3).map((x) => `<span class="${x.done ? 'done' : ''}">● ${fmt(x.h)} ${esc(x.m.title.length > 22 ? x.m.title.slice(0, 21) + '…' : x.m.title)}</span>`).join(' · ')
    : night ? 'No meetings today. Rest well.' : 'No meetings today yet.';
  return `<div class="sunpath withscene" aria-hidden="true">${sceneHtml(night, sunUp())}
    <svg viewBox="0 0 350 140" preserveAspectRatio="none"><path class="arc" d="M20 110 Q175 -20 330 110"/>${dots}
      <text x="20" y="132">9</text><text x="175" y="132">14</text><text x="330" y="132">19</text></svg>
    <span class="orb" style="left:${(ox / 350 * 100).toFixed(2)}%;top:${oy.toFixed(0)}px">${orb}</span>${extras}
  </div><div class="sunlegend">${next ? `Next: <b>${esc(next.m.title)}</b> at ${fmt(next.h)}` : legend}</div>`;
}

// A meeting prepared ahead shows when it is planned for; a recorded one shows when it was recorded.
const mWhen = (m) => { const t = !m.samples && !(m.segments || []).length && m.when ? new Date(m.when).getTime() : NaN; return new Date(isNaN(t) ? m.createdAt : t); };
// Blue card for the carousel on the home screen.
function mcard(m, i) {
  const nOpen = (m.tasks || []).filter((t) => !t.done).length;
  const when = mWhen(m);
  const day = when.toDateString() === new Date().toDateString() ? when.toLocaleTimeString([], { timeStyle: 'short' }) : when.toLocaleDateString([], { day: 'numeric', month: 'short' });
  const bars = [20, 36, 52, 28, 44, 18, 34].map((h) => `<i style="height:${h}px"></i>`).join('');
  const n = nOpen ? `<big>${nOpen}</big> / open task${nOpen === 1 ? '' : 's'}` : m.segments?.length ? 'Transcribed' : m.duration ? 'Not transcribed yet' : (m.attendees || []).length ? `Ready · ${m.attendees.length} ${m.attendees.length === 1 ? 'person' : 'people'}` : 'Ready to record';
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
  const info = [when, m.duration ? fmtTime(m.duration) : 'not recorded', m.tasks?.length ? `${nOpen} open task${nOpen === 1 ? '' : 's'}` : m.segments?.length ? 'transcribed' : ''].filter(Boolean).join(' · ');
  return `<button class="meeting" data-act="open" data-id="${m.id}">${dtile(m)}<span class="grow"><b>${esc(m.title)}</b><span class="dim">${info}</span></span>
    ${ids.length ? `<span class="avs">${ids.map((i) => avatar(m, i)).join('')}</span>` : ''}</button>`;
}

function subHeader(title, sub) {
  return `<div class="top"><div class="row"><button class="iconbtn" data-act="home" aria-label="Back">${ICON.back}</button>
    <div class="ttl"><b>${esc(title)}</b><span>${esc(sub)}</span></div></div></div>`;
}

// Every meeting, newest first, with a filter box.
async function renderAllMeetings() {
  S.list = await db.listMeetings();
  if (S.view !== 'allmeetings') return;
  const n = S.list.length, secs = S.list.reduce((t, m) => t + (m.duration || 0), 0);
  const hrs = secs >= 3600 ? `${Math.floor(secs / 3600)} h ${Math.round((secs % 3600) / 60)} min` : `${Math.round(secs / 60)} min`;
  app.innerHTML = `<div class="page allmeet"><div class="athero amhero">
      <div class="row"><button class="iconbtn" data-act="home" aria-label="Back">${ICON.back}</button><b class="amttl">All meetings</b></div>
      <div class="amstat"><big>${n}</big><span>meeting${n === 1 ? '' : 's'}${secs ? ' · ' + hrs + ' recorded' : ''}</span></div>
      ${n > 3 ? `<label class="amsearch">${MI.search}<input type="text" id="mfilter" placeholder="Search titles, people, words" value="${esc(S.mfilter || '')}"></label>` : ''}</div>
    <div id="mlist">${allMeetingsRows()}</div></div>`;
}
const AMCOL = ['#1F55D6', '#0E8A7C', '#6A4BC4', '#C98A0B', '#B5236B', '#5E6B0E'];
function dayLabel(t) {
  const d = new Date(t), today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = diff === 0 ? 'Today' : diff === 1 ? 'Yesterday' : diff > 1 && diff < 7 ? d.toLocaleDateString([], { weekday: 'short' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
  return `${day} · ${time}`;
}
function amCard(m, i) {
  const ids = Object.keys(m.speakers || {}).map(Number).slice(0, 3);
  const tot = (m.tasks || []).length, done = (m.tasks || []).filter((t) => t.done).length;
  const status = tot ? `<span class="ambar"><i style="width:${Math.round((done / tot) * 100)}%"></i></span><span class="amn">${done}/${tot} tasks</span>`
    : `<span class="amn grow">${m.segments?.length ? 'Transcribed' : m.samples ? 'Recorded' : 'Not recorded yet'}</span>`;
  return `<button class="meeting amcard" data-act="open" data-id="${m.id}" style="--c:${AMCOL[i % AMCOL.length]}"><span class="amtop"><span>${esc(dayLabel(m.createdAt))}</span><span>${m.duration ? fmtTime(m.duration) : ''}</span></span>
    <b>${esc(m.title)}</b><span class="ambot">${status}${ids.length ? `<span class="avs">${ids.map((k) => avatar(m, k)).join('')}</span>` : ''}</span></button>`;
}
function allMeetingsRows() {
  const q = (S.mfilter || '').trim().toLowerCase();
  const hit = (m) => !q || m.title.toLowerCase().includes(q) || Object.values(m.speakers || {}).some((n) => n.toLowerCase().includes(q)) || (m.tasks || []).some((t) => t.text.toLowerCase().includes(q)) || (m.segments || []).some((x) => x.text.toLowerCase().includes(q));
  return S.list.map((m, i) => (hit(m) ? amCard(m, i) : '')).join('') || '<p class="dim center" style="margin-top:28px">Nothing found.</p>';
}

// Open tasks from every meeting, grouped by meeting.
// Shared task list look (Open Tasks and a meeting's Tasks tab): rows with chips, ordered by Time, Slide or Person.
const hasT = (t) => t.t !== null && t.t !== undefined;
const atViewNow = () => { const v = S.atView || localStorage.getItem('atView') || 'time'; return ['time', 'slide', 'person'].includes(v) ? v : 'time'; };
function taskRow(m, t, local, show = {}) {
  const sl = t.slide ? getSlides(m).find((x) => x.n === t.slide) : null;
  const sTitle = sl && sl.title && !/^slide \d+$/i.test(sl.title) && sl.source !== 'photo' && sl.source !== 'prephoto' ? ' · ' + esc(sl.title.length > 22 ? sl.title.slice(0, 21) + '…' : sl.title) : '';
  const slideBtn = t.slide && show.slide !== false ? `<button class="atc blue" data-act="${local ? 'viewslide' : 'slidein'}" data-mid="${m.id}" data-n="${t.slide}">Slide ${t.slide}${sTitle}</button>` : '';
  return `<div class="task atrow ${t.done ? 'done' : ''}"><input type="checkbox" data-act="${local ? 'toggle' : 'toggleall'}" data-mid="${local ? '' : m.id}" data-id="${t.id}" ${t.done ? 'checked' : ''} aria-label="Done">
    <div class="grow"><div class="tx" role="button" data-act="taskedit" data-mid="${m.id}" data-id="${t.id}">${esc(t.text)}</div>${local && t.quote ? `<div class="atq">“${esc(t.quote)}”${t.by ? ` · ${esc(t.by)}` : ''}</div>` : ''}<div class="atchips">
      ${!local && show.meeting !== false ? `<button class="atc" data-act="opentasks" data-id="${m.id}">${esc(m.title.length > 26 ? m.title.slice(0, 25) + '…' : m.title)}</button>` : ''}
      ${slideBtn}
      ${hasT(t) && show.time !== false ? `<button class="atc ink" data-act="${local ? 'jump' : 'jumpin'}" data-mid="${m.id}" data-t="${Math.max(0, t.t - 3)}">▶ ${fmtTime(t.t)}</button>` : ''}
      ${t.owner && show.owner !== false ? `<span class="atc">For ${esc(t.owner)}</span>` : ''}
      ${local ? `<button class="atc ink" data-act="taskprompt" data-id="${t.id}">✦ Ask Claude</button>` : ''}</div></div></div>`;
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
      inner += sub(`Slide ${n}${sl && sl.title && !/^slide \d+$/i.test(sl.title) && sl.source !== 'photo' ? ' · ' + esc(sl.title) : ''} ›`, ys.length, thumb, `role="button" data-act="${local ? 'viewslide' : 'slidein'}" data-mid="${m.id}" data-n="${n}"`) + ys.map((t) => row(t, { slide: false })).join('');
    }
    const other = tasks.filter((t) => !t.slide);
    if (other.length) inner += sub('Not about a slide', other.length) + other.map((t) => row(t, { slide: false })).join('');
  } else {
    const groups = new Map();
    for (const t of tasks) { const k = isMe(t.owner) ? 'You' : t.owner.trim(); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
    const keys = [...groups.keys()].sort((p, q) => (p === 'You' ? -1 : q === 'You' ? 1 : groups.get(q).length - groups.get(p).length));
    for (const k of keys) {
      const ys = groups.get(k).sort((p, q) => (p.t ?? 1e9) - (q.t ?? 1e9));
      const avc = k === 'You' ? '3 meav' : [...k].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % 6;
      inner += sub(esc(k), ys.length, `<span class="av c${avc}">${esc(initials(k))}</span>`) + ys.map((t) => row(t, { owner: false })).join('');
    }
  }
  return inner;
}
const meChecker = (voices) => { const meName = (voices.find((x) => x.me) || {}).name; return (o) => !o || /^(me|you|io)$/i.test(o) || (meName && o.toLowerCase() === meName.toLowerCase()); };
const viewSwitch = (v) => `<div class="atviews">${[['time', 'Time', ICON.clock], ['slide', 'Slide', ICON.slide], ['person', 'Person', ICON.person]].map(([k, l, ic]) => `<button class="${v === k ? 'on' : ''}" data-act="atview" data-v="${k}">${ic}${l}</button>`).join('')}</div>`;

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
    body += `<div class="atgroup ${shut ? 'shut' : ''}"><div class="athead" role="button" data-act="atfold" data-id="${m.id}" aria-expanded="${!shut}"><span class="grow"><b>${esc(m.title)}</b><span>${new Date(m.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span></span><span class="n">${ts.filter((t) => !t.done).length} ${S.showDone ? '' : 'open'}</span><span class="chev" aria-hidden="true">⌄</span></div>
      <div class="atbody">${taskInner(m, ts, v, isMe, false)}<button class="atopen" data-act="opentasks" data-id="${m.id}">Open this meeting ›</button></div></div>`;
  }
  app.innerHTML = `<div class="page alltasks">
    <div class="athero">
      <div class="row"><button class="iconbtn" data-act="home" aria-label="Back">${ICON.back}</button></div>
      <div class="atcount"><big>${open}</big><span>open task${open === 1 ? '' : 's'}<small>${[nMeet ? `from ${nMeet} meeting${nMeet === 1 ? '' : 's'}` : '', done ? `${done} done` : ''].filter(Boolean).join(' · ')}</small></span></div>
      ${viewSwitch(v)}
    </div>
    ${body || `<p class="dim center" style="margin-top:40px">${done ? 'Everything is done.' : 'No tasks yet. They appear here once a meeting has a to-do list.'}</p>`}
    ${open ? `<button class="primary wide" data-act="multiprompt">Ask Claude to do several tasks</button>` : ''}
    <button class="wide addtodo" data-act="taskadd">+ Add a to-do</button>
    ${done ? `<button class="wide" data-act="showdone">${S.showDone ? 'Hide done tasks' : `Show ${done} done task${done === 1 ? '' : 's'}`}</button>` : ''}</div>`;
  hydrate();
}

// Meeting page = a "bento" of tiles (his pick 2026-12-12): tall Tasks tile, Slides, a play tile, slim Transcript and People rows.
// Each tile opens its section on its own page with a "Meeting" back pill.
const SEC = { record: 'Recording', transcript: 'Transcript', slides: 'Slides', tasks: 'Tasks', people: 'People' };
const BI = {
  text: '<svg class="i" viewBox="0 0 24 24"><path d="M4 6h16M4 10h16M4 14h10M4 18h7"/></svg>',
  play: '<svg class="i" viewBox="0 0 24 24"><path d="M8 5v14l11-7z" fill="currentColor" stroke="none"/></svg>',
  pause: '<svg class="i" viewBox="0 0 24 24"><path d="M8 5h3v14H8zM13 5h3v14h-3z" fill="currentColor" stroke="none"/></svg>',
  chev: '<svg class="i" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>',
};
const twoWeight = (t) => { const w = String(t).trim().split(/\s+/); if (w.length < 3) return `<b>${esc(t)}</b>`; const k = Math.ceil(w.length / 2); return `${esc(w.slice(0, k).join(' '))} <b>${esc(w.slice(k).join(' '))}</b>`; };
function bentoHtml(m) {
  const segs = m.segments || [], has = segs.length > 0, tasks = m.tasks || [];
  const open = tasks.filter((t) => !t.done), slides = getSlides(m), dur = m.duration || (m.samples || 0) / SR;
  const photos = (m.marks || []).filter((k) => k.img).length, ids = spkIds(m);
  const unnamed = ids.filter((i) => !(m.speakers && m.speakers[i]) || /^Speaker \d+$/.test(m.speakers[i])).length;
  let next = '';
  if (S.job) next = jobHtml();
  else if (!has && m.samples && !m.textOnly) next = `<button class="bnext rec" data-act="process"><b>${(m.transcribedSamples || 0) > 0 ? `Resume transcription (${Math.round((m.transcribedSamples / m.samples) * 100)}%)` : 'Transcribe now'}</b><small>The phone writes the transcript</small></button>`;
  else if (has && !tasks.length) next = `<button class="bnext ai" data-act="tab" data-tab="tasks"><b>✦ Make the to-do list</b><small>Copy the prompt to Claude, paste the reply</small></button>`;
  const quoteSeg = (open[0] && open[0].t != null && segs.find((x) => x.start >= open[0].t - 0.5)) || segs[0];
  const sl = slides.find((x) => x.img) || slides[0];
  const canPlay = m.samples > 0 && !m.textOnly;
  return `${next}<div class="bento">
    <button class="bt tasks${tasks.length ? '' : ' wait'}" data-act="tab" data-tab="tasks"><b>Tasks</b><big>${tasks.length ? open.length : '–'}</big><small>${tasks.length ? (open.length ? 'open' : 'all done') + (tasks.length - open.length ? ` · ${tasks.length - open.length} done` : '') : has ? 'after Claude' : 'after the transcript'}</small>
      <span class="tl">${open.slice(0, 3).map((t) => `<span>${esc(t.text.length > 46 ? t.text.slice(0, 44) + '…' : t.text)}</span>`).join('')}</span></button>
    <button class="bt slides" data-act="tab" data-tab="slides"><b>Slides</b>${sl ? `<span class="bthumb">${slideThumb(sl)}</span>` : `<span class="bthumb empty">${ICON.slide}</span>`}<small>${slides.length ? `${slides.length} ${hasDeck(m) ? (slides.length === 1 ? 'slide' : 'slides') : (slides.length === 1 ? 'photo' : 'photos')}${hasDeck(m) && photos ? ` · ${photos} ${photos === 1 ? 'photo' : 'photos'}` : ''}` : 'Tap to add'}</small></button>
    <div class="bt rec" role="button" tabindex="0" data-act="tab" data-tab="record">${canPlay ? `<span class="bplay" data-act="bplay" aria-label="Play or pause">${audio.paused === false ? BI.pause : BI.play}</span>` : ''}<span><b>${dur ? (dur >= 60 ? Math.round(dur / 60) + ' min' : Math.round(dur) + ' s') : '–'}</b><small>${m.textOnly ? 'Audio removed' : 'Recording'}</small></span></div>
    <button class="bt trans${has ? '' : ' wait'}" data-act="tab" data-tab="transcript"><span class="bico">${BI.text}</span><span class="q">${quoteSeg ? `<span>${esc(spkName(m, quoteSeg.spk))}:</span> ${esc(quoteSeg.text.length > 90 ? quoteSeg.text.slice(0, 88) + '…' : quoteSeg.text)}` : `<span>Transcript</span> ${m.samples ? 'not written yet' : 'empty'}`}</span><span class="chev">${BI.chev}</span></button>
    <button class="bt people${ids.length ? '' : ' wait'}" data-act="tab" data-tab="people"><span><b>People</b><small>${!ids.length ? 'after the transcript' : unnamed ? `${unnamed} still unnamed` : ids.map((i) => spkName(m, i)).join(', ')}</small></span><span class="bavs">${ids.slice(0, 4).map((i) => avatar(m, i)).join('')}</span></button>
  </div>`;
}
function tabPeople() {
  const m = S.m, ids = spkIds(m), segs = m.segments || [];
  if (!ids.length) return `<p class="dim center" style="margin-top:40px">People show up once the meeting is transcribed.</p>`;
  const secs = {}; for (const s of segs) secs[s.spk] = (secs[s.spk] || 0) + Math.max(0, (s.end ?? s.start) - s.start);
  return `<p class="small dim">Others stay Speaker 1, 2… until you name them. A new name changes the whole transcript.</p>
    ${ids.map((i) => `<div class="bperson">${avatar(m, i)}<span class="tx"><b>${esc(spkName(m, i))}</b><small>${secs[i] >= 60 ? Math.round(secs[i] / 60) + ' min of talk' : segs.filter((s) => s.spk === i).length + ' lines'}</small></span><button data-act="pplname" data-spk="${i}">Rename</button></div>`).join('')}`;
}
function renderMeeting() {
  const m = S.m;
  if (S.tab === 'record' && !S.rec && !m.samples && !(m.segments || []).length) return renderPrep(m);
  if (!SEC[S.tab] && S.tab !== 'home') S.tab = 'home';
  const ids = spkIds(m);
  const sub = [new Date(m.createdAt).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }), m.duration ? Math.max(1, Math.round(m.duration / 60)) + ' min' : ''].filter(Boolean).join(' · ');
  const body = () => ({ record: tabRecord, transcript: tabTranscript, slides: tabSlides, tasks: tabTasks, people: tabPeople }[S.tab])();
  if (S.tab === 'home' && !S.rec) {
    app.innerHTML = `<div class="page bpage"><div class="row btop"><button class="iconbtn" data-act="home" aria-label="Back">${ICON.back}</button><span class="grow"></span><button class="iconbtn" data-act="menu" aria-label="More">${ICON.more}</button></div>
      <div class="bhead" data-act="rename"><h1>${twoWeight(m.title)}</h1><div class="bsub">${esc(sub)}</div>
      ${ids.length ? `<div class="bwho"><span class="bavs">${ids.slice(0, 4).map((i) => avatar(m, i)).join('')}</span>${esc(ids.map((i) => spkName(m, i)).join(', '))}</div>` : ''}</div>${bentoHtml(m)}</div>`;
  } else {
    app.innerHTML = `<div class="page"><div class="top"><div class="row btop"><button class="bback" data-act="tab" data-tab="home" ${S.rec ? 'disabled' : ''}>${ICON.back}Meeting</button><span class="grow"></span><button class="iconbtn" data-act="menu" aria-label="More">${ICON.more}</button></div>
      <h2 class="bsech">${S.rec ? 'Recording' : SEC[S.tab]}</h2><div class="bsub">${esc(m.title)}</div></div>${body()}</div>`;
  }
  hydrate();
  if (S.tab === 'transcript') tsMount();
  nowId = null;
  if (S.tab === 'transcript' && P.id === m.id) markNow();
}

// "Get ready" page for a meeting that has not been recorded yet (design option 2: blue header).
const FOCUS = ['Slide feedback', 'Decisions', 'Follow-ups', 'Numbers to check'];
function renderPrep(m) {
  const deck = hasDeck(m), photos = deck && m.slides[0]?.source === 'prephoto';
  const att = m.attendees || [];
  const others = (S.voices || []).filter((v) => !v.me);
  const whenTxt = m.when ? new Date(m.when).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Set a date';
  const col = (n) => { let h = 0; for (const c of n) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 6; };
  app.innerHTML = `<div class="page prep">
    <div class="prephead">
      <div class="row"><button class="iconbtn" data-act="home" aria-label="Back">${ICON.back}</button><span class="grow"></span>
        <label class="when">${ICON.cal}<span>${esc(whenTxt)}</span><input type="datetime-local" data-field="when" value="${esc(m.when || '')}" aria-label="When is the meeting"></label>
        <button class="iconbtn" data-act="menu" aria-label="More">${ICON.more}</button></div>
      <div class="eyebrow">${m.planned ? 'Upcoming meeting' : 'New meeting'}</div>
      <textarea class="ptitle" data-field="title" rows="1" placeholder="Meeting name" aria-label="Meeting name">${esc(m.title === 'Upcoming meeting' && !m.titleManual ? '' : m.title)}</textarea>
      <div class="about"><label for="pabout">What it's about</label>
        <textarea id="pabout" data-field="about" rows="3" placeholder="A sentence or two: the goal, the deck, what you need from it. Claude reads this when it writes your to-do list.">${esc(m.about || '')}</textarea></div>
      <div class="focus">${FOCUS.map((f) => `<button class="${(m.focus || []).includes(f) ? 'on' : ''}" data-act="focus" data-f="${f}">${f}</button>`).join('')}</div>
    </div>
    <div class="preprows">
      <div class="prow" id="prep-people">
        <div class="row"><span class="avs">${att.length ? att.slice(0, 4).map((a) => `<span class="av c${col(a.name)}">${esc(initials(a.name))}</span>`).join('') : `<span class="pico">${ICON.people}</span>`}</span>
          <span class="grow"><b>${att.length ? `${att.length} ${att.length === 1 ? 'person' : 'people'}` : "Who's coming"}</b><span class="small dim">${att.length ? esc(att.map((a) => a.name).join(', ')) : 'Optional. Helps recognise voices and names in the to-do list'}</span></span></div>
        <div class="chips">${others.map((v) => `<button class="${att.some((a) => a.voiceId === v.id) ? 'on' : ''}" data-act="attvoice" data-id="${v.id}">${esc(v.name)}</button>`).join('')}${att.filter((a) => !a.voiceId).map((a) => `<button class="on" data-act="attdel" data-name="${esc(a.name)}">${esc(a.name)} ✕</button>`).join('')}</div>
        <div class="row"><input type="text" id="attname" placeholder="Add a name" autocomplete="off"><button data-act="attadd">Add</button></div>
      </div>
      <div class="prow" id="prep-slides">
        <div class="row"><span class="pico">${ICON.doc}</span><span class="grow"><b>${deck && !photos ? esc(m.deckName) : 'Deck'}</b><span class="small dim">${deck && !photos ? `${m.slides.length} slides loaded` : 'PDF works best, PPTX is text only'}</span></span><button class="link" data-act="deck">${deck && !photos ? 'Change' : 'Load'}</button></div>
        <div class="row"><span class="pico dash">${ICON.cam}</span><span class="grow"><b>Slide photos</b><span class="small dim">${photos ? `${m.slides.length} photo${m.slides.length === 1 ? '' : 's'} taken` : 'Optional, or snap them during the meeting'}</span></span><button class="link" data-act="prephotos">Add</button></div>
      </div>
      <div class="prepmore"><button class="ghost" data-act="audiofile">Use an existing audio file</button><button class="ghost" data-act="sample">Try an 11-second sample</button></div>
    </div>
    <div class="micdock"><button class="micbig" data-act="rec" aria-label="Start recording">${ICON.mic}</button>${m.planned ? '<button class="later" data-act="home">Save for later</button>' : ''}</div>
  </div>`;
  hydrate();
  app.querySelectorAll('.prep textarea').forEach(grow);
}
const grow = (t) => { t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; };
let prepT;
document.addEventListener('input', (e) => {
  const k = e.target.dataset?.field; if (!k || !S.m) return;
  const v = e.target.value;
  if (k === 'title') { S.m.title = v.trim() || (S.m.planned ? 'Upcoming meeting' : S.m.title); S.m.titleManual = !!v.trim(); }
  else S.m[k] = v;
  if (e.target.tagName === 'TEXTAREA') grow(e.target);
  if (k === 'when') { const s = e.target.parentNode.querySelector('span'); if (s) s.textContent = v ? new Date(v).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Set a date'; }
  clearTimeout(prepT); prepT = setTimeout(save, 400);
});

function jobHtml() {
  const j = S.job; if (!j) return '';
  const label = { download: 'Downloading speech model (first time only)', transcribe: 'Transcribing on your phone', speakers: 'Detecting speakers', voicemodel: 'Downloading voice model (first time only)', voices: 'Recognising saved voices', link: 'Linking slides' }[j.phase] || 'Working';
  return `<div class="card" id="job"><b>${label}…</b><progress id="jobbar" value="${j.pct || 0}" max="1"></progress>
    <p class="small dim"><span id="jobeta">${jobEta()}</span>Keep the app open and the screen on.</p>
    <button class="wide" data-act="stopjob">Pause</button></div>`;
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
  if (!j.eta) return 'Starting… ';
  const n = jobNow();
  return `${Math.floor(n.pct * 100)}% · about ${fmtTime(n.eta)} left (${j.rate.toFixed(1)}× real time). `;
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
        <div class="clock"><div class="timer" id="timer">${fmtTime(S.rec.seconds)}</div><div class="lbl">Recording</div></div></div>
      <div class="meter"><i id="meter"></i></div>
      <div class="livesheet">
        <div id="recwarn"></div>
        <div class="card livespk" id="livespk">${liveSpkHtml(m)}</div>
        ${deck ? `<div class="card"><p class="small dim center" style="margin-top:0">Slide on screen (optional)</p>
          <div class="stepper"><button data-act="slide-" aria-label="Previous slide">−</button><button class="curpg" id="cur" data-act="recpick" aria-label="Choose the slide">${curPageHtml()}</button><button data-act="slide+" aria-label="Next slide">+</button></div></div>` : ''}
        <h2 style="margin-top:4px">Slides snapped</h2>
        <div id="snaps">${snapsHtml(m) || '<p class="small dim">None yet. Tap Snap slide when a new slide is on screen.</p>'}</div>
        <p class="small dim center" style="margin-top:20px">${wake.supported ? 'The screen stays on while recording.' : ANDROID ? 'Set the screen timeout to the longest: this phone cannot keep the screen on automatically.' : 'Set Auto-Lock to Never: this iPhone cannot keep the screen on automatically.'} ${ANDROID ? 'Keep this app open and the screen on until you stop.' : 'Do not lock the phone or switch apps: iOS stops the microphone.'}</p>
      </div>
      <div class="livebar"><button class="snapbtn" data-act="snap">Snap slide<span class="sq">${ICON.cam}</span></button><button class="stopbtn" data-act="stop" aria-label="Stop recording"><i></i></button></div>`;
  }
  if (!m.samples) {
    return `<div class="stage"><span class="ring r1"></span><span class="ring r2"></span><span class="ring r3"></span>
        <button class="recbtn" data-act="rec">${ICON.mic}Record</button></div>
      <p class="center dim" style="margin-top:-6px">Tap to start recording.</p>
      <div class="card" id="prep-people"><b>Who will be there?</b><p class="small dim">Optional. The app then looks for these people's voices, and uses their names in the to-do list.</p>
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin:8px 0">${(S.voices || []).filter((v) => !v.me).map((v) => `<button class="${(m.attendees || []).some((a) => a.voiceId === v.id) ? 'primary' : ''}" data-act="attvoice" data-id="${v.id}">${esc(v.name)}</button>`).join('')}
          ${(m.attendees || []).filter((a) => !a.voiceId).map((a) => `<button class="primary" data-act="attdel" data-name="${esc(a.name)}">${esc(a.name)} ✕</button>`).join('')}</div>
        <div class="row"><input type="text" id="attname" placeholder="Add a name" autocomplete="off"><button data-act="attadd">Add</button></div>
        ${(S.voices || []).some((v) => !v.me) ? '' : '<p class="small dim">People whose voice you save later will show up here as buttons.</p>'}</div>
      <div class="card" id="prep-slides"><b>Slides</b><p class="small dim">${deck ? `${esc(m.deckName)} · ${m.slides.length} slides loaded.` : 'Optional: load the deck now (PDF works best, PPTX is text only), or take photos of the slides beforehand. You can also just snap photos of the screen during the meeting, or add the deck later.'}</p>
        <button class="wide" data-act="deck">${deck ? 'Replace deck' : 'Import deck (PDF / PPTX)'}</button>
        <button class="wide" data-act="prephotos">${deck && m.slides[0]?.source === 'prephoto' ? 'Add more slide photos' : 'Take or choose photos of the slides'}</button></div>
      <button class="ghost wide" data-act="audiofile">Use an existing audio file instead</button>
      <button class="ghost wide" data-act="sample">Try it with an 11-second sample</button>`;
  }
  if (m.textOnly) return `<div class="card"><b>${m._audioMissing ? 'Audio on your other device' : 'Text only'}</b><p class="dim small">${m._audioMissing ? `This ${fmtTime(m.duration)} meeting came from Google Drive without its audio. The transcript, speakers, tasks and slides are all here.` : `The audio of this ${fmtTime(m.duration)} meeting was removed to save space. The transcript, speakers, tasks and slides are kept.`}</p>${snapsHtml(m)}
      ${m._audioMissing ? `<button class="wide" data-act="syncaudio1">Download the audio from Google Drive</button>` : ''}
      <button class="primary wide" data-act="tab" data-tab="transcript">Open transcript</button></div>
    <button class="wide" data-act="addphotos">Add slide photos or screenshots</button>
    ${!deck ? `<button class="wide" data-act="deck">Import deck (PDF / PPTX)</button>` : ''}`;
  const done = m.transcribedSamples >= m.samples;
  const started = (m.transcribedSamples || 0) > 0;
  return `<div class="card"><b>Recording saved</b><p class="dim small">${fmtTime(m.duration)} of audio · ${(m.marks || []).filter((k) => k.img).length} slide photos${deck ? ` · deck with ${m.slides.length} slides` : ''}</p>${snapsHtml(m)}</div>
    ${S.job ? jobHtml() : done
      ? `<div class="card"><b>Transcript ready${m.transcriptSource === 'voicememos' ? ' (from Voice Memos)' : m.transcriptSource === 'pasted' ? (m.approxTimes ? ' (pasted, times are approximate)' : ' (pasted)') : ''}</b><p class="dim small">${m.segments.length} lines · ${Object.keys(m.speakers || {}).length || 1} speakers detected${m.asrDevice ? ` · ran on ${m.asrDevice === 'webgpu' ? 'GPU' : (m.asrThreads || 1) + ' core' + ((m.asrThreads || 1) > 1 ? 's' : '')}` : ''}</p>
          <button class="primary wide" data-act="tab" data-tab="tasks">Get the to-do list</button></div>`
      : `<button class="primary wide" data-act="process">${started ? `Resume transcription (${Math.round((m.transcribedSamples / m.samples) * 100)}% done)` : 'Transcribe now'}</button>
         <p class="small dim center">Runs on the phone, no internet needed after the first model download. Plug in for long meetings.</p>
         <button class="wide" data-act="pastetranscript">Paste a transcript I already have</button>`}
    ${m.lastError ? `<div class="warn">Last attempt failed: ${esc(m.lastError)}</div>` : ''}
    ${S.job ? '' : `<button class="wide" data-act="addmore">Add more recording</button>`}
    <button class="wide" data-act="addphotos">Add slide photos or screenshots</button>
    ${!deck ? `<button class="wide" data-act="deck">Import deck (PDF / PPTX)</button>` : ''}`;
}

function slideChip(s) { return `<button class="sl ${s.slide ? '' : 'none'}" data-act="segslide" data-id="${s.id}">${s.slide ? 'Slide ' + s.slide : '+ slide'}</button>`; }

function tabTranscript() {
  const m = S.m, segs = m.segments || [];
  if (!segs.length) return `<p class="dim center" style="margin-top:40px">${m.samples ? 'Not transcribed yet. Go to Record and tap Transcribe.' : 'Record the meeting first.'}</p>${S.job ? jobHtml() : ''}`;
  const slides = getSlides(m), tasks = (m.tasks || []).filter((t) => t.t !== null && t.t !== undefined);
  let prevSlide = null, prevSpk = null, prevEnd = -1;
  const out = segs.map((s, i) => {
    let h = '';
    if (s.slide && s.slide !== prevSlide) {
      const sl = slides.find((x) => x.n === s.slide);
      h += `<button class="slidecard" data-act="viewslide" data-n="${s.slide}">${sl && sl.img ? `<img data-blob="${sl.img}" alt="">` : `<div class="ph">${sl ? esc((sl.text || '').slice(0, 160)) : ''}</div>`}Slide ${s.slide}${sl && sl.source !== 'photo' && sl.title ? ' · ' + esc(sl.title) : ''}</button>`;
      prevSpk = null;
    }
    prevSlide = s.slide || prevSlide;
    const cont = s.spk === prevSpk && s.start - prevEnd < 20;
    prevSpk = s.spk; prevEnd = s.end ?? s.start;
    const next = segs[i + 1] ? segs[i + 1].start : Infinity;
    const mine = tasks.filter((t) => t.t >= s.start - 0.5 && t.t < next - 0.5);
    h += `<div class="seg c${s.spk % 6}${cont ? ' cont' : ''}${m.meSpk === s.spk ? ' me' : ''}" data-id="${s.id}">${avatar(m, s.spk)}<div class="bw">
      <div class="meta">${cont ? `<button class="who chg" data-act="segspk" data-id="${s.id}" aria-label="Change speaker">⇄</button>·` : `<button class="who" data-act="segspk" data-id="${s.id}">${esc(spkName(m, s.spk))}</button>·`}
        <button class="t" data-act="jump" data-t="${s.start}">${fmtTime(s.start)}</button>·${slideChip(s)}</div>
      <div class="bub" data-act="jump" data-t="${s.start}">${esc(s.text)}</div>
      ${mine.map((t) => `<button class="taskchip" data-act="tab" data-tab="tasks"><i>✓</i>${esc(t.text)}</button>`).join('')}</div></div>`;
    return h;
  }).join('');
  return tsHtml() + `${S.job ? jobHtml() : ''}<p class="small dim">Tap a bubble to play from there. Tap a name to rename or fix the speaker, or the slide tag to correct it.</p>` + out;
}

// ---- transcript search: highlights every match in the bubbles, arrows step through them ----
const TS = { q: '', id: null, i: 0, hits: [] };
const SEARCH_ICO = '<svg class="i" viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>';
// lower case and no accents, one character in for one character out, so positions still match the text
const tsFold = (t) => { let o = ''; for (let k = 0; k < t.length; k++) { const c = t[k], d = (c.normalize('NFD')[0] || c).toLowerCase(); o += d.length === 1 ? d : c; } return o; };
function tsHtml() {
  return `<div class="tsearch"><span class="tsi">${SEARCH_ICO}</span><input type="search" id="tq" placeholder="Search the transcript" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" aria-label="Search the transcript">
    <span class="tqn" id="tqn"></span><button class="tqb" data-act="tqprev" aria-label="Previous match"><svg class="i" viewBox="0 0 24 24"><path d="m6 15 6-6 6 6"/></svg></button><button class="tqb" data-act="tqnext" aria-label="Next match"><svg class="i" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button><button class="tqb tqx" data-act="tqclear" aria-label="Clear search">✕</button></div>`;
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
  if (n) n.textContent = !q ? '' : q.length < 2 ? '' : TS.hits.length ? `${TS.i + 1} of ${TS.hits.length}` : 'No match';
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
  return S.curSlide ? `${slideThumb(s, 'pgimg')}<span>Slide ${S.curSlide}</span>` : `<span class="pgnone">Choose</span><span>Not set</span>`;
}
function slideThumb(s, cls = '') {
  return s && s.img ? `<img class="${cls}" data-blob="${s.img}" alt="">` : `<div class="ph ${cls}">${s ? esc((s.text || '').slice(0, 160)) : ''}</div>`;
}

function tabSlides() {
  const m = S.m, slides = getSlides(m), deck = hasDeck(m);
  const photos = (m.marks || []).filter((k) => k.img);
  const nTasks = (n) => (m.tasks || []).filter((t) => t.slide === n).length;
  if (!slides.length) return `<div class="slempty"><h3>Add the slides</h3><p class="small dim">Comments are matched to the slide on screen at that moment.</p>
    <div class="sltiles"><button class="sltile blue" data-act="deck"><span class="pai">${MI.doc}</span><span><b>Import the deck</b><small>PDF or PowerPoint</small></span></button>
    ${S.rec ? '' : `<button class="sltile" data-act="${m.samples ? 'addphotos' : 'deck'}"><span class="pai">${MI.cam}</span><span><b>Photos or screenshots</b><small>${m.samples ? 'Placed by the time they were taken' : 'Snap slides while recording'}</small></span></button>`}</div>
    <p class="small dim slnote">The deck button also lets you paste a deck you copied from a message.</p></div>`;
  let h = `<button class="wide" data-act="deck">${deck ? 'Replace deck' : 'Import deck (PDF / PPTX)'}</button>
    ${m.samples && !S.rec ? `<button class="wide" data-act="addphotos">Add slide photos or screenshots</button>` : ''}`;
  if (deck) h += `<p class="small dim">${esc(m.deckName)} · ${slides.length} slides${slides[0].source === 'pptx' ? ' · PowerPoint files show text only; export to PDF to see the slides' : ''}</p>`;
  if (!slides.length) return h + `<p class="dim center" style="margin-top:30px">No slides yet. Import the deck, or snap photos of the screen while recording.</p>`;
  if (deck && photos.length) {
    h += `<h2>Photos from the meeting</h2><p class="small dim">Tap a photo to say which slide it shows. That anchors the transcript to the right slide.</p><div class="snaps">${photos.map((k) => `<div class="snap" data-act="viewsnap" data-t="${k.t}"><img data-blob="${k.img}" alt=""><span>${fmtTime(k.t)} · ${k.slide ? 'S' + k.slide : '?'}</span></div>`).join('')}</div><h2>Deck</h2>`;
  }
  h += `<div class="slidegrid">${slides.map((s) => {
    const first = deck ? m.slideFirst?.[s.n] : s.t;
    const nt = nTasks(s.n);
    return `<button class="slide" data-act="viewslide" data-n="${s.n}">${slideThumb(s)}<div class="cap"><b>${s.n}. ${esc(s.title)}</b><span class="dim">${first !== undefined ? '▶ ' + fmtTime(first) : 'not discussed'}${nt ? ` · ${nt} task${nt > 1 ? 's' : ''}` : ''}</span></div></button>`;
  }).join('')}</div>`;
  return h;
}

// To-dos added by hand survive a new list from Claude.
const withManual = (prev, tasks) => { let id = tasks.reduce((a, x) => Math.max(a, x.id), 0); return [...tasks, ...prev.filter((x) => x.manual).map((x) => ({ ...x, id: ++id }))]; };

function tabTasks() {
  const m = S.m;
  const noText = !(m.segments || []).length;
  if (noText && !(m.tasks || []).length) return `<p class="dim center" style="margin-top:40px">Transcribe the meeting to get the to-do list from Claude.</p><button class="wide addtodo" data-act="taskadd">+ Add a to-do</button>`;
  const has = (m.tasks || []).length > 0;
  const stepsHtml = `<div class="steps">
    <div class="card"><b>Copy the meeting for Claude</b><p class="small dim">Copies the transcript, speakers and slide list with instructions.</p><button class="primary wide" data-act="copyprompt">Copy prompt</button></div>
    <div class="card"><b>Paste it into Claude</b><p class="small dim">Open a new chat, paste, send. Then copy Claude's whole reply.</p><a href="https://claude.ai/new" target="_blank" rel="noopener"><button class="wide">Open Claude</button></a></div>
    <div class="card"><b>Paste Claude's reply here</b><textarea id="reply" placeholder="Paste Claude's reply"></textarea>
      <div class="row"><button data-act="pastereply">Paste</button><button class="primary grow" data-act="parsereply">Create to-do list</button></div></div></div>`;
  if (!has) return `<p class="small dim center">Write a task by hand, or get the list from Claude.</p><button class="wide addtodo" data-act="taskadd">+ Add a to-do</button>` + stepsHtml;
  const slides = getSlides(m);
  const open = m.tasks.filter((t) => !t.done).length;
  // Same look as Open Tasks: one card, ordered by Time, Slide or Person (shared switch).
  const v = atViewNow(), isMe = meChecker(S.voices || []);
  return `<div class="mtasks"><div class="mthead"><div class="atcount"><big>${open}</big><span>open of ${m.tasks.length}<small>Tap a slide to see it, a time to hear it</small></span></div>${viewSwitch(v)}</div>
    <div class="atgroup">${taskInner(m, m.tasks, v, isMe, true)}</div></div>
    <button class="wide addtodo" data-act="taskadd">+ Add a to-do</button>
    <button class="primary wide" data-act="multiprompt">Ask Claude to do several tasks</button>
    <button class="wide" data-act="copytasks">Copy to-do list as text</button>
    ${noText ? '' : `<details><summary class="dim small" style="padding:10px 0">Redo the to-do list</summary>${stepsHtml}</details>`}`;
}

// ---- recording ----------------------------------------------------------------
function tick() {
  if (!S.rec || S.tab !== 'record') return;
  const t = $('#timer'), mt = $('#meter'), w = $('#recwarn');
  if (t) fx.timer(t, fmtTime(S.rec.seconds));
  if (mt) mt.style.width = Math.min(100, S.rec.level * 160) + '%';
  if (w) {
    const msg = S.rec.interrupted ? `<div class="warn">Recording is paused by ${ANDROID ? 'the phone' : 'iOS'} (call, lock or app switch). Tap anywhere to resume.</div>` : '';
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
  if (m.textOnly) return toast('The audio of this meeting was removed. Start a new meeting instead.');
  if (S.job) return toast('Wait for processing to finish first');
  const more = m.samples > 0;
  if (more) { closeSheet(); unloadAudio(); }
  const rec = new Recorder(m, tick);
  try { await rec.start(); } catch (e) { toast('Microphone not available: ' + e.message, 5000); return; }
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
  if (!confirm('Stop recording?')) return;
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
  toast(`Adding ${files.length} slide${files.length > 1 ? 's' : ''}…`, 60000);
  const timed = []; for (const f of files) timed.push({ f, t: (await photoTime(f)).t });
  timed.sort((a, b) => a.t - b.t);
  if (!(hasDeck(m) && m.slides[0]?.source === 'prephoto')) { m.slides = []; m.deckName = 'Photos taken before the meeting'; }
  let n = 0;
  for (const x of timed) {
    const blob = await shrink(x.f); if (!blob) continue;
    const num = m.slides.length + 1, key = `${m.id}/pre/${Date.now()}-${num}`;
    await db.putBlob(key, blob);
    m.slides.push({ n: num, title: 'Slide ' + num, text: '', img: key, source: 'prephoto' }); n++;
  }
  await save(); render();
  toast(n ? `${m.slides.length} slide photo${m.slides.length > 1 ? 's' : ''} ready` : 'Could not read those images', 3000);
}
// Photos or screenshots taken outside the app: placed on the recording by the time they were taken.
$('#file-photos').onchange = async (e) => {
  const files = [...e.target.files]; e.target.value = ''; if (!files.length) return;
  const m = S.m; if (!m) return;
  if (!m.samples) return prePhotos(m, files);
  toast(`Adding ${files.length} photo${files.length > 1 ? 's' : ''}…`, 60000);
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
  if (!n) return toast('Could not read those images', 4000);
  if (outside > 0 || guessed > 0) sheet(`<h2>${n} photo${n > 1 ? 's' : ''} added</h2><p class="small dim">${outside > 0 ? `${outside} of them ${outside > 1 ? 'were' : 'was'} not taken during this recording as far as the app can tell, so ${outside > 1 ? 'they sit' : 'it sits'} at the start or the end. ` : ''}${guessed > 0 ? `${guessed} had no capture time inside the file or its name, so the file date was used. ` : ''}To fix a photo, open the Slides tab, play the recording to the right moment, tap the photo and choose Move.</p><button class="primary wide" data-act="closesheet">OK</button>`);
  else toast(`${n} photo${n > 1 ? 's' : ''} placed on the recording`, 3000);
};
$('#file-photo').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  const t = S.rec ? S.rec.seconds : 0;
  // downscale large camera photos
  const img = await createImageBitmap(f).catch(() => null);
  let blob = f;
  if (img) { const sc = Math.min(1, 1600 / Math.max(img.width, img.height)); const c = document.createElement('canvas'); c.width = img.width * sc; c.height = img.height * sc; c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.8)); }
  await addPhoto(blob, t); toast('Photo saved at ' + fmtTime(t));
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
    if (!names[s.spk]) names[s.spk] = 'Speaker ' + (s.spk + 1);
  }
  m.speakers = names; delete m.keepSpk; delete m.keepNames; delete m.spkVecs;
}
// Names the user tapped while recording ("who's speaking now"). Each line gets the name tapped over most of it,
// and each tapped name takes over the detected speaker it overlaps most, so lines before the first tap get named too.
// Lines the user fixed by hand are left alone. People tap a moment after someone starts talking, so taps count from a bit earlier.
const LIVE_LAG = 1.5;
function applyLiveSpeakers(m) {
  const L = (m.live || []).slice().sort((a, b) => a.t - b.t), segs = m.segments || [];
  if (!L.some((x) => x.name) || !segs.length) return 0;
  const norm = (n) => String(n).trim().toLowerCase();
  const tag = new Map(), shown = {};
  for (const s of segs) {
    if (s.spkManual) continue;
    const d = {}; let best = null, bd = 0;
    for (let i = 0; i < L.length; i++) {
      if (!L[i].name) continue;
      const a = Math.max(0, L[i].t - LIVE_LAG), b = i + 1 < L.length ? Math.max(0, L[i + 1].t - LIVE_LAG) : Infinity;
      const o = Math.min(b, s.end) - Math.max(a, s.start); if (o <= 0) continue;
      const k = norm(L[i].name); shown[k] = shown[k] || L[i].name;
      d[k] = (d[k] || 0) + o; if (d[k] > bd) { bd = d[k]; best = k; }
    }
    if (best && bd >= 0.5 * Math.max(0.1, s.end - s.start)) tag.set(s, best);
  }
  if (!tag.size) return 0;
  m.speakers = m.speakers || {};
  const idOf = {}, named = new Set();
  for (const [k, v] of Object.entries(m.speakers)) if (v && !/^Speaker \d+$/.test(v)) { if (idOf[norm(v)] === undefined) idOf[norm(v)] = +k; named.add(+k); }
  // tapped time per (name, detected speaker), and per detected speaker
  const votes = {}, per = {};
  for (const [s, n] of tag) { const d = s.end - s.start; (votes[n] = votes[n] || {})[s.spk] = (votes[n][s.spk] || 0) + d; (per[s.spk] = per[s.spk] || {})[n] = (per[s.spk][n] || 0) + d; }
  const pairs = [];
  for (const n in votes) if (idOf[n] === undefined) for (const k in votes[n]) pairs.push({ n, k: +k, v: votes[n][k] });
  pairs.sort((a, b) => b.v - a.v);
  for (const p of pairs) {
    if (idOf[p.n] !== undefined || named.has(p.k)) continue;
    const top = Object.keys(per[p.k]).sort((a, b) => per[p.k][b] - per[p.k][a])[0];
    if (top !== p.n) continue; // only take over a detected speaker where this person did most of the talking
    idOf[p.n] = p.k; named.add(p.k);
  }
  let next = Math.max(-1, ...segs.map((s) => s.spk), ...Object.keys(m.speakers).map(Number)) + 1;
  for (const n in votes) if (idOf[n] === undefined) idOf[n] = next++;
  for (const n in votes) m.speakers[idOf[n]] = shown[n];
  for (const [s, n] of tag) { s.spk = idOf[n]; s.spkLive = true; }
  return Object.keys(votes).length;
}
function liveNames(m) {
  const me = (S.voices || []).find((v) => v.me), out = [], seen = new Set();
  for (const n of [me ? me.name : 'Me', ...(m.attendees || []).map((a) => a.name), ...(m.live || []).map((x) => x.name)]) {
    if (!n || seen.has(n.toLowerCase())) continue; seen.add(n.toLowerCase()); out.push(n);
  }
  return out;
}
function liveSpkHtml(m) {
  const cur = (m.live || []).at(-1)?.name || null;
  return `<p class="small dim lsh">Who's speaking? Tap a name when that person starts talking. Optional: it names the speakers in the transcript.</p>
    <div class="lchips">${liveNames(m).map((n) => `<button class="${cur === n ? 'on' : ''}" data-act="livespk" data-name="${esc(n)}">${esc(n)}</button>`).join('')}<button class="add" data-act="livespkadd">+ Someone else</button>${cur ? '<button class="off" data-act="livespk" data-name="">Not sure</button>' : ''}</div>`;
}
async function liveTap(name, t) {
  const m = S.m; if (!m) return;
  m.live = m.live || [];
  const last = m.live.at(-1);
  if (last && t - last.t < 1) last.name = name; else if (!last || last.name !== name) m.live.push({ t, name });
  await save();
  const c = $('#livespk'); if (c) c.innerHTML = liveSpkHtml(m);
  if (navigator.vibrate) navigator.vibrate(15);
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
    const ok = await transcribeMeeting(m, m.language ? { ...settings, language: m.language } : settings, upd, () => job.stop);
    if (ok) {
      upd({ phase: 'speakers', pct: 0 });
      await detectSpeakers(m, { count: m.keepSpk ? 0 : m.speakerCount || (await expectedSpeakers(m)), neural: settings.neural }, upd);
      restoreSpeakers(m);
      const recognised = await recognise(m, upd);
      applyLiveSpeakers(m);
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
    if (self.crossOriginIsolated && !job.stop && navigator.onLine !== false) m.lastError += '. If this keeps happening, go to Settings on the home screen and set Speed to Single-core.';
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
  const m = S.m; m.speakerCount = count; closeSheet(); toast('Detecting speakers…', 60000);
  m.segments.forEach((s) => delete s.spkManual);
  const keepNames = m.speakers; m.speakers = {};
  const n = await detectSpeakers(m, { count, neural: settings.neural });
  for (let i = 0; i < n; i++) if (keepNames[i] && !/^Speaker \d+$/.test(keepNames[i])) m.speakers[i] = keepNames[i];
  await recognise(m, (st) => { if (st.phase === 'voicemodel') toast(`Downloading voice model… ${Math.round(st.pct * 100)}%`, 60000); });
  applyLiveSpeakers(m);
  await save(); toast(`${n} speaker${n > 1 ? 's' : ''} found`); render();
}

// ---- actions ------------------------------------------------------------------
const actions = {
  tqnext() { tsStep(1); }, tqprev() { tsStep(-1); }, tqclear() { TS.q = ''; TS.i = 0; $('#tq').value = ''; tsApply(false); },
  async new() {
    const m = { id: 'm' + Date.now().toString(36), title: 'Meeting ' + new Date().toLocaleDateString([], { day: 'numeric', month: 'short' }) + ', ' + new Date().toLocaleTimeString([], { timeStyle: 'short' }), createdAt: Date.now(), samples: 0, chunkOffsets: [], duration: 0, segments: [], speakers: {}, slides: [], marks: [], tasks: [], status: 'new' };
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
  // Add a to-do by hand (meeting Tasks tab, or Open tasks with a meeting picker). Marked manual so a new Claude list keeps it.
  async taskadd(el) {
    const local = S.view === 'meeting' && S.m;
    const ms = local ? [S.m] : (await db.listMeetings()).sort((a, b) => b.createdAt - a.createdAt);
    if (!ms.length) return toast('Create a meeting first');
    const m = ms[0], nSlides = getSlides(m).length, dur = m.duration || 0;
    const now = local && audio.src && audio.currentTime > 0 ? fmtTime(audio.currentTime) : '';
    sheet(`<h2>New to-do</h2>
      ${local ? '' : `<p class="small dim" style="margin-bottom:4px">Meeting</p><select id="te-meet" style="width:100%">${ms.map((x) => `<option value="${x.id}">${esc(x.title)}</option>`).join('')}</select>`}
      <p class="small dim" style="margin-bottom:4px">What to do</p>
      <textarea id="te-text" rows="3" style="width:100%"></textarea>
      <p class="small dim" style="margin-bottom:4px">Who should do it (leave empty for you)</p>
      <input type="text" id="te-owner" autocomplete="off">
      ${local && nSlides ? `<p class="small dim" style="margin-bottom:4px">Slide number (empty if it is not about a slide)</p><input type="number" id="te-slide" inputmode="numeric" min="1" max="${nSlides}">` : ''}
      ${local && dur ? `<p class="small dim" style="margin-bottom:4px">Moment in the recording (empty for none)</p><input type="text" id="te-time" inputmode="numeric" placeholder="12:34" value="${now}" autocomplete="off">` : ''}
      <button class="primary wide" data-act="taskaddsave">Add</button>
      <button class="ghost wide" data-act="closesheet">Cancel</button>`);
    setTimeout(() => $('#te-text')?.focus(), 250);
  },
  async taskaddsave() {
    const local = S.view === 'meeting' && S.m;
    const m = local ? S.m : await db.getMeeting($('#te-meet').value); if (!m) return;
    const text = $('#te-text').value.trim(); if (!text) return toast('The task needs some text');
    let t = null;
    const tv = ($('#te-time')?.value || '').trim();
    if (tv) {
      const p = tv.split(/[:.,]/).map((x) => parseInt(x, 10));
      if (!p.length || p.some((x) => !Number.isFinite(x) || x < 0)) return toast('Write the moment as 12:34');
      t = p.reduce((a, x) => a * 60 + x, 0); if (p.length === 1) t *= 60;
      t = Math.min(t, m.duration || t);
    }
    let slide = null;
    if ($('#te-slide')) { const n = parseInt($('#te-slide').value, 10); slide = Number.isFinite(n) && n >= 1 && n <= getSlides(m).length ? n : null; }
    m.tasks = m.tasks || [];
    const id = m.tasks.reduce((a, x) => Math.max(a, x.id), 0) + 1;
    m.tasks.push({ id, text, slide, t, owner: $('#te-owner').value.trim() || null, by: null, quote: null, done: false, manual: true });
    await db.putMeeting(m); closeSheet(); toast('Task added'); render();
  },
  // Tap a task's text to change it (works inside a meeting and in Open tasks).
  async taskedit(el) {
    const local = S.view === 'meeting' && S.m && S.m.id === el.dataset.mid;
    const m = local ? S.m : await db.getMeeting(el.dataset.mid), t = m && (m.tasks || []).find((x) => x.id == el.dataset.id); if (!t) return;
    const nSlides = getSlides(m).length;
    sheet(`<h2>Edit task</h2>
      <textarea id="te-text" rows="4" style="width:100%">${esc(t.text)}</textarea>
      <p class="small dim" style="margin-bottom:4px">Who should do it (leave empty for you)</p>
      <input type="text" id="te-owner" value="${esc(t.owner || '')}" autocomplete="off">
      ${nSlides ? `<p class="small dim" style="margin-bottom:4px">Slide number (empty if it is not about a slide)</p><input type="number" id="te-slide" inputmode="numeric" min="1" max="${nSlides}" value="${t.slide || ''}">` : ''}
      <button class="primary wide" data-act="tasksave" data-mid="${m.id}" data-id="${t.id}">Save</button>
      <button class="wide danger" data-act="taskdel" data-mid="${m.id}" data-id="${t.id}">Delete task</button>
      <button class="ghost wide" data-act="closesheet">Cancel</button>`);
  },
  async tasksave(el) {
    const local = S.view === 'meeting' && S.m && S.m.id === el.dataset.mid;
    const m = local ? S.m : await db.getMeeting(el.dataset.mid), t = m && (m.tasks || []).find((x) => x.id == el.dataset.id); if (!t) return;
    const text = $('#te-text').value.trim(); if (!text) return toast('The task needs some text');
    t.text = text; t.owner = $('#te-owner').value.trim() || null;
    if ($('#te-slide')) { const n = parseInt($('#te-slide').value, 10); t.slide = Number.isFinite(n) && n >= 1 && n <= getSlides(m).length ? n : null; }
    t.edited = true;
    await db.putMeeting(m); closeSheet(); render();
  },
  async taskdel(el) {
    if (!confirm('Delete this task?')) return;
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
  tab(el) { S.tab = el.dataset.tab; render(); window.scrollTo(0, 0); },
  async bplay() { await ensureAudio(); audio.paused ? audio.play() : audio.pause(); },
  pplname(el) {
    const m = S.m, i = +el.dataset.spk;
    sheet(`<h2>Who is this?</h2><p class="small dim">Now: ${esc(spkName(m, i))}. The new name changes the whole transcript of this meeting.</p>
      <input type="text" id="spkname" list="attlist" value="${esc(m.speakers?.[i] && !/^Speaker \d+$/.test(m.speakers[i]) ? m.speakers[i] : '')}" placeholder="Name" autocomplete="off"><datalist id="attlist">${(m.attendees || []).map((a) => `<option value="${esc(a.name || a)}">`).join('')}</datalist>
      <button class="primary wide" data-act="spkrename" data-spk="${i}">Save</button>`);
    setTimeout(() => $('#spkname')?.focus(), 200);
  },
  rename() {
    sheet(`<h2>Meeting name</h2><input type="text" id="nm" value="${esc(S.m.title)}"><button class="primary wide" data-act="rename2">Save</button>`);
  },
  async rename2() { const v = $('#nm').value.trim(); if (v) { S.m.title = v; S.m.titleManual = true; await save(); } closeSheet(); render(); },
  // What takes space on the phone, with a way to free it.
  async storage() {
    sheet('<h2>Storage</h2><p class="small dim">Measuring…</p>');
    const mb = (n) => (!n ? '0 MB' : n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? Math.round(n / 1e6) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB');
    const [models, ms, list] = [await listModels().catch(() => []), await meetingSizes().catch(() => ({ sizes: {}, orphans: { bytes: 0, keys: [] } })), await db.listMeetings()];
    S.orphans = ms.orphans.keys;
    const inUse = new Set([asrModel(settings)]); if (settings.voices || settings.neural) inUse.add('Xenova/wavlm-base-plus-sv');
    const label = (id) => (id === 'Xenova/wavlm-base-plus-sv' ? 'Voice recognition model' : id === 'other' ? 'Other downloaded files' : 'Speech model: ' + id.split('/')[1].replace('whisper-', ''));
    const mTot = models.reduce((n, x) => n + x.bytes, 0);
    const rows = list.map((m) => { const z = ms.sizes[m.id] || { audio: 0, files: 0 }; return { m, n: z.audio + z.files }; }).sort((a, b) => b.n - a.n);
    const meetTot = rows.reduce((n, x) => n + x.n, 0);
    const unused = models.filter((x) => !inUse.has(x.id));
    const COL = ['#1F55D6', '#7C9DEB', '#6A4BC4', '#0E8A7C', '#5E6B0E', '#B5236B'];
    const parts = models.map((x, i) => [label(x.id).replace('Speech model: ', 'Speech · '), x.bytes, COL[i % COL.length]]).concat(meetTot ? [['Meetings', meetTot, '#F7B32B']] : []);
    const all = parts.reduce((n, x) => n + x[1], 0) + (ms.orphans.bytes || 0);
    const R = 62, C = 2 * Math.PI * R; let off = 0;
    const arcs = parts.map(([, v, c]) => { const l = all ? (C * v) / all : 0; const a = `<circle cx="80" cy="80" r="${R}" fill="none" stroke="${c}" stroke-width="18" stroke-dasharray="${Math.max(0, l - 3).toFixed(1)} ${C.toFixed(1)}" stroke-dashoffset="${(-off).toFixed(1)}" transform="rotate(-90 80 80)"/>`; off += l; return a; }).join('');
    const tot = mb(all).split(' ');
    sheet(`<div class="menubody"><h2>Storage</h2>
      <div class="stdonut"><span class="string"><svg width="160" height="160" viewBox="0 0 160 160" aria-hidden="true"><circle cx="80" cy="80" r="${R}" fill="none" stroke="#E9ECF2" stroke-width="18"/>${arcs}</svg><span><b>${tot[0]}</b><small>${tot[1] || ''} in total</small></span></span>
        <div class="stleg">${parts.map(([n, v, c]) => `<span><i style="background:${c}"></i><span>${esc(n)}</span><b>${mb(v)}</b></span>`).join('') || '<span>Nothing stored yet</span>'}</div></div>
      <div class="mgtitle">MODELS · DOWNLOADED AGAIN WHEN NEEDED</div>
      <div class="mgroup">${models.length ? models.map((x, i) => `<div class="mrow"><span class="mic2" style="background:${COL[i % COL.length]}">${MI.wave}</span><span class="mtx"><b>${esc(label(x.id).replace('Speech model: ', 'Speech · '))}</b><small>${mb(x.bytes)}${inUse.has(x.id) ? ' · in use' : ''}</small></span><button class="stdel" data-act="modeldel" data-id="${esc(x.id)}" aria-label="Delete">${MI.bin}</button></div>`).join('') : '<div class="mrow"><span class="mtx"><small>None downloaded.</small></span></div>'}</div>
      ${unused.length ? `<button class="vme" data-act="modeldel" data-id="${esc(unused.map((x) => x.id).join(','))}">Delete the ${unused.length} I am not using (${mb(unused.reduce((n, x) => n + x.bytes, 0))})</button>` : ''}
      <div class="mgtitle">MEETINGS · ${mb(meetTot)}</div>
      <div class="mgroup">${rows.length ? rows.slice(0, 30).map((x) => { const au = !x.m.textOnly && (ms.sizes[x.m.id]?.audio || 0) > 0; return `<div class="mrow" role="button" data-act="open" data-id="${x.m.id}"><span class="mic2 disk" style="background:#F7B32B">${MI.doc}</span><span class="mtx"><b>${esc(x.m.title)}</b><small>${x.m.textOnly ? 'Text only' : au ? 'With audio' : 'No audio'}</small></span><span class="mval">${mb(x.n)}</span>${au ? `<button class="stslim" data-act="slimask" data-id="${x.m.id}" aria-label="Remove audio">${MI.mute}Audio</button>` : '<span class="mchev">›</span>'}</div>`; }).join('') : '<div class="mrow"><span class="mtx"><small>No meetings yet.</small></span></div>'}</div>
      ${ms.orphans.bytes > 1e5 ? `<button class="vme" data-act="orphandel">Clear ${mb(ms.orphans.bytes)} left over from deleted or interrupted imports</button>` : ''}
      <p class="small dim mnote">Remove audio keeps the transcript, speakers, tasks, slides and photos, and deletes the recording for good. To delete a whole meeting, swipe it left on the Meetings list.</p></div>`);
  },
  async modeldel(el) { await deleteModels(el.dataset.id.split(',')); resetWorker('stopped'); toast('Deleted'); actions.storage(); },
  async orphandel() { await deleteOrphans(S.orphans || []); toast('Cleared'); actions.storage(); },
  // Same as "Remove audio, keep text" in a meeting's menu, but straight from the Storage list.
  async slimask(el) {
    const m = await db.getMeeting(el.dataset.id); if (!m) return;
    sheet(`<h2>Remove the audio of "${esc(m.title)}"?</h2>
      <p class="small"><b>Kept:</b> the transcript, who said what, the to-do list, the slides and slide photos.</p>
      <p class="small"><b>Gone for good:</b> the recording. No more playback, no tap-to-hear on a line or task, no transcribing or detecting speakers again, and no saving or checking voices from this meeting.</p>
      <button class="wide danger" data-act="slimdo" data-id="${m.id}">Remove the audio</button>
      <button class="wide" data-act="storage">Cancel</button>`);
  },
  async slimdo(el) {
    const id = el.dataset.id, m = await db.getMeeting(id); if (!m) return;
    if ((S.job && S.job.id === id) || (S.rec && S.m && S.m.id === id)) return toast('Wait for the recording or processing of that meeting to finish first');
    if (P.id === id) unloadAudio();
    await db.removeAudio(id);
    m.textOnly = true; delete m.origAudio; delete m.origBytes; await db.putMeeting(m);
    if (S.m && S.m.id === id) Object.assign(S.m, { textOnly: true }), delete S.m.origAudio, delete S.m.origBytes;
    toast('Audio removed, text kept'); render(); actions.storage();
  },
  slim() {
    sheet(`<h2>Remove audio, keep text?</h2>
      <p class="small"><b>Kept:</b> the transcript, who said what, the to-do list, the slides and slide photos, and which slide each line belongs to.</p>
      <p class="small"><b>Gone for good:</b> the recording. You can no longer play it, tap a line or a task to hear that moment, transcribe it again, re-run speaker detection, or save a voice from this meeting. Check the transcript and the speaker names first, because you cannot listen back to fix them later.</p>
      <p class="small dim">Voices you already saved stay saved. But the Voices check uses clips from meetings that still have their audio, so check the voices from this meeting first if you want to.</p>
      <p class="small dim">${ANDROID ? 'If the recording came from your recorder app, the original is still there unless you delete it.' : 'If the recording came from Voice Memos, the original is still in Voice Memos or Files unless you delete it there.'}</p>
      <button class="wide danger" data-act="slim2">Remove the audio</button>
      <button class="wide" data-act="closesheet">Cancel</button>`);
  },
  // ---- Google Drive sync ----
  syncsheet() { syncSheet(); },
  async syncstart() {
    const inp = $('#syncid');
    if (inp) { const v = inp.value.trim(); if (!/\.apps\.googleusercontent\.com$/.test(v)) return toast('That does not look like a Google client ID. It ends in .apps.googleusercontent.com', 4000); setSync({ clientId: v }); }
    if (S.rec || S.job) return toast('Wait for recording or processing to finish first');
    setSync({ on: true }); signIn();
  },
  async syncnow() {
    if (!syncState().signedIn) { if (S.rec || S.job) return toast('Wait for recording or processing to finish first'); const st = syncState(); return signIn({ silent: st.signedInOnce && !st.error }); }
    try {
      const r = await syncNow({ progress: (p) => { const e = $('#syncprog'); if (e) e.textContent = `Syncing… ${Math.round(p * 100)}%`; } });
      if (r) toast(r.up + r.down + r.deleted ? `Synced: ${r.up} sent, ${r.down} received${r.deleted ? `, ${r.deleted} deleted` : ''}` : 'Everything is up to date', 2500);
    } catch (e) { console.error(e); if (!(e instanceof NeedSignInError)) toast('Sync failed: ' + e.message, 5000); }
    if (!$('#sheet').hidden && $('#syncprog')) syncSheet();
  },
  syncaudio(el) { const on = el.type === 'checkbox' ? el.checked : el.value === '1'; setSync({ audio: on }); if (on && syncState().signedIn) actions.syncnow(); else syncSheet(); },
  syncoff() { if (!confirm('Stop syncing on this device? Your meetings stay on this device and in Google Drive.')) return; setSync({ on: false }); syncSheet(); },
  async syncaudio1() {
    if (!syncState().on) return toast('Turn on Google Drive sync first (Menu > Settings)');
    if (!syncState().signedIn) return signIn();
    toast('Downloading the audio…', 60000);
    try { const ok = await fetchAudio(S.m.id); toast(ok ? 'Audio downloaded' : 'The audio is not in Google Drive yet. Turn on "Sync audio" on the device that recorded it', 5000); }
    catch (e) { console.error(e); toast('Could not download the audio: ' + e.message, 5000); }
  },
  async slim2() {
    const m = S.m; if (S.job && S.job.id === m.id) return toast('Wait for processing to finish first');
    unloadAudio(); await db.removeAudio(m.id);
    m.textOnly = true; delete m.origAudio; delete m.origBytes; await save(); closeSheet(); render(); toast('Audio removed, text kept');
  },
  async voicecheck(el) {
    const v = (await db.listVoices()).find((x) => x.id === el.dataset.id); if (!v) return;
    if (S.job) return toast('Wait for the current processing to finish');
    const items = await reviewClips(v);
    if (!items.length) return sheet(`<h2>Nothing to check for ${esc(v.name)} yet</h2><p class="small dim">Clips come from meetings where the app named a speaker ${esc(v.name)}, or nearly did, and whose audio is still on this phone. Import or record a meeting with ${esc(v.name)} in it, then come back.</p><button class="primary wide" data-act="closesheet">OK</button>`);
    audio.pause();
    S.vc = { v, items, i: 0, ans: [], url: null };
    await vcShow();
  },
  vcplay() { vcAudio.currentTime = 0; vcAudio.play().catch(() => toast('Could not play this clip')); },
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
    sheet(`<div class="menubody"><div class="syhero"><span class="syc">${MI.box}</span></div><div class="sytitle"><b>Back up or restore</b><p>One file with your ${list.length} meeting${list.length === 1 ? '' : 's'}, tasks, slides, photos and saved voices. Save it to Files or iCloud Drive. Models are left out, they download again.</p></div>
      <div class="mgroup">${pAct('backup2', 'box', 'Back up without audio', 'Small and quick. Restored meetings are text only')}
      ${aBytes > 1e5 ? pAct('backup2', 'wave', `Back up with audio`, `About ${sz}. Keep the app open while it runs`, '', 'data-audio="1"') : ''}
      ${pAct('restore', 'redo', 'Restore from a backup file')}</div>
      <button class="sylink" data-act="closesheet">Close</button></div>`);
  },
  async backup2(el) {
    if (S.job || S.rec) return toast('Wait for the recording or processing to finish first');
    const audioToo = !!el.dataset.audio;
    sheet(`<h2>Making the backup</h2><p class="small dim" id="bkprog">Starting…</p>`);
    try {
      await wake.on();
      const r = await makeBackup({ audio: audioToo }, (p) => { const e = $('#bkprog'); if (e) e.textContent = `${Math.round(p * 100)}%`; });
      const d = new Date(), name = `meeting-notes-backup-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}${audioToo ? '-with-audio' : ''}.zip`;
      S.backupFile = new File([r.blob], name, { type: 'application/zip' });
      const mb = S.backupFile.size >= 1e6 ? Math.round(S.backupFile.size / 1e6) + ' MB' : Math.max(1, Math.round(S.backupFile.size / 1e3)) + ' KB';
      sheet(`<h2>Backup ready</h2><p class="small">${r.meetings} meeting${r.meetings === 1 ? '' : 's'} and ${r.voices} saved voice${r.voices === 1 ? '' : 's'}, ${mb}.</p>
        <button class="primary wide" data-act="backupsave">${ANDROID ? 'Save or share it' : 'Save it to Files'}</button>
        <p class="small dim">${ANDROID ? 'In the share sheet choose Drive, or Files to keep it on the phone.' : 'In the share sheet choose Save to Files, then iCloud Drive or On My iPhone.'} The backup is not kept inside the app, so it is gone if you close this without saving.</p>
        <button class="ghost wide" data-act="closesheet">Close</button>`);
    } catch (e) { console.error(e); closeSheet(); toast('Could not make the backup: ' + e.message, 6000); }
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
    if (S.job || S.rec) return toast('Wait for the recording or processing to finish first');
    sheet(`<h2>Restoring</h2><p class="small dim" id="bkprog">Starting…</p>`);
    try {
      await wake.on();
      const r = await restoreBackup(f, { replace: !!el.dataset.replace }, (p) => { const e = $('#bkprog'); if (e) e.textContent = `${Math.round(p * 100)}%`; });
      S.restoreFile = null; if (S.view !== 'home') { unloadAudio(); S.m = null; S.view = 'home'; } render();
      sheet(`<h2>Restore finished</h2><p class="small">${r.added} meeting${r.added === 1 ? '' : 's'} added${r.replaced ? `, ${r.replaced} replaced` : ''}${r.kept ? `, ${r.kept} already on this phone left as they were` : ''}. ${r.voices} saved voice${r.voices === 1 ? '' : 's'} added.</p><button class="primary wide" data-act="closesheet">OK</button>`);
    } catch (e) { console.error(e); closeSheet(); toast('Could not restore: ' + e.message, 6000); }
    finally { wake.off(); }
  },
  menu() {
    const m = S.m, has = (m.segments || []).length > 0, can = has && !m.textOnly;
    const dur = m.duration || (m.samples || 0) / SR, nSp = spkIds(m).length, nT = (m.tasks || []).length;
    const cur = m.speakerCount || 0;
    sheet(`<div class="menubody"><div class="phero">
      <b class="pht">${esc(m.title)}</b>
      <div class="pstats"><span><b>${dur ? fmtTime(dur) : '–'}</b><small>${dur ? 'length' : 'not recorded'}</small></span><span><b>${nSp}</b><small>speaker${nSp === 1 ? '' : 's'}</small></span><span><b>${nT}</b><small>task${nT === 1 ? '' : 's'}</small></span></div>
      ${can ? `<div class="phl">WRONG NUMBER OF SPEAKERS?</div><div class="pchips">${[0, 1, 2, 3, 4, 5, 6].map((n) => `<button class="${cur === n ? 'on' : ''}" data-act="spkcount" data-n="${n}">${n || 'Auto'}</button>`).join('')}</div>` : ''}</div>
      <div class="plist">
      ${m.samples && !m.textOnly && !S.rec ? pAct('retranscribe', 'redo', has ? 'Change language, transcribe again' : 'Transcribe', `Now: ${esc(langName(m.language || settings.language))}`) : ''}
      ${has ? pAct('copytranscript', 'copy', 'Copy transcript', 'Paste it into Claude or your notes') : ''}
      ${m.samples && !m.textOnly ? pAct('hear', 'ear', 'Check audio', 'Play 20 s as the app hears it') : ''}
      ${has && m.samples && !m.textOnly ? pAct('slim', 'mute', 'Remove audio, keep text', 'Frees space. Playback stops working') : ''}
      ${pAct('delete', 'bin', 'Delete meeting', '', 'danger')}</div></div>`);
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
    toast(`Playing 20 s from ${fmtTime(t)} as the app hears it`, 4000);
    await a.play();
  },
  spkcount(el) { redoSpeakers(+el.dataset.n); },
  retranscribe() {
    const m = S.m, cur = m.language || settings.language;
    if (S.job) return toast('Wait for processing to finish first');
    sheet(`<h2>Which language is this meeting in?</h2><p class="small dim">The app transcribes it again in the language you pick. The current transcript is replaced; speaker names you picked while recording are kept.</p>
      <div class="langlist">${LANGS.map(([k, l]) => `<button class="${k === cur ? 'primary' : ''}" data-act="retranscribe2" data-lang="${k}"><span>${l}</span>${k === cur ? '<small>Now</small>' : ''}</button>`).join('')}</div>`);
  },
  async retranscribe2(el) {
    const m = S.m, lang = el.dataset.lang;
    if ((m.segments || []).length && !confirm(`Transcribe again in ${langName(lang)}? The current transcript will be replaced.`)) return;
    if (S.job) return toast('Wait for processing to finish first');
    m.language = lang; closeSheet(); m.segments = []; m.transcribedSamples = 0; m.speakers = {}; delete m.transcriptSource; delete m.approxTimes; await save(); S.tab = 'record'; processMeeting(); },
  async copytranscript() { await copy((S.m.segments || []).map((s) => `[${fmtTime(s.start)}] ${spkName(S.m, s.spk)}: ${s.text}`).join('\n')); closeSheet(); },
  async delete() { if (!confirm('Delete this meeting, its recording and its tasks?')) return; if (S.job && S.job.id === S.m.id) S.job.stop = true; closeSheet(); unloadAudio(); await db.deleteMeeting(S.m.id); S.m = null; S.view = 'home'; render(); },

  rec: startRec, stop: stopRec,
  snap: openCamera,
  'slide+'() { stepSlide(1); }, 'slide-'() { stepSlide(-1); },
  recpick() { if (!S.rec || !hasDeck(S.m)) return; sheet(`<h2>Which slide are you on?</h2>${pagePick(S.m.slides, 'recpick2', '', S.curSlide)}`); },
  recpick2(el) { closeSheet(); if (S.rec) stepSlide(+el.dataset.n - (S.curSlide || 0)); },
  deck() {
    sheet(`<h2>Add the deck</h2>
      <button class="primary wide" data-act="deckfile">Choose a file (PDF or PowerPoint)</button>
      <button class="wide" data-act="deckpaste">Paste a deck I copied</button>
      <p class="small dim">To paste: in Messages, long-press the presentation and tap Copy, then come back here.</p>
      <button class="ghost wide" data-act="closesheet">Cancel</button>`);
  },
  deckfile() { closeSheet(); $('#file-deck').click(); },
  // First ask the browser for the clipboard directly; if it will not hand over a file, show a box to paste into.
  async deckpaste() {
    let files = [];
    try {
      for (const it of await navigator.clipboard.read()) for (const t of it.types) {
        if (/pdf|presentationml|^image\//.test(t)) { const b = await it.getType(t); files.push(new File([b], /pdf/.test(t) ? 'Pasted deck.pdf' : /presentationml/.test(t) ? 'Pasted deck.pptx' : 'pasted.png', { type: t })); break; }
      }
    } catch {}
    if (files.length && (await usePasted(files))) return;
    pasteZone();
  },
  audiofile() { S.appendFile = false; $('#file-audio').click(); },
  addmore() {
    const m = S.m;
    sheet(`<h2>Add more recording</h2>
      <p class="small dim">The new audio is added after the ${fmtTime(m.duration)} already in this meeting. Your transcript, speaker names, tasks and slides stay, and only the new part is transcribed.</p>
      <button class="primary wide" data-act="rec">Record more now</button>
      <button class="wide" data-act="audiomore">Add another audio file</button>
      <button class="ghost wide" data-act="closesheet">Cancel</button>`);
  },
  audiomore() { closeSheet(); S.appendFile = true; $('#file-audio').click(); },
  async sample() {
    toast('Downloading sample…', 30000);
    const r = await fetch('https://huggingface.co/datasets/Xenova/transformers.js-docs/resolve/main/jfk.wav');
    if (!r.ok) throw new Error('sample download failed');
    await importAudioFile(S.m, new File([await r.blob()], 'sample.wav'), (t) => toast(t, 60000));
    render(); processMeeting();
  },
  process() { closeSheet(); return processMeeting(); },
  async install() { const p = installPrompt; if (!p) return; installPrompt = null; p.prompt(); try { await p.userChoice; } catch {} render(); },
  pastetranscript() {
    sheet(`<h2>Paste the transcript</h2><p class="small dim">${ANDROID ? 'For example from your recorder app: open the recording, show its transcript, copy the text (or share it straight to Meetings).' : 'For example from Voice Memos: open the recording, tap •••, View Transcript, then Copy Transcript.'} Without times in the text, each line gets an approximate time.</p>
      <textarea id="pasted" placeholder="Paste the transcript text"></textarea>
      <div class="row"><button data-act="pastetranscript1">Paste</button><button class="primary grow" data-act="pastetranscript2">Use this transcript</button></div>`);
  },
  async pastetranscript1() { try { $('#pasted').value = await navigator.clipboard.readText(); } catch { toast('Long-press in the box and choose Paste'); } },
  async pastetranscript2() {
    const txt = $('#pasted').value.trim(); if (txt.length < 20) return toast('Paste the transcript first');
    const m = S.m; closeSheet(); toast('Placing the text on the recording…', 60000);
    const r = await alignPastedText(m, txt);
    if (!r.segments.length) return toast('Could not read that text', 4000);
    if (S.job && S.job.id === m.id) { S.job.stop = true; resetWorker('stopped'); }
    m.segments = r.segments; m.transcribedSamples = m.samples; m.transcriptSource = 'pasted'; m.approxTimes = r.approx; m.speakers = {}; m.lastError = null;
    await db.putMeeting(m);
    toast(`${r.segments.length} lines added. Detecting speakers…`, 4000);
    setTimeout(() => processMeeting(), S.job ? 600 : 0);
  },
  stopjob() { wake.off(); if (S.job) { S.job.stop = true; resetWorker('stopped'); toast('Paused. Tap Transcribe to continue from here.'); } },

  jump(el) { jump(+el.dataset.t); },
  segspk(el) {
    const m = S.m, s = m.segments.find((x) => x.id == el.dataset.id); if (!s) return;
    const pick = el.dataset.sent === undefined ? null : +el.dataset.sent; // null = the whole bubble
    const ids = [...new Set([...Object.keys(m.speakers || {}).map(Number), ...m.segments.map((x) => x.spk)])].sort((a, b) => a - b);
    const sents = sentencesOf(s.text);
    const sc = {}; for (const x of (m.voiceAll || {})[s.spk] || []) sc[x.name.toLowerCase()] = x.score;
    const sdata = pick === null ? '' : `data-sent="${pick}"`;
    const pbar = (n) => { const v = sc[String(n).toLowerCase()]; return v === undefined ? '<span class="wsno">No saved voice</span>' : `<span class="wsbar"><span><i style="width:${Math.max(3, Math.round(v * 100))}%"></i></span><b>${Math.round(v * 100)}%</b></span>`; };
    sheet(`<div class="menubody whosaid"><h2>Who said this?</h2>
      ${sents.length > 1 ? `<p class="small dim">Tap one sentence to change only that sentence, or keep the whole bubble selected.</p>
        <div class="sentpick"><button class="${pick === null ? 'on' : ''}" data-act="segspk" data-id="${s.id}">Whole bubble</button>
        ${sents.map((t, i) => `<button class="${pick === i ? 'on' : ''} sent" data-act="segspk" data-id="${s.id}" data-sent="${i}">${esc(t)}</button>`).join('')}</div>` : `<div class="wsquote">“${esc(s.text)}”<small>${fmtTime(s.start)} · now: ${esc(spkName(m, s.spk))}</small></div>`}
      ${(() => {
        const mine = spkName(m, s.spk).toLowerCase();
        const cand = new Map();
        for (const v of S.voices || []) cand.set(v.name.toLowerCase(), v.name);
        for (const a of m.attendees || []) if (!cand.has(a.name.toLowerCase())) cand.set(a.name.toLowerCase(), a.name);
        const list = [...cand].filter(([k]) => k !== mine).sort((x, y) => (sc[y[0]] ?? -1) - (sc[x[0]] ?? -1));
        return list.length ? `<div class="mgtitle" id="spkpickt">WHO IS ${esc(spkName(m, s.spk)).toUpperCase()}? TAP TO NAME ALL THEIR LINES</div>
          <div id="spkpicks">${list.map(([k, n], j) => `<button class="spkchip ${j === 0 && sc[k] !== undefined ? 'best' : ''}" data-act="spkpick" data-spk="${s.spk}" data-name="${esc(n)}"><span class="vav c${[...k].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % 6}">${esc(initials(n))}</span><span class="spkn">${esc(n)}</span>${sc[k] !== undefined ? `<span class="spkpc">${Math.round(sc[k] * 100)}%</span>` : ''}</button>`).join('')}</div>` : '';
      })()}
      <div class="mgtitle">${(S.voices || []).length ? 'OR MOVE THIS LINE TO ANOTHER SPEAKER' : 'PEOPLE IN THIS MEETING'}</div>
      ${ids.map((i) => `<button class="wsp c${i % 6} ${i === s.spk ? 'on' : ''}" data-act="spkset" data-id="${s.id}" data-spk="${i}" ${sdata}><span class="vav">${esc(initials(spkName(m, i)))}</span><span class="mtx"><b>${esc(spkName(m, i))}</b>${pbar(spkName(m, i))}</span></button>`).join('')}
      <div class="wsacts"><button data-act="spkset" data-id="${s.id}" data-spk="new" ${sdata}>${MI.plus}New person</button><button data-act="wsmore">${MI.pen}Rename</button><button data-act="wsmore">${MI.wave}Remember</button></div>
      <details id="wsdet" style="margin-top:12px"><summary class="small dim" style="padding:8px 0">Rename ${esc(spkName(m, s.spk))} or remember this voice</summary>
      <div class="row"><input type="text" id="spkname" list="attlist" value="${esc(spkName(m, s.spk))}"><datalist id="attlist">${(m.attendees || []).map((a) => `<option value="${esc(a.name)}">`).join('')}</datalist><button class="primary" data-act="spkrename" data-spk="${s.spk}">Save</button></div>
      ${m.voiceScore?.[s.spk] ? `<p class="small dim">Recognised from your saved voices (${Math.round(m.voiceScore[s.spk] * 100)}% match).</p>` : m.voiceNear?.[s.spk] ? `<p class="small dim">Closest saved voice: ${esc(m.voiceNear[s.spk].name)} (${Math.round(m.voiceNear[s.spk].score * 100)}% alike). The app does not name other people by itself: tap a name above to confirm.</p>` : ''}
      ${m.voiceError ? `<p class="small dim">Voice recognition failed: ${esc(m.voiceError)}</p>` : ''}
      <p class="small dim" id="voicediag">Voice read-out: ${!settings.voices ? 'recognising saved voices is switched off (four-dot menu, Voices).' : !m.voiceRun ? 'saved voices have not been compared for this meeting since the last update. Choose a speaker count in the ⋯ menu to run it.' : !(m.voiceAll || {})[s.spk] ? `no usable voice sample for this speaker. Compared against: ${esc(m.voiceRun.voices.join(', ') || 'no saved voices')}.` : esc(m.voiceAll[s.spk].sort((x, y) => y.score - x.score).map((x) => `${x.name} ${Math.round(x.score * 100)}%${x.blocked ? ' (ruled out by a "no" in the voice check)' : ''}`).join(', ')) + (m.speakerGuess?.[s.spk] ? '. Named as the only listed person left.' : '.')}</p>
      <button class="wide" data-act="spkremember" data-spk="${s.spk}">Remember this voice for future meetings</button>
      <button class="wide" data-act="spkremember" data-spk="${s.spk}" data-me="1">This is me: remember my voice</button></details></div>`);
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
    await save(); closeSheet(); render(); toast(`Named ${name}`);
  },
  async spkrename(el) { const v = $('#spkname').value.trim(); if (v) { S.m.speakers = S.m.speakers || {}; S.m.speakers[el.dataset.spk] = v; await save(); } closeSheet(); render(); },
  async spkremember(el) {
    if (S.m.textOnly) return toast('The audio of this meeting was removed, so its voices cannot be saved');
    const m = S.m, spk = +el.dataset.spk, me = el.dataset.me === '1';
    let name = $('#spkname').value.trim();
    if (!name || /^Speaker \d+$/.test(name)) { if (me) name = 'Me'; else return toast('Type the person\'s name first'); }
    closeSheet(); toast('Saving voice…', 120000);
    try {
      await wake.on();
      const v = await rememberSpeaker(m, spk, name, me, (st) => { if (st.phase === 'voicemodel') toast(`Downloading voice model… ${Math.round(st.pct * 100)}%`, 120000); });
      m.speakers[spk] = v.name; await save();
      toast(`${v.name}'s voice is saved for future meetings`, 3500);
    } catch (e) { console.error(e); resetWorker(); toast('Could not save the voice: ' + e.message, 6000); }
    finally { try { localStorage.removeItem('crumb'); } catch {} if (!S.rec && !S.job) wake.off(); }
    render();
  },
  voiceme() {
    S.menuTab = 'voices';
    sheet(`<div class="menubody"><h2>Add my voice</h2><p class="small dim" style="font-weight:400;margin-top:-4px">Tap Start, then read the card aloud at your normal pace, phone held as in a meeting.</p>
      <label class="vnamerow"><span class="mtx"><small>Your name</small></span><input type="text" id="vname" value="Me" placeholder="Your name"></label>
      <div class="readcard"><span>READ THIS</span><p>“This morning I went through the numbers for the third quarter. Then I called the team to plan next week, and we agreed to share the deck by Friday, after one more review of the slides.”</p></div>
      <div class="vprog"><span><i id="vfill"></i></span><b><span id="vtimer">15</span> s left</b></div>
      <div class="meter vlevel"><i id="vmeter"></i></div>
      <button class="vme" data-act="voicerec">${ICON.mic}Start</button></div>`);
  },
  async voicerec(el) {
    const name = $('#vname').value.trim() || 'Me';
    el.disabled = true; el.textContent = 'Listening…';
    try {
      const pcm = await captureSnippet(15, (left, lvl) => { const t = $('#vtimer'), mt = $('#vmeter'), f = $('#vfill'); if (f) f.style.width = Math.min(100, ((15 - left) / 15) * 100) + '%'; if (t) t.textContent = Math.ceil(left); if (mt) mt.style.width = Math.min(100, lvl * 160) + '%'; });
      el.textContent = 'Saving…'; toast('Analysing your voice…', 120000);
      await enrollSample(name, pcm, true, (st) => { if (st.phase === 'voicemodel') toast(`Downloading voice model… ${Math.round(st.pct * 100)}%`, 120000); });
      toast('Your voice is saved', 3000);
    } catch (e) { console.error(e); resetWorker(); toast('Could not save the voice: ' + e.message, 6000); }
    finally { try { localStorage.removeItem('crumb'); } catch {} }
    closeSheet(); render(); homeMenu('voices');
  },
  async voicedel(el) { if (!confirm('Remove this saved voice?')) return; await db.deleteVoice(el.dataset.id); render(); homeMenu('voices'); },
  homemenu() { homeMenu(); },
  menutab(el) { homeMenu(el.dataset.tab); },
  async voicerename(el) {
    const v = (await db.listVoices()).find((x) => x.id === el.dataset.id); if (!v) return;
    sheet(`<h2>Rename ${esc(v.name)}</h2><p class="small dim">The new name is used in new meetings, and replaces ${esc(v.name)} in meetings already on this phone.</p>
      <input type="text" id="vrname" value="${esc(v.name)}" placeholder="Name" autocomplete="off">
      <div class="row" style="margin-top:12px"><button class="grow" data-act="homemenu">Cancel</button><button class="primary grow" data-act="voicerename2" data-id="${v.id}">Save</button></div>`);
    const inp = $('#vrname'); inp.focus(); inp.select();
  },
  async voicerename2(el) {
    const v = (await db.listVoices()).find((x) => x.id === el.dataset.id); if (!v) return;
    const name = $('#vrname').value.trim(); const old = v.name;
    if (!name) return toast('Type a name');
    if (name !== old) {
      v.name = name; await db.putVoice(v);
      let n = 0;
      for (const m of await db.listMeetings()) {
        let ch = false;
        for (const k of Object.keys(m.speakers || {})) if (m.speakers[k] === old) { m.speakers[k] = name; ch = true; }
        for (const a of m.attendees || []) if (a.voiceId === v.id || a.name === old) { a.name = name; ch = true; }
        if (ch) { await db.putMeeting(m); n++; if (S.m?.id === m.id) S.m = m; }
      }
      toast(n ? `Renamed to ${name} in ${n} meeting${n === 1 ? '' : 's'}` : `Renamed to ${name}`, 3000);
    }
    render(); homeMenu('voices');
  },
  async plan() {
    await actions.new();
    S.m.title = 'Upcoming meeting'; S.m.planned = true; await save(); render();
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
    if (!slides.length) return toast('Import the deck or snap slide photos first');
    const cur = S.m.segments.find((x) => x.id == el.dataset.id);
    sheet(`<h2>Which slide is this line about?</h2>${pagePick(slides, 'segslide2', `data-id="${el.dataset.id}"`, cur && cur.slide)}
      <p class="small dim">The following lines follow along until the next slide change.</p>`);
  },
  async segslide2(el) { const s = S.m.segments.find((x) => x.id == el.dataset.id); s.slide = +el.dataset.n; s.slideManual = true; linkSlides(S.m); await save(); closeSheet(); render(); },

  viewslide(el) {
    const m = S.m, n = +el.dataset.n, s = getSlides(m).find((x) => x.n === n);
    const first = hasDeck(m) ? m.slideFirst?.[n] : s?.t;
    const ts = (m.tasks || []).filter((t) => t.slide === n);
    sheet(`<h2>Slide ${n}${s && s.source !== 'photo' ? ': ' + esc(s.title) : ''}</h2>${s ? (s.img ? `<img class="full" data-blob="${s.img}" alt="">` : `<div class="card small" style="white-space:pre-line">${esc(s.text)}</div>`) : '<p class="dim">No image for this slide.</p>'}
      ${first !== undefined ? `<button class="primary wide" data-act="jumpclose" data-t="${first}">▶ Play from ${fmtTime(first)}</button>` : ''}
      ${ts.map((t) => `<div class="task"><div class="grow">${esc(t.text)}</div>${t.t !== null ? `<button class="jump" data-act="jumpclose" data-t="${Math.max(0, t.t - 3)}">▶ ${fmtTime(t.t)}</button>` : ''}</div>`).join('')}
      ${s && s.source === 'photo' ? `<button class="wide" data-act="viewsnap" data-t="${s.t}">Move or delete this photo</button>` : ''}`);
  },
  jumpclose(el) { closeSheet(); jump(+el.dataset.t); },
  viewsnap(el) {
    const m = S.m, k = m.marks.find((x) => x.img && x.t == el.dataset.t); if (!k) return;
    sheet(`<h2>Photo at ${fmtTime(k.t)}</h2><img class="full" data-blob="${k.img}" alt="">
      ${S.rec || m.textOnly ? '' : `<button class="primary wide" data-act="jumpclose" data-t="${k.t}">▶ Play from here</button>
        <p class="small dim">Wrong moment? Play the recording to where this slide comes up, pause, then:</p>
        <button class="wide" data-act="snapmove" data-t="${k.t}">Move this photo to ${fmtTime(audio.currentTime || 0)}</button>
        ${m.marks.filter((x) => x.img).length > 1 ? `<button class="wide" data-act="snapmove" data-t="${k.t}" data-all="1">Move it there and shift all photos by the same amount</button>` : ''}`}
      ${hasDeck(m) ? `<p class="small dim">Which slide of the deck is this?</p>${pagePick(m.slides, 'snapslide', `data-t="${k.t}"`, k.slide)}` : ''}
      <button class="wide danger" data-act="snapdel" data-t="${k.t}">Delete photo</button>`);
  },
  async snapmove(el) {
    const m = S.m, k = m.marks.find((x) => x.img && x.t == el.dataset.t); if (!k) return;
    const d = (audio.currentTime || 0) - k.t;
    for (const x of m.marks) if (x === k || (el.dataset.all && x.img)) x.t = Math.max(0, Math.min(m.duration, x.t + d));
    m.marks.sort((a, b) => a.t - b.t); linkSlides(m); await save(); closeSheet(); render(); toast('Photo moved');
  },
  addphotos() { $('#file-photos').click(); },
  prephotos() { $('#file-photos').click(); },
  livespk(el) { if (S.rec) liveTap(el.dataset.name || null, S.rec.seconds); },
  livespkadd() {
    if (!S.rec) return;
    S.liveT = S.rec.seconds; // the person started talking now, not when the name is typed
    const have = new Set(liveNames(S.m).map((n) => n.toLowerCase()));
    const vs = (S.voices || []).filter((v) => !v.me && !have.has(v.name.toLowerCase()));
    sheet(`<h2>Who's speaking?</h2>${vs.length ? `<div class="lchips">${vs.map((v) => `<button data-act="livespkadd2" data-name="${esc(v.name)}">${esc(v.name)}</button>`).join('')}</div>` : ''}
      <div class="row" style="margin-top:12px"><input type="text" id="livename" placeholder="Name" autocomplete="off"><button class="primary" data-act="livespkadd2">Add</button></div>`);
    setTimeout(() => $('#livename')?.focus(), 50);
  },
  async livespkadd2(el) {
    const m = S.m, name = (el.dataset.name || $('#livename')?.value || '').trim(); if (!name) return;
    m.attendees = m.attendees || [];
    const v = (S.voices || []).find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!m.attendees.some((a) => a.name.toLowerCase() === name.toLowerCase()) && !(v && v.me)) m.attendees.push(v ? { name: v.name, voiceId: v.id } : { name });
    closeSheet();
    await liveTap(v ? v.name : name, S.rec ? S.liveT ?? S.rec.seconds : 0);
  },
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
  async pastereply() { try { $('#reply').value = await navigator.clipboard.readText(); } catch { toast('Long-press in the box and choose Paste'); } },
  async parsereply() {
    const txt = $('#reply').value.trim(); if (!txt) return toast('Paste Claude\'s reply first');
    const prev0 = S.m.tasks || [], prev = prev0.filter((x) => !x.manual); S.m.tasks = [];
    const tasks = parseReply(txt, S.m);
    if (!tasks.length) { S.m.tasks = prev0; return toast('Could not find tasks in that text. Copy Claude\'s whole reply and try again.', 4500); }
    if (prev.length && !confirm(`Replace the current ${prev.length} tasks with ${tasks.length} new ones? Tasks you wrote by hand stay.`)) { S.m.tasks = prev0; return; }
    const ct = titleFromReply(txt); if (ct && !S.m.titleManual) { S.m.title = ct; S.m.titleFrom = 'claude'; }
    S.m.tasks = withManual(prev0, tasks); await save(); toast(tasks.length + ' tasks created'); render(); window.scrollTo(0, 0);
  },
  async toggle(el) { const t = S.m.tasks.find((x) => x.id == el.dataset.id); t.done = el.checked; await save(); el.closest('.task').classList.toggle('done', t.done); },
  // Pick several tasks and copy one prompt that asks Claude to handle them together.
  // from a meeting: its open tasks. From Open tasks: the open tasks of every meeting, grouped by meeting.
  async multiprompt() {
    const all = S.view === 'alltasks';
    const ms = all ? (await db.listMeetings()).filter((m) => (m.tasks || []).some((t) => !t.done)) : [S.m];
    const rows = (m) => [...(m.tasks || [])].filter((t) => !t.done).sort((a, b) => (a.t ?? 1e9) - (b.t ?? 1e9));
    if (!ms.some((m) => rows(m).length)) return toast('No open tasks to send');
    S.mpMeetings = ms;
    sheet(`<h2>Which tasks should Claude do?</h2>
      <p class="small dim">Tick the tasks, then copy one prompt for all of them. Claude will first say what it understood and ask you questions.</p>
      <div class="row" style="gap:8px;margin:8px 0"><button data-act="mpall" data-v="1">Select all</button><button data-act="mpall" data-v="">Clear</button></div>
      <div id="mplist">${ms.map((m) => `${all ? `<p class="small" style="margin:14px 0 2px"><b>${esc(m.title)}</b></p>` : ''}${rows(m).map((t) => `<label class="task" style="display:flex;gap:10px;align-items:flex-start;padding:8px 0"><input type="checkbox" class="mpick" value="${t.id}" data-mid="${m.id}"><span class="grow">${esc(t.text)}<span class="small dim">${t.slide ? ` · Slide ${t.slide}` : ''}${t.owner ? ` · For ${esc(t.owner)}` : ''}</span></span></label>`).join('')}`).join('')}</div>
      <button class="primary wide" data-act="multiprompt2" id="mpgo">Copy prompt</button>
      <button class="ghost wide" data-act="closesheet">Cancel</button>`);
  },
  mpall(el) { document.querySelectorAll('#mplist .mpick').forEach((c) => (c.checked = !!el.dataset.v)); },
  async multiprompt2() {
    const picks = [...document.querySelectorAll('#mplist .mpick:checked')].map((c) => c.dataset.mid + '|' + c.value);
    if (!picks.length) return toast('Tick at least one task');
    const groups = (S.mpMeetings || []).map((m) => ({ m, tasks: (m.tasks || []).filter((t) => picks.includes(m.id + '|' + t.id)).sort((a, b) => (a.t ?? 1e9) - (b.t ?? 1e9)) })).filter((g) => g.tasks.length);
    const n = groups.reduce((k, g) => k + g.tasks.length, 0);
    await copy(buildTasksPrompt(groups));
    const pics = groups.some((g) => g.tasks.some((t) => { const s = t.slide ? getSlides(g.m).find((x) => x.n === t.slide) : null; return s && s.img; }));
    sheet(`<h2>Prompt for ${n} task${n > 1 ? 's' : ''} copied</h2><p class="small dim">Open a new chat in Claude and paste. Claude will first say what it understood and ask you questions before doing the work. Before you paste, check that the deck and any files Claude needs are in the FOR CLAUDE folder, or attach them to the message.</p>
      <a href="https://claude.ai/new" target="_blank" rel="noopener"><button class="primary wide">Open Claude</button></a>
      <button class="wide" data-act="closesheet">Done</button>`);
  },
  async taskprompt(el) {
    const t = S.m.tasks.find((x) => x.id == el.dataset.id); if (!t) return;
    await copy(buildTaskPrompt(S.m, t));
    const s = t.slide ? getSlides(S.m).find((x) => x.n === t.slide) : null;
    sheet(`<h2>Prompt copied</h2><p class="small dim">Open a new chat in Claude and paste. Claude will first say what it understood and ask you questions before doing the task. Before you paste, check that the deck and any files Claude needs are in the FOR CLAUDE folder, or attach them to the message.</p>
      <a href="https://claude.ai/new" target="_blank" rel="noopener"><button class="primary wide">Open Claude</button></a>
      <button class="wide" data-act="closesheet">Done</button>`);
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

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied'); }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove(); toast(ok ? 'Copied' : 'Copy failed');
  }
}

document.addEventListener('click', (e) => {
  if (S.rec?.interrupted) S.rec.ctx.resume().catch(() => {});
  const el = e.target.closest('[data-act]'); if (!el) return;
  if (Date.now() - swipe.justSwiped < 400) return; // the tap that ends a swipe is not a tap
  const fn = actions[el.dataset.act]; if (!fn) return;
  // start the keep-awake helper inside the tap for anything that leads to recording or transcribing
  if (['rec', 'process', 'audiofile', 'sample', 'retranscribe2', 'stop', 'spkcount', 'spkremember', 'voicerec', 'voicecheck'].includes(el.dataset.act)) wake.arm();
  if (el.tagName !== 'INPUT') e.preventDefault();
  Promise.resolve(fn(el)).catch((err) => { console.error(err); toast('Error: ' + err.message, 4000); });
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
  if (!m || (S.job && S.job.id === m.id) || !confirm(`Delete "${m.title}", its recording and its tasks? This cannot be undone.`)) return reset();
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
document.addEventListener('change', (e) => {
  if (e.target.dataset?.syncaudio) return actions.syncaudio(e.target);
  const k = e.target.dataset?.set; if (!k) return;
  settings[k] = e.target.type === 'checkbox' ? e.target.checked : k === 'neural' || k === 'gpu' || k === 'coi' || k === 'voices' ? e.target.value === '1' : e.target.value; saveSettings();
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
    if (!m.samples) await prePhotos(m, named); else { toast('That is a picture, not a deck. Use Add slide photos or screenshots.', 4500); }
    return true;
  }
  return false;
}
function pasteZone(note) {
  sheet(`<h2>Paste the deck</h2>
    <p class="small dim">${note || ''}Long-press inside the box below, then tap <b>Paste</b>.</p>
    <div id="pastezone" contenteditable="true" style="min-height:110px;border:2px dashed currentColor;border-radius:16px;padding:14px;opacity:.75;-webkit-user-select:text;user-select:text"></div>
    <p class="small dim">If nothing happens, the app the deck came from did not copy the file itself. In that case open the deck in Messages, tap Share, choose Save to Files, then use Choose a file here.</p>
    <button class="wide" data-act="deckfile">Choose a file instead</button>
    <button class="ghost wide" data-act="closesheet">Cancel</button>`);
  const z = $('#pastezone');
  z.addEventListener('paste', async (e) => {
    e.preventDefault();
    const dt = e.clipboardData, files = [...(dt?.files || [])];
    for (const it of dt?.items || []) if (it.kind === 'file' && !files.length) { const f = it.getAsFile(); if (f) files.push(f); }
    if (!(await usePasted(files))) { z.textContent = ''; toast(files.length ? 'That file is not a PDF or PowerPoint' : 'The clipboard holds no file, only text or a link', 4500); }
  });
  z.addEventListener('beforeinput', (e) => { if (e.inputType !== 'insertFromPaste') e.preventDefault(); });
}
async function restoreAsk(f) {
  try {
    const man = await inspectBackup(f); S.restoreFile = f;
    sheet(`<h2>Restore this backup?</h2>
      <p class="small">Made on ${new Date(man.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}: ${man.meetings} meeting${man.meetings === 1 ? '' : 's'}, ${man.voices} saved voice${man.voices === 1 ? '' : 's'}, ${man.audio ? 'with audio' : 'without audio (meetings come back as text only)'}.</p>
      <p class="small dim">Nothing on this phone is deleted. Meetings from the backup are added next to the ones you have.</p>
      <button class="primary wide" data-act="restore2">Restore, keep my current version of meetings I already have</button>
      <button class="wide" data-act="restore2" data-replace="1">Restore, and replace those with the backup's version</button>
      <button class="ghost wide" data-act="closesheet">Cancel</button>`);
  } catch (e) { toast('Could not read that file: ' + e.message, 6000); }
}
async function importDeckFile(f) {
  const m = S.m, kind = await deckKind(f);
  try {
    if (kind === 'pptx') { toast('Reading PowerPoint…', 60000); await importPptx(m, f); }
    else if (kind === 'pdf') { await importPdf(m, f, (p) => toast(`Importing slides… ${Math.round(p * 100)}%`, 60000)); }
    else return toast('Please choose a PDF or PPTX file');
    if ((m.segments || []).length) linkSlides(m);
    await db.putMeeting(m);
    toast(`${m.slides.length} slides imported`);
  } catch (err) { console.error(err); toast('Could not read that file: ' + err.message, 5000); }
  if (S.m === m) render();
}
// A second (third…) audio file for the same meeting, added after what is already there.
async function appendFile(m, f) {
  if (S.job) return toast('Wait for processing to finish first');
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
      toast(`Added ${fmtTime(m.duration - off)} with its Voice Memos transcript. Detecting speakers…`, 5000);
    } else toast(`Added ${fmtTime(m.duration - off)} of audio`, 3000);
    m.status = 'recorded'; await db.putMeeting(m);
    render(); ensureAudio(true);
    processMeeting();
  } catch (err) { console.error(err); delete m._append; await db.putMeeting(m); wake.off(); render(); toast('Could not add that audio file: ' + (err?.message || err), 5000); }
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
        if (!m.titleManual && /^Meeting \d/.test(m.title)) m.title = 'Meeting ' + d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ', ' + d.toLocaleTimeString([], { timeStyle: 'short' });
        m.createdAt = t; await db.putMeeting(m);
      } }
    if (f.size < 400e6) { try { await db.putBlob(`${m.id}/orig`, f); m.origAudio = `${m.id}/orig`; m.origBytes = f.size; await db.putMeeting(m); } catch (e) { console.warn('could not keep original file', e); } }
    render(); ensureAudio(true);
    // A Voice Memos recording carries its own transcript with word timings: use it and skip Whisper.
    const segs = tsrp ? segmentsFromWords(wordsFromTsrp(tsrp)).filter((x) => x.start < m.duration + 1) : [];
    if (segs.length >= 1 && segs.reduce((n, x) => n + x.text.length, 0) > 20) {
      m.segments = segs; m.transcribedSamples = m.samples; m.transcriptSource = 'voicememos'; await db.putMeeting(m);
      toast(`Found the Voice Memos transcript (${segs.length} lines). Detecting speakers…`, 5000);
      processMeeting();
    } else {
      wake.off(); toast('Audio imported', 1500);
      sheet(`<h2>Audio imported</h2><p class="small dim">How do you want the transcript?</p>
        <button class="primary wide" data-act="process">Transcribe on this phone</button>
        <button class="wide" data-act="pastetranscript">Paste a transcript I already have</button>
        <p class="small dim">${ANDROID ? 'Tip: if your recorder app made a transcript, copy it and choose Paste: it is quicker than transcribing.' : 'Tip: recordings made in Voice Memos with a transcript are picked up automatically when the transcript is saved in the file.'}</p>`);
    }
  }
  catch (err) { console.error(err); toast('Could not read that audio file: ' + (err?.message || err), 5000); }
}

// Shared from another app (Android share sheet, see manifest share_target and sw.js): a recording, a transcript, or both.
async function receiveShare() {
  const u = new URL(location.href); if (!u.searchParams.has('shared')) return false;
  history.replaceState(null, '', u.pathname);
  let file = null, text = '';
  try {
    const c = await caches.open('ma-share');
    const meta = await c.match('meta'); const info = meta ? await meta.json() : {};
    const fr = await c.match('file'); if (fr) file = new File([await fr.blob()], info.name || 'shared-audio', { type: info.type || '' });
    text = [info.title, info.text].filter(Boolean).join('\n').trim();
    await caches.delete('ma-share');
  } catch (e) { console.warn('share', e); }
  if (!file && text.length < 20) { toast('Nothing to import from that share', 4000); return false; }
  await actions.new();
  const m = S.m;
  if (file) await importInto(m, file);
  if (text.length >= 20) {
    if (file && m.segments?.length) return true; // the file already carried its own transcript
    closeSheet(); actions.pastetranscript(); $('#pasted').value = text;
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
