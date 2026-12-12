// Keeps meetings, tasks, slides, photos and saved voices in step between devices through the user's own OneDrive.
// Everything goes in the app's own OneDrive folder (Apps/Notaio): this app sees nothing else in OneDrive.
// Rules: each meeting and each voice syncs as one unit, the most recent edit wins, and a deletion deletes everywhere.
//
// OneDrive has no custom file properties, so the sync facts travel in the file name ("logical name" + one value):
//   m-<id>.<u>.zip     meeting.json + files.json + files/<n> (document photos).  u = last edit time
//   a-<id>.<s>.zip     the meeting's audio chunks.                               s = samples
//   v-<id>.<u>.json    one saved voice.                                          u = last edit time
//   t-<id>.<kind>.json tombstone: this meeting ('m') or voice ('v') was deleted.
// A newer copy is uploaded under its new name first, then the old file is deleted (left-overs are tidied on the next run).
import { db } from './db.js';
import { ZipWriter, readZip } from './backup.js';

// The Microsoft sign-in key (app registration "Application (client) ID"). Public by design.
const BUILT_IN_CLIENT_ID = '';
const AUTH = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const SCOPE = 'Files.ReadWrite.AppFolder offline_access';
const G = 'https://graph.microsoft.com/v1.0/me/drive';
const ROOT = G + '/special/approot';
const DB_NAME = 'notaio';
const enc = new TextEncoder();

const cfg = Object.assign({ on: false, audio: false, clientId: '', token: '', exp: 0, refresh: '', last: 0, signedInOnce: false }, JSON.parse(localStorage.getItem('syncMs') || '{}'));
const saveCfg = () => localStorage.setItem('syncMs', JSON.stringify(cfg));
const getDeleted = () => { try { return JSON.parse(localStorage.getItem('syncDeleted') || '{"m":{},"v":{}}'); } catch { return { m: {}, v: {} }; } };
const setDeleted = (d) => localStorage.setItem('syncDeleted', JSON.stringify(d));

let hooks = { busy: () => false, onChange: () => {}, onStatus: () => {} };
let running = null, timer = null, lastError = '';

const clientId = () => BUILT_IN_CLIENT_ID || cfg.clientId;
const tokenOk = () => !!cfg.token && Date.now() < cfg.exp - 60e3;
const redirectUri = () => new URL('./', location.href).href;
const AGAIN = 'Accedi di nuovo a Microsoft per continuare a sincronizzare';

class NeedSignIn extends Error { constructor() { super('Microsoft sign-in needed'); } }

// ---- Sign-in (OAuth code + PKCE, the Microsoft way for web apps) -------------------------------------
// Browsers: full-page redirect to Microsoft and back. Home-screen app: a pop-up, which hands the one-time code back
// (message to its opener, BroadcastChannel or shared storage, whichever the phone allows), then closes.
// The app swaps the code for a token plus a refresh token, so it renews by itself for about a day without any screen.
export const standalone = () => !!(navigator.standalone || matchMedia('(display-mode: standalone)').matches);
const HANDOFF = 'syncHandoff';
let pendingPopup = null; // { state, timer }

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomStr = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const verifiers = () => { try { return JSON.parse(localStorage.getItem('syncPkce') || '{}'); } catch { return {}; } };

