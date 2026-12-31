# NOTICE — thành phần bên thứ ba

Bản port này chỉ chứa **code suy luận** (G2P + ONNX Runtime Web). Toàn bộ
trọng số mô hình tải lúc chạy từ Cloudflare R2 (URL trong
`weights/manifest.json`) và không phân phối lại trong git.

## VieNeu-TTS v3 Nano

- Nguồn: <https://huggingface.co/pnnbao-ump/VieNeu-TTS-v3-Nano> ·
  code gốc: <https://github.com/pnnbao97/VieNeu-TTS>
- Giấy phép: **Apache-2.0**.
- `weights/*.onnx` được tạo lại từ 4 graph FP32 gốc
  (`text_encoder`, `duration_predictor`, `vector_estimator`, `codec_decoder`)
  bằng `scripts/build_weights.py` — lượng tử hoá int8 (MatMul/Gemm) và FP16
  (codec). Recipe mô tả trong `README.md`.
- Codec decoder trong model gốc đến từ MOSS-TTSD (Apache-2.0), phân phối lại
  nguyên vẹn trong upstream.
- Bản gốc watermark âm thanh đầu ra; port này **bỏ** bước watermark vì chỉ là
  phép cộng biên độ nhỏ sau decode, không ảnh hưởng nội dung. Người dùng demo
  cần tuân thủ điều khoản upstream khi dùng giọng này trong sản phẩm.

### Giọng Thiện Nhân (bổ sung của dự án)

`engine/voices_v3_nano.json` chứa 11 preset gốc của upstream và 1 giọng do dự
án tự nạp: **"Thiện Nhân"** (nam miền Bắc, trầm ấm, kể chuyện —
<https://www.vieneu.io/giong-doc/thien-nhan>). Cặp dữ liệu `speaker_emb`
(x-vector 192 chiều) và `style` (50×256 token) được tạo bằng
`V3NanoVieNeuTTS.encode_reference` (speaker_encoder + codec_encoder +
reference_encoder ONNX của VieNeu-TTS v3 Nano) trên **đoạn mẫu công khai** của
giọng này trên trang chủ VieNeu. Đây không phải trọng số mô hình, nhưng giọng
đọc vẫn mang phong cách của VieNeu — dùng trong sản phẩm thương mại cần tuân
thủ điều khoản dịch vụ của VieNeu.

## sea-g2p (frontend phiên âm)

- Nguồn: <https://github.com/pnnbao97/sea-g2p>, commit
  `3c5acd8135d64c4ce62ebe965c70c67fd9d01d1c` (bản mà VieNeu-TTS 3.x pin).
- Giấy phép: **Apache-2.0**.
- `engine/g2p.js` là port JavaScript trung thành của phần frontend tiếng Việt
  (chuẩn hoá, translit, phiên âm). `engine/g2p_data.js` và
  `engine/g2p_lexicon.tsv.gz` sinh lại bằng `tools/gen_g2p_assets.py` (giữ local,
  không đóng gói vào repo) từ đúng revision, hash pin từng file nguồn.

### Từ điển phiên âm

`engine/g2p_lexicon.tsv.gz` (~366 903 mục) dẫn xuất từ từ điển IPA nhúng trong
`sea_g2p.bin` của sea-g2p (gốc là dữ liệu CMUdict-IPA cho tiếng Anh và dữ liệu
phiên âm tiếng Việt của dự án). Phần tiếng Anh bị cắt bớt để vừa trình duyệt:
giữ 10 000 từ phổ biến nhất (danh sách kiểu google-10000-english,
<https://github.com/first20hours/google-10000-english>, MIT) và mọi từ ≤ 6 ký
tự. Bản đầy đủ nằm trong sea-g2p, phân phối theo Apache-2.0.

## ONNX Runtime Web 1.22.0

- File: `assets/ort.wasm.min.js`, `assets/ort-wasm-simd-threaded.{wasm,mjs}`.
- Giấy phép: **MIT** — bản copy trong `licenses/MIT-onnxruntime.txt`.
- Nguồn: <https://github.com/microsoft/onnxruntime>.

## Font Be Vietnam Pro

- File: `assets/fonts/BeVietnamPro-{Regular,SemiBold,Bold}.ttf`.
- Giấy phép: **SIL Open Font License 1.1** — bản copy trong
  `licenses/OFL-BeVietnamPro.txt`.
- Tác giả: The Be Vietnam Pro Project Authors
  (<https://github.com/bettergui/BeVietnamPro>).

## Code của repo này

`engine/`, `app.js`, `worker.js`, `index.html`, `style.css`, `serve.py`,
`scripts/`: **MIT**, Copyright (c) 2026 INNORIA — xem `LICENSE`.
