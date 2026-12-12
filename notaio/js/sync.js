// Keeps meetings, tasks, slides, photos and saved voices in step between devices through the user's own Google Drive.
// Everything goes in Drive's hidden app folder (only this app can see it). Audio is optional per device because it is large.
// Rules: each meeting and each voice syncs as one unit, the most recent edit wins, and a deletion deletes everywhere.
//
// Drive files (all in appDataFolder):
//   m-<id>.zip   meeting.json + files.json + files/<n> (slide pages, photos). appProperties { k:'m', id, u }
//   a-<id>.zip   the meeting's audio chunks.                                 appProperties { k:'a', id, s (samples) }
//   v-<id>.json  one saved voice.                                            appProperties { k:'v', id, u }
//   t-<id>.json  tombstone: this meeting or voice was deleted.               appProperties { k:'t', id, kind:'m'|'v' }
import { db } from './db.js';
import { ZipWriter, readZip } from './backup.js';

// The Google sign-in key (OAuth client ID). It is public by design; the user creates it once in Google Cloud.
const BUILT_IN_CLIENT_ID = '639548397224-rpscsvsp2jpjgb28jn3dk6v194j1e1hi.apps.googleusercontent.com';
const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const API = 'https://www.googleapis.com/drive/v3/files';
const UP = 'https://www.googleapis.com/upload/drive/v3/files';
const DB_NAME = 'notaio';
const enc = new TextEncoder();

const cfg = Object.assign({ on: false, audio: false, clientId: '', token: '', exp: 0, last: 0, signedInOnce: false }, JSON.parse(localStorage.getItem('sync') || '{}'));
const saveCfg = () => localStorage.setItem('sync', JSON.stringify(cfg));
// Audio always goes up to Drive; cfg.audio only says whether this device also downloads every meeting's audio.
// 2026-12-10 (Francesco): download on request by default, so switch it off once for devices set up earlier.
if (!cfg.audioDefault3) { cfg.audio = false; cfg.audioDefault3 = true; saveCfg(); }
const getDeleted = () => { try { return JSON.parse(localStorage.getItem('syncDeleted') || '{"m":{},"v":{}}'); } catch { return { m: {}, v: {} }; } };
const setDeleted = (d) => localStorage.setItem('syncDeleted', JSON.stringify(d));

let hooks = { busy: () => false, onChange: () => {}, onStatus: () => {} };
let running = null, timer = null, lastError = '';

const clientId = () => BUILT_IN_CLIENT_ID || cfg.clientId;
const tokenOk = () => !!cfg.token && Date.now() < cfg.exp - 60e3;
const redirectUri = () => new URL('./', location.href).href;

class NeedSignIn extends Error { constructor() { super('Google sign-in needed'); } }

// ---- Sign-in -------------------------------------------------------------------------------------
// Browsers (Safari tab, Mac): full-page redirect to Google and back.
// Home-screen app on iPhone: a redirect would finish in a separate in-app browser whose storage the app can't see,
// so Google opens in a pop-up instead, and the pop-up hands the token back (message to its opener, BroadcastChannel,
// or shared storage, whichever this iPhone allows), then closes.
export const standalone = () => !!(navigator.standalone || matchMedia('(display-mode: standalone)').matches);
const HANDOFF = 'syncHandoff';
let pendingPopup = null; // { state, win, timer }

function authUrl(state, silent) {
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.search = new URLSearchParams({ client_id: clientId(), redirect_uri: redirectUri(), response_type: 'token', scope: SCOPE, state, include_granted_scopes: 'true', ...(silent ? { prompt: 'none' } : {}) });
  return u.href;
}
function acceptToken(token, expiresIn) {
  cfg.token = token; cfg.exp = Date.now() + (+expiresIn || 3600) * 1000;
  cfg.on = true; cfg.signedInOnce = true; lastError = ''; saveCfg();
}

// Must be called straight from a tap (pop-ups need one).
export function signIn({ silent = false, popup = standalone() } = {}) {
  if (!clientId()) throw new Error('Prima aggiungi il Google client ID');
  const state = (popup ? 'p.' : 'r.') + Math.random().toString(36).slice(2);
  if (!popup) {
    sessionStorage.setItem('syncState', state);
    sessionStorage.setItem('syncSilentTried', '1');
    location.assign(authUrl(state, silent));
    return;
  }
  localStorage.setItem('syncPopupState', state);
  const win = window.open(authUrl(state, silent), 'ma-google-signin');
  if (!win) { lastError = 'La finestra di accesso è stata bloccata. Riprova'; hooks.onStatus('idle'); return; }
  clearTimeout(pendingPopup?.timer);
  pendingPopup = { state, win, timer: setTimeout(() => { if (pendingPopup?.state === state && !tokenOk()) { lastError = 'L\'accesso non è tornato all\'app'; hooks.onStatus('idle'); } }, 5 * 60e3) };
}

