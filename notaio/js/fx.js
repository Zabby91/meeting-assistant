// Light, playful animations ("fx"). Everything here is decoration: if any of it fails, the app works the same.
// With iPhone's Reduce Motion on, the moving parts are skipped and only calm, static versions show.
import { db } from './db.js';

const $ = (s, el = document) => el.querySelector(s);
const mq = matchMedia('(prefers-reduced-motion: reduce)');
const calm = () => mq.matches;
const sync = () => document.documentElement.classList.toggle('fx-calm', calm());
mq.addEventListener?.('change', sync); sync();
const safe = (f) => (...a) => { try { return f(...a); } catch (e) { console.warn('fx', e); } };
const COLS = ['#1F55D6', '#F7B32B', '#FF8A7A', '#6E93EA', '#34363C'];
const STAR = 'polygon(50% 0,61% 38%,100% 50%,61% 62%,50% 100%,39% 62%,0 50%,39% 38%)';

// A puff of little pieces flying out from a point (x, y in page coordinates of `host`).
function burst(host, x, y, n = 10, dist = 30, star = false) {
  if (calm()) return;
  const b = document.createElement('span'); b.className = 'fx-burst'; b.style.left = x + 'px'; b.style.top = y + 'px';
  b.innerHTML = Array.from({ length: n }, (_, i) => `<i style="--a:${(i * 360) / n + (i % 2) * 12}deg;--c:${COLS[i % COLS.length]};--d:${dist * (0.7 + (i % 3) * 0.15)}px;${star ? `clip-path:${STAR};width:10px;height:10px;` : ''}"></i>`).join('');
  host.appendChild(b); setTimeout(() => b.remove(), 1300);
}
const centre = (el, host) => { const a = el.getBoundingClientRect(), h = host.getBoundingClientRect(); return [a.left - h.left + a.width / 2, a.top - h.top + a.height / 2]; };

