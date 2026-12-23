import vocabulary from './duet/vocabulary.json'
import { writeBeatMappedScoreMidi, writeMidi } from './midi'
import { enforceMonotonicSyncPoints, parseMusicXmlBars } from './scoreSync'
import { preloadEngraving, runDuetInference, runEngraving } from './workers'
import type {
  DuetArtifacts, DuetFrame, DuetRecord, EngravedBar, EngravingConfig, MidiNoteEvent, ParsedMidi, SyncMap, SyncPoint, TranskunResult,
} from './types'

function sortPerformanceNotes(notes: MidiNoteEvent[]): MidiNoteEvent[] {
  return notes.map((n, i) => ({ ...n, id: `perf-${i}` })).sort((a, b) =>
    a.start - b.start || a.track - b.track || a.channel - b.channel || a.pitch - b.pitch || a.end - b.end,
  )
}

export function performanceFromTranskun(result: TranskunResult, name: string): ParsedMidi {
  const PERF_PPQ = 960
  const TICKS_PER_SEC = PERF_PPQ * 2 // 1920 ticks/sec at 120 BPM, matching transkun.Data.writeMidi(resolution=960)
  const notes = sortPerformanceNotes(result.notes.map((n, index) => {
    const startSec = Number.isFinite(n.startSeconds) ? n.startSeconds! : n.onsetSample / result.sampleRate
    const endSec = Number.isFinite(n.endSeconds) ? n.endSeconds! : (n.onsetSample + n.durationSample) / result.sampleRate
    const startTick = Math.max(0, Math.round(startSec * TICKS_PER_SEC))
    const endTick = Math.max(startTick + 1, Math.round(endSec * TICKS_PER_SEC))
    return {
      id: `note-${index}`, sourceId: index, track: 0, channel: 0, pitch: n.pitch, velocity: n.velocity,
      start: startTick / TICKS_PER_SEC, end: endTick / TICKS_PER_SEC,
    }
  }))
  const pedal = result.pedal.map((p) => {
    const timeSec = Number.isFinite(p.timeSeconds) ? p.timeSeconds! : p.sample / result.sampleRate
    const tick = Math.max(0, Math.round(timeSec * TICKS_PER_SEC))
    return { time: tick / TICKS_PER_SEC, value: p.on ? 127 : 0 }
  }).sort((a, b) => a.time - b.time)
  let duration = 0
  for (const note of notes) if (Number.isFinite(note.end) && note.end > duration) duration = note.end
  for (const ev of pedal) if (Number.isFinite(ev.time) && ev.time > duration) duration = ev.time
  return {
    name, format: 0, ppq: PERF_PPQ,
    tracks: [{ index: 0, name: 'Transkun performance', noteCount: notes.length, channels: [0] }],
    notes, pedal,
    tempos: [{ time: 0, microsecondsPerBeat: 500000, bpm: 120 }],
    timeSignatures: [{ tick: 0, time: 0, numerator: 4, denominator: 4 }],
    keySignatures: [], channelEvents: [], duration, endTime: duration,
    cleanup: { inputNoteOnEvents: result.notes.length, retainedNotes: notes.length, unmatchedNoteOffEvents: 0, nonpositiveDurationNotes: 0, unclosedNoteOnEvents: 0 },
  }
}

export function normalizedPerformance(parsed: ParsedMidi): ParsedMidi {
  return { ...parsed, notes: sortPerformanceNotes(parsed.notes) }
}

function reviewList(review: unknown): unknown[] {
  if (Array.isArray(review)) return review
  if (review && typeof review === 'object') {
    const obj = review as Record<string, any>
    if (Array.isArray(obj.items)) return obj.items
    if (Array.isArray(obj.reviews)) return obj.reviews
    const values = Object.values(obj).filter((v) => Array.isArray(v))
    if (values.length) return values.flat()
    return Object.keys(obj).length ? [obj] : []
  }
  return []
}

