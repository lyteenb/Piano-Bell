# Third-party notices

Piano Bell is a non-commercial open-source project. Original application code in this repository is licensed under AGPL-3.0-only (`LICENSE`), which is compatible with the AGPL-licensed Trifle and piano-midi-cleanup projects referenced below.

## Browser transcription and music models

### Transkun / TranskunWeb
- Upstream model: Yujia Yan, Frank Cwitkowitz, Zhiyao Duan — `Yujia-Yan/Transkun` (MIT).
- ONNX export and decode specification: `TuesdayCrowd/transkun-onnx` (MIT); C# reference decoder `TuesdayCrowd/audio-claudio` (Unlicense).
- Browser TypeScript core: ported from [manh9011/TranskunWeb](https://github.com/manh9011/TranskunWeb). The repository does not contain a root LICENSE file; the underlying model/export/decoder sources are MIT / Unlicense. The original notices and model license are retained in this repository.

### DuET
- Code: `wei-zeng98/DuET` (MIT). The readable engraving Python modules under `public/python/duet/readable/`, plus `codec.py`, `score.py`, and `assembly.py`, are copied from DuET and run unmodified in Pyodide.
- Weights: `Wayne42/DuET` epoch83 (CC BY-NC 4.0). Non-commercial use only. The original weights are not modified; this project exports the official weights to ONNX FP32 and adds cross-cache/beat/phase graph outputs.
- ONNX FP32 pack: `ioprlef/Piano-Bell-DuET-ONNX` on Hugging Face (CC BY-NC 4.0). Export script: `scripts/models/export_duet_onnx.py`.

### Salamander Grand Piano V3 (piano sample instrument)
- Instrument: Salamander Grand Piano V3 (Yamaha C5), recorded by **Alexander Holm**, licensed under **CC BY 3.0** (https://creativecommons.org/licenses/by/3.0/). Source: https://archive.org/details/SalamanderGrandPianoV3.
- OGG packaging: `@audio-samples/piano-velocity1`, `piano-velocity3`, `piano-velocity5`, `piano-velocity7`, `piano-velocity9`, `piano-velocity10`, `piano-velocity11`, `piano-velocity13`, `piano-velocity15`, `piano-velocity16`, `piano-release`, `piano-pedals`, and `piano-harmonics` v1.0.5 (NPM wrappers, MIT).
- Piano Bell selects 30 minor-third roots (A0–C8 / MIDI 21–108), 88 release samples, 4 pedal samples, and the 23-note `harmS` resonance subset. Fast quality uses 4 velocity layers (`v1 / v5 / v10 / v15`); high quality uses 8 velocity layers (`v1 / v3 / v5 / v7 / v9 / v11 / v13 / v16`); the sample pack stores their 10-layer union.
- Modifications by Piano Bell: files are renamed with URL-safe note names (`#` → `s`) and indexed by `manifest.json` (v2); at runtime the browser decodes samples to 32 kHz and truncates long piano tones with a smooth fade for memory efficiency. The OGG files themselves are copied unmodified. Hosted pack (not committed to this repository): `ioprlef/Piano-Bell-Salamander-Piano` on Hugging Face; local development uses gitignored `local-models/piano/` prepared by `scripts/models/prepare_salamander_piano.mjs`.

## Visualizer, score and optional cleanup references

### Trifle
- Upstream: `luoyily/Trifle` (AGPL-3.0).
- Piano Bell reimplements the browser-side waterfall stage, settings schema, playback/audio offset behavior, score strip interaction model, project recovery concepts, Web MIDI output, and video-export workflow in TypeScript / WebGL-compatible Canvas 2D + WebCodecs. The original Godot/C# runtime is not embedded.

### piano-midi-cleanup
- Upstream: `hibikiwtnb/piano-midi-cleanup` (AGPL-3.0-only), reference `v1.5.19` / `src/hand_split_channels.py`.
- `src/lib/handSplit.ts` ports the two-hand path (`--hands 2`) 1:1, including onset grouping, register split-line Viterbi, beam-search costs and cut assignment. All tuning constants are exposed as project-scoped options whose defaults match upstream; onset window, max fingers and hard span are shared with lightweight playable reduction. Left hand → MIDI channel 2 (DAW channel 3); right hand → MIDI channel 0 (DAW channel 1). Only `channel` changes on playback notes; 3/4-hand paths, chord alignment, minimum note-length extension and minimum pedal extension are not ported.
- Hand split defaults on and is independent from the optional lightweight cleanup master. Neither is **ever** applied to the input of DuET; they only build the playback / exported performance MIDI used by the waterfall, score/MIDI playback, Web MIDI and “save current performance MIDI”. Exported performance MIDI duplicates CC64 to channels 0 and 2.
- Piano Bell also implements an optional, conservatively scoped cleanup pass inspired by the same project's rules. High-phantom removal is intentionally omitted because it was tuned on Pianotrans' pedal-extended durations; semitone-pair removal is off by default.

## Runtime libraries
- MediaBunny — MPL-2.0
- OpenSheetMusicDisplay — BSD-3-Clause
- ONNX Runtime Web — MIT
- Pyodide — MPL-2.0
- React / React DOM — MIT
- TanStack Start / Router / Query / Store — MIT
- Mantine — MIT
- Tailwind CSS — MIT
- fflate — MIT
- midi-file — MIT
- Tabler Icons — MIT

All third-party trademarks and copyrights remain with their respective owners.

## Princess Bubblegum easter egg

The optional static [Princess Bubblegum illustration](https://www.vhv.rs/viewpic/ixbhhxh_adventure-time-princess-bubblegum-hd-png-download/) depicts a character from Adventure Time (Cartoon Network). The artwork and character belong to their respective rights holders and are excluded from the application's source code license.
