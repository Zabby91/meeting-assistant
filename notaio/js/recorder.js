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

// Keep the screen on. iOS stops the microphone, and freezes transcription, when the phone locks.
// Two mechanisms together: the Screen Wake Lock API, and a tiny silent looping video, which also
// holds the screen on iPhones where the wake lock is refused or silently dropped.
export const wake = {
  lock: null, want: false, video: null,
  supported: 'wakeLock' in navigator,
  // Call directly inside a tap: iOS only lets media start from a user gesture.
  arm() {
    try {
      if (!this.video) {
        const v = document.createElement('video');
        v.setAttribute('playsinline', ''); v.setAttribute('title', 'Meeting Assistant');
        v.loop = true; v.src = 'media/awake.mp4'; v.volume = 0.001; // not "muted": a muted video does not hold the screen
        v.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0.01;pointer-events:none';
        document.body.appendChild(v);
        this.video = v;
      }
      const p = this.video.play(); if (p) p.catch(() => {});
    } catch {}
  },
  async on() {
    this.want = true;
    if (this.video && this.video.paused) { const p = this.video.play(); if (p) p.catch(() => {}); }
    if (!this.supported) return false;
    try {
      if (this.lock && !this.lock.released) return true;
      this.lock = await navigator.wakeLock.request('screen');
      // the system can drop the lock at any time: take it back while we still need it
      this.lock.addEventListener('release', () => { if (this.want && document.visibilityState === 'visible') setTimeout(() => this.on(), 500); });
      return true;
    } catch { return false; }
  },
  async off() { this.want = false; try { this.video?.pause(); } catch {} try { await this.lock?.release(); } catch {} this.lock = null; },
  get active() { return !!(this.lock && !this.lock.released) || !!(this.video && !this.video.paused); },
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wake.want) wake.on(); });
setInterval(() => { if (wake.want && document.visibilityState === 'visible') wake.on(); }, 20000);

// Record a short voice sample straight into memory (16 kHz mono).
export async function captureSnippet(seconds, onTick = () => {}) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  try {
    await ctx.audioWorklet.addModule('js/recorder-worklet.js');
    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'rec16k', { numberOfInputs: 1, numberOfOutputs: 1 });
    const mute = ctx.createGain(); mute.gain.value = 0;
    src.connect(node); node.connect(mute); mute.connect(ctx.destination);
    if (ctx.state !== 'running') await ctx.resume();
    const want = seconds * SR, parts = []; let n = 0;
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('no sound from the microphone')), (seconds + 8) * 1000);
      node.port.onmessage = (e) => {
        parts.push(e.data); n += e.data.length;
        let pk = 0; for (let i = 0; i < e.data.length; i += 8) pk = Math.max(pk, Math.abs(e.data[i]));
        onTick(Math.max(0, seconds - n / SR), pk / 32768);
        if (n >= want) { clearTimeout(to); node.port.onmessage = null; resolve(); }
      };
    });
    const out = new Float32Array(n); let o = 0;
    for (const p of parts) { for (let i = 0; i < p.length; i++) out[o + i] = p[i] / 32768; o += p.length; }
    return out;
  } finally { stream.getTracks().forEach((t) => t.stop()); try { await ctx.close(); } catch {} }
}
