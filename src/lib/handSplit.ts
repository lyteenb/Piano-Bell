import { DEFAULT_HAND_SPLIT_OPTIONS, normalizeHandSplitOptions } from './types.ts'
import type { HandCount, HandName, HandSplitOptions, HandSplitStats, MidiNoteEvent, ParsedMidi, TempoEvent } from './types.ts'

/**
 * Full 2/3/4-hand piano split ported 1:1 from hibikiwtnb/piano-midi-cleanup
 * `src/hand_split_channels.py` (AGPL-3.0-only).
 *
 * Channels (0-indexed MIDI):
 * - right: 0 (DAW ch 1)
 * - second_right: 1 (DAW ch 2)
 * - left: 2 (DAW ch 3)
 * - second_left: 3 (DAW ch 4)
 */

export const GROUP_START_WINDOW_SECONDS = DEFAULT_HAND_SPLIT_OPTIONS.groupStartWindowSeconds
export const BEAM_WIDTH = DEFAULT_HAND_SPLIT_OPTIONS.beamWidth
export const COMFORT_SPAN = DEFAULT_HAND_SPLIT_OPTIONS.comfortSpan
export const HARD_SPAN = DEFAULT_HAND_SPLIT_OPTIONS.hardSpan
export const SPAN_COST_PER_SEMITONE = DEFAULT_HAND_SPLIT_OPTIONS.spanCostPerSemitone
export const HARD_SPAN_COST_PER_SEMITONE = DEFAULT_HAND_SPLIT_OPTIONS.hardSpanCostPerSemitone
export const LEFT_COMFORT_MAX = DEFAULT_HAND_SPLIT_OPTIONS.leftComfortMax
export const RIGHT_COMFORT_MIN = DEFAULT_HAND_SPLIT_OPTIONS.rightComfortMin
export const REGISTER_COST_PER_SEMITONE = DEFAULT_HAND_SPLIT_OPTIONS.registerCostPerSemitone
export const MOVE_COST_WEIGHT = DEFAULT_HAND_SPLIT_OPTIONS.moveCostWeight
export const MIN_MOVE_SECONDS = DEFAULT_HAND_SPLIT_OPTIONS.minMoveSeconds
export const FAST_RUN_SECONDS = DEFAULT_HAND_SPLIT_OPTIONS.fastRunSeconds
export const FAST_RUN_MIN_NOTES = DEFAULT_HAND_SPLIT_OPTIONS.fastRunMinNotes
export const FAST_RUN_EXTRA_NOTE_COST = DEFAULT_HAND_SPLIT_OPTIONS.fastRunExtraNoteCost
export const MAX_FINGERS = DEFAULT_HAND_SPLIT_OPTIONS.maxFingers
export const EXTRA_FINGER_COST = DEFAULT_HAND_SPLIT_OPTIONS.extraFingerCost
export const BLOB_LOWEST_LINE = DEFAULT_HAND_SPLIT_OPTIONS.blobLowestLine
export const BLOB_HIGHEST_LINE = DEFAULT_HAND_SPLIT_OPTIONS.blobHighestLine
export const BLOB_CONTEXT_BEATS = DEFAULT_HAND_SPLIT_OPTIONS.blobContextBeats
export const BLOB_MAX_GAP = DEFAULT_HAND_SPLIT_OPTIONS.blobMaxGap
export const BLOB_LINE_MOVE_COST = DEFAULT_HAND_SPLIT_OPTIONS.blobLineMoveCost
export const BLOB_SIDE_COST = DEFAULT_HAND_SPLIT_OPTIONS.blobSideCost
export const BLOB_CLEAR_GAP = DEFAULT_HAND_SPLIT_OPTIONS.blobClearGap

export const FOUR_HAND_REACH_COST = 1.0
export const SECOND_HAND_NOTE_COST = 1.0
export const REPEAT_CONTEXT_BEATS = 2.0
export const MELODIC_MAX_STEP = 5
export const MATERIAL_REST_BEATS = 2
export const MATERIAL_MELODY_MIN_ONSETS = 3
export const MATERIAL_MELODY_OVERLAP = 0.5
export const MATERIAL_HANDOFF_COST = 4.0
export const SECOND_PLAYER_ACTIVATION_COST = 8.0
export const SECOND_PLAYER_BAR_COST = 1.0
export const SECOND_RIGHT_REGISTER_COST = 10.0
export const SECOND_PLAYER_SPARSE_NOTES = 2
export const FIRST_PLAYER_MAX_NOTES = 4
export const FIRST_PLAYER_MAX_SPAN = 12

export const RIGHT_HAND_CHANNEL = 0
export const SECOND_RIGHT_HAND_CHANNEL = 1
export const LEFT_HAND_CHANNEL = 2
export const SECOND_LEFT_HAND_CHANNEL = 3

export const HAND_CHANNELS: Record<HandName, number> = {
  left: LEFT_HAND_CHANNEL,
  second_left: SECOND_LEFT_HAND_CHANNEL,
  second_right: SECOND_RIGHT_HAND_CHANNEL,
  right: RIGHT_HAND_CHANNEL,
}

export const HANDS_BY_COUNT: Record<HandCount, readonly HandName[]> = {
  2: ['left', 'right'],
  3: ['left', 'right', 'second_right'],
  4: ['left', 'right', 'second_left', 'second_right'],
}

export type Hand = HandName

export interface MidiTempoSegment {
  startTime: number
  startTick: number
  tempo: number
}

export interface MidiMeterSegment {
  tick: number
  time: number
  numerator: number
  denominator: number
  barBeats: number
}

export interface MidiTimeline {
  ppq: number
  tempoSegments: MidiTempoSegment[]
  meterSegments: MidiMeterSegment[]
}

export interface SplitNote {
  source: MidiNoteEvent
  pitch: number
  startTicks: number
  startSeconds: number
  hand: HandName | null
}

export interface BlobLine {
  line: number
  clarity: number
}

export interface SplitState {
  pitch: Array<number | null>
  onset: Array<number | null>
  run: number[]
  cost: number
  cuts: number[] | null
  parent: SplitState | null
  recent?: Map<number, [number, number]>
  voiceRecent?: Map<string, [number, number]>
  secondPlayerActive?: boolean
  secondPlayerStartBar?: number | null
  secondPlayerLastBar?: number | null
}

export interface SplitOption {
  cuts: number[]
  slices: number[][]
}

export interface GlissSpan {
  startTick: number
  endTick: number
  hand: 'left' | 'right'
}

export interface HandSplitResult {
  notes: MidiNoteEvent[]
  stats: HandSplitStats
}

function positiveTempo(event: TempoEvent): number {
  const microseconds = Number(event.microsecondsPerBeat)
  if (Number.isFinite(microseconds) && microseconds > 0) return microseconds
  const bpm = Number(event.bpm)
  if (Number.isFinite(bpm) && bpm > 0) return 60_000_000 / bpm
  return 500_000
}

