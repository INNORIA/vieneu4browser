# vieneu4browser — VieNeu-TTS v3 Nano chạy trong trình duyệt

Bản port suy luận **VieNeu-TTS v3 Nano** (48M tham số, 24 kHz, Apache-2.0) sang
**JavaScript + ONNX Runtime Web**: toàn bộ pipeline — chuẩn hoá văn bản, phiên âm
G2P, flow matching và codec — chạy trong Web Worker bằng WASM, **không cần
server**, văn bản không bao giờ rời khỏi máy người dùng.

Demo trực tuyến: <https://innoria.github.io/vieneu4browser/>

![Giao diện demo](docs/screenshot.png)

## Kiến trúc

```
văn bản
  → chuẩn hoá + phiên âm (engine/g2p.js — port của sea-g2p frontend vi)
  → chia đoạn (tối đa ~50 phoneme/đoạn, giống _chunk_wavs bản Python)
  → text_encoder.int8.onnx        phoneme → ngữ cảnh 256 chiều
  → duration_predictor.onnx       dự đoán độ dài (frame 1/15.625 s)
  → vector_estimator.int8.onnx    flow matching: 16 bước Euler + CFG 3.0
  → codec_fp16io.onnx (+ .data)   latent → waveform 24 kHz
  → ghép đoạn, trim + fade, xuất WAV 16-bit
```

| File | Dung lượng | Recipe |
|---|---|---|
| `weights/text_encoder.int8.onnx` | 6.9 MB | MatMul/Gemm → int8 |
| `weights/duration_predictor.onnx` | 0.7 MB | FP32 nguyên bản |
| `weights/vector_estimator.int8.onnx` | 40.2 MB | MatMul/Gemm → int8 |
| `weights/codec_fp16io.onnx` + `.data` | 49.7 MB | FP16 trọng số, FP32 I/O |

Tổng ~97.5 MB, tải một lần từ bucket Cloudflare R2 công khai (URL nằm trong
`weights/manifest.json`, có SHA-256 để kiểm tra tính toàn vẹn).

### Vì sao lượng tử hoá thế này

ONNX Runtime Web (WASM) **không có kernel `ConvInteger`** — lượng tử hoá Conv
làm nổ session khi khởi tạo. Vì thế chỉ `MatMul`/`Gemm` được đưa về int8
(`MatMulInteger` + `DynamicQuantizeLinear` đều có kernel). Codec int8 thuần làm
hỏng âm thanh (SNR ~0 dB); codec FP16 với I/O FP32 giữ được 65.6 dB. Độ chính
xác của từng graph so với FP32 gốc:

- text_encoder: SNR 35.9 dB · vector_estimator: 33.3 dB · codec: 65.6 dB

Chất lượng đầu–cuối được kiểm tra bằng whisper-cli: bản int8 và bản Python FP32
cho kết quả phiên dịch giống hệt nhau. Lưu ý flow model là hệ hỗn loạn: cùng
seed, int8 và fp32 tạo waveform khác nhau (SNR ~2.2 dB) nhưng cùng nội dung —
đừng đánh giá bằng sai số mẫu–mẫu.

### Tái tạo weights

```
python scripts/build_weights.py build/weights
```

Script tải FP32 gốc từ HF `pnnbao-ump/VieNeu-TTS-v3-Nano`, lượng tử hoá, và ghi
`manifest.json` kèm SHA-256. Đã kiểm chứng: chạy lại cho ra **đúng** hash của
5 file đang host.

### G2P

`engine/g2p.js` là port trung thành của frontend tiếng Việt trong
[sea-g2p](https://github.com/pnnbao97/sea-g2p) (commit
`3c5acd8135d64c4ce62ebe965c70c67fd9d01d1c`): chuẩn hoá số/ngày/tiền tệ/URL,
mở rộng viết tắt, phiên âm theo từ điển + luật, cue cảm xúc
(`[cười]` → `<|emotion_1|>`…). Từ điển 366 903 mục được nén gzip
(`engine/g2p_lexicon.tsv.gz`, ~2.1 MB trên dây) và giải nén bằng
`DecompressionStream` ngay trong worker. `scripts/gen_g2p_assets.py` sinh lại
cả bảng dữ liệu từ checkout sea-g2p đúng revision.

## Chạy cục bộ

WASM đa luồng cần `SharedArrayBuffer`, tức là page phải có COOP/COEP:

```
python3 serve.py            # http://127.0.0.1:18764 — COOP/COEP bật sẵn
```

Không có hai header đó (ví dụ một số host tĩnh) runtime tự động rơi về **một
luồng** — chậm hơn (RTF ~0.7 so với ~0.2 đa luồng trên máy để bàn) nhưng kết
quả giống hệt. Nếu thư mục `weights/` nội bộ không có file, loader tự tải từ
`base_url` trong `weights/manifest.json`.

### Tự host weights

Bucket R2 của demo chỉ cho phép origin `https://innoria.github.io` và
`http://localhost:18764` (CORS). Nếu bạn fork và deploy ở domain khác, có hai
cách:

1. Chạy `python3 scripts/build_weights.py weights` để sinh weights, đặt vào
   `weights/` cùng gốc — loader luôn ưu tiên bản cùng gốc, không cần CORS.
   (Khi đó nhớ đừng commit 97 MB vào git, hoặc dùng Git LFS.)
2. Sửa `base_url` trong `weights/manifest.json` sang host của bạn **và** thêm
   origin mới vào CORS của bucket (`wrangler r2 bucket cors set`).

## Tham số suy luận (mặc định khớp bản Python)

- `steps = 16`, `cfg = 3.0`, `sway = 0` — UI cho chỉnh 4–32 bước và CFG 0–5.
- `secs = min(exp(log_dur)/speed, 15)`, `T = max(2, round(secs·fps))`.
- Nhiễu khởi tạo `x ~ N(0,1)[1,144,T]`; mỗi đoạn dùng `seed + i` (i là chỉ số
  đoạn) — giống hệt `vieneu/v3nano.py`.
- **Lưu ý RNG:** JS dùng mulberry32 + Box–Muller, khác thuật toán của numpy
  `default_rng`, nên cùng seed chỉ tái tạo được **trong runtime JS** (giữa các
  trình duyệt/máy vẫn khớp vì mulberry32 là PRNG thuần số nguyên).

## Giấy phép

- Code port trong repo này: **MIT** (INNORIA) — xem `LICENSE`.
- VieNeu-TTS v3 Nano & sea-g2p: **Apache-2.0**.
- ONNX Runtime Web: **MIT** · Font Be Vietnam Pro: **OFL**.

Chi tiết và ghi chú phân quyền trong `NOTICE.md`.
