/*!
 * vieneu4browser — worker.js
 *
 * Web Worker chạy toàn bộ pipeline VieNeu-TTS v3 Nano:
 *   G2P (engine/g2p.js) → ONNX Runtime Web (engine/pipeline.js).
 * Tải weights + từ điển phiên âm một lần rồi phục vụ các yêu cầu synth.
 */
'use strict';

importScripts('assets/ort.wasm.min.js', 'engine/g2p_data.js', 'engine/g2p.js', 'engine/pipeline.js?v=5');

const ORT = self.ort;
ORT.env.wasm.wasmPaths = new URL('assets/', self.location).href;
ORT.env.wasm.proxy = false;
ORT.env.logLevel = 'error';

// Pages không gửi COOP/COEP → không có SharedArrayBuffer → về 1 luồng.
const canThread = self.crossOriginIsolated && typeof SharedArrayBuffer === 'function';
ORT.env.wasm.numThreads = canThread ? Math.min(4, navigator.hardwareConcurrency || 4) : 1;

let pipeline = null;
let voiceData = null;

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

/** Chọn số luồng WASM theo yêu cầu UI (chỉ có tác dụng khi có SharedArrayBuffer). */
function applyThreads(threads) {
  const want = Math.max(1, Math.min(16, Number(threads) || 0));
  ORT.env.wasm.numThreads = canThread && want > 0 ? want : 1;
}

/** Giải nén gzip trong trình duyệt (DecompressionStream, có everywhere từ 2023). */
async function gunzip(bytes) {
  if (!self.DecompressionStream) throw new Error('Hãy cập nhật trình duyệt để hỗ trợ giải nén gzip.');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function init(variant, threads) {
  if (!['lite', 'hq', 'ultra'].includes(variant)) throw new Error('Phiên bản model không hợp lệ');
  applyThreads(threads);
  post({ type: 'status', message: 'Đang nạp bảng phiên âm…' });
  const [config, constants, voices] = await Promise.all(
    ['engine/config.json', 'engine/constants.json', 'engine/voices_v3_nano.json']
      .map((u) => fetch(u).then((r) => { if (!r.ok) throw new Error(`Không tải được ${u}`); return r.json(); }))
  );
  voiceData = voices;
  const gz = new Uint8Array(await (await fetch('engine/g2p_lexicon.tsv.gz')).arrayBuffer());
  const tsv = new TextDecoder().decode(await gunzip(gz));
  const nWords = self.NanoG2P.init(tsv);

  pipeline = new NanoPipeline(ORT, {
    config, constants, voices,
    weightsDir: 'weights/',
    manifest: await fetch('weights/manifest.json?v=2').then((r) => {
      if (!r.ok) throw new Error('Không tải được thông tin model');
      return r.json();
    }),
  });
  await pipeline.load((label, loaded, total) => post({ type: 'progress', label, loaded, total }), variant);
  post({
    type: 'ready',
    threads: ORT.env.wasm.numThreads,
    lexiconWords: nWords,
    defaultVoice: pipeline.defaultVoice,
    voices: Object.entries(pipeline.voices).map(([name, v]) => ({
      name, description: v.description || '', gender: v.gender || '',
    })),
  });
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'load') {
      await init(msg.variant, msg.threads);
    } else if (msg.type === 'synth') {
      if (!pipeline || !pipeline.ready) throw new Error('Model chưa nạp xong');
      const t0 = performance.now();
      const opts = msg.opts || {};
      const result = await pipeline.synthesize(msg.text, {
        ...opts,
        onChunk: opts.stream
          ? (i, n, samples, chunkText, gap) => {
            // Sao chép: buffer gốc còn dùng để ghép thành wav cuối.
            const copy = samples.slice();
            post({ type: 'chunk', id: msg.id, i, n, chunkText, gap, samples: copy }, [copy.buffer]);
          }
          : undefined,
      });
      post({
        type: 'result',
        id: msg.id,
        samples: result.samples,
        sampleRate: result.sampleRate,
        chunks: result.chunks,
        seed: result.seed,
        chunkTexts: result.chunkTexts,
        chunkGaps: result.chunkGaps,
        chunkMeta: result.chunkMeta,
        metrics: result.metrics,
        threads: ORT.env.wasm.numThreads,
        elapsedMs: Math.round(performance.now() - t0),
      }, [result.samples.buffer]);
    } else {
      throw new Error(`Yêu cầu không rõ: ${msg.type}`);
    }
  } catch (err) {
    post({ type: 'error', id: msg.id, message: String((err && err.message) || err) });
  }
};
