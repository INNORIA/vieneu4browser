# vieneu4browser

Dự án đưa TTS tiếng Việt chạy hoàn toàn trong trình duyệt — không server suy luận, văn bản không rời khỏi thiết bị.

## Hiện tại

**MMS-TTS-VIE** chạy trực tiếp trên browser qua ONNX Runtime Web (WASM SIMD, Web Worker).

- Model: [facebook/mms-tts-vie](https://huggingface.co/facebook/mms-tts-vie) (Meta, CC BY-NC 4.0 — **chỉ phi thương mại**), dùng bản ONNX INT8 38 MB của [Xenova/mms-tts-vie](https://huggingface.co/Xenova/mms-tts-vie) và `vocab.json`.
- Suất ra: WAV 16 kHz mono.
- ONNX Runtime Web 1.22.0 (MIT — `assets/LICENSE-ORT.txt`).
- Font Be Vietnam Pro (SIL OFL 1.1 — `assets/OFL.txt`).

## Chạy

Cần Python 3 (chỉ để phục vụ tệp tĩnh với COOP/COEP cho SharedArrayBuffer):

```sh
python3 serve.py
```

Mở http://127.0.0.1:18764/ trong trình duyệt hiện đại hỗ trợ WebAssembly SIMD. Mọi tệp đều nằm cục bộ, không cần Internet khi chạy.

Sửa nội dung rồi bấm **Tạo giọng nói** (hoặc Ctrl/Cmd + Enter), chờ tạo xong rồi bấm Phát hoặc Tải WAV. Tốc độ chỉ áp dụng khi nghe, không thay đổi tệp WAV. Nên viết số thành chữ vì demo đọc từng chữ số. Giới hạn 500 ký tự mỗi lần.

## Triển khai

Đây là site tĩnh, nhưng host **phải gửi COOP/COEP** để bật SharedArrayBuffer và đa luồng:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

File `_headers` đã có sẵn cho Cloudflare Pages / Netlify. Nếu host không gửi header (ví dụ GitHub Pages), worker tự chạy 1 luồng — vẫn hoạt động, chỉ chậm hơn.

## Cấu trúc

```
index.html          Trang demo ("Lời Việt")
app.js              UI, trình phát, vẽ waveform
worker.js           Web Worker: tải model, tokenizer VITS, suy luận
serve.py            Máy chủ tệp tĩnh + COOP/COEP
assets/             Model ONNX, ORT wasm, vocab, font (kèm giấy phép)
```

## Lộ trình: VieNeu-TTS trên browser

Model đích là [VieNeu-TTS v3](https://huggingface.co/pnnbao97/VieNeu-TTS) (pnnbao97, Apache-2.0) — chưa chạy được trên browser, cần port G2P sang WASM và vòng flow/AR sang JS.

Kết quả đo từ phase thí nghiệm (không commit trong repo này):

| Bản | Dung lượng | RTF (CPU native) | Ghi chú |
|---|---:|---:|---|
| MMS int8 | 38 MB | 0.03 | 16 kHz, đang chạy ở đây |
| Nano fp32 (gốc) | 268.7 MB | 0.08 | 24 kHz, bản tác giả ship |
| Nano int8 + fp16 codec | 92.7 MB | 0.07 | recipe: int8 backbone, fp16 codec, duration fp32 |
| Turbo int8 (ship) | 201.7 MB | 0.14 | 48 kHz |

Điểm mấu chốt: codec MOSS của VieNeu **không thể int8** (fp16 SNR 67,9 dB trong suốt, int8 = 0 dB — RMS tụt 6×, flatness ×10). Sàn chất lượng thật của Nano là ~92,7 MB; "38 MB" chỉ tồn tại ở dạng MMS 16 kHz.