function popupResult(d) {
  if (!d || d.type !== 'ma-sync-token') return;
  const want = pendingPopup?.state || localStorage.getItem('syncPopupState');
  if (!want || d.state !== want) return;
  pendingPopup = null; localStorage.removeItem('syncPopupState'); localStorage.removeItem(HANDOFF);
  if (d.token) { acceptToken(d.token, d.expiresIn); hooks.onStatus('idle'); syncNow().catch((e) => console.warn('sync', e)); }
  else { lastError = d.error === 'access_denied' ? 'Accesso a Google annullato' : 'Accesso a Google non completato. Riprova'; hooks.onStatus('idle'); }
}

// At start-up: is this page Google coming back? Returns 'popup' when this page is the pop-up (the app must not start here).
function takeRedirect() {
  if (!location.hash.includes('state=')) return '';
  const p = new URLSearchParams(location.hash.slice(1));
  const state = p.get('state') || '';
  history.replaceState(null, '', location.pathname + location.search);
  if (state.startsWith('p.')) {
    const d = { type: 'ma-sync-token', state, token: p.get('access_token') || '', expiresIn: p.get('expires_in') || '', error: p.get('error') || '' };
    try { window.opener?.postMessage(d, location.origin); } catch {}
    try { const bc = new BroadcastChannel('ma-sync'); bc.postMessage(d); bc.close(); } catch {}
    try { localStorage.setItem(HANDOFF, JSON.stringify({ ...d, at: Date.now() })); } catch {}
    // Same storage as the app (no opener needed): the app picks it up when it comes back to the front.
    document.body.innerHTML = `<div style="font:16px/1.5 -apple-system,system-ui,sans-serif;padding:48px 24px;text-align:center">
      <h2 style="margin:0 0 8px">${d.token ? 'Accesso a Google effettuato' : 'Accesso non completato'}</h2>
      <p style="color:#666">Puoi chiudere questa finestra e tornare all'app.</p></div>`;
    setTimeout(() => { try { window.close(); } catch {} }, 600);
    return 'popup';
  }
  const ok = state && state === sessionStorage.getItem('syncState');
  if (!ok) return '';
  sessionStorage.removeItem('syncState');
  if (p.get('access_token')) acceptToken(p.get('access_token'), p.get('expires_in'));
  else if (p.get('error')) lastError = p.get('error') === 'access_denied' ? 'Accesso a Google annullato' : 'Accedi di nuovo a Google per continuare a sincronizzare';
  return '';
}
function listenForPopup() {
  addEventListener('message', (e) => { if (e.origin === location.origin) popupResult(e.data); });
  try { new BroadcastChannel('ma-sync').onmessage = (e) => popupResult(e.data); } catch {}
  const fromStorage = () => { try { const d = JSON.parse(localStorage.getItem(HANDOFF) || 'null'); if (d && Date.now() - d.at < 10 * 60e3) popupResult(d); } catch {} };
  addEventListener('storage', (e) => { if (e.key === HANDOFF) fromStorage(); });
  addEventListener('focus', fromStorage);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') fromStorage(); });
  fromStorage();
}