function performanceToScoreBeat(sync: SyncMap, seconds: number): number {
  const points = sync.points
  if (!points.length) return 0
  if (seconds <= points[0].performanceTime) return 0
  const last = points[points.length - 1]
  if (seconds >= last.performanceTime) return sync.scoreDurationQuarters
  let low = 0
  let high = points.length - 1
  while (low + 1 < high) {
    const middle = (low + high) >>> 1
    if (points[middle].performanceTime <= seconds) low = middle
    else high = middle
  }
  const a = points[low]
  const b = points[high]
  const span = Math.max(1e-6, b.performanceTime - a.performanceTime)
  const u = Math.max(0, Math.min(1, (seconds - a.performanceTime) / span))
  return a.scoreBeat + (b.scoreBeat - a.scoreBeat) * u
}

function scorePedalEvents(pedal: ParsedMidi['pedal'], sync: SyncMap, scoreDurationSeconds: number, secondsPerBeat = 0.5): ParsedMidi['pedal'] {
  if (!pedal.length) return []
  const ordered = pedal
    .map((event, index) => ({ time: Number(event.time), value: Number(event.value), index }))
    .filter((event) => Number.isFinite(event.time) && Number.isFinite(event.value))
    .sort((a, b) => a.time - b.time || a.index - b.index)
  if (!ordered.length) return []
  const limit = Math.max(0, Number.isFinite(scoreDurationSeconds) ? scoreDurationSeconds : 0)
  const mapped: ParsedMidi['pedal'] = []
  for (const event of ordered) {
    const seconds = Math.min(limit, Math.max(0, performanceToScoreBeat(sync, event.time) * secondsPerBeat))
    const value = Math.max(0, Math.min(127, Math.round(event.value)))
    const previous = mapped[mapped.length - 1]
    if (previous && Math.abs(previous.time - seconds) < 1e-6) previous.value = value
    else mapped.push({ time: seconds, value })
  }
  if (mapped.length && mapped[mapped.length - 1].value >= 64) {
    mapped.push({ time: Math.max(limit, mapped[mapped.length - 1].time + 0.01), value: 0 })
  }
  return mapped
}

function buildScoreMidi(
  scoreNotes: number[][],
  pedal: ParsedMidi['pedal'] = [],
  bpm = 120,
  originBeats = 0,
  bars?: EngravedBar[],
): Uint8Array {
  const safeBpm = Number.isFinite(bpm) && bpm >= 20 && bpm <= 300 ? bpm : 120
  const secondsPerBeat = 60 / safeBpm
  const tempoMicroseconds = Math.round(1_000_000 * secondsPerBeat)
  const notes: MidiNoteEvent[] = scoreNotes.filter((row) => row[2] > 0).map((row, index) => {
    const startBeat = Math.max(0, row[1] - originBeats)
    return {
      id: `score-${index}`, track: row[3] >= 1 ? 1 : 0,
      channel: 0,
      pitch: row[0], velocity: 80, start: startBeat * secondsPerBeat, end: (startBeat + row[2]) * secondsPerBeat, staff: row[3],
    }
  })
  const firstBar = bars?.[0]
  const timeSignatures = firstBar ? [{ tick: 0, time: 0, numerator: firstBar.numerator, denominator: firstBar.denominator }] : undefined
  return writeMidi(notes, { pedal, ppq: 480, tempoMicroseconds, timeSignatures, pedalChannels: [0] })
}