export function buildMidiTimeline(parsed: Pick<ParsedMidi, 'tempos' | 'timeSignatures' | 'ppq'>): MidiTimeline {
  const ppq = Math.max(1, Math.round(Number(parsed.ppq) || 480))
  const sortedTempos = [...(parsed.tempos ?? [])]
    .filter((t) => Number.isFinite(t.time) && t.time >= 0)
    .sort((a, b) => a.time - b.time)
  const tempoSegments: MidiTempoSegment[] = []
  if (!sortedTempos.length || sortedTempos[0].time > 1e-9) {
    tempoSegments.push({ startTime: 0, startTick: 0, tempo: 500_000 })
  }
  for (const event of sortedTempos) {
    const tempo = positiveTempo(event)
    const prev = tempoSegments[tempoSegments.length - 1]
    if (!prev) {
      tempoSegments.push({ startTime: 0, startTick: 0, tempo })
      continue
    }
    if (Math.abs(event.time - prev.startTime) <= 1e-9) {
      prev.tempo = tempo
      continue
    }
    const deltaTicks = ((event.time - prev.startTime) * 1_000_000 * ppq) / prev.tempo
    tempoSegments.push({ startTime: event.time, startTick: prev.startTick + deltaTicks, tempo })
  }

  const sortedMeters = [...(parsed.timeSignatures ?? [])]
    .filter((m) => Number.isFinite(m.tick) && m.tick >= 0)
    .sort((a, b) => a.tick - b.tick)
  const meterSegments: MidiMeterSegment[] = []
  for (const m of sortedMeters) {
    const num = Math.max(1, Math.round(m.numerator || 4))
    const den = Math.max(1, Math.round(m.denominator || 4))
    const barBeats = (num * 4) / den
    meterSegments.push({ tick: Math.round(m.tick), time: m.time || 0, numerator: num, denominator: den, barBeats })
  }
  if (!meterSegments.length) {
    meterSegments.push({ tick: 0, time: 0, numerator: 4, denominator: 4, barBeats: 4 })
  }
  return { ppq, tempoSegments, meterSegments }
}

export function tickToSeconds(tick: number, timeline: MidiTimeline): number {
  const segs = timeline.tempoSegments
  let lo = 0
  let hi = segs.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (segs[mid].startTick <= tick) lo = mid
    else hi = mid - 1
  }
  const seg = segs[lo]
  return seg.startTime + ((tick - seg.startTick) * seg.tempo) / 1_000_000 / timeline.ppq
}

export function secondsToTick(seconds: number, timeline: MidiTimeline): number {
  const clamped = Math.max(0, seconds)
  const segs = timeline.tempoSegments
  let lo = 0
  let hi = segs.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (segs[mid].startTime <= clamped) lo = mid
    else hi = mid - 1
  }
  const seg = segs[lo]
  return Math.max(0, Math.round(seg.startTick + ((clamped - seg.startTime) * 1_000_000 * timeline.ppq) / seg.tempo))
}

export function meterBarBeatsAtTick(tick: number, timeline: MidiTimeline): number {
  const segs = timeline.meterSegments
  let lo = 0
  let hi = segs.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (segs[mid].tick <= tick) lo = mid
    else hi = mid - 1
  }
  return segs[lo]?.barBeats ?? 4
}

export function collectSplitNotes(inputNotes: MidiNoteEvent[], timeline: MidiTimeline): SplitNote[] {
  const collected = inputNotes.map((source) => {
    const startTicks = secondsToTick(source.start, timeline)
    return {
      source,
      pitch: source.pitch,
      startTicks,
      startSeconds: tickToSeconds(startTicks, timeline),
      hand: null as HandName | null,
    }
  })
  collected.sort((a, b) => a.startTicks - b.startTicks || a.pitch - b.pitch)
  return collected
}

export function groupNotes(notes: SplitNote[], config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS): SplitNote[][] {
  if (!notes.length) return []
  const groups: SplitNote[][] = [[notes[0]]]
  for (let i = 1; i < notes.length; i += 1) {
    const note = notes[i]
    const current = groups[groups.length - 1]
    if (note.startSeconds - current[0].startSeconds <= config.groupStartWindowSeconds) {
      current.push(note)
    } else {
      groups.push([note])
    }
  }
  return groups
}

export function handFits(pitches: number[], maxNotes: number, maxSpan: number): boolean {
  if (pitches.length > maxNotes) return false
  if (!pitches.length) return true
  let lo = pitches[0]
  let hi = pitches[0]
  for (let i = 1; i < pitches.length; i++) {
    if (pitches[i] < lo) lo = pitches[i]
    if (pitches[i] > hi) hi = pitches[i]
  }
  return hi - lo <= maxSpan
}

export function spanCost(pitches: number[], config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS): number {
  if (pitches.length < 2) return 0
  const span = pitches[pitches.length - 1] - pitches[0]
  const soft = Math.max(0, Math.min(span, config.hardSpan) - config.comfortSpan)
  const hard = Math.max(0, span - config.hardSpan)
  return soft * config.spanCostPerSemitone + hard * config.hardSpanCostPerSemitone
}

export function registerCost(
  leftPitches: number[],
  rightPitches: number[],
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): number {
  let cost = 0
  for (const p of leftPitches) if (p > config.leftComfortMax) cost += p - config.leftComfortMax
  for (const p of rightPitches) if (p < config.rightComfortMin) cost += config.rightComfortMin - p
  return cost * config.registerCostPerSemitone
}

export function nextRunLength(
  pitches: number[],
  onset: number,
  lastOnset: number | null,
  runLength: number,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): number {
  if (pitches.length !== 1) return 0
  if (lastOnset === null || onset - lastOnset > config.fastRunSeconds) return 1
  return runLength + 1
}

export function inFastRun(
  onset: number,
  lastOnset: number | null,
  runLength: number,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): boolean {
  return runLength >= config.fastRunMinNotes && lastOnset !== null && onset - lastOnset <= config.fastRunSeconds
}

function sumPitches(pitches: number[]): number {
  let total = 0
  for (const p of pitches) total += p
  return total
}

export function handCost(
  pitches: number[],
  onset: number,
  lastPitch: number | null,
  lastOnset: number | null,
  runLength: number,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): number {
  if (!pitches.length) return 0.0
  let cost = spanCost(pitches, config)
  cost += Math.max(0, pitches.length - config.maxFingers) * config.extraFingerCost
  if (lastOnset !== null) {
    const elapsed = Math.max(onset - lastOnset, config.minMoveSeconds, 1e-9)
    const center = sumPitches(pitches) / pitches.length
    cost += (config.moveCostWeight * Math.abs(center - (lastPitch ?? 0))) / elapsed
    if (inFastRun(onset, lastOnset, runLength, config)) {
      cost += (pitches.length - 1) * config.fastRunExtraNoteCost * (1 - elapsed / config.fastRunSeconds)
    }
  }
  return cost
}

function lowerBound(sorted: number[], value: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sorted[mid] < value) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function lineScores(pitches: number[], config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS): number[] {
  const scores: number[] = []
  for (let line = config.blobLowestLine; line <= config.blobHighestLine; line += 1) {
    const index = lowerBound(pitches, line)
    if (index === 0 || index === pitches.length) {
      scores.push(0)
      continue
    }
    scores.push(Math.min(line - 0.5 - pitches[index - 1], pitches[index] - line + 0.5, config.blobMaxGap))
  }
  return scores
}

