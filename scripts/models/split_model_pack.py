#!/usr/bin/env python3
"""Split an ONNX model pack into jsDelivr-safe chunks (<16 MiB) and write a chunk manifest."""
from __future__ import annotations
import argparse, hashlib, json
from pathlib import Path

CHUNK = 16 * 1024 * 1024

def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open('rb') as f:
        for b in iter(lambda: f.read(4 * 1024 * 1024), b''):
            h.update(b)
    return h.hexdigest()

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('source')
    ap.add_argument('output')
    args = ap.parse_args()
    src, dst = Path(args.source), Path(args.output)
    dst.mkdir(parents=True, exist_ok=True)
    base = json.loads((src / 'manifest.json').read_text(encoding='utf-8'))
    files = []
    for item in base['files']:
        source = src / item['file']
        chunks = []
        with source.open('rb') as f:
            index = 0
            while True:
                data = f.read(CHUNK)
                if not data:
                    break
                name = f"{item['file']}.part-{index:02d}"
                out = dst / name
                out.write_bytes(data)
                chunks.append({'file': name, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()})
                index += 1
        files.append({'file': item['file'], 'bytes': source.stat().st_size, 'sha256': item['sha256'], 'chunks': chunks})
    base['files'] = files
    base['chunking'] = {'chunk_bytes': CHUNK, 'serving': 'jsDelivr GitHub CDN; commit-pinned/tag-pinned URL'}
    (dst / 'manifest.json').write_text(json.dumps(base, indent=2) + '\n', encoding='utf-8')
    for extra in ('validation.json',):
        if (src / extra).exists():
            (dst / extra).write_bytes((src / extra).read_bytes())
    print(f"wrote {sum(len(f['chunks']) for f in files)} chunks, {sum(f['bytes'] for f in files)/1048576:.1f} MiB -> {dst}")

if __name__ == '__main__':
    main()