async function authUrl(state, silent) {
  const verifier = randomStr();
  const v = verifiers(); v[state] = { verifier, at: Date.now() };
  for (const k of Object.keys(v)) if (Date.now() - v[k].at > 30 * 60e3) delete v[k];
  localStorage.setItem('syncPkce', JSON.stringify(v));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  const u = new URL(AUTH + '/authorize');
  u.search = new URLSearchParams({ client_id: clientId(), redirect_uri: redirectUri(), response_type: 'code', response_mode: 'fragment', scope: SCOPE, state, code_challenge: challenge, code_challenge_method: 'S256', ...(silent ? { prompt: 'none' } : { prompt: 'select_account' }) });
  return u.href;
}
async function tokenCall(params) {
  const r = await fetch(AUTH + '/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId(), scope: SCOPE, ...params }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) { const e = new Error(j.error_description?.split('\r\n')[0] || j.error || 'Microsoft ' + r.status); e.code = j.error; throw e; }
  cfg.token = j.access_token; cfg.exp = Date.now() + (+j.expires_in || 3600) * 1000;
  if (j.refresh_token) cfg.refresh = j.refresh_token;
  cfg.on = true; cfg.signedInOnce = true; lastError = ''; saveCfg();
}
async function redeem(code, state) {
  const v = verifiers(), rec = v[state]; delete v[state]; localStorage.setItem('syncPkce', JSON.stringify(v));
  if (!rec) throw new Error('Accesso scaduto. Riprova');
  await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: rec.verifier });
}
// Renew quietly with the refresh token. False when Microsoft wants the user again.
let refreshing = null;
function refreshToken() {
  if (!cfg.refresh || !clientId()) return Promise.resolve(false);
  return refreshing ||= tokenCall({ grant_type: 'refresh_token', refresh_token: cfg.refresh })
    .then(() => true, (e) => { if (e.code === 'invalid_grant' || e.code === 'interaction_required') { cfg.refresh = ''; saveCfg(); } return false; })
    .finally(() => { refreshing = null; });
}

// Must be called straight from a tap (pop-ups need one).
export async function signIn({ silent = false, popup = standalone() } = {}) {
  if (!clientId()) throw new Error('Prima aggiungi il codice dell\'app Microsoft');
  const state = (popup ? 'p.' : 'r.') + Math.random().toString(36).slice(2);
  if (!popup) {
    sessionStorage.setItem('syncState', state);
    sessionStorage.setItem('syncSilentTried', '1');
    location.assign(await authUrl(state, silent));
    return;
  }
  // Open the window first (still inside the tap), then point it at Microsoft.
  const win = window.open('about:blank', 'nt-ms-signin');
  if (!win) { lastError = 'La finestra di accesso è stata bloccata. Riprova'; hooks.onStatus('idle'); return; }
  localStorage.setItem('syncPopupState', state);
  win.location.href = await authUrl(state, silent);
  clearTimeout(pendingPopup?.timer);
  pendingPopup = { state, timer: setTimeout(() => { if (pendingPopup?.state === state && !tokenOk()) { lastError = 'L\'accesso non è tornato all\'app'; hooks.onStatus('idle'); } }, 5 * 60e3) };
}

async function popupResult(d) {
  if (!d || d.type !== 'nt-sync-code') return;
  const want = pendingPopup?.state || localStorage.getItem('syncPopupState');
  if (!want || d.state !== want) return;
  clearTimeout(pendingPopup?.timer); pendingPopup = null; localStorage.removeItem('syncPopupState'); localStorage.removeItem(HANDOFF);
  if (d.code) {
    try { await redeem(d.code, d.state); hooks.onStatus('idle'); syncNow().catch((e) => console.warn('sync', e)); }
    catch (e) { lastError = 'Accesso a Microsoft non completato: ' + e.message; hooks.onStatus('idle'); }
  } else { lastError = d.error === 'access_denied' ? 'Accesso a Microsoft annullato' : 'Accesso a Microsoft non completato. Riprova'; hooks.onStatus('idle'); }
}