export function bestPreviousLines(totals: number[], config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS): number[] {
  const count = totals.length
  const best = new Array<number>(count)
  const val = (prev: number, cur: number) => totals[prev] - Math.abs(cur - prev) * config.blobLineMoveCost
  best[0] = 0
  for (let line = 1; line < count; line += 1) {
    best[line] = val(best[line - 1], line) > val(line, line) ? best[line - 1] : line
  }
  for (let line = count - 2; line >= 0; line -= 1) {
    if (val(best[line + 1], line) > val(best[line], line)) best[line] = best[line + 1]
  }
  return best
}

function twoHandOverflow(pitches: number[], config: HandSplitOptions): number {
  if (pitches.length < 2) return 0
  let best = Infinity
  for (let cut = 0; cut <= pitches.length; cut++) {
    const lSpan = cut > 0 ? pitches[cut - 1] - pitches[0] : 0
    const rSpan = cut < pitches.length ? pitches[pitches.length - 1] - pitches[cut] : 0
    const m = Math.max(lSpan, rSpan)
    if (m < best) best = m
  }
  return Math.max(0, best - config.comfortSpan)
}

function twoPlayerReachCost(pitches: number[], line: number, config: HandSplitOptions): number {
  const index = lowerBound(pitches, line)
  return (twoHandOverflow(pitches.slice(0, index), config) + twoHandOverflow(pitches.slice(index), config)) * FOUR_HAND_REACH_COST
}

export function blobLines(
  notes: SplitNote[],
  ticksPerBeat: number,
  hands: number = 2,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): BlobLine[] {
  if (!notes.length) return []
  const byBeat = new Map<number, number[]>()
  let lastBeat = 0
  for (const note of notes) {
    const beat = Math.floor(note.startTicks / ticksPerBeat)
    if (beat > lastBeat) lastBeat = beat
    const list = byBeat.get(beat) ?? []
    list.push(note.pitch)
    byBeat.set(beat, list)
  }
  const lineCount = config.blobHighestLine - config.blobLowestLine + 1
  const scoresPerBeat: number[][] = []
  const gapsPerBeat: number[][] = []
  for (let beat = 0; beat <= lastBeat; beat += 1) {
    const pitches: number[] = []
    for (let b = beat - config.blobContextBeats; b <= beat + config.blobContextBeats; b += 1) {
      const list = byBeat.get(b)
      if (list) for (const p of list) pitches.push(p)
    }
    pitches.sort((a, b) => a - b)
    const gaps = lineScores(pitches, config)
    gapsPerBeat.push(gaps)
    const scores = hands === 4 && pitches.length
      ? gaps.map((g, idx) => g - twoPlayerReachCost(pitches, config.blobLowestLine + idx, config))
      : gaps
    scoresPerBeat.push(scores)
  }

  let totals = [...scoresPerBeat[0]]
  const back: number[][] = []
  for (let beat = 1; beat < scoresPerBeat.length; beat += 1) {
    const prevBest = bestPreviousLines(totals, config)
    back.push(prevBest)
    const nextTotals = new Array<number>(lineCount)
    for (let idx = 0; idx < lineCount; idx += 1) {
      const prev = prevBest[idx]
      nextTotals[idx] = totals[prev] - Math.abs(idx - prev) * config.blobLineMoveCost + scoresPerBeat[beat][idx]
    }
    totals = nextTotals
  }
  let bestEnd = 0
  for (let idx = 1; idx < lineCount; idx += 1) {
    if (totals[idx] > totals[bestEnd]) bestEnd = idx
  }
  const path = new Array<number>(scoresPerBeat.length)
  path[path.length - 1] = bestEnd
  for (let beat = scoresPerBeat.length - 2; beat >= 0; beat -= 1) {
    path[beat] = back[beat][path[beat + 1]]
  }

  const clearDenom = Math.max(1e-9, config.blobClearGap)
  const blobs: BlobLine[] = path.map((idx, beat) => ({
    line: config.blobLowestLine + idx,
    clarity: Math.min(1, Math.max(0, gapsPerBeat[beat][idx]) / clearDenom),
  }))

  if (hands === 4) {
    let i = 0
    while (i < blobs.length) {
      if (blobs[i].clarity > 0) {
        i += 1
        continue
      }
      const start = i
      const line = blobs[i].line
      while (i < blobs.length && blobs[i].clarity === 0 && blobs[i].line === line) i += 1
      if (
        start > 0 &&
        i < blobs.length &&
        i - start <= 2 * config.blobContextBeats &&
        blobs[start - 1].line === line &&
        blobs[i].line === line
      ) {
        const conf = Math.min(blobs[start - 1].clarity, blobs[i].clarity)
        for (let b = start; b < i; b += 1) blobs[b] = { line, clarity: conf }
      }
    }
  }
  return blobs
}

export function blobCost(
  slices: number[][],
  blob: BlobLine,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): number {
  const { line, clarity } = blob
  let wrong = 0
  if (slices.length === 2) {
    for (const p of slices[1]) if (p < line) wrong += 1
    for (const p of slices[0]) if (p >= line) wrong += 1
  } else {
    for (let h = 0; h < 2; h += 1) for (const p of slices[h]) if (p >= line) wrong += 1
    for (let h = 2; h < slices.length; h += 1) for (const p of slices[h]) if (p < line) wrong += 1
  }
  return wrong * config.blobSideCost * clarity
}

function preferredRegisterCost(
  slices: number[][],
  secondPlayerActive: boolean,
  config: HandSplitOptions,
): number {
  if (!config.secondRightMinPitch || slices.length < 3) return 0
  const upperIdx = slices.length === 3 ? 2 : 3
  let distSq = 0
  for (const p of slices[upperIdx]) {
    const d = Math.max(0, config.secondRightMinPitch - p)
    distSq += d * d
  }
  if (slices.length === 3 && secondPlayerActive) {
    for (const p of slices[1]) {
      const d = Math.max(0, p - config.secondRightMinPitch + 1)
      distSq += d * d
    }
  }
  return SECOND_RIGHT_REGISTER_COST * distSq
}

export function splitCost(
  slices: number[][],
  onset: number,
  state: Pick<SplitState, 'pitch' | 'onset' | 'run'>,
  blob: BlobLine,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
  secondPlayerActive = false,
): number {
  let cost = 0
  for (let h = 0; h < slices.length; h += 1) {
    cost += handCost(slices[h], onset, state.pitch[h], state.onset[h], state.run[h], config)
  }
  cost += registerCost(slices[0], slices[1], config)
  for (let h = 2; h < slices.length; h += 1) cost += slices[h].length * SECOND_HAND_NOTE_COST
  cost += preferredRegisterCost(slices, secondPlayerActive, config)
  return cost + blobCost(slices, blob, config)
}

export function nextState(
  state: SplitState,
  slices: number[][],
  onset: number,
  cost: number,
  cuts: number[] | null,
  parent: SplitState | null,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): SplitState {
  const pitch = [...state.pitch]
  const onsetState = [...state.onset]
  const run = [...state.run]
  for (let h = 0; h < slices.length; h += 1) {
    const pitches = slices[h]
    if (pitches.length) {
      pitch[h] = sumPitches(pitches) / pitches.length
      run[h] = nextRunLength(pitches, onset, state.onset[h], state.run[h], config)
      onsetState[h] = onset
    }
  }
  return { pitch, onset: onsetState, run, cost: state.cost + cost, cuts, parent }
}

