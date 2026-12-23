# DuET ONNX export

`export_duet_onnx.py` exports the official [`Wayne42/DuET`](https://huggingface.co/Wayne42/DuET) epoch83 PyTorch model to two FP32 ONNX graphs used by Piano Bell:

- `duet-encoder.onnx`: window features → note/frame memory, cross-attention KV caches, beat probabilities, frame phase.
- `duet-step.onnx`: one autoregressive constrained score step with BOS/region embeddings + KV self-cache update.

It validates both graphs against ONNX Runtime CPU (latest verified export: `encoder_max_abs = 3.87e-6`, `step_max_abs = 6.68e-6`, `11/11` top-1 match across all 3 `first_step`/`context_note` modes). The generated pack is ~436 MiB and must **not** be committed to GitHub or bundled into Cloudflare. Upload it to [`ioprlef/Piano-Bell-DuET-ONNX`](https://huggingface.co/ioprlef/Piano-Bell-DuET-ONNX) (or your own mirror).

Dependencies: `torch`, `safetensors`, `numpy`, `onnx`, `onnxscript`, `onnxruntime`, plus the upstream `wei-zeng98/DuET/src` tree.

```powershell
python export_duet_onnx.py `
  --duet-src C:\path\to\DuET\src `
  --weights C:\path\to\Wayne42-DuET\model.safetensors `
  --output-dir C:\path\to\duet-onnx-pack
```

For local browser tests, copy the four output files (`duet-encoder.onnx`, `duet-step.onnx`, `manifest.json`, `validation.json`) to `local-models/duet-onnx-v1/` (gitignored).