// ---- Drive calls ------------------------------------------------------------------------------------
async function api(url, opts = {}) {
  if (!tokenOk()) throw new NeedSignIn();
  const r = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + cfg.token, ...(opts.headers || {}) } });
  if (r.status === 401) { cfg.token = ''; saveCfg(); throw new NeedSignIn(); }
  if (!r.ok) { let t = ''; try { t = (await r.json()).error?.message || ''; } catch {} throw new Error(`Google Drive ha risposto ${r.status}${t ? ': ' + t : ''}`); }
  return r;
}
async function listAll() {
  const out = []; let page = '';
  do {
    const r = await (await api(`${API}?spaces=appDataFolder&pageSize=1000&fields=nextPageToken,files(id,name,size,appProperties)${page ? '&pageToken=' + encodeURIComponent(page) : ''}`)).json();
    out.push(...(r.files || [])); page = r.nextPageToken || '';
  } while (page);
  return out;
}
// Create or replace a file. Small files go up in one request, big ones (audio) through a resumable upload.
async function upload(existing, name, props, body) {
  const meta = existing ? { appProperties: props } : { name, parents: ['appDataFolder'], appProperties: props };
  const base = existing ? `${UP}/${existing.id}` : UP, method = existing ? 'PATCH' : 'POST';
  const type = body.type || 'application/octet-stream';
  if (body.size < 4e6) {
    const b = 'ma' + Math.random().toString(36).slice(2);
    const multi = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${type}\r\n\r\n`, body, `\r\n--${b}--`]);
    return (await api(`${base}?uploadType=multipart&fields=id`, { method, headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body: multi })).json();
  }
  const r = await api(`${base}?uploadType=resumable&fields=id`, { method, headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(body.size) }, body: JSON.stringify(meta) });
  const loc = r.headers.get('Location'); if (!loc) throw new Error('Google Drive non ha accettato il caricamento');
  return (await api(loc, { method: 'PUT', headers: { 'Content-Type': type }, body })).json();
}
const download = async (f) => (await api(`${API}/${f.id}?alt=media`)).blob();
const remove = async (f) => { try { await api(`${API}/${f.id}`, { method: 'DELETE' }); } catch (e) { if (!/404/.test(e.message)) throw e; } };

// ---- Local database (raw access, so writes from Drive keep their time stamps) -----------------------
const openDb = () => new Promise((res, rej) => { const r = indexedDB.open(DB_NAME); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const txDone = (tx) => new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
const range = (id) => IDBKeyRange.bound(id + '/', id + '/￿');
const chunkRange = (id) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
const stamp = (x) => x.updatedAt || x.createdAt || 0;
// Has this device got the meeting's whole recording?
const hasAudio = (m) => !!m && !m.textOnly && !m._audioMissing && (m.samples || 0) > 0;

async function packMeeting(d, m) {
  const zip = new ZipWriter(), index = [];
  const keys = await req(d.transaction('blobs').objectStore('blobs').getAllKeys(range(m.id)));
  for (const key of keys) {
    if (key === m.id + '/orig') continue; // the original audio file stays on the device that imported it
    const v = await req(d.transaction('blobs').objectStore('blobs').get(key)); if (!v) continue;
    const buf = v instanceof Blob ? await v.arrayBuffer() : v.buf, name = `files/${index.length}`;
    index.push({ key, type: v.type || '', name }); zip.add(name, buf);
  }
  zip.add('files.json', enc.encode(JSON.stringify(index)));
  const copy = {};
  for (const k of Object.keys(m)) if (!k.startsWith('_')) copy[k] = m[k];
  if (m._audioMissing) copy.textOnly = false; // the audio exists, just not on this device
  delete copy.origAudio; delete copy.origBytes;
  zip.add('meeting.json', enc.encode(JSON.stringify(copy)));
  return zip.finish();
}

async function unpackMeeting(d, blob, local) {
  const z = await readZip(blob), m = await z.json('meeting.json'), files = (await z.json('files.json')) || [];
  if (!m || !m.id) throw new Error('una riunione su Google Drive è danneggiata');
  const id = m.id, remoteAudio = !m.textOnly && (m.samples || 0) > 0;
  const keepAudio = remoteAudio && hasAudio(local) && local.samples === m.samples;
  const dropAudio = !!local && hasAudio(local) && !keepAudio; // removed elsewhere, or more was recorded elsewhere
  if (keepAudio && local.origAudio) { m.origAudio = local.origAudio; m.origBytes = local.origBytes; }
  if (remoteAudio && !keepAudio) { m.textOnly = true; m._audioMissing = true; }
  const bufs = [];
  for (const f of files) bufs.push([f, await z.get(f.name)]);
  const tx = d.transaction(['meetings', 'blobs', 'chunks'], 'readwrite');
  const bs = tx.objectStore('blobs');
  const keys = await req(bs.getAllKeys(range(id)));
  for (const k of keys) if (!(m.origAudio && k === m.origAudio)) bs.delete(k);
  if (dropAudio) tx.objectStore('chunks').delete(chunkRange(id));
  for (const [f, buf] of bufs) if (buf) bs.put({ type: f.type, buf }, f.key);
  tx.objectStore('meetings').put(m);
  await txDone(tx);
  return m;
}

async function packAudio(d, m) {
  const zip = new ZipWriter();
  zip.add('audio.json', enc.encode(JSON.stringify({ samples: m.samples, n: m.chunkOffsets.length })));
  for (let i = 0; i < m.chunkOffsets.length; i++) {
    const c = await req(d.transaction('chunks').objectStore('chunks').get([m.id, i]));
    if (c) zip.add(`audio/${i}`, c);
  }
  return zip.finish();
}

async function unpackAudio(d, blob, id) {
  const z = await readZip(blob), info = await z.json('audio.json');
  const m = await req(d.transaction('meetings').objectStore('meetings').get(id));
  if (!info || !m || info.samples !== m.samples) return false;
  for (let i = 0; i < info.n; i++) { const buf = await z.get(`audio/${i}`); if (buf) await req(d.transaction('chunks', 'readwrite').objectStore('chunks').put(buf, [id, i])); }
  const m2 = await req(d.transaction('meetings').objectStore('meetings').get(id)); // re-read: the user may have edited meanwhile
  if (!m2 || m2.samples !== info.samples) return false;
  m2.textOnly = false; delete m2._audioMissing;
  await req(d.transaction('meetings', 'readwrite').objectStore('meetings').put(m2));
  return true;
}

// ---- The sync itself --------------------------------------------------------------------------------
async function run(progress) {
  const d = await openDb(), changedIds = new Set(), out = { up: 0, down: 0, deleted: 0, skipped: 0 };
  try {
    let remote = await listAll();
    const byName = new Map(remote.map((f) => [f.name, f]));
    const find = (n) => byName.get(n);

    // 1. deletions made on this device
    const del = getDeleted();
    for (const kind of ['m', 'v']) for (const id of Object.keys(del[kind] || {})) {
      for (const n of kind === 'm' ? [`m-${id}.zip`, `a-${id}.zip`] : [`v-${id}.json`]) { const f = find(n); if (f) { await remove(f); byName.delete(n); } }
      if (!find(`t-${id}.json`)) { const t = await upload(null, `t-${id}.json`, { k: 't', id, kind }, new Blob(['{}'], { type: 'application/json' })); byName.set(`t-${id}.json`, { id: t.id, name: `t-${id}.json`, appProperties: { k: 't', id, kind } }); }
      delete del[kind][id]; setDeleted(del);
    }
    const tomb = (id) => !!find(`t-${id}.json`);

    // 2. meetings
    const local = await req(d.transaction('meetings').objectStore('meetings').getAll());
    const localIds = new Set(local.map((m) => m.id));
    const remoteMeetings = [...byName.values()].filter((f) => f.appProperties?.k === 'm');
    const total = local.length + remoteMeetings.filter((f) => !localIds.has(f.appProperties.id)).length || 1; let done = 0;
    for (const m of local) {
      progress(done++ / total);
      if (hooks.busy(m.id) || m.status === 'recording') { out.skipped++; continue; }
      if (tomb(m.id)) { await db.deleteMeeting(m.id, { fromSync: true }); changedIds.add(m.id); out.deleted++; continue; }
      const f = find(`m-${m.id}.zip`), ru = +(f?.appProperties?.u || 0), lu = stamp(m);
      let cur = m;
      if (!f || lu > ru) { await upload(f, `m-${m.id}.zip`, { k: 'm', id: m.id, u: String(lu) }, await packMeeting(d, m)); out.up++; }
      else if (ru > lu) { cur = await unpackMeeting(d, await download(f), m); changedIds.add(m.id); out.down++; }
      // audio
      const a = find(`a-${m.id}.zip`);
      if (hasAudio(cur) && (!a || +a.appProperties?.s !== cur.samples)) { await upload(a, `a-${m.id}.zip`, { k: 'a', id: m.id, s: String(cur.samples) }, await packAudio(d, cur)); out.up++; }
      else if (a && cur.textOnly && !cur._audioMissing) { await remove(a); } // audio was removed on purpose: free the space in Drive too
      else if (a && cfg.audio && cur._audioMissing && +a.appProperties?.s === cur.samples) { if (await unpackAudio(d, await download(a), m.id)) { changedIds.add(m.id); out.down++; } }
    }
    for (const f of remoteMeetings) {
      const id = f.appProperties.id;
      if (localIds.has(id) || tomb(id)) continue;
      progress(done++ / total);
      const m = await unpackMeeting(d, await download(f), null); changedIds.add(id); out.down++;
      const a = find(`a-${id}.zip`);
      if (cfg.audio && a && +a.appProperties?.s === m.samples) await unpackAudio(d, await download(a), id);
    }

    // 3. saved voices
    const voices = await req(d.transaction('voices').objectStore('voices').getAll());
    const vIds = new Set(voices.map((v) => v.id));
    for (const v of voices) {
      if (tomb(v.id)) { await db.deleteVoice(v.id, { fromSync: true }); out.deleted++; changedIds.add('voices'); continue; }
      const f = find(`v-${v.id}.json`), ru = +(f?.appProperties?.u || 0), lu = v.updatedAt || 0;
      if (!f || lu > ru) { await upload(f, `v-${v.id}.json`, { k: 'v', id: v.id, u: String(lu) }, new Blob([JSON.stringify(v)], { type: 'application/json' })); out.up++; }
      else if (ru > lu) { await db.putVoice(JSON.parse(await (await download(f)).text()), { fromSync: true }); out.down++; changedIds.add('voices'); }
    }
    for (const f of byName.values()) {
      if (f.appProperties?.k !== 'v' || vIds.has(f.appProperties.id) || tomb(f.appProperties.id)) continue;
      await db.putVoice(JSON.parse(await (await download(f)).text()), { fromSync: true }); out.down++; changedIds.add('voices');
    }

    // Saved voices: only one may be "me".
    if (changedIds.has('voices')) {
      const all = await db.listVoices(), mes = all.filter((v) => v.me).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      for (const v of mes.slice(1)) { v.me = false; await db.putVoice(v, { fromSync: true }); }
    }
    progress(1);
    return { ...out, changed: [...changedIds] };
  } finally { d.close(); }
}

// Public: sync now. Resolves to a summary, or throws (NeedSignIn when Google wants the user again).
export function syncNow({ progress = () => {} } = {}) {
  if (running) return running;
  if (!cfg.on) return Promise.resolve(null);
  running = (async () => {
    hooks.onStatus('syncing');
    try {
      const r = await run(progress);
      cfg.last = Date.now(); saveCfg(); lastError = '';
      if (r.changed.length) await hooks.onChange(r.changed);
      return r;
    } catch (e) {
      lastError = e instanceof NeedSignIn ? 'Accedi di nuovo a Google per continuare a sincronizzare' : (e.message || String(e));
      throw e;
    } finally { running = null; hooks.onStatus('idle'); }
  })();
  return running;
}

// Download one meeting's audio on request (when this device doesn't sync audio by default).
export async function fetchAudio(id) {
  const f = (await listAll()).find((x) => x.name === `a-${id}.zip`);
  if (!f) return false;
  const d = await openDb();
  try { const ok = await unpackAudio(d, await download(f), id); if (ok) await hooks.onChange([id]); return ok; } finally { d.close(); }
}

export const syncState = () => ({
  needsTap: cfg.on && cfg.signedInOnce && !tokenOk() && standalone(),
  on: cfg.on, audio: cfg.audio, last: cfg.last, signedIn: tokenOk(), signedInOnce: cfg.signedInOnce,
  clientId: clientId(), builtInClientId: !!BUILT_IN_CLIENT_ID, error: lastError, running: !!running,
});
export function setSync(patch) { Object.assign(cfg, patch); if (patch.on === false) { cfg.token = ''; cfg.exp = 0; } saveCfg(); }
export const NeedSignInError = NeedSignIn;

// Start-up: take a token from the address bar, then sync on open, after edits (a short pause first) and on return to the app.
export function initSync(h) {
  hooks = { ...hooks, ...h };
  if (takeRedirect() === 'popup') return { redirecting: true };
  listenForPopup();
  if (!cfg.on) return { redirecting: false };
  // Token expired: quietly ask Google again, once per app launch (no screen if still signed in there).
  // Not in the home-screen app: there it needs a tap (pop-up), so the app shows a "Sync" button instead.
  if (!standalone() && !tokenOk() && cfg.signedInOnce && clientId() && !sessionStorage.getItem('syncSilentTried') && navigator.onLine !== false) {
    signIn({ silent: true });
    return { redirecting: true };
  }
  const later = (ms) => { clearTimeout(timer); timer = setTimeout(() => { if (tokenOk()) syncNow().catch((e) => console.warn('sync', e)); }, ms); };
  addEventListener('data-changed', () => later(15e3));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - cfg.last > 60e3) later(1500); });
  addEventListener('online', () => later(1500));
  later(800);
  return { redirecting: false };
}
