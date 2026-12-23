"""End-to-end run: inputs -> grid -> quantize -> hands -> voices -> layout -> MusicXML."""
import io
from dataclasses import replace
import os
from collections import Counter, defaultdict
from fractions import Fraction as F

import numpy as np

from . import gliss
from . import review as review_mod
from .config import Config
from .context import Ctx, Bars
from .grid import build_grid, fix_rewinds
from .hands import playability, cross_over
from .meter import analyse as analyse_meter
from .layout import Plan, lh_clefs, local_clefs, clef_timeline, events_for, ottava_runs, ottava_bassa_runs, directions, grace_order
from .musicxml import write
from .quantize import quantize
from .spelling import ledgers, set_key
from .voices import dedupe, assign


def sanitize(notes, ctx):
    """onsets and ends on notatable grids: 32nds (1/8) or triplet 16ths (1/12)"""
    def snap(v):
        a, b = F(round(v * 8), 8), F(round(v * 12), 12)
        return a if abs(a - v) <= abs(b - v) else b
    fixed = 0
    for n in notes:
        on = snap(n['on'])
        if n['grace']:
            n['on'] = on
            continue
        end = snap(n['on'] + n['dur'])
        if on != n['on'] or end != n['on'] + n['dur']:
            fixed += 1
        n['on'] = on
        n['dur'] = max(end - on, F(1, 12))
    if fixed:
        ctx.log(f"sanitize: {fixed} notes moved onto the 1/8 or 1/12 grid")


def snap_model_bars(model_bars, q, log):
    """Bar lines on half beats. A model bar starting on a tuplet position (the
    model's numbering slipped by a fraction of a beat) is moved onto the half-beat
    grid together with its notes, so the notes keep their place in the bar and
    the bar gets a length a time signature can express. q is changed in place."""
    starts = [F(b[0]).limit_denominator(48) for b in model_bars]
    snapped = [F(round(v * 2), 2) for v in starts]
    if any(b <= a for a, b in zip(snapped, snapped[1:])):
        raise BarMappingError("Half-beat snapping collapsed model bar boundaries")
    if snapped == starts:
        return model_bars
    ends = starts[1:] + [np.inf]
    moved = 0
    for a, e, sa in zip(starts, ends, snapped):
        if sa != a:
            sel = (q >= float(a) - 1e-6) & (q < float(e) - 1e-6)
            q[sel] += float(sa - a)
            moved += int(sel.sum())
    out = []
    for i, b in enumerate(model_bars):
        L = (snapped[i + 1] - snapped[i]) if i + 1 < len(snapped) else F(b[3] if len(b) > 3 else b[1] * 4 / b[2]).limit_denominator(48)
        out.append((float(snapped[i]), b[1], b[2], float(L)))
    n = sum(a != b for a, b in zip(starts, snapped))
    log(f"WARNING bars: {n} model bar lines off the half-beat grid; moved onto it with their {moved} notes")
    return out


def sig_for_length(L, den):
    """a time signature for a bar of L quarters, preferring the denominator den"""
    for d in dict.fromkeys((den, 4, 8, 16)):
        n = L * d / 4
        if n.denominator == 1 and 1 <= n <= 32:
            return int(n), d
    return None


class BarMappingError(ValueError):
    """A proposed grid changed bar topology; its entire attempt must be rejected."""


