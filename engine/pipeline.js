/*!
 * vieneu4browser — engine/pipeline.js
 *
 * VieNeu-TTS v3 Nano tổng hợp trong browser: port 1:1 vòng suy luận của
 * `vieneu/v3nano.py` (pip `vieneu` 3.9.2, Apache-2.0, pnnbao97) sang ONNX
 * Runtime Web.
 *
 * Pipeline mỗi chunk:
 *   phonemes → ids (bos…eos) → text_encoder → ctx [1,L,256]
 *   duration_predictor(ctx, mask, spk) → log_seconds
 *   secs = min(e^log_s / speed, 15 s); T = max(2, round(secs · fps))
 *   x ~ N(0,1) [1,144,T] → Euler `steps` bước + CFG qua vector_estimator
 *   codec_decoder(x) → wav 24 kHz → trim & fade mép
 * Các chunk ghép bằng join_audio_chunks(silence_ps=gaps_to_silence(gaps)).
 *
 * File này là classic script (dùng trong Web Worker qua importScripts),
 * xuất global `NanoPipeline`.
 */
(function (global) {
  'use strict';

  const SAMPLE_RATE = 24000;          // config.sample_rate
  const LATENT_ROWS = 144;            // latent_dim 24 × group 6
  const MAX_CHUNK_SECONDS = 15;       // _MAX_CHUNK_SECONDS trong v3nano.py
  const MIN_FRAMES = 2;               // _MIN_FRAMES trong v3nano.py

  // Nghỉ giữa các chunk — V3_GAP_SILENCE trong vieneu_utils/core_utils.py
  const GAP_SILENCE = { para: 0.70, sentence: 0.50, minor: 0.30 };

  // Cắt/fade mép chunk — EDGE_* trong vieneu_utils/core_utils.py
  const EDGE_THRESH_DB = -45.0, EDGE_KEEP_S = 0.04, EDGE_FADE_S = 0.015;

  // ── RNG xác định theo seed (mulberry32 + Box–Muller) ─────────────────────
  // Không trùng dòng số với numpy default_rng(seed) — cùng seed cho cùng kết
  // quả trong runtime JS, nhưng khác waveform so với chạy Python. Chất lượng
  // không đổi (flow-matching rẽ nhánh theo nguồn nhiễu).
  function makeRandn(seed) {
    let a = (seed >>> 0) || 0x9E3779B9;
    const next = function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return function (n) {
      const out = new Float32Array(n);
      for (let i = 0; i < n; i += 2) {
        const u1 = Math.max(next(), 1e-12), u2 = next();
        const r = Math.sqrt(-2 * Math.log(u1));
        out[i] = r * Math.cos(2 * Math.PI * u2);
        if (i + 1 < n) out[i + 1] = r * Math.sin(2 * Math.PI * u2);
      }
      return out;
    };
  }

  // ── Cắt im lặng mép + fade cosine (vieneu_utils/core_utils.py) ────────────
  /** (lead, tail) số mẫu im lặng hai đầu; wav toàn im lặng → (len, 0). */
  function edgeSilence(wav, sr) {
    const win = Math.max(1, Math.round(0.01 * sr));
    const nWin = Math.floor(wav.length / win);
    if (nWin === 0) return [wav.length, 0];
    const thresh = Math.pow(10, EDGE_THRESH_DB / 20);
    let first = -1, last = -1;
    for (let w = 0; w < nWin; ++w) {
      let s = 0;
      for (let i = 0; i < win; ++i) s += Math.abs(wav[w * win + i]);
      if (s / win > thresh) { if (first < 0) first = w; last = w; }
    }
    if (first < 0) return [wav.length, 0];
    return [first * win, wav.length - (last + 1) * win];
  }

  function trimAndFade(wav, sr) {
    if (!wav.length) return wav;
    const [lead, tail] = edgeSilence(wav, sr);
    const keep = Math.round(EDGE_KEEP_S * sr);
    const a = Math.max(0, lead - keep);
    const b = wav.length - Math.max(0, tail - keep);
    const out = wav.slice(a, b);
    const n = Math.min(Math.round(EDGE_FADE_S * sr), out.length >> 1);
    for (let i = 0; i < n; ++i) {
      const ramp = 0.5 - 0.5 * Math.cos(Math.PI * i / n);
      out[i] *= ramp;
      out[out.length - 1 - i] *= ramp;
    }
    return out;
  }

  /** Số mẫu zeros cần chèn để khoảng nghỉ thật đạt pauseS (pause_pad_samples). */
  function pausePadSamples(prev, next, sr, pauseS) {
    const [leadPrev, tailRaw] = edgeSilence(prev, sr);
    const tail = leadPrev === prev.length ? prev.length : tailRaw;
    const [lead] = edgeSilence(next, sr);
    return Math.max(0, Math.round(pauseS * sr) - tail - lead);
  }

  /** join_audio_chunks(silence_ps=...) — giữ nguyên audio từng chunk. */
  function joinChunks(chunks, gaps) {
    if (!chunks.length) return new Float32Array(0);
    const silences = gaps.map((g) => GAP_SILENCE[g] ?? GAP_SILENCE.sentence);
    const parts = [chunks[0]];
    let total = chunks[0].length;
    for (let i = 1; i < chunks.length; ++i) {
      const pad = pausePadSamples(chunks[i - 1], chunks[i], SAMPLE_RATE, silences[i - 1] || 0);
      if (pad > 0) { parts.push(new Float32Array(pad)); total += pad; }
      parts.push(chunks[i]); total += chunks[i].length;
    }
    const out = new Float32Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }

  function toWavBase64(samples, sampleRate) {
    const n = samples.length;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; ++i) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true);
    v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true);
    v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; ++i) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
    return buf;
  }

  // Đảo ngược cách đóng gói của scripts/pack_weights.py trước khi nạp ORT.
  function decodeWeights(bytes, encoding, size) {
    if (encoding === 'raw') return bytes;
    const out = new Uint8Array(size);
    if (encoding === 'shuffle16') {
      if (bytes.length !== size || size % 2) throw new Error('Sai kích thước codec FP16');
      for (let i = 0; i < size / 2; i++) {
        out[2 * i] = bytes[i];
        out[2 * i + 1] = bytes[i + size / 2];
      }
      return out;
    }
    if (encoding !== 'lut8') throw new Error(`Không hỗ trợ định dạng ${encoding}`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    let i = 0, j = 0;
    while (i < bytes.length) {
      const count = view.getInt32(i, true);
      i += 4;
      if (count < 0) { // Khối nguyên bản (bias, tensor nhỏ).
        if (i - count > bytes.length || j - count > size) throw new Error('Sai độ dài khối FP16');
        out.set(bytes.subarray(i, i - count), j);
        i -= count;
        j -= count;
      } else { // Bảng 256 giá trị FP16, rồi một chỉ số cho mỗi trọng số.
        if (!count || i + 512 + count > bytes.length || j + 2 * count > size) {
          throw new Error('Sai độ dài khối LUT8');
        }
        const table = i;
        i += 512;
        for (let k = 0; k < count; k++) {
          const offset = table + 2 * bytes[i++];
          out[j++] = bytes[offset];
          out[j++] = bytes[offset + 1];
        }
      }
    }
    if (j !== size) throw new Error('Thiếu dữ liệu codec LUT8');
    return out;
  }

  // ── Pipeline ──────────────────────────────────────────────────────────────
  class NanoPipeline {
    /**
     * @param ort        namespace onnxruntime-web (ort.wasm.min.js)
     * @param config     engine/config.json (vocab, bos/eos/pad, flow_fps, emotion_tags…)
     * @param constants  engine/constants.json (null_spk, null_style)
     * @param voices     engine/voices_v3_nano.json (11 giọng preset)
     * @param weightsDir thư mục chứa 4 graph ONNX (+ .data của codec)
     */
    constructor(ort, { config, constants, voices, weightsDir = 'weights/', manifest = null }) {
      this.ort = ort;
      this.cfg = config;
      this.vocab = config.vocab;
      this.bos = config.bos_id; this.eos = config.eos_id; this.pad = config.pad_id;
      this.fps = config.flow_fps || (SAMPLE_RATE / 256 / 6);
      this.emotionMap = config.emotion_tags || {};
      this.voices = voices.presets;
      this.defaultVoice = voices.default_voice;
      this.nullSpk = Float32Array.from(constants.null_spk);
      this.nullStyle = Float32Array.from(constants.null_style);
      const nullIds = new BigInt64Array([BigInt(this.bos), BigInt(this.eos)]);
      this.nullMaskArr = new Uint8Array([this.bos !== this.pad ? 1 : 0, this.eos !== this.pad ? 1 : 0]);
      this.weightsDir = weightsDir;
      this.manifest = manifest;
      this.nullIds = nullIds;
      this.sessions = {};
      this.ready = false;
    }

    // ── nạp model ───────────────────────────────────────────────────────────
    /** Tải một file weights: ưu tiên bản cùng gốc (dev), rồi tới manifest.base_url. */
    async fetchWithProgress(file, onProgress, compressed) {
      const local = this.weightsDir + file;
      let res = await fetch(local);
      let url = local;
      if (!res.ok) {
        const base = this.manifest && this.manifest.base_url;
        if (!base) throw new Error(`Không tải được ${local} (HTTP ${res.status})`);
        url = base + file;
        res = await fetch(url);
        if (!res.ok) throw new Error(`Không tải được ${url} (HTTP ${res.status})`);
      }
      const total = Number(res.headers.get('content-length')) || 0;
      if (!compressed && !res.body?.pipeThrough) {
        const bytes = new Uint8Array(await res.arrayBuffer());
        onProgress(bytes.length, bytes.length);
        return bytes;
      }
      let got = 0;
      let stream = res.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          got += chunk.length;
          onProgress(got, total);
          controller.enqueue(chunk);
        },
      }));
      if (compressed) stream = stream.pipeThrough(new DecompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }

    /** Đối chiếu SHA-256 (nếu manifest có) để bắt tải thiếu/hỏng. */
    async verify(buf, sha256, file) {
      if (!sha256 || !globalThis.crypto || !globalThis.crypto.subtle) return;
      const digest = await globalThis.crypto.subtle.digest('SHA-256', buf);
      const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
      if (hex !== sha256) throw new Error(`${file}: SHA-256 không khớp (${hex.slice(0, 12)}…)`);
    }

    /**
     * Tải và khởi tạo 4 graph ONNX + context vô điều kiện.
     * @param onProgress (label, loaded, total) — tổng theo toàn bộ bộ weights
     */
    async load(onProgress = () => {}, variant = 'raw') {
      const mf = this.manifest || {};
      const meta = (f) => (mf.files && mf.files[f]) || {};
      // Bản Ultra đổi graph text_encoder/vector_estimator sang FP16 (I/O vẫn
      // FP32), trọng số tách file .data như codec; int8 dùng cho hai bản kia.
      const ultra = variant === 'ultra';
      const entries = [
        { key: 'text', label: 'text_encoder', file: ultra ? 'text_encoder.fp16.onnx' : 'text_encoder.int8.onnx', bytes: 6.9e6 },
        { key: 'dur', label: 'duration_predictor', file: 'duration_predictor.onnx', bytes: 0.73e6 },
        { key: 've', label: 'vector_estimator', file: ultra ? 'vector_estimator.fp16.onnx' : 'vector_estimator.int8.onnx', bytes: 40.2e6 },
        { key: 'codec', label: 'codec_decoder', file: 'codec_fp16io.onnx', bytes: 96e3 },
        { key: 'codecData', label: 'codec_decoder (trọng số)', file: 'codec_fp16io.data', bytes: 49.6e6 },
      ];
      // Trọng số FP16 ngoài của graph (chỉ bản Ultra).
      const extra = ultra ? [
        { key: 'textData', label: 'text_encoder (trọng số)', file: 'text_encoder.fp16.data' },
        { key: 'veData', label: 'vector_estimator (trọng số)', file: 'vector_estimator.fp16.data' },
      ] : [];
      for (const e of extra) { e.bytes = meta(e.file).packed?.bytes || 1e6; }
      entries.push(...extra);
      for (const e of entries) {
        const info = meta(e.file);
        const lite = variant === 'lite' && e.key === 'codecData';
        e.pack = variant === 'raw' ? null : lite ? info.lite : info.packed;
        if (variant !== 'raw' && !e.pack) throw new Error(`Thiếu gói ${variant} cho ${e.file}`);
        e.bytes = e.pack?.bytes || info.bytes || e.bytes;
      }
      const totalBytes = entries.reduce((n, e) => n + e.bytes, 0);
      const received = new Map(entries.map((e) => [e.file, 0]));
      const loadedBytes = () => entries.reduce((n, e) => n + (received.get(e.file) || 0), 0);

      // Tải song song cả 5 file: mỗi file một request, CDN thường bão hoà
      // trước khi hết băng thông nên chạy lần lượt chậm hơn nhiều.
      const buffers = {};
      await Promise.all(entries.map(async (e) => {
        const data = await this.fetchWithProgress(e.pack?.path || e.file, (got) => {
          received.set(e.file, got);
          onProgress(`Đang tải ${e.label}`, loadedBytes(), totalBytes);
        }, !!e.pack);
        const info = meta(e.file);
        const unpacked = e.pack ? decodeWeights(data, e.pack.encoding, info.bytes) : data;
        if (info.bytes && unpacked.length !== info.bytes) {
          throw new Error(`${e.file}: nhận ${unpacked.length} byte, manifest ghi ${info.bytes} byte`);
        }
        await this.verify(unpacked, e.pack?.sha256 || info.sha256, e.file);
        buffers[e.key] = unpacked;
        received.set(e.file, e.bytes);
        onProgress('Đã tải ' + e.label, loadedBytes(), totalBytes);
      }));

      const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
      // Trọng số tách file ngoài (codec + graph FP16 của bản Ultra): ORT Web 1.22
      // nhận qua sessionOptions.externalData, path phải khớp `location` trong model.
      const DATA_KEYS = new Set(['codecData', 'textData', 'veData']);
      const withData = (path, data) => ({ ...opts, externalData: [{ path, data }] });
      for (const e of entries) {
        if (e.key === 'codec' || DATA_KEYS.has(e.key)) continue;
        onProgress(`Đang khởi tạo ${e.label}`, loadedBytes(), totalBytes);
        const data = e.key === 'text' ? buffers.textData : e.key === 've' ? buffers.veData : null;
        this.sessions[e.key] = await this.ort.InferenceSession.create(
          buffers[e.key], data ? withData(e.file.replace(/\.onnx$/, '.data'), data) : opts,
        );
      }
      onProgress('Đang khởi tạo codec_decoder', loadedBytes(), totalBytes);
      this.sessions.dec = await this.ort.InferenceSession.create(
        buffers.codec, withData('codec_fp16io.data', buffers.codecData),
      );

      // ctx vô điều kiện (không giọng, không chữ) — tính 1 lần như bản Python
      onProgress('Đang tính context vô điều kiện', totalBytes, totalBytes);
      const nullStyle = this.styleTensor(this.nullStyle);
      const r = await this.sessions.text.run({
        ids: new this.ort.Tensor('int64', this.nullIds, [1, 2]),
        style: nullStyle,
      });
      this.nullCtx = r.ctx;
      this.nullMask = new this.ort.Tensor('bool', this.nullMaskArr, [1, 2]);
      this.ready = true;
      onProgress('Sẵn sàng', totalBytes, totalBytes);
    }

    // ── text → ids → ctx ────────────────────────────────────────────────────
    /** Phoneme string → ids [1,L] (bos … eos), bỏ ký tự ngoài vocab như Python. */
    encodePhones(phonemes) {
      let s = phonemes;
      for (const [tag, ch] of Object.entries(this.emotionMap)) s = s.split(tag).join(ch);
      const ids = [this.bos];
      for (const ch of s) {
        const i = this.vocab[ch];
        if (i !== undefined) ids.push(i);          // OOV: bỏ, không fail cả câu
      }
      ids.push(this.eos);
      return new BigInt64Array(ids.map(BigInt));
    }

    styleTensor(style) {
      // voices JSON: [50][256] → phẳng [1,50,256]
      const flat = style.length === 12800 ? style : [].concat(...style);
      return new this.ort.Tensor('float32', Float32Array.from(flat), [1, 50, 256]);
    }

    resolveVoice(name) {
      const v = this.voices[name] || this.voices[this.defaultVoice];
      if (!v) throw new Error(`Không có giọng preset ${JSON.stringify(name)}`);
      return v;
    }

    // ── tổng hợp ────────────────────────────────────────────────────────────
    /**
     * Tổng hợp MỘT chunk phoneme → Float32Array 24 kHz (đã trim + fade mép).
     * opts: {voice, steps=16, cfg=3.0, sway=0, speed=1, seed}
     */
    async synth(phonemes, { voice, steps = 16, cfg = 3.0, sway = 0, speed = 1, seed = 42, noise = null } = {}) {
      if (!this.ready) throw new Error('Pipeline chưa load');
      const t0 = performance.now();
      const v = this.resolveVoice(voice);
      const spk = new this.ort.Tensor('float32', Float32Array.from(v.speaker_emb), [1, 192]);
      const style = this.styleTensor(v.style);

      const ids = this.encodePhones(phonemes);
      const L = ids.length;
      const mask = new Uint8Array(L).fill(1);       // mọi id ≠ pad (pad = 0)
      const textIn = { ids: new this.ort.Tensor('int64', ids, [1, L]), style };
      let mark = performance.now();
      const ctx = (await this.sessions.text.run(textIn)).ctx;
      const tText = performance.now();
      const ctxMask = new this.ort.Tensor('bool', mask, [1, L]);

      const logS = (await this.sessions.dur.run({ ctx, ctx_mask: ctxMask, spk })).log_seconds.data[0];
      const tDur = performance.now();
      const secs = Math.min(Math.exp(logS) / Math.max(speed, 1e-3), MAX_CHUNK_SECONDS);
      const T = Math.max(MIN_FRAMES, Math.round(secs * this.fps));

      // Euler + classifier-free guidance (v3nano.py: x = x + dt·v)
      const randn = makeRandn(seed);
      const xData = noise || randn(LATENT_ROWS * T);
      if (noise && noise.length !== LATENT_ROWS * T) {
        throw new Error(`noise phải dài ${LATENT_ROWS * T}, nhận ${noise.length}`);
      }
      const n = Math.max(1, steps | 0);
      const tg = new Float64Array(n + 1);
      for (let i = 0; i <= n; ++i) {
        const u = i / n;
        tg[i] = u + sway * (Math.cos(Math.PI / 2 * u) - 1 + u);
      }
      for (let i = 0; i < n; ++i) {
        const x = new this.ort.Tensor('float32', xData, [1, LATENT_ROWS, T]);
        const t = new this.ort.Tensor('float32', Float32Array.of(tg[i]), [1]);
        const cond = await this.sessions.ve.run({ x, t, ctx, ctx_mask: ctxMask, spk, style });
        let vec = cond.v.data;
        if (cfg > 0) {
          const un = await this.sessions.ve.run({
            x, t, ctx: this.nullCtx, ctx_mask: this.nullMask,
            spk: new this.ort.Tensor('float32', this.nullSpk.slice(), [1, 192]),
            style: new this.ort.Tensor('float32', this.nullStyle.slice(), [1, 50, 256]),
          });
          const vu = un.v.data;
          const g = cfg;
          for (let j = 0; j < vec.length; ++j) vec[j] = vu[j] + g * (vec[j] - vu[j]);
        }
        const dt = tg[i + 1] - tg[i];
        for (let j = 0; j < xData.length; ++j) xData[j] += dt * vec[j];
      }
      const tEuler = performance.now();

      const decOut = await this.sessions.dec.run({
        x: new this.ort.Tensor('float32', xData, [1, LATENT_ROWS, T]),
      });
      const wav = decOut.wav.data;
      const clipped = Float32Array.from(wav, (s) => Math.max(-1, Math.min(1, s)));
      const samples = trimAndFade(clipped, SAMPLE_RATE);
      const tCodec = performance.now();
      return {
        samples, sampleRate: SAMPLE_RATE, frames: T,
        elapsedMs: tCodec - t0,
        // Thời gian từng chặng, để UI hiển thị chỉ số (ms).
        timings: { text: tText - mark, dur: tDur - tText, euler: tEuler - tDur, codec: tCodec - tEuler },
      };
    }

    /**
     * Văn bản → một waveform 24 kHz.
     * opts: {voice, steps, cfg, sway, speed, seed, maxChars=140,
     *        onChunk(i, n, wav, chunkText, gap)}
     * Trả thêm `metrics` (thời gian từng chặng, frame, mẫu, RTF) cho UI.
     */
    async synthesize(text, opts = {}) {
      const g2p = global.NanoG2P;
      if (!g2p || !g2p.ready) throw new Error('G2P chưa init (thiếu g2p_lexicon.tsv)');
      const tStart = performance.now();
      const { chunks, gaps } = g2p.chunk(text, { maxChars: opts.maxChars || 140 });
      if (!chunks.length) return { samples: new Float32Array(0), sampleRate: SAMPLE_RATE, chunks: 0 };
      const seed = opts.seed === undefined || opts.seed === null
        ? Math.floor(Math.random() * 0x7fffffff)
        : Number(opts.seed) | 0;
      const wavs = [];
      const meta = [];
      const timings = { g2p: performance.now() - tStart, text: 0, dur: 0, euler: 0, codec: 0 };
      let frames = 0;
      for (let i = 0; i < chunks.length; ++i) {
        const tPh = performance.now();
        const phones = g2p.phonemize(chunks[i]);
        timings.g2p += performance.now() - tPh;
        if (!phones) { meta.push({ phones: '', elapsedMs: 0, frames: 0 }); continue; }
        const r = await this.synth(phones, { ...opts, seed: (seed + i) >>> 0 });
        wavs.push(r.samples);
        frames += r.frames;
        timings.text += r.timings.text;
        timings.dur += r.timings.dur;
        timings.euler += r.timings.euler;
        timings.codec += r.timings.codec;
        meta.push({ phones, elapsedMs: r.elapsedMs, frames: r.frames, timings: r.timings });
        if (opts.onChunk) opts.onChunk(i, chunks.length, r.samples, chunks[i], gaps[i]);
      }
      const tJoin = performance.now();
      const samples = joinChunks(wavs, gaps);
      timings.join = performance.now() - tJoin;
      const totalMs = performance.now() - tStart;
      const metrics = {
        totalMs,
        g2pMs: timings.g2p,
        textMs: timings.text,
        durMs: timings.dur,
        eulerMs: timings.euler,
        codecMs: timings.codec,
        joinMs: timings.join,
        frames,
        samples: samples.length,
        chunks: chunks.length,
        steps: opts.steps == null ? 16 : Math.max(1, opts.steps | 0),
        audioSeconds: samples.length / SAMPLE_RATE,
      };
      metrics.rtf = metrics.audioSeconds > 0 ? (totalMs / 1000) / metrics.audioSeconds : 0;
      return {
        samples, sampleRate: SAMPLE_RATE, chunks: chunks.length, seed,
        chunkTexts: chunks, chunkGaps: gaps, chunkMeta: meta, metrics,
      };
    }
  }

  NanoPipeline.SAMPLE_RATE = SAMPLE_RATE;
  NanoPipeline.toWav = toWavBase64;
  NanoPipeline.trimAndFade = trimAndFade;
  NanoPipeline.joinChunks = joinChunks;
  global.NanoPipeline = NanoPipeline;
})(typeof self !== 'undefined' ? self : globalThis);