/** itertools.combinations_with_replacement(range(size + 1), hands - 1). */
export function cutOptions(size: number, hands = 2): number[][] {
  const result: number[][] = []
  const current = new Array<number>(Math.max(0, hands - 1))
  const build = (depth: number, start: number) => {
    if (depth === current.length) {
      result.push([...current])
      return
    }
    for (let v = start; v <= size; v += 1) {
      current[depth] = v
      build(depth + 1, v)
    }
  }
  build(0, 0)
  return result
}

function buildSplitOptions(pitches: number[], hands: number): SplitOption[] {
  return cutOptions(pitches.length, hands).map((cuts) => {
    const slices: number[][] = []
    let prev = 0
    for (const cut of cuts) {
      slices.push(pitches.slice(prev, cut))
      prev = cut
    }
    slices.push(pitches.slice(prev))
    return { cuts, slices }
  })
}

function repeatedNoteCost(
  slices: number[][],
  recent: Map<number, [number, number]>,
  tick: number,
  contextTicks: number,
  uniquePitches: Set<number>,
  config: HandSplitOptions,
): number {
  let cost = 0
  for (let h = 0; h < slices.length; h += 1) {
    for (const pitch of slices[h]) {
      if (!uniquePitches.has(pitch)) continue
      const prev = recent.get(pitch)
      if (!prev) continue
      const [prevHand, prevTick] = prev
      if (h !== prevHand) {
        cost += config.repeatNoteCost * Math.max(0, 1 - (tick - prevTick) / contextTicks)
      }
    }
  }
  return cost
}

interface SecondPlayerMode {
  active: boolean
  startBar: number | null
  lastBar: number | null
  modeCost: number
}

function secondPlayerModes(
  state: SplitState,
  bar: number,
  firstOfBar: boolean,
  minimumBars: number,
): SecondPlayerMode[] {
  const active = Boolean(state.secondPlayerActive)
  if (!firstOfBar) {
    return [{ active, startBar: state.secondPlayerStartBar ?? null, lastBar: state.secondPlayerLastBar ?? null, modeCost: 0 }]
  }
  if (!active) {
    return [
      { active: false, startBar: null, lastBar: null, modeCost: 0 },
      { active: true, startBar: bar, lastBar: bar, modeCost: SECOND_PLAYER_ACTIVATION_COST + SECOND_PLAYER_BAR_COST },
    ]
  }
  const start = state.secondPlayerStartBar ?? bar
  const last = state.secondPlayerLastBar ?? bar
  const modes: SecondPlayerMode[] = [
    { active: true, startBar: start, lastBar: bar, modeCost: SECOND_PLAYER_BAR_COST * (bar - last) },
  ]
  if (bar - start >= minimumBars) {
    modes.push({ active: false, startBar: null, lastBar: null, modeCost: SECOND_PLAYER_BAR_COST * Math.max(0, bar - 1 - last) })
  }
  return modes
}

interface MelodicLink {
  sourceKey: string
  targetIndex: number
  weight: number
}

function melodicLinks(groups: SplitNote[][], ticksPerBeat: number): MelodicLink[][] {
  const events: Array<{ groupIndex: number; index: number; pitch: number; tick: number }> = []
  for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
    const pitches = groups[gIdx].map((n) => n.pitch).sort((a, b) => a - b)
    const counts = new Map<number, number>()
    for (const p of pitches) counts.set(p, (counts.get(p) ?? 0) + 1)
    for (let idx = 0; idx < pitches.length; idx += 1) {
      if (counts.get(pitches[idx]) === 1) {
        events.push({ groupIndex: gIdx, index: idx, pitch: pitches[idx], tick: groups[gIdx][0].startTicks })
      }
    }
  }
  const forward = new Map<number, number>()
  const backward = new Map<number, number>()
  const fwdScore = new Map<number, [number, number]>()
  const bwdScore = new Map<number, [number, number]>()
  const context = REPEAT_CONTEXT_BEATS * ticksPerBeat
  const better = (a: [number, number], b: [number, number]) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])

  for (let i = 0; i < events.length; i += 1) {
    const a = events[i]
    for (let j = i + 1; j < events.length; j += 1) {
      const b = events[j]
      const age = b.tick - a.tick
      if (age >= context) break
      if (b.groupIndex === a.groupIndex || age <= 0 || Math.abs(a.pitch - b.pitch) > MELODIC_MAX_STEP) continue
      const score: [number, number] = [Math.abs(a.pitch - b.pitch) + (2 * age) / ticksPerBeat, age]
      const curF = fwdScore.get(i)
      if (!curF || better(score, curF)) { fwdScore.set(i, score); forward.set(i, j) }
      const curB = bwdScore.get(j)
      if (!curB || better(score, curB)) { bwdScore.set(j, score); backward.set(j, i) }
    }
  }
  const incoming: MelodicLink[][] = groups.map(() => [])
  for (const [i, j] of forward.entries()) {
    if (backward.get(j) !== i) continue
    const a = events[i]
    const b = events[j]
    const weight = (1 - Math.abs(a.pitch - b.pitch) / (MELODIC_MAX_STEP + 1)) * (1 - (b.tick - a.tick) / context)
    incoming[b.groupIndex].push({ sourceKey: `${a.groupIndex}:${a.index}`, targetIndex: b.index, weight })
  }
  return incoming
}

interface MaterialEpisode {
  bar: number
  indices: number[]
  clusters: number[][]
}