function buildSync(
  performance: ParsedMidi,
  records: DuetRecord[],
  sorted: MidiNoteEvent[],
  barStarts: number[],
  barLengths: number[],
  duration: number,
  engraving: {
    musicxml: string
    summary?: Record<string, unknown>
    engraved_bars?: Array<{ index: number; number: number; start_beat: number; length_beats: number; numerator: number; denominator: number; pickup?: boolean }>
    engraved_sync?: Array<[number, number, number, number, number, number?]>
  },
): SyncMap {
  void performance
  const rawBars: EngravedBar[] = engraving.engraved_bars?.length
    ? engraving.engraved_bars.map((b) => ({
        index: b.index, number: b.number, startBeat: b.start_beat, lengthBeats: b.length_beats,
        numerator: b.numerator, denominator: b.denominator, pickup: Boolean(b.pickup),
      }))
    : parseMusicXmlBars(engraving.musicxml)

  const summaryOrigin = Number(engraving.summary?.origin_beats ?? 0)
  const originBeats = Number.isFinite(summaryOrigin) ? summaryOrigin : 0
  const rawTempo = Number(engraving.summary?.tempo ?? 120)
  const bpm = Number.isFinite(rawTempo) && rawTempo >= 20 && rawTempo <= 300 ? rawTempo : 120
  const barTotal = rawBars.length
    ? rawBars[rawBars.length - 1].startBeat + rawBars[rawBars.length - 1].lengthBeats
    : (barStarts.length ? (barStarts[barStarts.length - 1] + (barLengths[barLengths.length - 1] ?? 0)) : 0)

  if (engraving.engraved_sync && engraving.engraved_sync.length > 0) {
    const engravedPoints: SyncPoint[] = []
    for (const row of engraving.engraved_sync) {
      if (row[5]) continue
      const [inputId, perfTime, scoreBeat, scoreBar, pitch] = row
      if (!Number.isFinite(perfTime) || !Number.isFinite(scoreBeat)) continue
      engravedPoints.push({ inputId, scoreBar, scoreBeat: Math.max(0, scoreBeat), performanceTime: Math.max(0, perfTime), pitch })
    }
    if (!engravedPoints.length) {
      for (const row of engraving.engraved_sync) {
        const [inputId, perfTime, scoreBeat, scoreBar, pitch] = row
        if (!Number.isFinite(perfTime) || !Number.isFinite(scoreBeat)) continue
        engravedPoints.push({ inputId, scoreBar, scoreBeat: Math.max(0, scoreBeat), performanceTime: Math.max(0, perfTime), pitch })
      }
    }
    const points = enforceMonotonicSyncPoints(engravedPoints)
    return {
      duration, scoreDurationQuarters: Math.max(barTotal, points[points.length - 1]?.scoreBeat ?? 0),
      bpm, points, bars: rawBars.length ? rawBars : undefined, originBeats, engraved: true,
    }
  }

  const points: SyncPoint[] = []
  for (const record of records) {
    const perf = sorted[record.input_id]
    if (!perf) continue
    const barIndex = Math.max(0, Math.min(barStarts.length - 1, record.bar))
    const fraction = vocabulary.fraction_ticks[record.row[2]] ?? 0
    const beat = Math.max(0, (barStarts[barIndex] ?? 0) + record.row[1] + fraction / 480 - originBeats)
    points.push({ inputId: record.input_id, scoreBar: record.bar, scoreBeat: beat, performanceTime: perf.start, pitch: record.pitch })
  }
  const monotonic = enforceMonotonicSyncPoints(points)
  return {
    duration, scoreDurationQuarters: Math.max(barTotal, monotonic[monotonic.length - 1]?.scoreBeat ?? 0),
    bpm, points: monotonic, bars: rawBars.length ? rawBars : undefined, originBeats, engraved: false,
  }
}

