importScripts('./assets/ort.wasm.min.js');
ort.env.wasm.wasmPaths = new URL('./assets/', location.href).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
let session, vocab;

async function load() {
  const [model, dictionary] = await Promise.all([
    ort.InferenceSession.create('./assets/mms-tts-vie-int8.onnx', { executionProviders: ['wasm'] }),
    fetch('./assets/vocab.json').then(r => r.json())
  ]);
  session = model;
  vocab = dictionary;
  postMessage({ ready: true });
}

// Limit the length of each inference and preserve a pause between sentences.
function split(text) {
  const digits = 'không một hai ba bốn năm sáu bảy tám chín'.split(' ');
  const parts = [];
  const normalized = text.normalize('NFC').toLowerCase().replace(/\d/g, d => ` ${digits[d]} `);
  for (let phrase of normalized.split(/[.!?;:\n…]+/)) {
    phrase = Array.from(phrase, c => c in vocab ? c : ' ').join('').replace(/\s+/g, ' ').trim();
    while (phrase.length > 100) {
      let cut = phrase.lastIndexOf(' ', 100);
      if (cut < 40) cut = 100;
      parts.push(phrase.slice(0, cut));
      phrase = phrase.slice(cut).trim();
    }
    if (/[a-zÀ-ỹ]/u.test(phrase)) parts.push(phrase);
  }
  return parts;
}

async function synthesize(text) {
  const phrases = split(text);
  if (!phrases.length) throw new Error('Hãy nhập một câu tiếng Việt.');
  const start = performance.now();
  const clips = [];
  for (const phrase of phrases) {
    postMessage({ progress: `${clips.length + 1}/${phrases.length}` });
    // VITS Vietnamese tokenizer: blank ID 0 before, between and after characters.
    const ids = new BigInt64Array(phrase.length * 2 + 1);
    for (let i = 0; i < phrase.length; ++i) ids[2 * i + 1] = BigInt(vocab[phrase[i]]);
    const feeds = {};
    for (const name of session.inputNames) {
      const data = name === 'input_ids' ? ids : new BigInt64Array(ids.length).fill(1n);
      feeds[name] = new ort.Tensor('int64', data, [1, ids.length]);
    }
    const outputs = await session.run(feeds);
    const audio = outputs.waveform.data;
    if (!audio.length || !audio.every(Number.isFinite) || !audio.some(x => Math.abs(x) > 0.001)) {
      throw new Error('Không tạo được âm thanh. Hãy thử câu khác.');
    }
    clips.push(audio.slice());
    Object.values(outputs).forEach(t => t.dispose());
  }
  const gap = 4000;
  const samples = new Float32Array(clips.reduce((n, c) => n + c.length, 0) + (clips.length - 1) * gap);
  let offset = 0;
  for (const clip of clips) {
    samples.set(clip, offset);
    offset += clip.length + gap;
  }
  postMessage({ samples, elapsed: performance.now() - start }, [samples.buffer]);
}

onmessage = async ({ data }) => {
  try {
    if (!session) await load();
    await synthesize(data);
  } catch (error) {
    console.error(error);
    postMessage({ error: error.message || 'Không thể chạy mô hình trên trình duyệt này.' });
  }
};