// ---- 1, 2, 8: ticking a task -------------------------------------------------------------------
const today = () => { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
function loadDays() { try { return new Set(JSON.parse(localStorage.getItem('fx-days') || '[]')); } catch { return new Set(); } }
function streak() {
  const days = loadDays(); const d = new Date(); let n = 0;
  if (!days.has(dayKey(d))) d.setDate(d.getDate() - 1); // a streak is still alive until today ends
  while (days.has(dayKey(d))) { n++; d.setDate(d.getDate() - 1); }
  return n;
}
document.addEventListener('change', safe((e) => {
  const cb = e.target; if (!cb.matches?.('.task input[type=checkbox]') || !cb.checked) return;
  const days = loadDays(); const fresh = !days.has(today()); days.add(today());
  try { localStorage.setItem('fx-days', JSON.stringify([...days].slice(-60))); } catch {}
  if (fresh) sessionStorage.setItem('fx-streak-up', '1');
  const task = cb.closest('.task');
  if (!calm()) { cb.classList.remove('fx-pop'); void cb.offsetWidth; cb.classList.add('fx-pop'); task.style.position = 'relative'; const [x, y] = centre(cb, task); burst(task, x, y, 10, 30); }
  // 2: was that the last open task of this meeting?
  const scope = cb.dataset.mid ? `.task input[data-mid="${cb.dataset.mid}"]` : '.task input[data-act=toggle]';
  const all = [...document.querySelectorAll('#app ' + scope)];
  if (all.length && all.every((x) => x.checked)) setTimeout(party, 380);
}), true);

function party() {
  const p = document.createElement('div'); p.className = 'fx-party';
  p.innerHTML = '<div class="fx-pm"><b>Inbox zero</b>for this one!</div>';
  document.body.appendChild(p);
  requestAnimationFrame(() => { p.classList.add('show'); burst(p, innerWidth / 2, innerHeight / 2, 16, 130, true); });
  if (navigator.vibrate) navigator.vibrate([20, 60, 20]);
  const bye = () => { p.classList.remove('show'); setTimeout(() => p.remove(), 350); };
  p.onclick = bye; setTimeout(bye, 2200);
}

// ---- 5: snap slide flash and fly ---------------------------------------------------------------
$('#camshot')?.addEventListener('click', safe(() => {
  const v = $('#camv'); if (!v || !v.videoWidth) return;
  const cam = $('#camera');
  const sh = document.createElement('div'); sh.className = 'fx-shimmer'; cam.appendChild(sh); setTimeout(() => sh.remove(), 700);
  const cnt = $('#camcount');
  setTimeout(() => { cnt.classList.remove('fx-bump'); void cnt.offsetWidth; cnt.classList.add('fx-bump'); }, 650);
  if (calm()) return;
  const c = document.createElement('canvas'), w = 160; c.width = w; c.height = Math.round((w * v.videoHeight) / v.videoWidth);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  c.className = 'fx-fly';
  const vr = v.getBoundingClientRect(), cr = cnt.getBoundingClientRect();
  const W = Math.min(vr.width * 0.7, 420), H = (W * c.height) / c.width;
  Object.assign(c.style, { left: (vr.width - W) / 2 + 'px', top: (vr.height - H) / 2 + 'px', width: W + 'px', height: H + 'px' });
  cam.appendChild(c);
  const dx = cr.left + cr.width / 2 - (vr.width / 2), dy = cr.top + cr.height / 2 - (vr.height / 2);
  requestAnimationFrame(() => requestAnimationFrame(() => { c.style.transform = `translate(${dx}px,${dy}px) scale(.12) rotate(-8deg)`; c.style.opacity = '0.2'; }));
  setTimeout(() => c.remove(), 750);
}));

// ---- 6, 13, 16, 20 and more: react to whatever the app just drew -------------------------------
const seenSeg = new Map(), seenTask = new Map();
let lastTab = null, lastTabKey = null, jobPct = 0, homeDone = false;
const meetingKey = () => $('#app .top .ttl b')?.textContent || '';

const onRender = safe(() => {
  const app = $('#app');
  // 20: the tab pill glides from the old tab to the new one
  const tabs = $('.tabs', app);
  if (tabs) {
    const btns = [...tabs.querySelectorAll('button')], k = btns.findIndex((b) => b.classList.contains('on')), key = meetingKey();
    if (lastTab !== null && lastTabKey === key && k >= 0 && k !== lastTab && !calm() && !tabs.querySelector('.fx-pill')) glide(tabs, btns[lastTab], btns[k]);
    lastTab = k; lastTabKey = key;
  } else lastTab = null;

  const key = meetingKey();
  // 6: transcript bubbles float in, the first time each one is seen
  const segs = [...app.querySelectorAll('.seg[data-id]')];
  if (segs.length) {
    const seen = seenSeg.get(key) || new Set(); let n = 0;
    for (const s of segs) {
      if (seen.has(s.dataset.id)) continue;
      seen.add(s.dataset.id);
      if (!calm() && n < 10 && s.getBoundingClientRect().top < innerHeight) { s.style.animationDelay = n++ * 90 + 'ms'; s.classList.add('fx-in'); }
    }
    seenSeg.set(key, seen);
  }
  // 13: new tasks (e.g. just pasted from Claude) drop in one by one
  const tasks = [...app.querySelectorAll('.task input[data-act=toggle]')];
  const tabNow = $('.tabs button.on', app)?.dataset.tab;
  if (tabNow === 'tasks') {
    const had = seenTask.get(key), ids = new Set(tasks.map((t) => t.dataset.id));
    if (had && !calm()) { let n = 0; tasks.forEach((t) => { if (!had.has(t.dataset.id)) { const el = t.closest('.task'); el.style.animationDelay = n++ * 120 + 'ms'; el.classList.add('fx-drop'); } }); }
    seenTask.set(key, ids);
  }
  // 16: while transcribing, a "someone is typing" bubble under the progress card
  const job = $('#job', app);
  if (job && tabNow === 'transcript' && !$('.fx-typing', app)) job.insertAdjacentHTML('afterend', '<div class="fx-typing" aria-label="Transcribing"><i></i><i></i><i></i></div>');
  // 7: the progress buddy rides on the transcription bar
  if (job && !$('.fx-buddy', job)) {
    const bar = $('progress', job);
    if (bar) { const w = document.createElement('div'); w.className = 'fx-track'; bar.before(w); w.appendChild(bar); w.insertAdjacentHTML('beforeend', `<span class="fx-buddy" aria-hidden="true">${BUDDY}</span>`); }
  }
  if (!job && jobPct > 0.9) cheer();
  if (!job) jobPct = 0;
  // 4: live sound wave on the recording screen
  const stage = document.body.classList.contains('live') && $('.meter', app);
  if (stage && !$('.fx-wave', app) && !calm()) { stage.insertAdjacentHTML('beforebegin', `<div class="fx-wave" aria-hidden="true">${'<i></i>'.repeat(32)}</div>`); waveLoop(); }
  // 8, 9: home greeting and streak flame
  if ($('.page.home', app)) home(app); else homeDone = false;
});
new MutationObserver(onRender).observe($('#app'), { childList: true });
// The job card is swapped in place on updates; keep the buddy and the typing dots in step.
new MutationObserver(safe(() => {
  const job = $('#job'); if (!job) return;
  if (!$('.fx-buddy', job)) onRender();
  const bar = $('#jobbar'); if (bar) moveBuddy(bar);
})).observe($('#app'), { childList: true, subtree: true });
setInterval(safe(() => { const bar = $('#jobbar'); if (bar) moveBuddy(bar); }), 500);

function glide(tabs, from, to) {
  const pill = document.createElement('span'); pill.className = 'fx-pill';
  const set = (b) => Object.assign(pill.style, { left: b.offsetLeft + 'px', top: b.offsetTop + 'px', width: b.offsetWidth + 'px', height: b.offsetHeight + 'px' });
  set(from); tabs.appendChild(pill); tabs.classList.add('fx-gliding');
  requestAnimationFrame(() => requestAnimationFrame(() => set(to)));
  setTimeout(() => { tabs.classList.remove('fx-gliding'); pill.remove(); }, 480);
}

const BUDDY = '<svg width="28" height="30" viewBox="0 0 34 36"><rect x="3" y="4" width="28" height="26" rx="10" fill="#1F55D6"/><circle cx="13" cy="15" r="2.6" fill="#fff"/><circle cx="21" cy="15" r="2.6" fill="#fff"/><path d="M13 21q4 3 8 0" stroke="#fff" stroke-width="2" fill="none" stroke-linecap="round"/><rect x="8" y="29" width="5" height="6" rx="2" fill="#34363C"/><rect x="21" y="29" width="5" height="6" rx="2" fill="#34363C"/><circle cx="17" cy="3" r="3" fill="#F7B32B"/></svg>';
function moveBuddy(bar) {
  const b = bar.parentElement?.querySelector('.fx-buddy'); if (!b) return;
  jobPct = Math.max(0, Math.min(1, +bar.value / (+bar.max || 1)));
  b.style.left = jobPct * 100 + '%';
}
function cheer() {
  const c = document.createElement('div'); c.className = 'fx-cheer'; c.innerHTML = `<span class="fx-buddy jump">${BUDDY}</span><b>Done!</b>`;
  document.body.appendChild(c); requestAnimationFrame(() => c.classList.add('show'));
  const [x, y] = [28, 10]; setTimeout(() => burst(c, x, y, 10, 34, true), 150);
  setTimeout(() => { c.classList.remove('show'); setTimeout(() => c.remove(), 400); }, 2000);
}

let level = () => 0, waving = false;
function waveLoop() {
  if (waving) return; waving = true;
  const hist = new Array(32).fill(0.05);
  let t0 = 0;
  const step = (t) => {
    const w = $('.fx-wave'); if (!w || !document.body.classList.contains('live')) { waving = false; return; }
    if (t - t0 > 70) { t0 = t; hist.shift(); hist.push(Math.min(1, 0.06 + (level() || 0) * 3.2)); w.querySelectorAll('i').forEach((i, k) => { i.style.transform = `scaleY(${hist[k].toFixed(3)})`; }); }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---- 8, 9: home --------------------------------------------------------------------------------
async function home(app) {
  if (homeDone) return; homeDone = true;
  const hello = $('.hello', app); if (!hello) return;
  let name = '';
  try { const me = (await db.listVoices()).find((v) => v.me); name = me ? me.name.split(/\s+/)[0] : ''; } catch {}
  if (!name) try { name = localStorage.getItem('fx-name') || ''; } catch {}
  const h = new Date().getHours(), doneToday = loadDays().has(today());
  const open = +($('.stat big', app)?.textContent || 0);
  // A different little message for every hour (Francesco asked for these instead of Buongiorno / Buonasera).
  const MSG = ['Still up{n}? Rest is productive too 🌙', 'The night shift. Be kind to yourself', 'Deep night. The slides can wait 💤', 'Even the inbox is asleep',
    'Early bird{n}? The world is still quiet', 'First light is on its way', 'Fresh day, clean slate{n} ☀️', 'Coffee first, decks later ☕',
    'Ready when you are{n}', 'Let’s make today a good one{n}', 'Deep focus hour. You’ve got this', 'Halfway to lunch{n} 🍝',
    'Lunch is part of the plan 🍽️', 'Good energy for the afternoon{n}', 'Steady wins the day 🌤️', 'Golden hour for good feedback',
    'Coffee number two{n}? ☕', 'Last push of the day 💪', 'Wrapping up nicely{n}', 'You did good today{n} 🌇',
    'Time to switch off{n}', 'Evening calm. Tasks will keep', 'Wind down{n}, tomorrow’s ready', 'Sleep well{n} ✨'];
  const nm = name && !/^me$/i.test(name) ? name : '';
  let g = MSG[h].replace('{n}', nm ? ', ' + nm : '');
  if (doneToday && !open && h >= 12) g = `All done for today${nm ? ', ' + nm : ''} 👏`;
  const date = new Date().toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  hello.innerHTML = `<span>${date}</span><span class="fx-greet">${g.replace(/[<&]/g, '')}</span>`;
  const n = 0; // streak flame removed at Francesco's request (2026-12-10)
  if (n > 0) {
    const up = sessionStorage.getItem('fx-streak-up') === '1'; sessionStorage.removeItem('fx-streak-up');
    hello.insertAdjacentHTML('beforeend', `<span class="fx-flame${up ? ' up' : ''}" title="${n} day${n > 1 ? 's' : ''} in a row with a task done"><svg width="14" height="17" viewBox="0 0 18 22" aria-hidden="true"><path d="M9 1c1 4 7 6 7 13a7 7 0 0 1-14 0c0-3 2-5 3-6 0 2 1 3 2 3 0-4 1-7 2-10z" fill="#F7B32B"/><path d="M9 11c2 2 3 3 3 5a3 3 0 0 1-6 0c0-2 2-3 3-5z" fill="#FF8A7A"/></svg>${n}</span>`);
  }
}

// ---- 10: pull down on Home to refresh, the avatars wiggle ----------------------------------------
const pull = { y: 0, on: false, d: 0 };
document.addEventListener('touchstart', (e) => { const p = $('#app .page.home'); if (!p || scrollY > 0 || e.touches.length !== 1 || e.target.closest('.carousel,.meeting,details')) return; Object.assign(pull, { y: e.touches[0].clientY, on: true, d: 0 }); }, { passive: true });
document.addEventListener('touchmove', safe((e) => {
  if (!pull.on) return; const p = $('#app .page.home'); if (!p) return (pull.on = false);
  pull.d = Math.max(0, Math.min(90, (e.touches[0].clientY - pull.y) * 0.5));
  p.style.transition = 'none'; p.style.transform = pull.d ? `translateY(${pull.d}px)` : '';
  let s = $('.fx-spin'); if (!s && pull.d > 8) { document.body.insertAdjacentHTML('beforeend', '<div class="fx-spin"><i></i><i></i><i></i></div>'); s = $('.fx-spin'); }
  if (s) s.style.opacity = Math.min(1, pull.d / 60);
}), { passive: true });
document.addEventListener('touchend', safe(() => {
  if (!pull.on) return; pull.on = false; const p = $('#app .page.home'), s = $('.fx-spin');
  const go = pull.d > 60;
  if (p) { p.style.transition = 'transform .35s cubic-bezier(.3,1.4,.5,1)'; p.style.transform = ''; }
  if (go) {
    if (s) s.classList.add('spin');
    p?.querySelectorAll('.avs .av, .dtile').forEach((a, i) => { a.style.animationDelay = (i % 6) * 60 + 'ms'; a.classList.add('fx-wig'); });
    setTimeout(() => { s?.remove(); homeDone = false; dispatchEvent(new Event('fx-refresh')); }, 700);
  } else s?.remove();
}));

// ---- 11: a ring pulses round whoever is talking while the recording plays ------------------------
const audio = $('#audio');
if (audio) { const f = () => document.body.classList.toggle('fx-playing', !audio.paused); audio.addEventListener('play', f); audio.addEventListener('pause', f); audio.addEventListener('ended', f); }

// ---- 12: tapping a time sends a ripple; the transcript line lights up ---------------------------
let jumpedAt = 0;
document.addEventListener('click', safe((e) => {
  const el = e.target.closest('[data-act=jump]'); if (!el) return;
  jumpedAt = Date.now();
  if (calm()) return;
  const r = el.getBoundingClientRect(), rip = document.createElement('span'); rip.className = 'fx-rip';
  rip.style.left = e.clientX - r.left + 'px'; rip.style.top = e.clientY - r.top + 'px';
  if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
  el.style.overflow = 'hidden'; el.appendChild(rip); setTimeout(() => rip.remove(), 600);
}), true);
new MutationObserver(safe((ms) => {
  if (Date.now() - jumpedAt > 2500) return;
  for (const m of ms) if (m.target.classList?.contains('now')) { const b = $('.bub', m.target); if (b) { b.classList.remove('fx-sweep'); void b.offsetWidth; b.classList.add('fx-sweep'); } jumpedAt = 0; break; }
})).observe($('#app'), { subtree: true, attributes: true, attributeFilter: ['class'] });

// ---- 17: toasts slide up; "Copied" ones twinkle ----------------------------------------------------
const toastEl = $('#toast');
if (toastEl) new MutationObserver(safe(() => {
  if (toastEl.hidden) return;
  toastEl.classList.remove('fx-toast', 'fx-copied'); void toastEl.offsetWidth;
  toastEl.classList.add('fx-toast'); if (/^(Copiat|Messaggio copiato)/.test(toastEl.textContent)) toastEl.classList.add('fx-copied');
})).observe(toastEl, { attributes: true, attributeFilter: ['hidden'], childList: true, characterData: true, subtree: true });

// ---- exported hooks the app calls -------------------------------------------------------------
export const fx = {
  // 4: where to read the live microphone level (0..1)
  level(fn) { level = fn; },
  // 18: the recording timer rolls its digits like a little counter
  timer: safe((el, text) => {
    if (calm() || !/^[\d:]+$/.test(text)) { if (el.textContent !== text) el.textContent = text; return; }
    if (el.dataset.fx !== String(text.length)) {
      el.textContent = ''; el.dataset.fx = text.length; el.setAttribute('aria-label', text);
      for (const ch of text) el.insertAdjacentHTML('beforeend', ch === ':' ? '<span class="fx-c">:</span>' : `<span class="fx-d"><span>${'0123456789'.split('').join('<br>')}</span></span>`);
    }
    el.setAttribute('aria-label', text);
    const ds = el.querySelectorAll('.fx-d > span'); let k = 0;
    for (const ch of text) if (ch !== ':') { const d = ds[k++]; if (d) d.style.transform = `translateY(-${+ch * 1.1}em)`; }
  }),
  // 14: a deleted meeting row goes in a puff and the list closes up
  poof: safe((el) => {
    if (calm()) return;
    const host = el.parentElement; host.style.position ||= 'relative';
    const r = el.getBoundingClientRect(), h = host.getBoundingClientRect();
    burst(host, r.left - h.left + r.width * 0.4, r.top - h.top + r.height / 2, 12, 34);
    el.style.height = el.offsetHeight + 'px'; el.style.overflow = 'hidden';
    requestAnimationFrame(() => { el.style.transition = 'transform .2s, opacity .2s, height .3s .15s, margin .3s .15s, padding .3s .15s'; el.style.height = '0px'; el.style.margin = '0'; el.style.paddingTop = el.style.paddingBottom = '0'; });
  }),
  // 15: the "Saved" tick draws itself
  saved: safe((sub = '') => {
    const c = document.createElement('div'); c.className = 'fx-saved';
    c.innerHTML = `<svg width="64" height="64" viewBox="0 0 64 64" fill="none" stroke="#E4676F" stroke-width="4" stroke-linecap="round" aria-hidden="true"><circle cx="32" cy="32" r="27" transform="rotate(-90 32 32)"/><path d="M21 33l8 8 15-16"/></svg><b>Salvata</b><span>${sub.replace(/[<&]/g, '')}</span>`;
    document.body.appendChild(c); requestAnimationFrame(() => requestAnimationFrame(() => c.classList.add('go')));
    setTimeout(() => { c.classList.add('out'); setTimeout(() => c.remove(), 350); }, 1800);
  }),
  // 19: a recognised voice gets a wave hello
  hello: safe((names) => {
    if (!names.length) return;
    const c = document.createElement('div'); c.className = 'fx-hello';
    c.innerHTML = `<span class="fx-hand">👋</span><span><b>Ciao ${names.slice(0, 3).map((n) => n.replace(/[<&]/g, '')).join(', ')}${names.length > 3 ? ' e altri' : ''}</b><small>Riconosciuti dalla voce</small></span>`;
    document.body.appendChild(c); requestAnimationFrame(() => requestAnimationFrame(() => c.classList.add('show')));
    setTimeout(() => { c.classList.remove('show'); setTimeout(() => c.remove(), 450); }, 3200);
  }),
};