function materialGroups(
  groups: SplitNote[][],
  tpb: number,
  beatsPerBar: number,
  contextBars: number,
  limits: [number, number] | null,
): MaterialEpisode[] {
  const [maxNotes, maxSpan] = limits ?? [FIRST_PLAYER_MAX_NOTES, FIRST_PLAYER_MAX_SPAN]
  const barTicks = Math.max(1, Math.round(beatsPerBar * tpb))
  const bars = new Map<number, number[]>()
  for (let i = 0; i < groups.length; i++) {
    let maxT = groups[i][0].startTicks
    for (const n of groups[i]) if (n.startTicks > maxT) maxT = n.startTicks
    const b = Math.floor(maxT / barTicks)
    const list = bars.get(b) ?? []
    list.push(i)
    bars.set(b, list)
  }
  const episodes: Array<{ bar: number; indices: number[] }> = []
  for (const bar of [...bars.keys()].sort((a, b) => a - b)) {
    const indices = bars.get(bar)!
    let cur: number[] = []
    for (const idx of indices) {
      if (cur.length && groups[idx][0].startTicks - groups[cur[cur.length - 1]][0].startTicks >= MATERIAL_REST_BEATS * tpb) {
        episodes.push({ bar, indices: cur })
        cur = []
      }
      cur.push(idx)
    }
    if (cur.length) episodes.push({ bar, indices: cur })
  }

  const result: MaterialEpisode[] = []
  for (const { bar, indices } of episodes) {
    const pitchSet = new Set<number>()
    for (const i of indices) for (const n of groups[i]) pitchSet.add(n.pitch)
    const pitches = [...pitchSet].sort((a, b) => a - b)
    const evidence = new Map<string, number>()
    const setEv = (a: number, b: number, val: number) => {
      const k = a <= b ? `${a}:${b}` : `${b}:${a}`
      const prev = evidence.get(k) ?? 0
      if (val > prev) evidence.set(k, val)
    }
    const getEv = (a: number, b: number) => evidence.get(a <= b ? `${a}:${b}` : `${b}:${a}`) ?? 0

    for (const width of [1, 2, 4]) {
      if (width > contextBars) break
      for (let first = bar - width + 1; first <= bar; first++) {
        const ctx: number[] = []
        for (let b = first; b < first + width; b++) {
          const list = bars.get(b)
          if (list) ctx.push(...list)
        }
        ctx.sort((a, b) => a - b)
        const occ = new Map<number, Set<number>>()
        for (const p of pitches) {
          const s = new Set<number>()
          for (const i of ctx) if (groups[i].some((n) => n.pitch === p)) s.add(i)
          occ.set(p, s)
        }
        for (let k = 0; k + 1 < pitches.length; k++) {
          const a = pitches[k]
          const b = pitches[k + 1]
          const sa = occ.get(a)!
          const sb = occ.get(b)!
          let common = 0
          for (const x of sa) if (sb.has(x)) common++
          if (b - a <= maxSpan && common > 0) {
            const union = sa.size + sb.size - common
            setEv(a, b, (common / Math.max(1, union)) * common)
          }
        }
        for (let k = 0; k + 1 < ctx.length; k++) {
          const earlier = ctx[k]
          const later = ctx[k + 1]
          if (groups[later][0].startTicks - groups[earlier][0].startTicks > tpb) continue
          const left = [...new Set(groups[earlier].map((n) => n.pitch))].sort((a, b) => a - b)
          const right = [...new Set(groups[later].map((n) => n.pitch))].sort((a, b) => a - b)
          for (const a of left) {
            const b = right.reduce((best, p) => (Math.abs(p - a) < Math.abs(best - a) || (Math.abs(p - a) === Math.abs(best - a) && p < best) ? p : best), right[0])
            const back = left.reduce((best, p) => (Math.abs(p - b) < Math.abs(best - b) || (Math.abs(p - b) === Math.abs(best - b) && p < best) ? p : best), left[0])
            if (back === a && Math.abs(a - b) > 0 && Math.abs(a - b) <= MELODIC_MAX_STEP && pitchSet.has(a) && pitchSet.has(b)) {
              setEv(a, b, 0.5 / Math.abs(a - b))
            }
          }
        }
      }
    }

    const clusters: Set<number>[] = pitches.map((p) => new Set([p]))
    while (true) {
      let bestJ = -1
      let bestStrength = -1
      let bestNegDist = -Infinity
      for (let j = 0; j + 1 < clusters.length; j++) {
        let strength = 0
        let minDist = Infinity
        for (const a of clusters[j]) {
          for (const b of clusters[j + 1]) {
            const ev = getEv(a, b)
            if (ev > strength) strength = ev
            const d = Math.abs(a - b)
            if (d < minDist) minDist = d
          }
        }
        if (strength <= 0) continue
        const merged = new Set([...clusters[j], ...clusters[j + 1]])
        const fits = indices.every((i) => {
          const sub = groups[i].filter((n) => merged.has(n.pitch)).map((n) => n.pitch).sort((a, b) => a - b)
          return handFits(sub, maxNotes, maxSpan)
        })
        if (!fits) continue
        if (strength > bestStrength || (strength === bestStrength && -minDist > bestNegDist)) {
          bestStrength = strength
          bestNegDist = -minDist
          bestJ = j
        }
      }
      if (bestJ < 0) break
      clusters.splice(bestJ, 2, new Set([...clusters[bestJ], ...clusters[bestJ + 1]]))
    }
    result.push({ bar, indices, clusters: clusters.map((c) => [...c].sort((a, b) => a - b)) })
  }
  return result
}

