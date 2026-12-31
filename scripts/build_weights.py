#!/usr/bin/env python3
"""Sinh bộ weights cho bản chạy trong trình duyệt từ VieNeu-TTS v3 Nano (FP32).

    python scripts/build_weights.py build/weights

Ra 8 file, thư mục packed/ (Lite, High Quality, Ultra) + manifest.json kèm SHA-256:

  text_encoder.int8.onnx       MatMul/Gemm → int8 per-channel (Conv giữ FP32:
                               ORT Web WASM không có kernel ConvInteger)
  vector_estimator.int8.onnx   như trên
  duration_predictor.onnx      FP32 nguyên bản (0,7 MB, không đáng lượng tử hoá)
  codec_fp16io.onnx/.data      codec → FP16, I/O giữ FP32 (int8 làm hỏng audio:
                               SNR ~0 dB; FP16 đo được 65 dB)

  text_encoder.fp16.onnx/.data     bản Ultra: graph FP16 thay cho int8
  vector_estimator.fp16.onnx/.data (SNR đầu ra 57/59 dB thay vì 40/33 dB)

Recipe này chạy được trên onnxruntime-web 1.22 WASM: chỉ dùng
MatMulInteger/DynamicQuantizeLinear + Conv FP32 (không có ConvInteger), và FP16
với I/O FP32 như codec.

Yêu cầu: Python 3.11, onnx, onnxruntime, onnxconverter-common, huggingface_hub.
"""
from __future__ import annotations

import hashlib
import json
import shutil
import sys
from pathlib import Path

import onnx
from onnx import TensorProto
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

# Bản Ultra: graph FP16 (I/O vẫn FP32) + trọng số tách file .data.
FP16_GRAPHS = ["text_encoder", "vector_estimator"]

FILES = [
    "text_encoder.int8.onnx",
    "text_encoder.fp16.onnx",
    "text_encoder.fp16.data",
    "duration_predictor.onnx",
    "vector_estimator.int8.onnx",
    "vector_estimator.fp16.onnx",
    "vector_estimator.fp16.data",
    "codec_fp16io.onnx",
    "codec_fp16io.data",
]


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def to_fp16(src: Path, dst: Path, data_name: str) -> None:
    """Graph FP16 với I/O giữ FP32 (như codec).

    `convert_float_to_float16` để sót các Cast(to=float32) bên trong graph ở
    trạng thái float32 trong khi value_info đã thành FP16 → ORT báo lệch kiểu.
    Đổi luôn các Cast nội bộ đó sang FP16 (trừ Cast ở biên I/O do converter thêm).
    """
    model = float16.convert_float_to_float16(onnx.load(str(src)), keep_io_types=True)
    outs = {o.name for o in model.graph.output}
    value_info = {v.name: v for v in model.graph.value_info}
    for node in model.graph.node:
        if node.op_type != "Cast":
            continue
        to = next(a for a in node.attribute if a.name == "to")
        if to.i != TensorProto.FLOAT or any(o in outs for o in node.output):
            continue
        to.i = TensorProto.FLOAT16
        for o in node.output:
            if o in value_info:
                value_info[o].type.tensor_type.elem_type = TensorProto.FLOAT16
    (dst.parent / data_name).unlink(missing_ok=True)
    onnx.save(
        model, str(dst),
        save_as_external_data=True,
        all_tensors_to_one_file=True,
        location=data_name,
        size_threshold=1024,
    )


def main(out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    src = {name: Path(hf_hub_download(REPO, name, repo_type="model")) for name, _ in SAMPLES}

    # int8 per-channel cho vector_estimator: cùng số tham số nhưng SNR đầu ra
    # 22,8 → 32,5 dB (sau 16 bước Euler là khác biệt rõ); gzip nén kém hơn
    # per-tensor ~7,6 MB. text_encoder để per-tensor: per-channel chỉ +2 dB mà
    # tốn thêm 0,9 MB.
    for name in ("text_encoder.onnx", "vector_estimator.onnx"):
        quantize_dynamic(
            str(src[name]), str(out_dir / dict(SAMPLES)[name]),
            weight_type=QuantType.QInt8,
            per_channel=name.startswith("vector_estimator"),
            op_types_to_quantize=["MatMul", "Gemm"],
            extra_options={"MatMulConstBOnly": False},
        )

    shutil.copyfile(src["duration_predictor.onnx"], out_dir / "duration_predictor.onnx")

    for name in FP16_GRAPHS:
        to_fp16(src[f"{name}.onnx"], out_dir / f"{name}.fp16.onnx", f"{name}.fp16.data")

    # Codec: FP16 weights, FP32 vào/ra. Trọng số tách ra file .data (49,6 MB).
    to_fp16(src["codec_decoder.onnx"], out_dir / "codec_fp16io.onnx", "codec_fp16io.data")

    manifest = {
        "note": "Weights cho VieNeu-TTS v3 Nano (browser recipe). Sinh lại bằng scripts/build_weights.py.",
        "recipe": "vieneu-v3nano-q8xint8pc-fp16codec-fp16ultra",
        "base_url": "https://pub-03e53770ce604b5884cfc1e74418ac8b.r2.dev/",
        "sample_rate": 24000,
        "upstream": f"https://huggingface.co/{REPO}",
        "files": {
            f: {"bytes": (out_dir / f).stat().st_size, "sha256": sha256(out_dir / f)} for f in FILES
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