// At start-up: is this page Microsoft coming back? 'popup' when this page is the pop-up (the app must not start here),
// a promise when it is a full-page return whose code still has to be swapped for a token.
function takeRedirect() {
  if (!location.hash.includes('state=')) return '';
  const p = new URLSearchParams(location.hash.slice(1));
  const state = p.get('state') || '';
  history.replaceState(null, '', location.pathname + location.search);
  if (state.startsWith('p.')) {
    const d = { type: 'nt-sync-code', state, code: p.get('code') || '', error: p.get('error') || '' };
    try { window.opener?.postMessage(d, location.origin); } catch {}
    try { const bc = new BroadcastChannel('nt-sync'); bc.postMessage(d); bc.close(); } catch {}
    try { localStorage.setItem(HANDOFF, JSON.stringify({ ...d, at: Date.now() })); } catch {}
    document.body.innerHTML = `<div style="font:17px/1.5 system-ui,sans-serif;padding:48px 24px;text-align:center;background:#141516;color:#E9E4DA;min-height:100vh">
      <h2 style="margin:0 0 8px">${d.code ? 'Accesso fatto' : 'Accesso non riuscito'}</h2>
      <p style="opacity:.7">Chiudi questa finestra e torna all'app.</p></div>`;
    setTimeout(() => { try { window.close(); } catch {} }, 600);
    return 'popup';
  }
  const ok = state && state === sessionStorage.getItem('syncState');
  if (!ok) return '';
  sessionStorage.removeItem('syncState');
  if (p.get('code')) return redeem(p.get('code'), state).catch((e) => { lastError = 'Accesso a Microsoft non completato: ' + e.message; });
  if (p.get('error')) lastError = p.get('error') === 'access_denied' ? 'Accesso a Microsoft annullato' : AGAIN;
  return '';
}
function listenForPopup() {
  addEventListener('message', (e) => { if (e.origin === location.origin) popupResult(e.data); });
  try { new BroadcastChannel('nt-sync').onmessage = (e) => popupResult(e.data); } catch {}
  const fromStorage = () => { try { const d = JSON.parse(localStorage.getItem(HANDOFF) || 'null'); if (d && Date.now() - d.at < 10 * 60e3) popupResult(d); } catch {} };
  addEventListener('storage', (e) => { if (e.key === 'notaio:' + HANDOFF || e.key === HANDOFF) fromStorage(); });
  addEventListener('focus', fromStorage);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') fromStorage(); });
  fromStorage();
}

// ---- OneDrive calls (Microsoft Graph) ---------------------------------------------------------------
async function api(url, opts = {}, retry = true) {
  if (!tokenOk() && !(await refreshToken())) throw new NeedSignIn();
  const r = await fetch(url, { ...opts, headers: { Authorization: 'Bearer ' + cfg.token, ...(opts.headers || {}) } });
  if (r.status === 401) { cfg.token = ''; saveCfg(); if (retry && await refreshToken()) return api(url, opts, false); throw new NeedSignIn(); }
  if ((r.status === 429 || r.status === 503) && retry) { await new Promise((ok) => setTimeout(ok, Math.min(30, +r.headers.get('Retry-After') || 5) * 1000)); return api(url, opts, false); }
  if (!r.ok) { let t = ''; try { t = (await r.json()).error?.message || ''; } catch {} throw new Error(`OneDrive ha risposto ${r.status}${t ? ': ' + t : ''}`); }
  return r;
}
const NAME = /^([mavt])-(.+)\.([^.]+)\.(zip|json)$/;
const fileName = (logical, val) => logical.replace(/\.(zip|json)$/, `.${val}.$1`);
const propsVal = (k, p) => (k === 'a' ? p.s : k === 't' ? p.kind : p.u);
// Returns { logical name -> { id, name, appProperties } }, keeping the newest copy and noting older duplicates in .extra.
async function listAll() {
  const out = []; let url = `${ROOT}/children?$select=id,name,size&$top=999`;
  while (url) { const r = await (await api(url)).json(); out.push(...(r.value || [])); url = r['@odata.nextLink'] || ''; }
  const files = [], best = new Map();
  for (const f of out) {
    const x = NAME.exec(f.name); if (!x) continue;
    const [, k, id, val, ext] = x;
    const p = { k, id, ...(k === 'a' ? { s: val } : k === 't' ? { kind: val } : { u: val }) };
    const it = { id: f.id, name: `${k}-${id}.${ext}`, file: f.name, size: f.size, appProperties: p, extra: [] };
    const cur = best.get(it.name);
    if (!cur) best.set(it.name, it);
    else if (k !== 't' && +val > +propsVal(k, cur.appProperties)) { it.extra = [...cur.extra, cur]; best.set(it.name, it); }
    else cur.extra.push(it);
  }
  for (const it of best.values()) files.push(it);
  return files;
}
const pathFor = (name) => `${ROOT}:/${encodeURIComponent(name)}:`;
// Create or replace a file under the name that carries its sync value, then drop the copy it replaces.
async function upload(existing, name, props, body) {
  const real = fileName(name, propsVal(props.k, props));
  const type = body.type || 'application/octet-stream';
  let item;
  if (body.size < 4e6) item = await (await api(`${pathFor(real)}/content`, { method: 'PUT', headers: { 'Content-Type': type }, body })).json();
  else {
    const s = await (await api(`${pathFor(real)}/createUploadSession`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }) })).json();
    const CH = 320 * 1024 * 30; // ~9.4 MB, a multiple of 320 KB as OneDrive asks
    for (let at = 0; at < body.size; at += CH) {
      const end = Math.min(body.size, at + CH);
      let r;
      for (let tries = 0; ; tries++) {
        try { r = await fetch(s.uploadUrl, { method: 'PUT', headers: { 'Content-Range': `bytes ${at}-${end - 1}/${body.size}` }, body: body.slice(at, end) }); } catch (e) { if (tries < 2) continue; throw e; }
        if (r.ok || tries >= 2 || r.status < 500) break;
      }
      if (!r.ok) throw new Error(`OneDrive ha rifiutato il caricamento (${r.status})`);
      if (end === body.size) item = await r.json();
    }
  }
  for (const old of [existing, ...(existing?.extra || [])]) if (old && old.file !== real) await remove(old);
  return item;
}
async function download(f) {
  const it = await (await api(`${G}/items/${f.id}?$select=id,@microsoft.graph.downloadUrl`)).json();
  const url = it['@microsoft.graph.downloadUrl'];
  if (!url) return (await api(`${G}/items/${f.id}/content`)).blob();
  const r = await fetch(url); if (!r.ok) throw new Error(`OneDrive ha risposto ${r.status}`);
  return r.blob();
}
const remove = async (f) => { try { await api(`${G}/items/${f.id}`, { method: 'DELETE' }); } catch (e) { if (!/404/.test(e.message)) throw e; } };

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
  if (!m || !m.id) throw new Error('una riunione su OneDrive è danneggiata');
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
      for (const n of kind === 'm' ? [`m-${id}.zip`, `a-${id}.zip`] : [`v-${id}.json`]) { const f = find(n); if (f) { for (const x of [f, ...(f.extra || [])]) await remove(x); byName.delete(n); } }
      if (!find(`t-${id}.json`)) { const t = await upload(null, `t-${id}.json`, { k: 't', id, kind }, new Blob(['{}'], { type: 'application/json' })); byName.set(`t-${id}.json`, { id: t.id, name: `t-${id}.json`, file: t.name, appProperties: { k: 't', id, kind }, extra: [] }); }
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