function searchGroupedSplits(
  groups: SplitNote[][],
  blobs: BlobLine[],
  tpb: number,
  beatsPerBar: number,
  config: HandSplitOptions,
  limits: [number, number] | null,
): number[][] {
  const [maxNotes, maxSpan] = limits ?? [FIRST_PLAYER_MAX_NOTES, FIRST_PLAYER_MAX_SPAN]
  const sortedGroups = groups.map((g) => [...g].sort((a, b) => a.pitch - b.pitch))
  const materials = materialGroups(sortedGroups, tpb, beatsPerBar, config.materialGroupingBars, limits)

  interface GroupedState extends SplitState {
    rank: [number, number, number, number]
    path: Array<{ material: MaterialEpisode; owners: Map<string, number> }>
    usedBar: number | null
    lastOwners: Map<number, number>
  }
  const cmpRank = (a: [number, number, number, number], b: [number, number, number, number]) => {
    for (let i = 0; i < 4; i++) if (a[i] !== b[i]) return a[i] - b[i]
    return 0
  }

  let beam: GroupedState[] = [{
    pitch: [null, null, null],
    onset: [null, null, null],
    run: [0, 0, 0],
    cost: 0,
    cuts: null,
    parent: null,
    secondPlayerActive: false,
    secondPlayerStartBar: null,
    secondPlayerLastBar: null,
    rank: [0, 0, 0, 0],
    path: [],
    usedBar: null,
    lastOwners: new Map(),
  }]

  let previous: MaterialEpisode | null = null
  for (const material of materials) {
    const { bar, indices, clusters } = material
    const mapping = new Map<number, number>()
    clusters.forEach((c, j) => c.forEach((p) => mapping.set(p, j)))
    const groupWeights = new Map<number, number>()
    clusters.forEach((c, j) => {
      const cSet = new Set(c)
      const count = indices.reduce((acc, i) => acc + (sortedGroups[i].some((n) => cSet.has(n.pitch)) ? 1 : 0), 0)
      groupWeights.set(j, count > 1 ? 1 : 0)
    })

    const melodyHits = (cluster: number[], item: MaterialEpisode) => {
      const cSet = new Set(cluster)
      const hits: Array<[number, number[]]> = []
      for (const i of item.indices) {
        const ps = sortedGroups[i].filter((n) => cSet.has(n.pitch)).map((n) => n.pitch)
        if (ps.length) hits.push([i, ps])
      }
      return hits.length >= MATERIAL_MELODY_MIN_ONSETS && hits.every(([, ps]) => ps.length === 1) ? hits : []
    }

    const links: Array<[number, number]> = []
    if (previous) {
      for (let j = 0; j < clusters.length; j++) {
        const curHits = melodyHits(clusters[j], material)
        if (!curHits.length) continue
        let bestK = -1
        let bestOverlap = -1
        const curSet = new Set(clusters[j])
        for (let k = 0; k < previous.clusters.length; k++) {
          const oldHits = melodyHits(previous.clusters[k], previous)
          if (!oldHits.length) continue
          const gap = sortedGroups[curHits[0][0]][0].startTicks - sortedGroups[oldHits[oldHits.length - 1][0]][0].startTicks
          const oldSet = new Set(previous.clusters[k])
          let inter = 0
          for (const p of oldSet) if (curSet.has(p)) inter++
          const overlap = inter / (oldSet.size + curSet.size - inter)
          if (gap >= 0 && gap < MATERIAL_REST_BEATS * tpb && overlap >= MATERIAL_MELODY_OVERLAP) {
            if (overlap > bestOverlap) { bestOverlap = overlap; bestK = k }
          }
        }
        if (bestK >= 0) links.push([bestK, j])
      }
    }

    const onsetOptions = new Map<number, Array<{ slices: number[][]; excess: number; debt: number }>>()
    for (const i of indices) {
      const pitches = sortedGroups[i].map((n) => n.pitch)
      onsetOptions.set(i, buildSplitOptions(pitches, 3).map(({ slices }) => {
        let excess = 0
        for (const part of slices) {
          if (!part.length) continue
          excess += Math.max(0, part.length - maxNotes) + Math.max(0, part[part.length - 1] - part[0] - maxSpan)
        }
        const debt = preferredRegisterCost(slices, slices[2].length > 0, config) / SECOND_RIGHT_REGISTER_COST
        return { slices, excess, debt }
      }))
    }

    const plans = cutOptions(clusters.length, 3).map((cuts) => {
      const owners = new Map<number, number>()
      let allowThird = false
      for (const [p, j] of mapping.entries()) {
        const h = (j >= cuts[0] ? 1 : 0) + (j >= cuts[1] ? 1 : 0)
        owners.set(p, h)
        if (h === 2) allowThird = true
      }
      const prepared = new Map<number, { bestExcess: number; bestStruct: number; slicesList: number[][][] }>()
      for (const i of indices) {
        let bestExcess = Infinity
        let bestStruct = Infinity
        let list: number[][][] = []
        for (const opt of onsetOptions.get(i)!) {
          if (opt.slices[2].length && !allowThird) continue
          let changed = 0
          for (let h = 0; h < 3; h++) {
            for (const p of opt.slices[h]) {
              if (owners.get(p) !== h) changed += groupWeights.get(mapping.get(p)!) ?? 0
            }
          }
          const struct = changed + opt.debt
          if (opt.excess < bestExcess || (opt.excess === bestExcess && struct < bestStruct)) {
            bestExcess = opt.excess
            bestStruct = struct
            list = [opt.slices]
          } else if (opt.excess === bestExcess && struct === bestStruct) {
            list.push(opt.slices)
          }
        }
        prepared.set(i, { bestExcess, bestStruct, slicesList: list })
      }
      return { owners, allowThird, prepared }
    })

    const candidates: GroupedState[] = []
    const firstOfBar = previous === null || previous.bar !== bar
    for (const state of beam) {
      for (const mode of secondPlayerModes(state, bar, firstOfBar, config.secondPlayerMinBars)) {
        for (const plan of plans) {
          if (plan.allowThird && !mode.active) continue
          const child: GroupedState = {
            pitch: [...state.pitch],
            onset: [...state.onset],
            run: [...state.run],
            cost: state.cost + mode.modeCost,
            cuts: null,
            parent: null,
            secondPlayerActive: mode.active,
            secondPlayerStartBar: mode.startBar,
            secondPlayerLastBar: mode.lastBar,
            rank: [...state.rank],
            path: state.path,
            usedBar: state.usedBar,
            lastOwners: state.lastOwners,
          }
          const actual = new Map<string, number>()
          const ownerCounts = new Map<number, Map<number, number>>()
          let violation = 0
          let disagreements = 0
          let registerDebt = 0
          let thirdUsed = false

          for (const i of indices) {
            const onset = sortedGroups[i][0].startSeconds
            const blob = blobs[Math.floor(sortedGroups[i][0].startTicks / tpb)] ?? { line: 60, clarity: 0 }
            const prep = plan.prepared.get(i)!
            let bestCost = Infinity
            let bestSlices = prep.slicesList[0]
            for (const slices of prep.slicesList) {
              const c = splitCost(slices, onset, child, blob, config, slices[2].length > 0)
              if (c < bestCost) { bestCost = c; bestSlices = slices }
            }
            let changed = 0
            for (let h = 0; h < 3; h++) {
              for (const p of bestSlices[h]) {
                if (plan.owners.get(p) !== h) changed += groupWeights.get(mapping.get(p)!) ?? 0
              }
            }
            violation += prep.bestExcess
            disagreements += changed
            registerDebt += prep.bestStruct - changed
            let pos = 0
            for (let h = 0; h < 3; h++) {
              for (const p of bestSlices[h]) {
                actual.set(`${i}:${pos}`, h)
                if (h === 2) thirdUsed = true
                const mIdx = mapping.get(p)!
                const cnt = ownerCounts.get(mIdx) ?? new Map<number, number>()
                cnt.set(h, (cnt.get(h) ?? 0) + 1)
                ownerCounts.set(mIdx, cnt)
                pos++
              }
            }
            const upd = nextState(child, bestSlices, onset, bestCost, null, null, config)
            child.pitch = upd.pitch
            child.onset = upd.onset
            child.run = upd.run
            child.cost = upd.cost
          }
          if (!mode.active) {
            child.pitch[2] = null
            child.onset[2] = null
            child.run[2] = 0
          }
          const dominant = new Map<number, number>()
          for (const [j, cnt] of ownerCounts.entries()) {
            let bestH = 0
            let bestN = -1
            for (const [h, n] of cnt.entries()) if (n > bestN) { bestN = n; bestH = h }
            dominant.set(j, bestH)
          }
          let handoffs = 0
          for (const [oldJ, newJ] of links) {
            if (state.lastOwners.get(oldJ) !== dominant.get(newJ)) handoffs++
          }
          child.usedBar = thirdUsed ? bar : state.usedBar
          child.lastOwners = dominant
          child.rank = [
            state.rank[0] + violation,
            state.rank[1] + disagreements + registerDebt + MATERIAL_HANDOFF_COST * handoffs,
            state.rank[2] + (thirdUsed && state.usedBar !== bar ? 1 : 0),
            child.cost,
          ]
          child.path = [...state.path, { material, owners: actual }]
          candidates.push(child)
        }
      }
    }
    candidates.sort((a, b) => cmpRank(a.rank, b.rank))
    beam = candidates.slice(0, config.beamWidth)
    previous = material
  }

  const chosen = beam[0]
  const cutsPerGroup: number[][] = groups.map(() => [0, 0])
  for (const step of chosen.path) {
    for (const i of step.material.indices) {
      let c0 = 0
      let c01 = 0
      for (let pos = 0; pos < sortedGroups[i].length; pos++) {
        const h = step.owners.get(`${i}:${pos}`) ?? 0
        if (h === 0) c0++
        if (h <= 1) c01++
      }
      cutsPerGroup[i] = [c0, c01]
    }
  }
  return cutsPerGroup
}

