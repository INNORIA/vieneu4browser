#!/usr/bin/env python3
"""Sinh bộ weights cho bản chạy trong trình duyệt từ VieNeu-TTS v3 Nano (FP32).

    python scripts/build_weights.py build/weights

Ra 5 file, thư mục packed/ (Lite và High Quality) + manifest.json kèm SHA-256:

  text_encoder.int8.onnx       MatMul/Gemm → int8 (Conv giữ FP32: ORT Web WASM
                               không có kernel ConvInteger)
  vector_estimator.int8.onnx   như trên
  duration_predictor.onnx      FP32 nguyên bản (0,7 MB, không đáng lượng tử hoá)
  codec_fp16io.onnx/.data      codec → FP16, I/O giữ FP32 (int8 làm hỏng audio:
                               SNR ~0 dB; FP16 đo được 65 dB)

Recipe này chạy được trên onnxruntime-web 1.22 WASM: chỉ dùng
MatMulInteger/DynamicQuantizeLinear + Conv FP32 (không có ConvInteger).

Yêu cầu: Python 3.11, onnx, onnxruntime, onnxconverter-common, huggingface_hub.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import sys
from pathlib import Path

from pack_weights import pack_weights
from huggingface_hub import hf_hub_download
from onnxconverter_common import float16
from onnxruntime.quantization import QuantType, quantize_dynamic

REPO = "pnnbao-ump/VieNeu-TTS-v3-Nano"
SAMPLES = [
    ("text_encoder.onnx", "text_encoder.int8.onnx"),
    ("duration_predictor.onnx", "duration_predictor.onnx"),
    ("vector_estimator.onnx", "vector_estimator.int8.onnx"),
    ("codec_decoder.onnx", "codec_fp16io.onnx"),
]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def main(out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    src = {name: Path(hf_hub_download(REPO, name, repo_type="model")) for name, _ in SAMPLES}

    for name in ("text_encoder.onnx", "vector_estimator.onnx"):
        quantize_dynamic(
            str(src[name]), str(out_dir / dict(SAMPLES)[name]),
            weight_type=QuantType.QInt8,
            op_types_to_quantize=["MatMul", "Gemm"],
            extra_options={"MatMulConstBOnly": False},
        )

    shutil.copyfile(src["duration_predictor.onnx"], out_dir / "duration_predictor.onnx")

    # Codec: FP16 weights, FP32 vào/ra. Trọng số tách ra file .data (49,6 MB).
    import onnx

    model = onnx.load(str(src["codec_decoder.onnx"]))
    half = float16.convert_float_to_float16(model, keep_io_types=True)
    # ONNX ghi nối tiếp nếu file dữ liệu ngoài đã tồn tại từ lần build trước.
    (out_dir / "codec_fp16io.data").unlink(missing_ok=True)
    onnx.save(
        half, str(out_dir / "codec_fp16io.onnx"),
        save_as_external_data=True,
        all_tensors_to_one_file=True,
        location="codec_fp16io.data",
        size_threshold=1024,
    )

    files = [
        "text_encoder.int8.onnx",
        "duration_predictor.onnx",
        "vector_estimator.int8.onnx",
        "codec_fp16io.onnx",
        "codec_fp16io.data",
    ]
    manifest = {
        "note": "Weights cho VieNeu-TTS v3 Nano (browser recipe). Sinh lại bằng scripts/build_weights.py.",
        "recipe": "vieneu-v3nano-q8xint8-fp16codec",
        "base_url": "https://pub-03e53770ce604b5884cfc1e74418ac8b.r2.dev/",
        "sample_rate": 24000,
        "upstream": f"https://huggingface.co/{REPO}",
        "files": {
            f: {"bytes": (out_dir / f).stat().st_size, "sha256": sha256(out_dir / f)} for f in files
        },
    }
    pack_weights(out_dir, manifest)
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    total = sum(v["bytes"] for v in manifest["files"].values())
    print(f"OK — {total / 1e6:.1f} MB trong {out_dir}")
    for f, meta in manifest["files"].items():
        print(f"  {f:28s} {meta['bytes'] / 1e6:6.1f} MB  {meta['sha256'][:16]}…")


if __name__ == "__main__":
    main(Path(sys.argv[1] if len(sys.argv) > 1 else "build/weights"))
