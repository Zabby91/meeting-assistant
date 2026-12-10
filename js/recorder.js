// Microphone recording to 16 kHz PCM chunks in IndexedDB, plus screen wake lock.
import { db, SR } from './db.js';

const CHUNK = SR * 5; // flush every 5 s so a crash loses little

export class Recorder {
  constructor(meeting, onTick) {
    this.m = meeting;
    this.onTick = onTick || (() => {});
    this.pending = []; this.pendingN = 0;
    this.level = 0;
    this.running = false;
    this.writeQ = Promise.resolve();
  }

  get seconds() { return (this.m.samples + this.pendingN) / SR; }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true },
    });
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    await this.ctx.audioWorklet.addModule('js/recorder-worklet.js');
    this.src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'rec16k', { numberOfInputs: 1, numberOfOutputs: 1 });
    this.node.port.onmessage = (e) => this.onBlock(e.data);
    const mute = this.ctx.createGain(); mute.gain.value = 0;
    this.src.connect(this.node); this.node.connect(mute); mute.connect(this.ctx.destination);
    this.ctx.onstatechange = () => this.onTick();
    if (this.ctx.state !== 'running') await this.ctx.resume();
    this.running = true; this.lastBlock = Date.now();
    await wake.on();
    this._vis = async () => {
      if (document.visibilityState === 'visible' && this.running) {
        try { if (this.ctx.state !== 'running') await this.ctx.resume(); } catch {}
        wake.on();
      }
    };
    document.addEventListener('visibilitychange', this._vis);
  }

  get interrupted() { return this.running && this.ctx && (this.ctx.state !== 'running' || Date.now() - this.lastBlock > 2500); }

  onBlock(block) {
    if (!this.running) return;
    this.lastBlock = Date.now();
    let pk = 0;
    for (let i = 0; i < block.length; i += 8) { const a = Math.abs(block[i]); if (a > pk) pk = a; }
    this.level = pk / 32768;
    this.pending.push(block); this.pendingN += block.length;
    if (this.pendingN >= CHUNK) this.flush();
    this.onTick();
  }

  flush() {
    if (!this.pendingN) return this.writeQ;
    const out = new Int16Array(this.pendingN);
    let o = 0; for (const b of this.pending) { out.set(b, o); o += b.length; }
    this.pending = []; this.pendingN = 0;
    const m = this.m;
    const idx = m.chunkOffsets.length;
    m.chunkOffsets.push(m.samples);
    m.samples += out.length;
    m.duration = m.samples / SR;
    this.writeQ = this.writeQ.then(async () => { await db.putChunk(m.id, idx, out); await db.putMeeting(m); });
    return this.writeQ;
  }

  async stop() {
    this.running = false;
    document.removeEventListener('visibilitychange', this._vis);
    try { this.node.port.onmessage = null; this.src.disconnect(); this.node.disconnect(); } catch {}
    this.stream.getTracks().forEach((t) => t.stop());
    try { await this.ctx.close(); } catch {}
    await this.flush();
    await wake.off();
  }
}

// Keep the screen on. iOS stops the microphone when the phone locks.
export const wake = {
  lock: null,
  supported: 'wakeLock' in navigator,
  async on() {
    if (!this.supported) return false;
    try {
      if (this.lock && !this.lock.released) return true;
      this.lock = await navigator.wakeLock.request('screen');
      return true;
    } catch { return false; }
  },
  async off() { try { await this.lock?.release(); } catch {} this.lock = null; },
  get active() { return !!(this.lock && !this.lock.released); },
};

// Decode an imported audio file into 16 kHz PCM chunks for a meeting.
export async function importAudioFile(meeting, file, onProgress = () => {}) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  onProgress('Decoding audio…');
  const buf = await file.arrayBuffer();
  const audio = await new Promise((res, rej) => ctx.decodeAudioData(buf, res, rej));
  ctx.close();
  const len = Math.ceil(audio.duration * SR);
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const off = new OAC(1, len, SR);
  const src = off.createBufferSource(); src.buffer = audio; src.connect(off.destination); src.start();
  onProgress('Resampling…');
  const res = await off.startRendering();
  const f = res.getChannelData(0);
  meeting.chunkOffsets = []; meeting.samples = 0;
  for (let i = 0; i < f.length; i += CHUNK) {
    const n = Math.min(CHUNK, f.length - i);
    const out = new Int16Array(n);
    for (let k = 0; k < n; k++) { const v = Math.max(-1, Math.min(1, f[i + k])); out[k] = v < 0 ? v * 32768 : v * 32767; }
    await db.putChunk(meeting.id, meeting.chunkOffsets.length, out);
    meeting.chunkOffsets.push(meeting.samples);
    meeting.samples += n;
  }
  meeting.duration = meeting.samples / SR;
  await db.putMeeting(meeting);
}
