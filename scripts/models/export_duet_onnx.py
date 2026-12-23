#!/usr/bin/env python3
"""Export the official DuET epoch83 PyTorch model to two browser-friendly ONNX graphs.

The exported graphs keep the original FP32 precision and inference math:
  * duet-encoder.onnx: performance window -> normalized note/frame memory, cross-attention KV caches,
    beat probabilities and frame phases.
  * duet-step.onnx: one constrained autoregressive note step -> 11 score logits + updated self-attention caches.

The greedy constrained decoder, window assembly and readable engraving run in the web app / Pyodide worker.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F


ENCODER_INPUT_NAMES = [
    "roll", "frame_times_rel", "note_pitch", "note_onset_rel", "note_duration_sec",
    "note_velocity", "frame_valid", "note_mask", "note_masked",
    "note_is_context", "frame_is_context",
]
ENCODER_OUTPUT_NAMES = [
    "memory_note", "memory_frame", "valid_note", "valid_frame",
    *[f"cross_k{i}" for i in range(8)], *[f"cross_v{i}" for i in range(8)],
    "beat_probs", "phase",
]

STEP_FIXED_INPUT_NAMES = [
    "token_ids", "token_known", "context_note", "first_step", "pitch_id", "pitch_valid",
    "memory_note", "memory_frame", "valid_note", "valid_frame",
    "q_note", "q_frame", "k_note", "k_frame",
    "self_pos",
]
STEP_SELF_NAMES = [f"self_{kind}{i}" for i in range(8) for kind in ("k", "v")]
STEP_CROSS_NAMES = [f"cross_{kind}{i}" for i in range(8) for kind in ("k", "v")]
STEP_INPUT_NAMES = STEP_FIXED_INPUT_NAMES + STEP_SELF_NAMES + STEP_CROSS_NAMES
STEP_OUTPUT_NAMES = [f"logits{i}" for i in range(11)] + [
    f"new_self_k{i}" for i in range(8)
] + [f"new_self_v{i}" for i in range(8)]


class DuETEncoderExport(nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(
        self, roll, frame_times_rel, note_pitch, note_onset_rel, note_duration_sec,
        note_velocity, frame_valid, note_mask, note_masked, note_is_context, frame_is_context,
    ):
        m = self.model
        batch = dict(
            roll=roll, frame_times_rel=frame_times_rel, note_pitch=note_pitch,
            note_onset_rel=note_onset_rel, note_duration_sec=note_duration_sec,
            note_velocity=note_velocity, frame_valid=frame_valid, note_mask=note_mask,
            note_masked=note_masked, note_is_context=note_is_context,
            frame_is_context=frame_is_context,
        )
        memory, valid, out = m.encode(batch)
        from duet.layers import time_pitch_positions

        # Decoder cross-attention key positions (the encoder appends one masked null memory row).
        coordinates = time_pitch_positions(note_onset_rel, note_pitch, valid=note_mask)
        note_keys = torch.cat((coordinates, coordinates.new_zeros(len(coordinates), 1, 3)), dim=1)
        frame_keys = torch.cat(
            (frame_times_rel / m.config.tau, frame_times_rel.new_zeros(len(frame_times_rel), 1)),
            dim=1,
        )

        cross_k = []
        cross_v = []
        for i, block in enumerate(m.blocks):
            a = block.cross_attention
            weights = a.in_proj_weight.chunk(3)
            biases = a.in_proj_bias.chunk(3)
            stream = m.decoder_stream(i)
            mem = memory[stream]
            keys = note_keys if stream == "note" else frame_keys
            rotary = m.cross_rotary(stream)
            split = block.self_attention._split
            k = rotary.rotate(split(F.linear(mem, weights[1], biases[1])), keys)
            v = split(F.linear(mem, weights[2], biases[2]))
            cross_k.append(k)
            cross_v.append(v)

        hidden = out["frame"]
        beat_probs = m.beat_head(hidden.transpose(1, 2)).transpose(1, 2).softmax(-1)
        phase = torch.cat((m.frame_phase_cos_head(hidden), m.frame_phase_sin_head(hidden)), dim=-1)
        return (
            memory["note"], memory["frame"], valid["note"], valid["frame"],
            *cross_k, *cross_v, beat_probs, phase,
        )


class DuETStepExport(nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model

    def forward(
        self,
        token_ids, token_known, context_note, first_step, pitch_id, pitch_valid,
        memory_note, memory_frame, valid_note, valid_frame,
        q_note, q_frame, k_note, k_frame, self_pos,
        self_k0, self_v0, self_k1, self_v1, self_k2, self_v2, self_k3, self_v3,
        self_k4, self_v4, self_k5, self_v5, self_k6, self_v6, self_k7, self_v7,
        cross_k0, cross_v0, cross_k1, cross_v1, cross_k2, cross_v2, cross_k3, cross_v3,
        cross_k4, cross_v4, cross_k5, cross_v5, cross_k6, cross_v6, cross_k7, cross_v7,
    ):
        from duet.layers import apply_rotary

        m = self.model
        x = sum(
            embedding(token_ids[..., i]) * token_known[..., i, None]
            for i, embedding in enumerate(m.embeddings)
        )
        x = x.unsqueeze(1)
        bos = m.bos_embedding.reshape(1, 1, -1).expand_as(x)
        x = torch.where(first_step[..., None], bos, x)
        x = x + m.decoder_region_embedding(context_note.long())
        pitch = m.current_pitch_embedding(pitch_id.long()).masked_fill(~pitch_valid[..., None], 0.0)
        x = x + pitch

        self_k = [self_k0, self_k1, self_k2, self_k3, self_k4, self_k5, self_k6, self_k7]
        self_v = [self_v0, self_v1, self_v2, self_v3, self_v4, self_v5, self_v6, self_v7]
        cross_k = [cross_k0, cross_k1, cross_k2, cross_k3, cross_k4, cross_k5, cross_k6, cross_k7]
        cross_v = [cross_v0, cross_v1, cross_v2, cross_v3, cross_v4, cross_v5, cross_v6, cross_v7]
        new_k, new_v = [], []

        for i, block in enumerate(m.blocks):
            # Equivalent to block.step(), but accepts the sequence position as a tensor so the
            # exported graph can be reused for every autoregressive note index.
            attn = block.self_attention
            normed = block.norms[0](x)
            qk = m.rotary(self_pos)
            query = apply_rotary(attn._split(attn.q_proj(normed)), *qk)
            key = apply_rotary(attn._split(attn.k_proj(normed)), *qk)
            value = attn._split(attn.v_proj(normed))
            key = torch.cat((self_k[i], key), dim=2)
            value = torch.cat((self_v[i], value), dim=2)
            new_k.append(key)
            new_v.append(value)
            y = F.scaled_dot_product_attention(query, key, value, dropout_p=0.0)
            x = x + attn.o_proj(y.transpose(1, 2).reshape_as(x))

            stream = m.decoder_stream(i)
            mem = memory_note if stream == "note" else memory_frame
            valid = valid_note if stream == "note" else valid_frame
            query_pos = q_note if stream == "note" else q_frame
            key_pos = k_note if stream == "note" else k_frame
            cross_rotary = m.cross_rotary(stream)
            cache = {"cross_k": cross_k[i], "cross_v": cross_v[i]}
            x = x + block.cross(
                block.norms[1](x), mem, valid, cross_rotary, query_pos, cache, key_pos,
            )
            x = x + block.ffn(block.norms[2](x))

        hidden = m.final_norm(x)
        logits = [head(hidden) for head in m.heads]
        return (*logits, *new_k, *new_v)


def encoder_sample(model):
    lf, ln = 64, 4
    return (
        torch.zeros(1, model.config.roll_feature_count, lf),
        torch.linspace(0.0, (lf - 1) / 50.0, lf)[None],
        torch.tensor([[60, 64, 67, 72]]),
        torch.tensor([[0.0, 0.1, 0.2, 0.3]]),
        torch.tensor([[0.4, 0.3, 0.2, 0.5]]),
        torch.tensor([[0.7, 0.8, 0.6, 0.9]]),
        torch.ones(1, lf, dtype=torch.bool),
        torch.ones(1, ln, dtype=torch.bool),
        torch.zeros(1, ln, dtype=torch.bool),
        torch.zeros(1, ln, dtype=torch.long),
        torch.zeros(1, lf, dtype=torch.long),
    )


def step_sample(model, past=0):
    ln_input, lf_input = 3, 8
    nmem, fmem = ln_input + 1, lf_input + 1
    h, hd = 8, 64
    ids = torch.zeros(1, 11, dtype=torch.long)
    known = torch.zeros(1, 11, dtype=torch.bool)
    inputs = [
        ids, known, torch.zeros(1, 1, dtype=torch.bool), torch.ones(1, 1, dtype=torch.bool),
        torch.tensor([[60]], dtype=torch.long), torch.ones(1, 1, dtype=torch.bool),
        torch.zeros(1, nmem, 512), torch.zeros(1, fmem, 512),
        torch.ones(1, nmem, dtype=torch.bool), torch.ones(1, fmem, dtype=torch.bool),
        torch.tensor([[[0.0, 0.0, 1.0]]]), torch.tensor([[0.0]]),
        torch.zeros(1, nmem, 3), torch.zeros(1, fmem), torch.tensor([[float(past)]]),
    ]
    inputs[-2][..., 2] = 1.0
    for _ in range(8):
        inputs.extend([torch.zeros(1, h, past, hd), torch.zeros(1, h, past, hd)])
    for i in range(8):
        n = nmem if i % 2 == 0 else fmem
        inputs.extend([torch.zeros(1, h, n, hd), torch.zeros(1, h, n, hd)])
    return tuple(inputs)


def dynamic_encoder_shapes():
    LF = torch.export.Dim("frame_len", min=8, max=2400)
    LN = torch.export.Dim("note_len", min=1, max=4096)
    return (
        {2: LF}, {1: LF}, {1: LN}, {1: LN}, {1: LN}, {1: LN},
        {1: LF}, {1: LN}, {1: LN}, {1: LN}, {1: LF},
    )


def dynamic_step_shapes(past_hint=0):
    NM = torch.export.Dim("note_mem", min=2, max=4097)
    FM = torch.export.Dim("frame_mem", min=2, max=2400)
    PS = torch.export.Dim("past", min=0, max=4096)
    shapes = [
        {}, {}, {}, {}, {}, {},
        {1: NM}, {1: FM}, {1: NM}, {1: FM},
        {}, {}, {1: NM}, {1: FM}, {},
    ]
    for _ in range(8):
        shapes += [{2: PS}, {2: PS}]
    for i in range(8):
        n = NM if i % 2 == 0 else FM
        shapes += [{2: n}, {2: n}]
    return tuple(shapes)


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(8 * 1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def validate_ort(path: Path, inputs, torch_outputs, output_names):
    import onnxruntime as ort

    sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    feeds = {name: tensor.numpy() for name, tensor in zip([i.name for i in sess.get_inputs()], inputs)}
    outputs = sess.run(None, feeds)
    checks = []
    for name, ref, got in zip(output_names, torch_outputs, outputs):
        ref_np = ref.detach().cpu().numpy()
        if ref_np.dtype == np.bool_:
            checks.append((name, "exact", bool(np.array_equal(ref_np, got))))
        else:
            diff = float(np.max(np.abs(ref_np.astype(np.float64) - got.astype(np.float64))))
            checks.append((name, diff, float(np.mean(np.abs(ref_np - got)))))
    return checks


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--duet-src", required=True, help="Path to DuET/src (contains duet/)")
    ap.add_argument("--weights", required=True, help="Path to Wayne42/DuET model.safetensors")
    ap.add_argument("--output-dir", required=True)
    ap.add_argument("--opset", type=int, default=20)
    ap.add_argument("--skip-validate", action="store_true")
    args = ap.parse_args()

    sys.path.insert(0, str(Path(args.duet_src).resolve()))
    from duet.model import DuETModel
    from safetensors.torch import load_file

    out_dir = Path(args.output_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    model = DuETModel().eval()
    state = load_file(str(Path(args.weights).resolve()), device="cpu")
    model.load_state_dict(state, strict=True)

    encoder = DuETEncoderExport(model).eval()
    enc_inputs = encoder_sample(model)
    with torch.no_grad():
        enc_ref = encoder(*enc_inputs)

    enc_path = out_dir / "duet-encoder.onnx"
    t0 = time.time()
    torch.onnx.export(
        encoder, enc_inputs, str(enc_path), dynamo=True, opset_version=args.opset,
        input_names=ENCODER_INPUT_NAMES, output_names=ENCODER_OUTPUT_NAMES,
        dynamic_shapes=dynamic_encoder_shapes(), external_data=False, optimize=True,
        verbose=False,
    )
    print(f"encoder exported in {time.time() - t0:.1f}s: {enc_path.stat().st_size / 1048576:.1f} MiB")

    step = DuETStepExport(model).eval()
    step_inputs = step_sample(model, past=0)
    with torch.no_grad():
        step_ref = step(*step_inputs)

    step_path = out_dir / "duet-step.onnx"
    t0 = time.time()
    torch.onnx.export(
        step, step_inputs, str(step_path), dynamo=True, opset_version=args.opset,
        input_names=STEP_INPUT_NAMES, output_names=STEP_OUTPUT_NAMES,
        dynamic_shapes=dynamic_step_shapes(), external_data=False, optimize=True,
        verbose=False,
    )
    print(f"step exported in {time.time() - t0:.1f}s: {step_path.stat().st_size / 1048576:.1f} MiB")

    manifest = {
        "format": "duet-epoch83-onnx-fp32-v1",
        "source": "Wayne42/DuET + wei-zeng98/DuET",
        "weights_sha256": sha256(Path(args.weights)),
        "opset": args.opset,
        "precision": "fp32",
        "files": [
            {"file": "duet-encoder.onnx", "bytes": enc_path.stat().st_size, "sha256": sha256(enc_path)},
            {"file": "duet-step.onnx", "bytes": step_path.stat().st_size, "sha256": sha256(step_path)},
        ],
        "encoder_inputs": ENCODER_INPUT_NAMES,
        "encoder_outputs": ENCODER_OUTPUT_NAMES,
        "step_inputs": STEP_INPUT_NAMES,
        "step_outputs": STEP_OUTPUT_NAMES,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    if not args.skip_validate:
        print("validating encoder against ONNX Runtime CPU...")
        enc_checks = validate_ort(enc_path, enc_inputs, enc_ref, ENCODER_OUTPUT_NAMES)
        print("validating step against ONNX Runtime CPU...")
        step_checks = validate_ort(step_path, step_inputs, step_ref, STEP_OUTPUT_NAMES)
        report = {
            "encoder_max_abs": max(c[1] for c in enc_checks if c[1] != "exact"),
            "step_max_abs": max(c[1] for c in step_checks if c[1] != "exact"),
            "encoder_checks": enc_checks,
            "step_checks": step_checks,
        }
        (out_dir / "validation.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({k: report[k] for k in ("encoder_max_abs", "step_max_abs")}, indent=2))


if __name__ == "__main__":
    main()