def map_model_bars(model_bars, q_model, onsets, shift_at, last_on, ctx, quiet=False):
    """Move explicit bar boundaries with the grid. The first (pickup) and last bar
    may be partial: they keep their signature and are written as implicit measures.
    A bar inside the piece whose length is not its signature's (a model bar of
    another length, or a beat added/removed by the grid) gets its own time
    signature, which reads better than a silently short or long 4/4 bar."""
    log = (lambda s: None) if quiet else ctx.log
    order = np.argsort(q_model)
    qs, ts = q_model[order], onsets[order]
    uq = np.unique(qs)
    ut = np.array([np.median(ts[qs == u]) for u in uq])

    def moved(q):
        t = float(np.interp(float(q), uq, ut))
        st = F(float(q)).limit_denominator(480) + F(shift_at(t)).limit_denominator(480)
        # bar lines on half beats (snap_model_bars put the model's there; the grid shifts whole beats)
        return F(round(st * 2), 2) if ctx.cfg.snap_bar_lines else st

    starts, sigs, ends = [], [], []
    for bar in model_bars:
        q0, num, den = bar[:3]
        length = bar[3] if len(bar) > 3 else num * 4 / den
        st = moved(q0)
        if starts and st <= starts[-1]:
            raise BarMappingError('Grid correction collapsed model bar boundaries')
        starts.append(st); sigs.append((num, den)); ends.append(moved(q0 + length))
    lengths = [b - a for a, b in zip(starts, starts[1:])] + [ends[-1] - starts[-1]]
    if any(L <= 0 for L in lengths):
        raise BarMappingError('Grid correction produced a nonpositive bar length')
    while starts[0] > 0:
        L = F(sigs[0][0] * 4, sigs[0][1])
        starts.insert(0, starts[0] - L); sigs.insert(0, sigs[0]); lengths.insert(0, L)
    while starts[-1] + lengths[-1] <= last_on:
        starts.append(starts[-1] + lengths[-1]); sigs.append(sigs[-1])
        lengths.append(F(sigs[-1][0] * 4, sigs[-1][1]))
    while len(starts) > 1 and starts[-1] > last_on:
        starts.pop(); sigs.pop(); lengths.pop()
    for i in range(1, len(starts) - 1):
        L = lengths[i]
        if L != F(sigs[i][0] * 4, sigs[i][1]):
            sig = sig_for_length(L, sigs[i][1])
            if sig:
                log(f"bars: bar {i + 1} is {float(L):g} beats -> written {sig[0]}/{sig[1]}")
                sigs[i] = sig
    bars = Bars(starts, sigs, lengths)
    irregular = sum(L != F(n * 4, d) for L, (n, d) in zip(lengths, sigs))
    log(f"bars: retained {bars.n} model bars, {irregular} partial measures (pickup / last bar)")
    return bars


def run(inp, out_dir, title=None, cfg=None):
    """Commit a valid engraving, retrying rejected count changes from fresh inputs."""
    cfg = Config.resolve(cfg)
    original = {k: v.copy() if isinstance(v, np.ndarray) else v for k, v in inp.score.items()}

    def attempt(config):
        fresh = replace(inp, score={k: v.copy() if isinstance(v, np.ndarray) else v
                                    for k, v in original.items()})
        return _run(fresh, out_dir, title, config)

    effective = cfg
    grid_reason = gliss_reason = None
    while True:
        try:
            xml, summary = attempt(effective)
            break
        except BarMappingError as exc:
            if not effective.grid_count_fix and not effective.snap_bar_lines:
                raise
            grid_reason = str(exc)
            effective = replace(effective, grid_count_fix=False, snap_bar_lines=False)
        except gliss.UnsafeGlissError as exc:
            if not effective.auto_gliss:
                raise
            gliss_reason = str(exc)
            effective = replace(effective, auto_gliss=False)
    summary['grid_fallback'] = dict(applied=False)
    summary['gliss_fallback'] = dict(applied=False)
    if grid_reason is not None:
        summary['warnings'].append('WARNING grid: rejected count correction; '
                                   'restarted with model bar boundaries: ' + grid_reason)
        summary['grid_fallback'] = dict(applied=True, reason=grid_reason,
                                       action='restart_with_original_bar_geometry')
    if gliss_reason is not None:
        summary['warnings'].append('WARNING gliss: rejected unsafe endpoint; '
                                   'restarted with all runs written out: ' + gliss_reason)
        summary['gliss_fallback'] = dict(applied=True, reason=gliss_reason,
                                        action='restart_without_gliss_compression', effective_auto_gliss=False)
    return xml, summary


