# vieneu4browser — VieNeu-TTS v3 Nano chạy trong trình duyệt

Bản port suy luận **VieNeu-TTS v3 Nano** (48M tham số, 24 kHz, Apache-2.0) sang
**JavaScript + ONNX Runtime Web**: toàn bộ pipeline — chuẩn hoá văn bản, phiên âm
G2P, flow matching và codec — chạy trong Web Worker bằng WASM, **không cần
server**, văn bản không bao giờ rời khỏi máy người dùng.

Demo trực tuyến: <https://innoria.github.io/vieneu4browser/>

Chọn model rồi bấm **Tải**. Chỉ bản được chọn mới được tải. Khi đổi bản, văn bản,
giọng đọc và các thiết lập vẫn được giữ nguyên.

| Model | Dung lượng tải lần đầu (chỉ weights) | Graph chính |
|---|---:|---|
| **Lite** (mặc định) | 63,26 MB | int8, codec nén LUT8 (có tổn hao) |
| **High Quality** | 83,77 MB | int8, codec nén không mất dữ liệu |
| **Ultra** | 121,96 MB | text_encoder + vector_estimator FP16, codec như HQ |

Lite và High Quality chỉ khác gói dữ liệu codec; Ultra thay hai graph int8 bằng
bản FP16 (tải ~38 MB thêm, chậm ~1,65×).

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

Bản **Ultra** chạy `text_encoder` và `vector_estimator` ở FP16
(`*.fp16.onnx` + `*.fp16.data`, I/O vẫn FP32) thay vì int8 — gần như bản gốc.

| File | Dung lượng | Recipe |
|---|---:|---|
| `weights/text_encoder.int8.onnx` | 6.9 MB | MatMul/Gemm → int8 per-tensor |
| `weights/text_encoder.fp16.onnx` + `.data` | 13.3 MB | bản Ultra: graph FP16 |
| `weights/duration_predictor.onnx` | 0.7 MB | FP32 nguyên bản |
| `weights/vector_estimator.int8.onnx` | 40.6 MB | MatMul/Gemm → int8 per-channel |
| `weights/vector_estimator.fp16.onnx` + `.data` | 77.8 MB | bản Ultra: graph FP16 |
| `weights/codec_fp16io.onnx` + `.data` | 49.7 MB | FP16 trọng số, FP32 I/O |

Tổng 130,1 MB sau giải nén (kể cả 2 graph FP16 của Ultra). Worker tải các gói
gzip từ `weights/packed/` hoặc Cloudflare R2, khôi phục dữ liệu rồi kiểm tra
SHA-256 theo từng bản trong `weights/manifest.json` trước khi khởi tạo ONNX
Runtime (HTTPS hoặc localhost).

### Vì sao lượng tử hoá thế này

ONNX Runtime Web (WASM) **không có kernel `ConvInteger`** — lượng tử hoá Conv
làm nổ session khi khởi tạo. Vì thế chỉ `MatMul`/`Gemm` được đưa về int8
(`MatMulInteger` + `DynamicQuantizeLinear` đều có kernel). Codec int8 thuần làm
hỏng âm thanh (SNR ~0 dB); codec FP16 với I/O FP32 giữ được 65.6 dB. Độ chính
xác của từng graph so với FP32 gốc:

- text_encoder: SNR 35.9 dB · vector_estimator: 33.3 dB · codec: 65.6 dB

### Đo chất lượng từng bản

Đo bằng Python so với tham chiếu FP32: cùng seed nhiễu, thời lượng cố định theo
FP32, 16 bước Euler + CFG 3.0, codec giữ nguyên; 6 câu tiếng Việt với giọng
Thiện Nhân. `logmel L1` là sai số log-mel trung bình, `SI-SDR` là sai lệch
waveform (flow model là hệ hỗn loạn nên cùng nội dung vẫn tạo waveform khác —
đừng đánh giá bằng sai số mẫu–mẫu; whisper-cli nhận dạng cùng nội dung giữa các
bản và bản Python FP32).

| Recipe | TE SNR | VE SNR | logmel L1 | SI-SDR | ms/đoạn* |
|---|---:|---:|---:|---:|---:|
| int8 per-tensor (bản cũ) | 37.6 dB | 22.8 dB | 0.89 dB | −5.6 dB | 310 |
| **Lite / High Quality** (TE per-tensor + VE per-channel) | 37.6 dB | 32.3 dB | 0.39 dB | 8.0 dB | 308 |
| **Ultra** (cả hai graph FP16) | 57.3 dB | 58.9 dB | 0.03 dB | 31.4 dB | 544 |

\* Đo trên Python CPU 4 luồng; trong trình duyệt WASM (4 luồng) Ultra chậm hơn
High Quality ~1,65× theo RTF. Kết quả không phải đánh giá nghe mù. Lượng tử hoá
per-channel chỉ đổi trọng số vector_estimator nhưng quyết định chất lượng cuối —
độ chính xác của text_encoder gần như không ảnh hưởng tới log-mel.

Trên trình duyệt (câu 6,3 s, 4 luồng WASM): High Quality RTF 0,20, Ultra RTF 0,33
(1,65×). Trên GitHub Pages — trang không có COOP/COEP nên chỉ 1 luồng — High
Quality RTF 0,67 và Ultra RTF 0,96, tức Ultra gần như thời gian thực; tải lần đầu
đo được 38,5 s (HQ) và 51,8 s (Ultra) trên mạng thử. Cùng nội dung giọng đọc, đã
phát trực tiếp.

### Tái tạo weights

```
python scripts/build_weights.py build/weights
```

Script tải FP32 gốc từ HF `pnnbao-ump/VieNeu-TTS-v3-Nano`, lượng tử hoá
(MatMul/Gemm → int8, per-channel riêng cho `vector_estimator`), chuyển
`text_encoder`/`vector_estimator`/codec sang FP16, tạo `packed/` (raw,
shuffle16, lut8) và ghi `manifest.json` kèm SHA-256 + `totals_mb`. Nếu đã có 9
file chưa nén và manifest, có thể chỉ chạy
`python scripts/pack_weights.py weights` (cần NumPy và ONNX).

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
