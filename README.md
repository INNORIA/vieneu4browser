# vieneu4browser — VieNeu-TTS v3 Nano chạy trong trình duyệt

Bản port suy luận **VieNeu-TTS v3 Nano** (48M tham số, 24 kHz, Apache-2.0) sang
**JavaScript + ONNX Runtime Web**: toàn bộ pipeline — chuẩn hoá văn bản, phiên âm
G2P, flow matching và codec — chạy trong Web Worker bằng WASM, **không cần
server**, văn bản không bao giờ rời khỏi máy người dùng.

Demo trực tuyến: <https://innoria.github.io/vieneu4browser/>

Chọn model rồi bấm **Tải**. Chỉ bản được chọn mới được tải. Khi đổi bản, văn bản,
giọng đọc và các thiết lập vẫn được giữ nguyên.

| Model | Dung lượng tải lần đầu (chỉ weights) | Codec |
|---|---:|---|
| **Lite** (mặc định) | 55,68 MB | LUT8 cho 22 tensor lớn, khôi phục về FP16 trước khi chạy |
| **High Quality** | 76,19 MB | Giải nén không mất dữ liệu, đúng trọng số bản demo 97,63 MB |

Cả hai bản dùng chung 4 file (~33,48 MB) có thể được trình duyệt lưu trong cache.
Chỉ file dữ liệu codec khác nhau. Lite giảm lượng dữ liệu tải, không giảm tương ứng
bộ nhớ khi suy luận. Trên 12 mẫu đầu vào codec, SNR trung bình của Lite so với
High Quality là 43,62 dB; đây không phải kết quả đánh giá nghe mù.

![Giao diện demo](docs/screenshot.png)

## Tính năng

- **12 giọng preset** — 11 giọng gốc của upstream cộng giọng *Thiện Nhân*
  (nam miền Bắc, trầm ấm, kể chuyện) do dự án nạp bằng quy trình
  `encode_reference` của VieNeu-TTS trên đoạn mẫu công khai của giọng này
  (chi tiết trong `NOTICE.md`).
- **Phát trực tiếp** — mỗi đoạn âm thanh được xếp vào Web Audio ngay khi tổng
  hợp xong (kèm khoảng nghỉ giữa đoạn như bản ghép cuối), không đợi cả câu;
  WAV đầy đủ vẫn tạo để nghe lại và tải xuống.
- **Chọn số luồng WASM** — 1/2/4/8 luồng ở thẻ model, áp dụng khi nạp model;
  chỉ có hiệu lực trên host có COOP/COEP (GitHub Pages luôn chạy 1 luồng).
- **Bảng chỉ số tổng hợp** — thời gian từng chặng (G2P, text_encoder,
  duration_predictor, vector_estimator/Euler, codec_decoder, ghép đoạn), số
  frame, số mẫu và RTF sau mỗi lần generate.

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

Tổng 97,63 MB sau giải nén. Worker tải các gói gzip từ `weights/packed/` hoặc
Cloudflare R2, khôi phục dữ liệu codec rồi kiểm tra SHA-256 theo từng bản trong
`weights/manifest.json` trước khi khởi tạo ONNX Runtime (HTTPS hoặc localhost).

### Vì sao lượng tử hoá thế này

ONNX Runtime Web (WASM) **không có kernel `ConvInteger`** — lượng tử hoá Conv
làm nổ session khi khởi tạo. Vì thế chỉ `MatMul`/`Gemm` được đưa về int8
(`MatMulInteger` + `DynamicQuantizeLinear` đều có kernel). Codec int8 thuần làm
hỏng âm thanh (SNR ~0 dB); codec FP16 với I/O FP32 giữ được 65.6 dB. Độ chính
xác của từng graph so với FP32 gốc:

- text_encoder: SNR 35.9 dB · vector_estimator: 33.3 dB · codec: 65.6 dB

Trên một câu thử, whisper-cli nhận dạng cùng nội dung từ bản int8 và bản Python FP32. Lưu ý flow model là hệ hỗn loạn: cùng
seed, int8 và fp32 tạo waveform khác nhau (SNR ~2.2 dB) nhưng cùng nội dung —
đừng đánh giá bằng sai số mẫu–mẫu.

### Tái tạo weights

```
python scripts/build_weights.py build/weights
```

Script tải FP32 gốc từ HF `pnnbao-ump/VieNeu-TTS-v3-Nano`, lượng tử hoá, tạo
`packed/` và ghi `manifest.json` kèm SHA-256. Nếu đã có 5 file chưa nén và manifest,
có thể chỉ chạy `python scripts/pack_weights.py weights` (cần NumPy và ONNX).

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

Trên host có COOP/COEP, chọn số luồng WASM (1/2/4/8) ngay trong thẻ model —
đổi lựa chọn cần nạp lại model. Không có hai header đó (ví dụ GitHub Pages) hộp
chọn tự khóa về **một luồng** — chậm hơn (RTF ~0.7 so với ~0.2 đa luồng trên
máy để bàn) nhưng kết quả giống hệt. Nếu thư mục `weights/` nội bộ không có
file, loader tự tải từ `base_url` trong `weights/manifest.json`.

### Tự host weights

Bucket R2 của demo chỉ cho phép origin `https://innoria.github.io` và
`http://localhost:18764`, `http://127.0.0.1:18764` (CORS). Nếu fork và deploy ở
domain khác, chạy `python3 scripts/build_weights.py weights` rồi chọn một trong hai cách:

1. Phục vụ `weights/manifest.json` và `weights/packed/` cùng gốc với demo.
2. Đưa `packed/` lên bucket riêng, sửa `base_url` trong `weights/manifest.json` và
   thêm origin mới vào CORS của bucket (`wrangler r2 bucket cors set`).

Phục vụ file `.gz` dạng `application/octet-stream`, **không** đặt `Content-Encoding: gzip`
vì worker tự giải nén. Không cần đưa 5 file ONNX/dữ liệu chưa nén lên web.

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