export function searchSplits(
  groups: SplitNote[][],
  hands: number,
  blobs: BlobLine[],
  ticksPerBeat: number,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
  limits: [number, number] | null = null,
  beatsPerBar = 4,
): number[][] {
  if (hands !== 2 && hands !== 3 && hands !== 4) {
    throw new Error(`Unsupported hand count: ${hands}`)
  }
  if (!groups.length) return []
  if (hands === 3 && config.materialGroupingBars > 0) {
    return searchGroupedSplits(groups, blobs, ticksPerBeat, beatsPerBar, config, limits)
  }

  const useSecondPlayer = hands === 3
  const barTicks = Math.max(1, Math.round(ticksPerBeat * beatsPerBar))
  const groupBars = useSecondPlayer ? groups.map((g) => Math.floor(g[0].startTicks / barTicks)) : []
  const firstOfBar = useSecondPlayer ? groupBars.map((b, i) => i === 0 || b !== groupBars[i - 1]) : []
  const voiceLinks = config.melodicContinuityCost > 0 ? melodicLinks(groups, ticksPerBeat) : null
  const contextTicks = REPEAT_CONTEXT_BEATS * ticksPerBeat

  let beam: SplitState[] = [{
    pitch: new Array<number | null>(hands).fill(null),
    onset: new Array<number | null>(hands).fill(null),
    run: new Array<number>(hands).fill(0),
    cost: 0,
    cuts: null,
    parent: null,
    recent: new Map(),
    voiceRecent: new Map(),
    secondPlayerActive: false,
    secondPlayerStartBar: null,
    secondPlayerLastBar: null,
  }]

  for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
    const group = groups[gIdx]
    const pitches = group.map((n) => n.pitch).sort((a, b) => a - b)
    const onset = group[0].startSeconds
    const tick = group[0].startTicks
    const pitchCounts = new Map<number, number>()
    for (const p of pitches) pitchCounts.set(p, (pitchCounts.get(p) ?? 0) + 1)
    const uniquePitches = new Set<number>()
    for (const [p, c] of pitchCounts.entries()) if (c === 1) uniquePitches.add(p)

    const blob = blobs[Math.floor(tick / ticksPerBeat)] ?? { line: 60, clarity: 0 }
    let options = buildSplitOptions(pitches, hands)
    if (limits) {
      const fitting = options.filter((o) => o.slices.every((part) => handFits(part, limits[0], limits[1])))
      if (fitting.length) options = fitting
    }

    const candidates: SplitState[] = []
    for (const state of beam) {
      const modes: SecondPlayerMode[] = useSecondPlayer
        ? secondPlayerModes(state, groupBars[gIdx], firstOfBar[gIdx], config.secondPlayerMinBars)
        : [{ active: false, startBar: null, lastBar: null, modeCost: 0 }]
      for (const mode of modes) {
        const allowed = useSecondPlayer && !mode.active
          ? options.filter((o) => o.slices[2].length === 0)
          : options
        if (!allowed.length) continue
        for (const opt of allowed) {
          let cost = splitCost(opt.slices, onset, state, blob, config, mode.active) + mode.modeCost
          if (config.repeatNoteCost > 0 && state.recent) {
            cost += repeatedNoteCost(opt.slices, state.recent, tick, contextTicks, uniquePitches, config)
          }
          if (voiceLinks && state.voiceRecent) {
            for (const link of voiceLinks[gIdx]) {
              const prev = state.voiceRecent.get(link.sourceKey)
              if (!prev) continue
              let handIdx = 0
              for (const cut of opt.cuts) if (link.targetIndex >= cut) handIdx += 1
              if (handIdx !== prev[0]) cost += config.melodicContinuityCost * link.weight
            }
          }
          const child = nextState(state, opt.slices, onset, cost, opt.cuts, state, config)
          if (useSecondPlayer) {
            child.secondPlayerActive = mode.active
            child.secondPlayerStartBar = mode.startBar
            child.secondPlayerLastBar = mode.lastBar
            if (!mode.active) {
              child.pitch[2] = null
              child.onset[2] = null
              child.run[2] = 0
            }
          }
          candidates.push(child)
        }
      }
    }

    candidates.sort((a, b) => a.cost - b.cost)
    beam = candidates.slice(0, config.beamWidth)

    if (config.repeatNoteCost > 0) {
      const pitchSet = new Set(pitches)
      for (const state of beam) {
        const recent = new Map<number, [number, number]>()
        const parentRecent = state.parent?.recent
        if (parentRecent) {
          for (const [p, prev] of parentRecent.entries()) {
            if (tick - prev[1] < contextTicks && !pitchSet.has(p)) recent.set(p, prev)
          }
        }
        const cuts = state.cuts ?? []
        for (let idx = 0; idx < pitches.length; idx += 1) {
          if (uniquePitches.has(pitches[idx])) {
            let h = 0
            for (const c of cuts) if (idx >= c) h += 1
            recent.set(pitches[idx], [h, tick])
          }
        }
        state.recent = recent
      }
    }
    if (voiceLinks) {
      for (const state of beam) {
        const vr = new Map<string, [number, number]>()
        const parentVr = state.parent?.voiceRecent
        if (parentVr) {
          for (const [k, v] of parentVr.entries()) {
            if (tick - v[1] < contextTicks) vr.set(k, v)
          }
        }
        const cuts = state.cuts ?? []
        for (let idx = 0; idx < pitches.length; idx += 1) {
          let h = 0
          for (const c of cuts) if (idx >= c) h += 1
          vr.set(`${gIdx}:${idx}`, [h, tick])
        }
        state.voiceRecent = vr
      }
    }
  }

  const cutsPerGroup: number[][] = []
  let state = beam[0]
  while (state.parent !== null) {
    if (state.cuts) cutsPerGroup.push(state.cuts)
    state = state.parent
  }
  cutsPerGroup.reverse()
  return cutsPerGroup
}

function consolidateSparsePlayerBars(groups: SplitNote[][], ticksPerBeat: number, beatsPerBar: number): void {
  const barTicks = Math.max(1, Math.round(ticksPerBeat * beatsPerBar))
  const bars = new Map<number, SplitNote[][]>()
  for (const g of groups) {
    let maxT = g[0].startTicks
    for (const n of g) if (n.startTicks > maxT) maxT = n.startTicks
    const b = Math.floor(maxT / barTicks)
    const list = bars.get(b) ?? []
    list.push(g)
    bars.set(b, list)
  }
  for (const barGroups of bars.values()) {
    const upper = barGroups.flatMap((g) => g.filter((n) => n.hand === 'second_right'))
    if (upper.length === 0 || upper.length > SECOND_PLAYER_SPARSE_NOTES) continue
    const affected = barGroups.filter((g) => g.some((n) => n.hand === 'second_right'))
    let canAbsorb = true
    for (const g of affected) {
      const right = g.filter((n) => n.hand === 'right')
      const merged = g.filter((n) => n.hand === 'right' || n.hand === 'second_right').map((n) => n.pitch).sort((a, b) => a - b)
      if (right.length < 2 || !handFits(merged, FIRST_PLAYER_MAX_NOTES, FIRST_PLAYER_MAX_SPAN)) {
        canAbsorb = false
        break
      }
    }
    if (canAbsorb) {
      for (const n of upper) n.hand = 'right'
    }
  }
}

