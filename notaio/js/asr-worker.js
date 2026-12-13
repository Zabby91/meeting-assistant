// Runs Whisper (and optional speaker embeddings) off the main thread, fully on-device.
import { pipeline, env, AutoProcessor, AutoModelForXVector } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

env.allowLocalModels = false;
const THREADS = self.crossOriginIsolated ? Math.max(1, Math.min(4, (self.navigator?.hardwareConcurrency || 2) - 1)) : 1;
try { env.backends.onnx.wasm.numThreads = THREADS; } catch {}

const BIG = /large|turbo/;
let asr = null, asrKey = '', asrGpu = false;
let sv = null;

const post = (m) => self.postMessage(m);

function progressCb(id) {
  const files = {};
  return (p) => {
    if (p.status === 'progress' && p.total) {
      files[p.file] = [p.loaded, p.total];
      let l = 0, t = 0;
      for (const k in files) { l += files[k][0]; t += files[k][1]; }
      post({ id, type: 'download', loaded: l, total: t });
    }
  };
}

async function loadAsr(id, model, preferGpu) {
  const key = model + '|' + preferGpu;
  if (asr && asrKey === key) return asr;
  if (sv) { try { await sv.model.dispose(); } catch {} sv = null; }
  if (asr) { try { await asr.dispose(); } catch {} asr = null; }
  const tryLoad = (device, dtype) => pipeline('automatic-speech-recognition', model, { device, dtype, progress_callback: progressCb(id) });
  if (preferGpu && self.navigator?.gpu) {
    try {
      post({ id, type: 'stage', stage: 'loading the speech model on the graphics chip' });
      // the large model only fits in half precision; phones without f16 shaders get the 4-bit encoder
      let f16 = false; try { f16 = !!(await self.navigator.gpu.requestAdapter())?.features.has('shader-f16'); } catch {}
      // Android Chrome closes the tab when the half-precision encoder (~1.3 GB) loads: use the 4-bit one there too
      const android = /Android/i.test(self.navigator?.userAgent || '');
      asr = await tryLoad('webgpu', BIG.test(model) ? { encoder_model: f16 && !android ? 'fp16' : 'q4', decoder_model_merged: 'q4' } : { encoder_model: 'fp32', decoder_model_merged: 'q4' });
      asrKey = key; asrGpu = true; post({ id, type: 'device', device: 'webgpu' });
      return asr;
    } catch (e) { post({ id, type: 'note', text: 'WebGPU not usable, falling back to CPU: ' + e.message }); }
  }
  post({ id, type: 'stage', stage: 'loading the speech model (compatibility mode)', threads: THREADS });
  // full-precision encoder: the fully quantized one mishears noticeably more. Only the large model stays quantized, for memory.
  asr = await tryLoad('wasm', BIG.test(model) ? 'q4' : /small/.test(model) ? 'q8' : { encoder_model: 'fp32', decoder_model_merged: 'q8' });
  asrKey = key; asrGpu = false; post({ id, type: 'device', device: 'wasm' });
  return asr;
}

self.onmessage = async (e) => {
  const { id, cmd } = e.data;
  try {
    if (cmd === 'transcribe') {
      const { audio, model, language, preferGpu } = e.data;
      const p = await loadAsr(id, model, preferGpu);
      // max_new_tokens and no_repeat_ngram_size stop the model from looping on audio it cannot understand
      const opts = { return_timestamps: true, chunk_length_s: 30, stride_length_s: 5, max_new_tokens: 224, no_repeat_ngram_size: 6 };
      if (!model.endsWith('.en')) { opts.task = 'transcribe'; if (language && language !== 'auto') opts.language = language; }
      post({ id, type: 'stage', stage: 'transcribing', threads: THREADS, gpu: asrGpu });
      const out = await p(audio, opts);
      post({ id, type: 'stage', stage: '' });
      const dur = audio.length / 16000;
      const segs = (out.chunks || []).map((c) => ({
        start: c.timestamp[0] ?? 0,
        end: c.timestamp[1] ?? dur,
        text: (c.text || '').trim(),
      })).filter((s) => s.text);
      post({ id, type: 'done', segments: segs });
    } else if (cmd === 'embed') {
      // Speaker embeddings (WavLM x-vectors) for a list of Float32 clips.
      if (!sv) {
        if (asr) { try { await asr.dispose(); } catch {} asr = null; asrKey = ''; } // free memory first
        post({ id, type: 'stage', stage: 'loading the voice model', threads: THREADS });
        const name = 'Xenova/wavlm-base-plus-sv';
        const processor = await AutoProcessor.from_pretrained(name, { progress_callback: progressCb(id) });
        const model = await AutoModelForXVector.from_pretrained(name, { dtype: 'q8', device: 'wasm', progress_callback: progressCb(id) });
        sv = { processor, model };
      }
      const out = [];
      post({ id, type: 'stage', stage: 'analysing voices', threads: THREADS });
      for (let i = 0; i < e.data.clips.length; i++) {
        const inputs = await sv.processor(e.data.clips[i]);
        const r = await sv.model(inputs);
        const emb = r.embeddings || r.logits;
        out.push(Array.from(emb.data));
        post({ id, type: 'progress', done: i + 1, total: e.data.clips.length });
      }
      post({ id, type: 'stage', stage: '' });
      post({ id, type: 'done', embeddings: out });
    }
  } catch (err) {
    post({ id, type: 'error', message: String(err?.message || err) });
  }
};
