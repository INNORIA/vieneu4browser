Dự án vieneu4browser chứa thành phần từ các nguồn sau:

## Mô hình

- **MMS-TTS Vietnamese** (`assets/mms-tts-vie-int8.onnx`, `assets/vocab.json`)
  - Nguồn: Meta — https://huggingface.co/facebook/mms-tts-vie
  - Bản ONNX INT8 + vocab: Xenova — https://huggingface.co/Xenova/mms-tts-vie
  - Giấy phép: **CC BY-NC 4.0** — https://creativecommons.org/licenses/by-nc/4.0/
  - ⚠️ Chỉ được dùng **phi thương mại**.

## Thư viện

- **ONNX Runtime Web** 1.22.0 (`assets/ort.wasm.min.js`, `assets/ort-wasm-simd-threaded.wasm`, `assets/ort-wasm-simd-threaded.mjs`)
  - Bản quyền: Microsoft Corporation
  - Giấy phép: MIT — xem `assets/LICENSE-ORT.txt`

## Font

- **Be Vietnam Pro** (`assets/fonts/`)
  - Tác giả: Be Vietnam Pro Project Authors — https://github.com/bettergui/BeVietnamPro
  - Giấy phép: SIL Open Font License 1.1 — xem `assets/OFL.txt`

Mã nguồn của dự án (không tính `assets/`) được cấp phép theo giấy phép MIT trong `LICENSE`.