export function moveNotesOffGlissHands(
  groups: SplitNote[][],
  glissSpans: GlissSpan[],
  limits: [number, number] | null = null,
  hardSpan = HARD_SPAN,
): { moved: number; overLimit: number } {
  const [maxNotes, maxSpan] = limits ?? [FIRST_PLAYER_MAX_NOTES, hardSpan]
  let moved = 0
  let overLimit = 0
  for (const g of groups) {
    for (const span of glissSpans) {
      const inside = g.filter((n) => n.startTicks >= span.startTick && n.startTicks <= span.endTick)
      if (!inside.length) continue
      const otherHand: HandName = span.hand === 'right' ? 'left' : 'right'
      const insideSet = new Set(inside)
      const pitches = g
        .filter((n) => insideSet.has(n) || n.hand === otherHand)
        .map((n) => n.pitch)
        .sort((a, b) => a - b)
      if (handFits(pitches, maxNotes, maxSpan)) {
        for (const n of inside) {
          if (n.hand !== otherHand) { n.hand = otherHand; moved++ }
        }
      } else {
        for (const n of inside) if (n.hand !== otherHand) overLimit++
      }
    }
  }
  return { moved, overLimit }
}

/** Assign each onset group's sorted pitches to contiguous low-to-high hand slices. */
export function assignGroups(
  groups: SplitNote[][],
  hands: number,
  blobs: BlobLine[],
  ticksPerBeat: number,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
  limits: [number, number] | null = null,
  beatsPerBar = 4,
): void {
  const count: HandCount = hands === 3 ? 3 : hands === 4 ? 4 : 2
  const names = HANDS_BY_COUNT[count]
  const cutsPerGroup = searchSplits(groups, count, blobs, ticksPerBeat, config, limits, beatsPerBar)
  for (let gIdx = 0; gIdx < groups.length; gIdx += 1) {
    const cuts = cutsPerGroup[gIdx] ?? []
    const ordered = groups[gIdx].slice().sort((a, b) => a.pitch - b.pitch)
    for (let idx = 0; idx < ordered.length; idx += 1) {
      let handIndex = 0
      for (const cut of cuts) if (idx >= cut) handIndex += 1
      ordered[idx].hand = names[Math.min(handIndex, names.length - 1)]
    }
  }
  if (count === 3) consolidateSparsePlayerBars(groups, ticksPerBeat, beatsPerBar)
}

export function summarizeGroups(
  groups: SplitNote[][],
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): { wideSpanGroups: number; fastRunChords: number } {
  let wideSpanGroups = 0
  let fastRunChords = 0
  const allHands: HandName[] = ['left', 'right', 'second_left', 'second_right']
  const lastOnset: Record<HandName, number | null> = { left: null, right: null, second_left: null, second_right: null }
  const runLength: Record<HandName, number> = { left: 0, right: 0, second_left: 0, second_right: 0 }
  for (const group of groups) {
    const onset = group[0].startSeconds
    let wide = false
    for (const hand of allHands) {
      const pitches = group.filter((n) => n.hand === hand).map((n) => n.pitch)
      if (!pitches.length) continue
      if (Math.max(...pitches) - Math.min(...pitches) > config.comfortSpan) wide = true
      if (pitches.length > 1 && inFastRun(onset, lastOnset[hand], runLength[hand], config)) fastRunChords += 1
      runLength[hand] = nextRunLength(pitches, onset, lastOnset[hand], runLength[hand], config)
      lastOnset[hand] = onset
    }
    if (wide) wideSpanGroups += 1
  }
  return { wideSpanGroups, fastRunChords }
}

/** Full 2/3/4-hand splitter with optional playable limits and glissando hand clearance. */
export function splitHands(
  performance: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures' | 'notes'>,
  inputNotes: MidiNoteEvent[] = performance.notes,
  configInput: Partial<HandSplitOptions> = DEFAULT_HAND_SPLIT_OPTIONS,
  extra?: { limits?: [number, number] | null; glissSpans?: GlissSpan[] | null },
): HandSplitResult {
  const config = normalizeHandSplitOptions(configInput)
  const hands = config.hands
  if (!inputNotes.length) {
    return { notes: [], stats: { hands, left: 0, right: 0, secondRight: 0, secondLeft: 0, onsetGroups: 0, wideSpanGroups: 0, fastRunChords: 0 } }
  }
  const timeline = buildMidiTimeline(performance)
  const beatsPerBar = meterBarBeatsAtTick(0, timeline)
  const notes = collectSplitNotes(inputNotes, timeline)
  const groups = groupNotes(notes, config)
  const blobs = blobLines(notes, timeline.ppq, hands, config)
  assignGroups(groups, hands, blobs, timeline.ppq, config, extra?.limits ?? null, beatsPerBar)

  let glissMoved = 0
  let glissOverLimit = 0
  if (hands === 2 && extra?.glissSpans?.length) {
    const res = moveNotesOffGlissHands(groups, extra.glissSpans, extra.limits ?? null, config.hardSpan)
    glissMoved = res.moved
    glissOverLimit = res.overLimit
  }

  const handBySource = new Map<MidiNoteEvent, HandName>()
  for (const n of notes) if (n.hand) handBySource.set(n.source, n.hand)

  const output = inputNotes.map((note) => {
    const hand = handBySource.get(note)
    if (!hand) return { ...note }
    const channel = HAND_CHANNELS[hand]
    const staff = hand === 'left' || hand === 'second_left' ? 1 : 0
    return { ...note, channel, staff }
  })

  let left = 0
  let right = 0
  let secondRight = 0
  let secondLeft = 0
  for (const n of notes) {
    if (n.hand === 'left') left += 1
    else if (n.hand === 'right') right += 1
    else if (n.hand === 'second_right') secondRight += 1
    else if (n.hand === 'second_left') secondLeft += 1
  }
  const summary = summarizeGroups(groups, config)
  return {
    notes: output,
    stats: {
      hands,
      left,
      right,
      ...(hands >= 3 ? { secondRight } : {}),
      ...(hands === 4 ? { secondLeft } : {}),
      onsetGroups: groups.length,
      ...summary,
      ...(glissMoved > 0 ? { glissMoved } : {}),
      ...(glissOverLimit > 0 ? { glissOverLimit } : {}),
    },
  }
}

/** Backward-compatible two-hand split wrapper (matches upstream 2-hand path 1:1). */
export function splitHandsTwoWay(
  performance: ParsedMidi,
  inputNotes: MidiNoteEvent[] = performance.notes,
  configInput: Partial<HandSplitOptions> = DEFAULT_HAND_SPLIT_OPTIONS,
): HandSplitResult {
  const res = splitHands(performance, inputNotes, { ...configInput, hands: 2 })
  return {
    notes: res.notes.map((n, i) => ({ ...n, staff: inputNotes[i]?.staff })),
    stats: {
      left: res.stats.left,
      right: res.stats.right,
      onsetGroups: res.stats.onsetGroups,
      wideSpanGroups: res.stats.wideSpanGroups,
      fastRunChords: res.stats.fastRunChords,
    },
  }
}
