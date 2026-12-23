"""Pyodide bridge: run the unmodified DuET assembly + readable engraving modules in the browser."""
import base64
import json
import os
import tempfile
import traceback
import xml.etree.ElementTree as ET
from pathlib import Path

import sys
import types
import numpy as np

# Install lightweight pure-NumPy shims when pandas / scipy are omitted in Pyodide.
# Saves ~65 MB of package downloads with bit-exact identical behavior for all calls in duet.readable.
def _install_shims():
    if "pandas" not in sys.modules:
        try:
            import pandas  # noqa: F401
        except ImportError:
            pd_mod = types.ModuleType("pandas")

            class _MiniSeries:
                __slots__ = ("_arr",)

                def __init__(self, values):
                    self._arr = np.asarray(values, dtype=np.float64)

                @property
                def values(self):
                    return self._arr

                def to_numpy(self):
                    return self._arr

                def __len__(self):
                    return len(self._arr)

                def __getitem__(self, idx):
                    return self._arr[idx]

            class _MiniDataFrame:
                def __init__(self, data=None, columns=None):
                    cols = list(columns or [])
                    if data is None or len(data) == 0:
                        arr = np.zeros((0, len(cols)), dtype=np.float64)
                    else:
                        arr = np.asarray(data, dtype=np.float64)
                        if arr.ndim == 1:
                            arr = arr.reshape(-1, len(cols))
                    self._columns = cols
                    self._data = {name: _MiniSeries(arr[:, i]) for i, name in enumerate(cols)}
                    self._len = int(arr.shape[0])

                def __getattr__(self, name):
                    data = self.__dict__.get("_data")
                    if data is not None and name in data:
                        return data[name]
                    raise AttributeError(name)

                def __getitem__(self, name):
                    return self._data[name]

                def __len__(self):
                    return self._len

            pd_mod.DataFrame = _MiniDataFrame
            pd_mod.Series = _MiniSeries
            sys.modules["pandas"] = pd_mod

    if "scipy.signal" not in sys.modules:
        try:
            from scipy.signal import find_peaks  # noqa: F401
        except ImportError:
            scipy_mod = sys.modules.get("scipy") or types.ModuleType("scipy")
            sig_mod = types.ModuleType("scipy.signal")

            def _local_maxima_1d(x):
                n = len(x)
                if n < 3:
                    return np.empty(0, dtype=np.intp), np.empty(0, dtype=np.intp), np.empty(0, dtype=np.intp)
                midpoints = []
                left_edges = []
                right_edges = []
                i = 1
                i_max = n - 1
                while i < i_max:
                    if x[i - 1] < x[i]:
                        i_ahead = i + 1
                        while i_ahead < i_max and x[i_ahead] == x[i]:
                            i_ahead += 1
                        if x[i_ahead] < x[i]:
                            le = i
                            re = i_ahead - 1
                            left_edges.append(le)
                            right_edges.append(re)
                            midpoints.append((le + re) // 2)
                            i = i_ahead
                    i += 1
                return (
                    np.asarray(midpoints, dtype=np.intp),
                    np.asarray(left_edges, dtype=np.intp),
                    np.asarray(right_edges, dtype=np.intp),
                )

            def _select_by_peak_distance(peaks, priority, distance):
                peaks_size = len(peaks)
                keep = np.ones(peaks_size, dtype=np.bool_)
                priority_to_position = np.argsort(priority, kind="mergesort")
                dist_int = int(np.ceil(distance))
                for i in range(peaks_size - 1, -1, -1):
                    j = priority_to_position[i]
                    if not keep[j]:
                        continue
                    k = j - 1
                    while 0 <= k and peaks[j] - peaks[k] < dist_int:
                        keep[k] = False
                        k -= 1
                    k = j + 1
                    while k < peaks_size and peaks[k] - peaks[j] < dist_int:
                        keep[k] = False
                        k += 1
                return keep

            def find_peaks(x, height=None, distance=None, **kwargs):
                arr = np.asarray(x, dtype=np.float64)
                peaks, _, _ = _local_maxima_1d(arr)
                props = {}
                if height is not None and len(peaks):
                    if isinstance(height, (tuple, list, np.ndarray)):
                        hmin, hmax = height[0], height[1]
                    else:
                        hmin, hmax = height, None
                    heights = arr[peaks]
                    mask = np.ones(len(peaks), dtype=np.bool_)
                    if hmin is not None:
                        mask &= heights >= hmin
                    if hmax is not None:
                        mask &= heights <= hmax
                    peaks = peaks[mask]
                    props["peak_heights"] = heights[mask]
                elif height is not None:
                    props["peak_heights"] = np.empty(0, dtype=np.float64)
                if distance is not None and len(peaks):
                    if distance < 1:
                        raise ValueError("`distance` must be greater or equal to 1")
                    keep = _select_by_peak_distance(peaks, arr[peaks], distance)
                    peaks = peaks[keep]
                    for k in list(props.keys()):
                        props[k] = props[k][keep]
                return peaks, props

            sig_mod.find_peaks = find_peaks
            scipy_mod.signal = sig_mod
            sys.modules["scipy"] = scipy_mod
            sys.modules["scipy.signal"] = sig_mod


_install_shims()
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
        "pedal_value": np.asarray([1 if float(v) >= 64 else 0 for v in perf.get("pedal_value", [])], dtype=np.int8),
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
    engraved_bars = summary.pop("engraved_bars", [])
    engraved_sync = summary.pop("engraved_sync", [])
    beat_mapped_midi = summary.pop("beat_mapped_midi", None)
    # Restore original 0..127 CC64 values (Inputs.from_prediction binarized them to 0/127 for DuET).
    if beat_mapped_midi is not None:
        raw_pt = perf.get("pedal_time", [])
        raw_pv = perf.get("pedal_value", [])
        if len(raw_pt) == len(beat_mapped_midi.get("pedal", [])) and len(raw_pv) == len(raw_pt):
            for idx_p, val_p in enumerate(raw_pv):
                beat_mapped_midi["pedal"][idx_p][1] = max(0, min(127, int(round(float(val_p)))))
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
        "engraved_bars": engraved_bars,
        "engraved_sync": engraved_sync,
        "beat_mapped_midi": beat_mapped_midi,
    }
    return json.dumps(result, ensure_ascii=False)


def run_engraving_safe(payload_json: str) -> str:
    try:
        return run_engraving(payload_json)
    except Exception as exc:  # propagate a readable message through Pyodide
        raise RuntimeError(f"{type(exc).__name__}: {exc}\n{traceback.format_exc()}") from exc