def _run(inp, out_dir, title=None, cfg=None):
    """DuET: inputs come in memory (inputs.Inputs.from_prediction), the log stays in
    memory, and out_dir receives score.musicxml and score.review.json"""
    cfg = Config.resolve(cfg)
    os.makedirs(out_dir, exist_ok=True)
    title = title or 'Piano score'
    stem = 'score'
    logf = io.StringIO()
    log = lambda s: print(s, file=logf)
    ctx = Ctx(cfg=cfg, log=log, title=title)

    z = inp.score
    on = np.array([p[0] for p in inp.perf])
    M, q_model, qd_model, to_old, model_bars = analyse_meter(z, on, log)
    z = dict(z)
    z['notes'] = z['notes'].copy()
    z['notes'][:, 1], z['notes'][:, 2] = q_model, qd_model
    if model_bars is not None and cfg.snap_bar_lines:
        model_bars = snap_model_bars(model_bars, z['notes'][:, 1], log)
    inp.score = z
    ctx.B, ctx.num, ctx.beat_type = M.bar_q, M.num, M.den
    ctx.pulse, ctx.compound = M.pulse_q, M.compound
    B = ctx.B

    if model_bars is None:      # (with meter changes the model's bar list is tied to its own numbering)
        fb = None
        if ctx.pulse == 1:          # frame beats are dotted quarters in compound meters
            from scipy.signal import find_peaks
            fr = inp.frames
            pk, _ = find_peaks(fr.p_any_beat.values, height=cfg.rewind_frame_conf, distance=cfg.beat_peak_distance)
            fb = (fr.performance_time_sec.values[pk], fr.p_downbeat.values[pk] > 0.5)
        z['notes'][:, 1] = fix_rewinds(on, z['notes'][:, 1], float(B), cfg, log, fb)
    # grid: model beat numbering fused with the frame pulse
    grid_bars = None if model_bars is None else (
        np.array([b[0] for b in model_bars]), np.array([b[3] for b in model_bars]))
    G, shift_at = build_grid(inp.frames, on, z['notes'][:, 1], B, cfg, log, pulse=ctx.pulse, bars=grid_bars)
    vote = getattr(shift_at, 'half_vote', None)
    half_shift = 0.0
    if (cfg.half_bar_shift and model_bars is None and vote and vote[0] >= cfg.half_bar_min_downbeats
            and vote[2] >= cfg.half_bar_share and vote[1] <= cfg.half_bar_max_on_bar):
        # the frame head puts the downbeats half a bar from the model's bar lines all through the piece
        half_shift = float(B) / 2
        z['notes'][:, 1] = z['notes'][:, 1] + half_shift
        log(f"grid: bar lines moved half a bar: {vote[0]} confident frame downbeats, {vote[2] * 100:.0f}% half a bar "
            f"from the model's bar lines, {vote[1] * 100:.0f}% on them")
        G, shift_at = build_grid(inp.frames, on, z['notes'][:, 1], B, cfg, lambda s: None, pulse=ctx.pulse, bars=None)
    first_q = min(float(z['notes'][i, 1]) + shift_at(on[i]) for i in range(len(on)))
    lead = F(int(first_q / float(ctx.pulse))) * ctx.pulse           # whole felt beats before the first note
    ctx.pickup = lead if 0 < lead < B else F(0)
    if model_bars is not None:
        # provisional bars (from the model positions) so that quantization's half-bar
        # windows follow the model's bar lines; rebuilt from the final onsets below
        last_q = max(float(z['notes'][i, 1]) + shift_at(on[i]) for i in range(len(on)))
        ctx.bars = map_model_bars(model_bars, z['notes'][:, 1], on, shift_at, F(last_q).limit_denominator(48), ctx, quiet=True)
    notes = quantize(inp, G, shift_at, ctx)
    # onsets and ends on notatable grids before duplicates are judged: snapping may
    # bring two notes of one pitch together
    sanitize(notes, ctx)
    notes = dedupe(notes, ctx)
    runs, scale_runs = [], []
    if cfg.auto_gliss:
        runs, scale_runs = gliss.find(inp.perf, cfg)
        log(f"gliss: detected {len(runs)} glissandi, {len(scale_runs)} fast major-scale runs left written out")
    gliss.apply(notes, runs, ctx, scale_runs)
    last_on = max(n['on'] for n in notes)
    if model_bars is None:
        ctx.nbars = int(last_on // B) + 1
        ctx.bars = Bars.uniform(ctx.nbars, ctx.num, ctx.beat_type)
        last_end = max(n['on'] + n['dur'] for n in notes)
        rest = B - ctx.pickup
        if half_shift and ctx.pickup and last_end <= ctx.bars.start(ctx.nbars - 1) + rest:
            # bar lines moved by half a bar: the last bar completes the pickup
            ctx.bars = Bars(ctx.bars.starts, ctx.bars.sigs, [B] * (ctx.nbars - 1) + [rest])
    else:
        ctx.bars = map_model_bars(model_bars, z['notes'][:, 1], on, shift_at, last_on, ctx)
        ctx.nbars = ctx.bars.n
        # the first bar may start before position 0: the pickup is the empty part of that bar
        first = min(n['on'] for n in notes) - ctx.bars.start(0)
        lead = F(int(first / ctx.pulse)) * ctx.pulse
        ctx.pickup = lead if 0 < lead < ctx.bars.length(0) else F(0)
    keys_model = [int(k) for k in z.get('keys', [0])]
    starts = np.asarray(z.get('bar_starts', np.arange(len(keys_model)) * float(B)), float)
    old_pos = (lambda m: to_old(float(ctx.bars.start(m)) - half_shift + 1e-6)) if model_bars is None else \
        (lambda m: model_bars[min(m, len(model_bars) - 1)][0] + 1e-6)
    ctx.keys = [keys_model[min(max(int(np.searchsorted(starts, old_pos(m), 'right')) - 1, 0), len(keys_model) - 1)]
                for m in range(ctx.nbars)]
    rv = review_mod.Review(ctx)
    gliss.review_items(rv, ctx)
    if cfg.auto_keys:
        review_mod.auto_keys(notes, ctx, rv, log)
    if cfg.auto_runs:
        notes = review_mod.auto_runs(notes, ctx, inp.perf, rv, log)
    if cfg.auto_chords:
        notes = review_mod.auto_chords(notes, ctx, rv, log)
    if cfg.auto_spelling:
        review_mod.auto_spelling(notes, ctx, rv, log)
    set_key(Counter(ctx.keys).most_common(1)[0][0])
    log(f"piece: {ctx.nbars} bars of {ctx.num}/{ctx.beat_type}, pickup {float(ctx.pickup)} beats, "
        f"keys {dict(Counter(ctx.keys))}")

    notes, stats = playability(notes, ctx)
    stats['cross_over'] = cross_over(notes, ctx)
    gliss.finish(notes)
    log(f"playability: {stats}")
    layers = {st: assign(notes, st, ctx) for st in (0, 1)}

    for conflict in getattr(ctx, 'cross_staff_conflicts', []):
        rv.add('cross-staff-conflict', 'medium', rv.bars([ctx.bar_of(conflict['on'])]),
               'The second voice was occupied; keep this LH figure on its original staff?',
               f"pitches {conflict['pitches']}, input IDs {conflict['input_ids']}",
               'kept the figure on its original staff', [dict(label='keep', edit=None)])

    # a very low bass grace before a treble-register LH chord reads badly in any clef
    lh_at = defaultdict(list)
    for n in layers[1]:
        lh_at[n['on']].append(n['pitch'])
    kept = []
    for n in notes:
        ch = lh_at.get(n['on'], [])
        if n['bass_grace'] and n['pitch'] < 50 and ch and min(ch) >= 68 and max(ch) >= 77:
            log(f"dropped low bass grace p{n['pitch']} before high LH chord {sorted(ch)} ({ctx.where(n['on'])})")
            continue
        kept.append(n)
    notes = kept

    plan = Plan()
    plan.notes, plan.layers = notes, layers
    plan.graces = [n for n in notes if n['grace']]
    plan.clefs = {1: lh_clefs(plan, ctx, 1)}
    plan.clef2 = plan.clefs[1]
    kept = []
    for n in notes:
        if n['bass_grace'] and plan.clef2[ctx.bar_of(n['on'])] == 'G' and ledgers(n['pitch'], 'G') > 4:
            log(f"dropped low bass grace p{n['pitch']} in treble-clef bar ({ctx.where(n['on'])})")
            continue
        kept.append(n)
    plan.notes = notes = kept
    plan.graces = [n for n in notes if n['grace']]
    plan.clefs[0] = lh_clefs(plan, ctx, 0)
    plan.local_clefs = {st: local_clefs(plan, ctx, st) for st in (0, 1)}
    plan.clef_tls = {st: clef_timeline(plan, ctx, st) for st in (0, 1)}
    plan.local_clef, plan.clef_tl = plan.local_clefs[1], plan.clef_tls[1]
    nsw = sum(a != b for a, b in zip(plan.clefs[0], plan.clefs[0][1:]))
    if nsw or plan.clefs[0][0] != 'G':
        log(f"RH clef: {nsw} changes, {sum(c == 'F' for c in plan.clefs[0])} bars in bass clef")
    plan.EV = {(st, L): events_for(layers, st, L) for st in (0, 1) for L in ('A', 'B')}
    plan.grace_by = defaultdict(list)
    for g in plan.graces:
        plan.grace_by[(g['staff'], g['on'])].append(g)
    for k in plan.grace_by:
        plan.grace_by[k].sort(key=grace_order)
    plan.ott = {0: ottava_runs(plan, 0, *cfg.ottava_rh, ctx), 1: ottava_runs(plan, 1, *cfg.ottava_lh, ctx)}
    plan.ott_bassa = ottava_bassa_runs(plan, ctx)
    plan.dirs = directions(plan, inp, G, ctx)

    # readability report
    def clef_at(t, st):
        c = plan.clefs[st][0]
        for tt, cc in plan.clef_tls[st]:
            if tt <= t: c = cc
        return c
    worst = []
    for n in notes:
        st = n['staff']
        c = clef_at(n['on'], st)
        p = n['pitch'] - (12 if any(a <= n['on'] < b for a, b in plan.ott[st]) else 0) \
            + (12 if st == 1 and any(a <= n['on'] < b for a, b in plan.ott_bassa) else 0)
        l = ledgers(p, c)
        if l >= cfg.report_ledgers:
            worst.append((n['on'], st + 1, n['pitch'], l, n['grace']))
    for wv in sorted(worst):
        log(f"LEDGER {ctx.where(wv[0])} staff {wv[1]} pitch {wv[2]} ledgers {wv[3]}{' (grace)' if wv[4] else ''}")

    if cfg.write_review:
        review_mod.displaced(notes, ctx, rv)
        review_mod.rhythm_questions(notes, ctx, rv)
        rv.write(os.path.join(out_dir, stem + '.review.json'), ctx.title)
    xml_path = os.path.join(out_dir, stem + '.musicxml')
    write(plan, ctx, xml_path)
    exact = sum(abs(float(n['on']) - n['x']) <= 0.06 for n in notes if not n['grace'])
    sigs = Counter(f"{a}/{b}" for a, b in ctx.bars.sigs)
    summary = dict(title=ctx.title, bars=ctx.nbars, meter=f"{ctx.num}/{ctx.beat_type}", meters=dict(sigs), pickup_beats=float(ctx.pickup), origin_beats=float(ctx.bars.start(0) + ctx.pickup),
                   keys=dict(Counter(ctx.keys)), tempo=plan.base_bpm, input_notes=len(inp.perf), output_notes=len(notes),
                   onsets_within_0_06_beat=f"{exact}/{sum(not n['grace'] for n in notes)}",
                   playability=stats, notes_with_many_ledgers=len(worst),
                   warnings=None)
    origin_q = ctx.bars.start(0) + ctx.pickup
    engraved_bars = []
    for m in range(ctx.nbars):
        sig_m = ctx.bars.sig(m)
        is_pickup = bool(m == 0 and ctx.pickup)
        start_b = float(max(F(0), ctx.bars.start(m) - origin_q))
        len_b = float(ctx.bars.length(m) - (ctx.pickup if is_pickup else F(0)))
        engraved_bars.append(dict(
            index=int(m),
            number=int(m + (0 if ctx.pickup else 1)),
            start_beat=start_b,
            length_beats=max(0.0, len_b),
            numerator=int(sig_m[0]),
            denominator=int(sig_m[1]),
            pickup=is_pickup,
        ))
    engraved_sync = []
    for n in plan.notes:
        t_val = n.get('t')
        if t_val is None:
            continue
        engraved_sync.append([
            int(n.get('i', -1)),
            float(t_val),
            float(max(F(0), n['on'] - origin_q)),
            int(ctx.bar_of(n['on'])),
            int(n['pitch']),
            1 if n.get('grace') else 0,
        ])
    engraved_sync.sort(key=lambda row: (row[1], row[2], row[4]))
    summary['engraved_bars'] = engraved_bars
    summary['engraved_sync'] = engraved_sync
    # Build read-only Beat-Mapped Sheet MIDI payload (Format 1, PPQ=960, staff_0 RH / staff_1 LH)
    # matching author Space's *_score.midi: beat-by-beat tempo map on Track 0, original performance
    # onsets mapped through the exact tempo grid inverse, original velocities, regularized durations.
    try:
        PPQ = 960
        origin_f = float(origin_q)
        g_arr = np.asarray(G, dtype=np.float64)
        g_idx = np.arange(len(g_arr), dtype=np.float64)
        if len(g_arr) >= 2:
            last_step = float(np.median(np.diff(g_arr[-min(8, len(g_arr)):])))
            last_step = max(0.15, min(2.0, last_step))
        else:
            last_step = 60.0 / max(30.0, min(240.0, float(plan.base_bpm or 120.0)))
        first_step = float(np.median(np.diff(g_arr[:min(8, len(g_arr))]))) if len(g_arr) >= 2 else last_step
        first_step = max(0.15, min(2.0, first_step))

        def _grid_time(q_val):
            if len(g_arr) == 0:
                return max(0.0, q_val * last_step)
            if q_val <= g_idx[0]:
                return float(g_arr[0] + (q_val - g_idx[0]) * first_step)
            if q_val >= g_idx[-1]:
                return float(g_arr[-1] + (q_val - g_idx[-1]) * last_step)
            return float(np.interp(q_val, g_idx, g_arr))

        t_origin = max(0.0, _grid_time(origin_f))
        bar0_len = float(ctx.bars.length(0)) if ctx.nbars > 0 else 4.0
        # Insert a clean lead-in bar (or whole beats) so tick 0 always aligns to t=0.0s
        if t_origin > 0.05:
            if 0.15 <= (t_origin / max(1.0, bar0_len)) <= 2.5 and abs(bar0_len - round(bar0_len)) < 1e-6:
                lead_beats = int(round(bar0_len))
            else:
                lead_beats = max(1, int(round(t_origin / first_step)))
        else:
            lead_beats = 0

        max_perf_t = max([float(p[1]) for p in inp.perf] + [float(p[0]) for p in inp.pedal] + [t_origin + 1.0])
        # Compute how many score beats after origin cover the full piece
        score_end_b = float(max(F(0), ctx.bars.start(ctx.nbars - 1) + ctx.bars.length(ctx.nbars - 1) - origin_q)) if ctx.nbars > 0 else 4.0
        if len(g_arr) >= 2:
            perf_end_b = float(np.interp(max_perf_t, g_arr, g_idx)) - origin_f
            if max_perf_t > g_arr[-1]:
                perf_end_b = (len(g_arr) - 1 - origin_f) + (max_perf_t - g_arr[-1]) / last_step
        else:
            perf_end_b = max_perf_t / last_step
        post_beats = max(4, int(np.ceil(max(score_end_b, perf_end_b))) + 2)

        raw_bt = []
        if lead_beats > 0:
            for k in range(lead_beats):
                raw_bt.append(t_origin * (k / lead_beats))
            raw_bt.append(t_origin)
        else:
            raw_bt.append(0.0)
        for k in range(1, post_beats + 1):
            t_k = _grid_time(origin_f + k)
            if t_k < raw_bt[-1] + 0.05:
                t_k = raw_bt[-1] + 0.05
            raw_bt.append(t_k)

        tempo_us = []
        exact_bt = [0.0]
        for k in range(len(raw_bt) - 1):
            us = int(round((raw_bt[k + 1] - raw_bt[k]) * 1_000_000.0))
            us = max(100_000, min(3_000_000, us))
            tempo_us.append(us)
            exact_bt.append(exact_bt[-1] + us / 1_000_000.0)
        exact_bt_arr = np.asarray(exact_bt, dtype=np.float64)

        def _time_to_tick(t_sec):
            t = max(0.0, float(t_sec))
            if t >= exact_bt_arr[-1]:
                extra_beats = (t - exact_bt_arr[-1]) / (tempo_us[-1] / 1_000_000.0)
                return max(0, int(round((len(exact_bt_arr) - 1 + extra_beats) * PPQ)))
            return max(0, int(round(float(np.interp(t, exact_bt_arr, np.arange(len(exact_bt_arr), dtype=np.float64))) * PPQ)))

        time_sigs = []
        prev_sig = None
        for m in range(ctx.nbars):
            sig_m = ctx.bars.sig(m)
            sig_pair = (int(sig_m[0]), int(sig_m[1]))
            if sig_pair != prev_sig:
                bar_tick = 0 if m == 0 else max(0, int(round((lead_beats + float(max(F(0), ctx.bars.start(m) - origin_q))) * PPQ)))
                time_sigs.append([bar_tick, sig_pair[0], sig_pair[1]])
                prev_sig = sig_pair
        if not time_sigs:
            time_sigs.append([0, int(ctx.num), int(ctx.beat_type)])

        key_sigs = []
        prev_key = None
        for m in range(len(ctx.keys)):
            k_val = max(-7, min(7, int(ctx.keys[m])))
            if k_val != prev_key:
                bar_tick = max(0, int(round((lead_beats + float(max(F(0), ctx.bars.start(m) - origin_q))) * PPQ)))
                key_sigs.append([bar_tick, k_val, 0])
                prev_key = k_val

        # Map input notes by original input index so every performance note is preserved
        engraved_by_id = {}
        for n in plan.notes:
            idx_val = n.get('i')
            if idx_val is not None and int(idx_val) >= 0 and int(idx_val) not in engraved_by_id:
                engraved_by_id[int(idx_val)] = n
        raw_score_notes = inp.score.get('notes')
        bm_notes = []
        for idx in range(len(inp.perf)):
            perf_on, perf_off, perf_pitch, perf_vel = inp.perf[idx]
            onset_tick = _time_to_tick(perf_on)
            vel = max(1, min(127, int(round(float(perf_vel)))))
            pitch_i = int(round(float(perf_pitch)))
            en = engraved_by_id.get(idx)
            if en is not None:
                staff_i = 1 if int(en.get('staff', 0)) >= 1 else 0
                dur_f = float(en.get('dur', 0))
                is_grace = bool(en.get('grace')) or dur_f <= 0
            elif raw_score_notes is not None and idx < len(raw_score_notes):
                staff_i = 1 if int(raw_score_notes[idx, 3]) >= 1 else 0
                dur_f = float(raw_score_notes[idx, 2])
                is_grace = dur_f <= 0
            else:
                staff_i = 0 if pitch_i >= 60 else 1
                dur_f = 0.0
                is_grace = True
            if is_grace:
                dur_ticks = max(1, min(240, _time_to_tick(perf_off) - onset_tick))
            else:
                dur_ticks = max(1, int(round(dur_f * PPQ)))
            bm_notes.append([staff_i, pitch_i, vel, onset_tick, dur_ticks, int(idx)])

        bm_pedal = []
        for pt, pv in inp.pedal:
            bm_pedal.append([_time_to_tick(pt), max(0, min(127, int(round(float(pv)))))])

        summary['beat_mapped_midi'] = dict(
            ppq=PPQ,
            lead_beats=lead_beats,
            tempos_us=tempo_us,
            time_signatures=time_sigs,
            key_signatures=key_sigs,
            notes=bm_notes,
            pedal=bm_pedal,
        )
    except Exception as _bm_exc:
        log(f"WARNING beat_mapped_midi: {_bm_exc}")
    summary['half_bar_shift'] = dict(enabled=cfg.half_bar_shift, eligible=model_bars is None, vote=vote, applied=bool(half_shift), offset_beats=half_shift)
    summary['warnings'] = [line.strip() for line in logf.getvalue().splitlines() if line.startswith('WARNING')]
    return xml_path, summary
