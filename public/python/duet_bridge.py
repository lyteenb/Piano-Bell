"""Pyodide bridge: run the unmodified DuET assembly + readable engraving modules in the browser."""
import base64
import json
import os
import tempfile
import traceback
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np
import pandas as pd
from duet.assembly import assemble_records
from duet.codec import Codec
from duet.readable.config import Config
from duet.readable.inputs import Inputs
from duet.readable.pipeline import run as run_readable

FRAME_COLUMNS = [
    "performance_time_sec", "p_background", "p_ordinary_beat", "p_downbeat",
    "p_any_beat", "phase_cos_raw", "phase_sin_raw", "bar_phase_0_1",
]


def run_engraving(payload_json: str) -> str:
    payload = json.loads(payload_json)
    perf = payload["performance"]
    notes = perf["notes"]
    data = {
        "ref_pitch": np.asarray([n["pitch"] for n in notes], dtype=np.int64),
        "ref_onset": np.asarray([n["onset"] for n in notes], dtype=np.float64),
        "ref_offset": np.asarray([n["offset"] for n in notes], dtype=np.float64),
        "ref_vel": np.asarray([n["vel"] for n in notes], dtype=np.int64),
        "pedal_time": np.asarray(perf.get("pedal_time", []), dtype=np.float64),
        "pedal_value": np.asarray(perf.get("pedal_value", []), dtype=np.int8),
        "duration_sec": float(perf.get("duration_sec", 0.0)),
    }
    codec = Codec()
    records = payload["records"]
    score, stats = assemble_records(codec, records)
    frames = pd.DataFrame(payload["frames"], columns=FRAME_COLUMNS)
    cfg = Config.resolve(payload.get("config") or None)
    title = payload.get("title") or "Piano score"
    inputs = Inputs.from_prediction(data, score, frames)
    with tempfile.TemporaryDirectory(prefix="duet-engrave-") as td:
        xml_path, summary = run_readable(inputs, td, title=title, cfg=cfg)
        xml = Path(xml_path).read_text(encoding="utf-8")
        ET.fromstring(xml)
        review_path = Path(td) / "score.review.json"
        review = json.loads(review_path.read_text(encoding="utf-8")) if review_path.exists() else {}
    result = {
        "musicxml": xml,
        "review": review,
        "summary": summary,
        "report": {
            "assembly": stats,
            "engraving": {
                "version": payload.get("engraving_version", "1.3.2"),
                "summary": summary,
            },
        },
        "score_notes": score.notes.tolist(),
        "bar_starts": score.bar_starts.tolist(),
        "bar_lengths": score.bar_lengths.tolist(),
        "meters": list(score.meters),
        "keys": score.keys.tolist(),
        "is_grace": (score.notes[:, 2] == 0).tolist(),
    }
    return json.dumps(result, ensure_ascii=False)


def run_engraving_safe(payload_json: str) -> str:
    try:
        return run_engraving(payload_json)
    except Exception as exc:  # propagate a readable message through Pyodide
        raise RuntimeError(f"{type(exc).__name__}: {exc}\n{traceback.format_exc()}") from exc
