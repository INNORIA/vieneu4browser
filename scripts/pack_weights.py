#!/usr/bin/env python3
"""Pack the existing 5 ONNX files for the web demo: python scripts/pack_weights.py weights"""
import gzip
import hashlib
import json
import struct
import sys
from pathlib import Path

import numpy as np
import onnx


def quantize_tensor(raw):
    """Fit a 256-entry Lloyd–Max palette to one FP16 tensor's histogram."""
    x = np.frombuffer(raw, dtype='<f2')
    values, counts = np.unique(x, return_counts=True)
    values = values.astype('float64')
    mean = values @ counts / counts.sum()
    std = np.sqrt((values - mean) ** 2 @ counts / counts.sum())
    centers = np.clip(mean + np.linspace(-4, 4, 256) * std, values.min(), values.max())
    for _ in range(60):
        ids = np.searchsorted((centers[1:] + centers[:-1]) / 2, values)
        total = np.bincount(ids, weights=counts, minlength=256)
        sums = np.bincount(ids, weights=values * counts, minlength=256)
        np.divide(sums, total, out=centers, where=total > 0)
    palette = centers.astype('<f2')
    fp32 = palette.astype('float32')
    indices = np.searchsorted((fp32[1:] + fp32[:-1]) / 2, x).astype('u1')
    return palette.tobytes() + indices.tobytes(), palette[indices].tobytes()


def pack_lite(graph, data):
    model = onnx.load(graph, load_external_data=False)
    spans = []
    for tensor in model.graph.initializer:
        meta = {e.key: e.value for e in tensor.external_data}
        if tensor.data_type == onnx.TensorProto.FLOAT16 and int(meta.get('length', 0)) >= 500_000:
            spans.append((int(meta['offset']), int(meta['length'])))
    if not spans:
        raise ValueError('No large FP16 tensors found in codec')

    # Signed int32 LE: negative = literal byte count, positive = index count
    # following a 256 × FP16 palette. Keep small weights and biases unchanged.
    encoded = bytearray()
    decoded = bytearray(data)
    start = 0
    for offset, length in sorted(spans):
        if offset < start or offset + length > len(data) or offset % 2 or length % 2:
            raise ValueError('Invalid external tensor range')
        if offset > start:
            encoded += struct.pack('<i', start - offset) + data[start:offset]
        start = offset + length
        codes, reconstructed = quantize_tensor(data[offset:start])
        encoded += struct.pack('<i', length // 2) + codes
        decoded[offset:start] = reconstructed
    if start < len(data):
        encoded += struct.pack('<i', start - len(data)) + data[start:]
    return encoded, hashlib.sha256(decoded).hexdigest()


def pack_weights(root, manifest):
    folder = root / 'packed'
    folder.mkdir(exist_ok=True)

    def save(name, data, encoding):
        compressed = gzip.compress(data, compresslevel=9, mtime=0)
        digest = hashlib.sha256(compressed).hexdigest()[:16]
        filename = f'{name}.{digest}.gz'
        (folder / filename).write_bytes(compressed)
        return {'path': f'packed/{filename}', 'bytes': len(compressed), 'encoding': encoding}

    for name, entry in manifest['files'].items():
        raw = (root / name).read_bytes()
        if hashlib.sha256(raw).hexdigest() != entry['sha256']:
            raise ValueError(f'{name}: SHA-256 mismatch')
        if name == 'codec_fp16io.data':
            entry['packed'] = save(name, raw[::2] + raw[1::2], 'shuffle16')
            codes, digest = pack_lite(root / 'codec_fp16io.onnx', raw)
            entry['lite'] = {**save(name, codes, 'lut8'), 'sha256': digest}
        elif name.endswith('.data'):
            # Trọng số FP16 tách file: tách byte cao/thấp để gzip nén tốt hơn.
            entry['packed'] = save(name, raw[::2] + raw[1::2], 'shuffle16')
        else:
            entry['packed'] = save(name, raw, 'raw')

    # Số byte tải thực tế của mỗi bản (dùng cho README + thẻ chọn model).
    # Bản Ultra bỏ hẳn 2 graph int8 nên dung lượng tính riêng.
    ultra_only = [f for f in manifest['files'] if '.fp16.' in f]
    common = [f for f in manifest['files'] if '.fp16.' not in f]
    int8_graphs = ['text_encoder.int8.onnx', 'vector_estimator.int8.onnx']
    totals = {
        'lite': sum(manifest['files'][f].get('lite', manifest['files'][f]['packed'])['bytes'] for f in common),
        'hq': sum(manifest['files'][f]['packed']['bytes'] for f in common),
        'ultra': sum(manifest['files'][f]['packed']['bytes']
                     for f in common + ultra_only if f not in int8_graphs),
    }
    manifest['totals_mb'] = {k: round(v / 1e6, 2) for k, v in totals.items()}
    for mode, size in totals.items():
        print(f'{mode}: {size / 1e6:.2f} MB')


if __name__ == '__main__':
    root = Path(sys.argv[1] if len(sys.argv) > 1 else 'weights')
    path = root / 'manifest.json'
    manifest = json.loads(path.read_text(encoding='utf-8'))
    pack_weights(root, manifest)
    path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