// Public: sync now. Resolves to a summary, or throws (NeedSignIn when Microsoft wants the user again).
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
      lastError = e instanceof NeedSignIn ? AGAIN : (e.message || String(e));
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
  needsTap: cfg.on && cfg.signedInOnce && !tokenOk() && !cfg.refresh && standalone(),
  on: cfg.on, audio: cfg.audio, last: cfg.last, signedIn: tokenOk() || !!cfg.refresh, signedInOnce: cfg.signedInOnce,
  clientId: clientId(), builtInClientId: !!BUILT_IN_CLIENT_ID, error: lastError, running: !!running,
});
export function setSync(patch) { Object.assign(cfg, patch); if (patch.on === false) { cfg.token = ''; cfg.exp = 0; cfg.refresh = ''; } saveCfg(); }
export const NeedSignInError = NeedSignIn;

// Start-up: take a sign-in code from the address bar, then sync on open, after edits (a short pause first) and on return to the app.
export function initSync(h) {
  hooks = { ...hooks, ...h };
  const back = takeRedirect();
  if (back === 'popup') return { redirecting: true };
  listenForPopup();
  if (!cfg.on && !back) return { redirecting: false };
  // No token and no refresh token: quietly ask Microsoft again, once per app launch (no screen if still signed in there).
  // Not in the home-screen app: there it needs a tap (pop-up), so the app shows a "Sync" button instead.
  if (!back && !standalone() && !tokenOk() && !cfg.refresh && cfg.signedInOnce && clientId() && !sessionStorage.getItem('syncSilentTried') && navigator.onLine !== false) {
    signIn({ silent: true });
    return { redirecting: true };
  }
  const later = (ms) => { clearTimeout(timer); timer = setTimeout(() => { if (tokenOk() || cfg.refresh) syncNow().catch((e) => console.warn('sync', e)); }, ms); };
  addEventListener('data-changed', () => later(15e3));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && Date.now() - cfg.last > 60e3) later(1500); });
  addEventListener('online', () => later(1500));
  if (back) back.then(() => { hooks.onStatus('idle'); later(300); }); else later(800);
  return { redirecting: false };
}