async function engraveFromRecords(
  performance: ParsedMidi, records: DuetRecord[], frames: DuetFrame[], title: string,
  engravingConfig: EngravingConfig, progressStart: number, progressSpan: number,
  onProgress: (progress: Record<string, unknown>) => void,
): Promise<DuetArtifacts> {
  const normalized = normalizedPerformance(performance)
  const sorted = normalized.notes
  const duration = Math.max(normalized.duration, ...sorted.map((n) => n.end))
  const frameRows = frames.map((f) => [
    f.time, f.p_background, f.p_ordinary_beat, f.p_downbeat, f.p_any_beat,
    f.phase_cos_raw, f.phase_sin_raw, f.bar_phase_0_1,
  ])
  onProgress({ stage: 'engrave', progress: progressStart, message: '可读化排版 · 加载 DuET 原版 Python 模块', step: 'pyodide' })
  const engraving = await runEngraving({
    performance: {
      notes: sorted.map((n) => ({ pitch: n.pitch, onset: n.start, offset: n.end, vel: n.velocity })),
      pedal_time: normalized.pedal.map((p) => p.time),
      pedal_value: normalized.pedal.map((p) => p.value),
      duration_sec: duration,
    },
    records, frames: frameRows, title,
    config: engravingConfig as unknown as Record<string, unknown>,
    engraving_version: '1.3.2',
  }, (p) => {
    const stage = String(p.stage ?? 'engrave')
    onProgress({
      ...p,
      progress: progressStart + Number(p.progress ?? 0) * progressSpan,
      step: stage === 'pyodide' ? 'pyodide' : 'engrave',
    })
  })
  const sync = buildSync(normalized, records, sorted, engraving.bar_starts, engraving.bar_lengths, duration, engraving)
  const originBeats = sync.originBeats ?? 0
  const secondsPerBeat = 60 / (sync.bpm || 120)
  let scoreEndBeat = Number.isFinite(sync.scoreDurationQuarters) ? Math.max(0, sync.scoreDurationQuarters) : 0
  for (const row of engraving.score_notes) {
    const endBeat = Math.max(0, Number(row[1]) - originBeats) + Number(row[2])
    if (Number.isFinite(endBeat)) scoreEndBeat = Math.max(scoreEndBeat, endBeat)
  }
  const scoreMidi = engraving.beat_mapped_midi && engraving.beat_mapped_midi.notes?.length
    ? writeBeatMappedScoreMidi(engraving.beat_mapped_midi)
    : buildScoreMidi(
      engraving.score_notes,
      scorePedalEvents(normalized.pedal, sync, scoreEndBeat * secondsPerBeat, secondsPerBeat),
      sync.bpm,
      originBeats,
      sync.bars,
    )
  onProgress({ stage: 'done', progress: 1, message: 'DuET 完成', step: 'complete' })
  return {
    musicxml: engraving.musicxml,
    review: reviewList(engraving.review),
    scoreMidi, records, frames,
    report: {
      ...engraving.report,
      summary: engraving.summary,
      input_notes: sorted.length,
      windows: Math.ceil((Math.max(...sorted.map((n) => n.start)) + 32) / 32),
      model: 'Wayne42/DuET epoch83 · ONNX FP32 · WASM SIMD',
      cleanup_policy: 'DuET input is always the raw Transkun/imported performance MIDI; optional cleanup only affects playback/export.',
    },
    sync, engravingConfig,
  }
}

export async function runDuetPipeline(
  performance: ParsedMidi, title: string, engravingConfig: EngravingConfig,
  onProgress: (progress: Record<string, unknown>) => void,
): Promise<DuetArtifacts> {
  const normalized = normalizedPerformance(performance)
  const notes = normalized.notes
  if (!notes.length) throw new Error('没有可用于 DuET 的有效音符。')
  const duration = Math.max(normalized.duration, ...notes.map((n) => n.end))
  preloadEngraving()
  onProgress({ stage: 'duet', progress: 0.02, message: '启动 DuET FP32 / WASM SIMD', step: 'duet-model' })
  const duet = await runDuetInference(notes, normalized.pedal, duration, (p) => {
    const raw = Number(p.progress ?? 0)
    const stage = String(p.stage ?? 'duet')
    onProgress({
      ...p,
      progress: 0.02 + raw * 0.48,
      step: stage === 'decode' || stage === 'done' ? 'duet-decode' : 'duet-model',
    })
  })
  return engraveFromRecords(normalized, duet.records, duet.frames, title, engravingConfig, 0.52, 0.46, onProgress)
}

export async function reengraveWithConfig(
  performance: ParsedMidi, records: DuetRecord[], frames: DuetFrame[], title: string,
  engravingConfig: EngravingConfig, onProgress: (progress: Record<string, unknown>) => void,
): Promise<DuetArtifacts> {
  return engraveFromRecords(normalizedPerformance(performance), records, frames, title, engravingConfig, 0.04, 0.92, onProgress)
}

export function framesToCsv(frames: DuetFrame[]): string {
  const head = 'performance_time_sec,p_background,p_ordinary_beat,p_downbeat,p_any_beat,phase_cos_raw,phase_sin_raw,bar_phase_0_1'
  return head + '\n' + frames.map((f) => [
    f.time, f.p_background, f.p_ordinary_beat, f.p_downbeat, f.p_any_beat, f.phase_cos_raw, f.phase_sin_raw, f.bar_phase_0_1,
  ].join(',')).join('\n')
}
