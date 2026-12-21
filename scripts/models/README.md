# DuET ONNX export

`export_duet_onnx.py` exports the official `Wayne42/DuET` epoch83 PyTorch model to two FP32 ONNX graphs used by Piano Bell:

- `duet-encoder.onnx`: window features → note/frame memory, cross-attention KV caches, beat probabilities, frame phase.
- `duet-step.onnx`: one autoregressive constrained score step with embeddings + KV self-cache update.

It validates both graphs against ONNX Runtime CPU. The generated pack is large (~436 MiB) and must **not** be committed to GitHub or bundled into Cloudflare. Upload it to the Hugging Face model repository `ioprlef/Piano-Bell-DuET-ONNX` (or your own mirror).

Dependencies: `torch`, `safetensors`, `numpy`, `onnx`, `onnxruntime`, plus the upstream `wei-zeng98/DuET/src` tree.

```powershell
python export_duet_onnx.py `
  --duet-src C:\path\to\DuET\src `
  --weights C:\path\to\Wayne42-DuET\model.safetensors `
  --output-dir C:\path\to\duet-onnx-pack
```

For local browser tests, copy the four output files to `local-models/duet-onnx-v1/` (gitignored).
