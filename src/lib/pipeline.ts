import vocabulary from './duet/vocabulary.json'
import { writeMidi } from './midi'
import { runDuetInference, runEngraving } from './workers'
import type {
  DuetArtifacts, DuetFrame, DuetRecord, EngravingConfig, MidiNoteEvent, ParsedMidi, SyncMap, SyncPoint, TranskunResult,
} from './types'

function sortPerformanceNotes(notes: MidiNoteEvent[]): MidiNoteEvent[] {
  return notes.map((n, i) => ({ ...n, id: `perf-${i}` })).sort((a, b) =>
    a.start - b.start || a.track - b.track || a.channel - b.channel || a.pitch - b.pitch || a.end - b.end,
  )
}

export function performanceFromTranskun(result: TranskunResult, name: string): ParsedMidi {
  const notes = sortPerformanceNotes(result.notes.map((n, index) => ({
    id: `note-${index}`, sourceId: index, track: 0, channel: 0, pitch: n.pitch, velocity: n.velocity,
    start: n.onsetSample / result.sampleRate, end: (n.onsetSample + n.durationSample) / result.sampleRate,
  })))
  const pedal = result.pedal.map((p) => ({ time: p.sample / result.sampleRate, value: p.on ? 127 : 0 })).sort((a, b) => a.time - b.time)
  const duration = Math.max(notes[notes.length - 1]?.end ?? 0, pedal[pedal.length - 1]?.time ?? 0)
  return {
    name, format: 0, ppq: 480,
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

function scorePedalEvents(pedal: ParsedMidi['pedal'], sync: SyncMap, scoreDurationSeconds: number): ParsedMidi['pedal'] {
  if (!pedal.length) return []
  const ordered = pedal
    .map((event, index) => ({ time: Number(event.time), value: Number(event.value), index }))
    .filter((event) => Number.isFinite(event.time) && Number.isFinite(event.value))
    .sort((a, b) => a.time - b.time || a.index - b.index)
  if (!ordered.length) return []
  const limit = Math.max(0, Number.isFinite(scoreDurationSeconds) ? scoreDurationSeconds : 0)
  const mapped: ParsedMidi['pedal'] = []
  for (const event of ordered) {
    const seconds = Math.min(limit, Math.max(0, performanceToScoreBeat(sync, event.time) * 0.5))
    const value = event.value >= 64 ? 127 : 0
    const previous = mapped[mapped.length - 1]
    if (previous && Math.abs(previous.time - seconds) < 1e-6) previous.value = value
    else mapped.push({ time: seconds, value })
  }
  if (mapped.length && mapped[mapped.length - 1].value >= 64) {
    mapped.push({ time: Math.max(limit, mapped[mapped.length - 1].time + 0.01), value: 0 })
  }
  return mapped
}

function buildScoreMidi(scoreNotes: number[][], pedal: ParsedMidi['pedal'] = []): Uint8Array {
  const notes: MidiNoteEvent[] = scoreNotes.filter((row) => row[2] > 0).map((row, index) => ({
    id: `score-${index}`, track: row[3] >= 1 ? 1 : 0,
    // The score MIDI has always been exported on channel 0; performance hand channels must not alter it.
    channel: 0,
    pitch: row[0], velocity: 80, start: row[1] * 0.5, end: (row[1] + row[2]) * 0.5, staff: row[3],
  }))
  return writeMidi(notes, { pedal, ppq: 480, tempoMicroseconds: 500000 })
}

function buildSync(performance: ParsedMidi, records: DuetRecord[], sorted: MidiNoteEvent[], barStarts: number[], barLengths: number[], duration: number): SyncMap {
  const points: SyncPoint[] = []
  for (const record of records) {
    const perf = sorted[record.input_id]
    if (!perf) continue
    const barIndex = Math.max(0, Math.min(barStarts.length - 1, record.bar))
    const fraction = vocabulary.fraction_ticks[record.row[2]] ?? 0
    const beat = (barStarts[barIndex] ?? 0) + record.row[1] + fraction / 480
    points.push({ inputId: record.input_id, scoreBar: record.bar, scoreBeat: beat, performanceTime: perf.start, pitch: record.pitch })
  }
  points.sort((a, b) => a.performanceTime - b.performanceTime || a.scoreBeat - b.scoreBeat)
  const lastBar = barStarts.length ? (barStarts[barStarts.length - 1] + (barLengths[barLengths.length - 1] ?? 0)) : 0
  void performance
  return { duration, scoreDurationQuarters: lastBar, bpm: 120, points }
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
  const sync = buildSync(normalized, records, sorted, engraving.bar_starts, engraving.bar_lengths, duration)
  let scoreEndBeat = Number.isFinite(sync.scoreDurationQuarters) ? Math.max(0, sync.scoreDurationQuarters) : 0
  for (const row of engraving.score_notes) {
    const endBeat = Number(row[1]) + Number(row[2])
    if (Number.isFinite(endBeat)) scoreEndBeat = Math.max(scoreEndBeat, endBeat)
  }
  const scoreMidi = buildScoreMidi(engraving.score_notes, scorePedalEvents(normalized.pedal, sync, scoreEndBeat * 0.5))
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
      model: 'Wayne42/DuET epoch83 · ONNX FP32 · WebGPU',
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
  onProgress({ stage: 'duet', progress: 0.02, message: '启动 DuET FP32 / WebGPU', step: 'duet-model' })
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
