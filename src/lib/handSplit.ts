import { DEFAULT_HAND_SPLIT_OPTIONS, normalizeHandSplitOptions } from './types.ts'
import type { HandSplitOptions, HandSplitStats, MidiNoteEvent, ParsedMidi, TempoEvent, TimeSignatureEvent } from './types.ts'

/**
 * Two-hand piano split ported from hibikiwtnb/piano-midi-cleanup v1.5.19
 * `src/hand_split_channels.py` (AGPL-3.0-only).
 *
 * Only the approved two-hand path is implemented: left -> MIDI channel 2 (DAW channel 3),
 * right -> MIDI channel 0 (DAW channel 1). Default constants, cost arithmetic, beam search order
 * and Viterbi backtracking match upstream 1:1; every tuning constant is read from HandSplitOptions.
 * 3/4-hand paths, bar-segment activation and optional repeat/melodic continuity experiments are not used.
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
export const RIGHT_HAND_CHANNEL = 0
export const LEFT_HAND_CHANNEL = 2

export type Hand = 'left' | 'right'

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
  hand: Hand | null
}

export interface BlobLine {
  line: number
  clarity: number
}

export interface SplitState {
  pitch: [number | null, number | null]
  onset: [number | null, number | null]
  run: [number, number]
  cost: number
  cuts: number[] | null
  parent: SplitState | null
}

export interface SplitOption {
  cuts: number[]
  slices: [number[], number[]]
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
  return 500000
}

/**
 * Build the tick/second timeline from ParsedMidi's tempo map, time signatures and PPQ.
 * Upstream reads integer ticks from a MIDI file; here note seconds are converted back to the
 * MIDI tick grid through the tempo map, so imported variable-tempo files keep their exact ticks.
 * `meterSegments` records time-signature bar lengths (quarter-note beats); the upstream two-hand
 * search itself only needs tempo + PPQ because its beat buckets are quarter-note beats.
 */
export function buildMidiTimeline(parsed: Pick<ParsedMidi, 'tempos' | 'timeSignatures' | 'ppq'>): MidiTimeline {
  const ppq = Number.isFinite(parsed.ppq) && parsed.ppq > 0 ? parsed.ppq : 480
  const rawTempos = (parsed.tempos ?? [])
    .map((event, index) => ({ time: Number(event.time), tempo: positiveTempo(event), index }))
    .filter((event) => Number.isFinite(event.time) && event.time >= 0)
    .sort((a, b) => a.time - b.time || a.index - b.index)
  if (!rawTempos.length || rawTempos[0].time > 1e-9) rawTempos.unshift({ time: 0, tempo: 500000, index: -1 })
  const dedupTempos: Array<{ time: number; tempo: number }> = []
  for (const event of rawTempos) {
    const previous = dedupTempos[dedupTempos.length - 1]
    if (previous && Math.abs(previous.time - event.time) <= 1e-9) dedupTempos[dedupTempos.length - 1] = { time: event.time, tempo: event.tempo }
    else dedupTempos.push({ time: event.time, tempo: event.tempo })
  }
  if (dedupTempos[0].time > 1e-9) dedupTempos.unshift({ time: 0, tempo: 500000 })
  const tempoSegments: MidiTempoSegment[] = [{ startTime: 0, startTick: 0, tempo: dedupTempos[0].tempo }]
  for (let i = 1; i < dedupTempos.length; i += 1) {
    const previous = tempoSegments[i - 1]
    const seconds = Math.max(0, dedupTempos[i].time - previous.startTime)
    const rawTick = previous.startTick + ((seconds * 1_000_000) / previous.tempo) * ppq
    const startTick = Math.max(previous.startTick, Math.round(rawTick))
    tempoSegments.push({ startTime: dedupTempos[i].time, startTick, tempo: dedupTempos[i].tempo })
  }

  const rawMeters = (parsed.timeSignatures ?? [])
    .map((event: TimeSignatureEvent, index: number) => ({
      tick: Math.max(0, Math.round(Number(event.tick) || 0)),
      numerator: Number(event.numerator),
      denominator: Number(event.denominator),
      index,
    }))
    .filter((event) => Number.isFinite(event.tick) && Number.isFinite(event.numerator) && event.numerator > 0 && Number.isFinite(event.denominator) && event.denominator > 0)
    .sort((a, b) => a.tick - b.tick || a.index - b.index)
  if (!rawMeters.length || rawMeters[0].tick > 0) rawMeters.unshift({ tick: 0, numerator: 4, denominator: 4, index: -1 })
  const meterSegments: MidiMeterSegment[] = rawMeters.map((event) => ({
    tick: event.tick,
    time: tickToSeconds(event.tick, { ppq, tempoSegments, meterSegments: [] }),
    numerator: event.numerator,
    denominator: event.denominator,
    barBeats: event.numerator * 4 / event.denominator,
  }))
  return { ppq, tempoSegments, meterSegments }
}

/** Equivalent to mido.tick2second summed across tempo changes, matching upstream tick_to_second. */
export function tickToSeconds(tick: number, timeline: MidiTimeline): number {
  const target = Math.max(0, Number.isFinite(tick) ? tick : 0)
  const segments = timeline.tempoSegments
  let seconds = 0
  let previousTick = 0
  let previousTempo = segments[0]?.tempo ?? 500000
  for (let i = 1; i < segments.length; i += 1) {
    const changeTick = segments[i].startTick
    if (target <= changeTick) break
    seconds += ((changeTick - previousTick) / timeline.ppq) * previousTempo / 1_000_000
    previousTick = changeTick
    previousTempo = segments[i].tempo
  }
  seconds += ((target - previousTick) / timeline.ppq) * previousTempo / 1_000_000
  return seconds
}

/** Inverse of tickToSeconds on the parsed tempo map, rounded to the MIDI integer tick grid. */
export function secondsToTick(seconds: number, timeline: MidiTimeline): number {
  const target = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
  const segments = timeline.tempoSegments
  let index = 0
  for (let i = 1; i < segments.length; i += 1) {
    if (segments[i].startTime <= target + 1e-12) index = i
    else break
  }
  const segment = segments[index]
  const raw = segment.startTick + ((target - segment.startTime) * 1_000_000 / segment.tempo) * timeline.ppq
  return Math.max(0, Math.round(raw))
}

/** Bar length in quarter-note beats at a tick (4/4 -> 4, 3/4 -> 3, 6/8 -> 3). */
export function meterBarBeatsAtTick(tick: number, timeline: MidiTimeline): number {
  let beats = 4
  for (const meter of timeline.meterSegments) {
    if (meter.tick <= tick) beats = meter.barBeats
    else break
  }
  return beats
}

/** Upstream collect_notes: attach start ticks and tick-derived onset seconds, sorted by (seconds, pitch). */
export function collectSplitNotes(inputNotes: MidiNoteEvent[], timeline: MidiTimeline): SplitNote[] {
  const notes: SplitNote[] = inputNotes.map((source) => {
    const startTicks = secondsToTick(source.start, timeline)
    return {
      source,
      pitch: source.pitch,
      startTicks,
      startSeconds: tickToSeconds(startTicks, timeline),
      hand: null,
    }
  })
  notes.sort((a, b) => a.startSeconds - b.startSeconds || a.pitch - b.pitch)
  return notes
}

/** Upstream group_notes: onset groups share the first note's start time within groupStartWindowSeconds. */
export function groupNotes(notes: SplitNote[], config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS): SplitNote[][] {
  const groups: SplitNote[][] = []
  let current: SplitNote[] = []
  let groupStart: number | null = null
  for (const note of notes) {
    if (!current.length) {
      current = [note]
      groupStart = note.startSeconds
      continue
    }
    if (note.startSeconds - (groupStart ?? note.startSeconds) <= config.groupStartWindowSeconds) {
      current.push(note)
    } else {
      groups.push(current)
      current = [note]
      groupStart = note.startSeconds
    }
  }
  if (current.length) groups.push(current)
  return groups
}

export function spanCost(pitches: number[], config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS): number {
  if (pitches.length < 2) return 0.0
  const span = pitches[pitches.length - 1] - pitches[0]
  if (span <= config.comfortSpan) return 0.0
  if (span <= config.hardSpan) return (span - config.comfortSpan) * config.spanCostPerSemitone
  return ((config.hardSpan - config.comfortSpan) * config.spanCostPerSemitone
    + (span - config.hardSpan) * config.hardSpanCostPerSemitone)
}

export function registerCost(
  leftPitches: number[],
  rightPitches: number[],
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): number {
  let cost = 0
  for (const pitch of leftPitches) cost += Math.max(0, pitch - config.leftComfortMax)
  for (const pitch of rightPitches) cost += Math.max(0, config.rightComfortMin - pitch)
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
  if (config.fastRunSeconds > 0 && lastOnset !== null && onset - lastOnset < config.fastRunSeconds && runLength > 0) return runLength + 1
  return 1
}

export function inFastRun(
  onset: number,
  lastOnset: number | null,
  runLength: number,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): boolean {
  return config.fastRunSeconds > 0
    && lastOnset !== null
    && onset - lastOnset < config.fastRunSeconds
    && runLength >= config.fastRunMinNotes
}

function sumPitches(pitches: number[]): number {
  let total = 0
  for (const pitch of pitches) total += pitch
  return total
}

/** Cost for one hand playing sorted pitches at onset, given its previous position. */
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
    cost += config.moveCostWeight * Math.abs(center - (lastPitch ?? 0)) / elapsed
    if (inFastRun(onset, lastOnset, runLength, config)) {
      cost += ((pitches.length - 1) * config.fastRunExtraNoteCost * (1 - elapsed / config.fastRunSeconds))
    }
  }
  return cost
}
function lowerBound(sorted: number[], value: number): number {
  let low = 0
  let high = sorted.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (sorted[middle] < value) low = middle + 1
    else high = middle
  }
  return low
}

/** Half-width of the empty band around each candidate line, or 0 when one side has no notes. */
export function lineScores(pitches: number[], config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS): number[] {
  const scores: number[] = []
  for (let line = config.blobLowestLine; line <= config.blobHighestLine; line += 1) {
    const index = lowerBound(pitches, line)
    if (index === 0 || index === pitches.length) scores.push(0.0)
    else scores.push(Math.min(line - 0.5 - pitches[index - 1], pitches[index] - line + 0.5, config.blobMaxGap))
  }
  return scores
}

/** For each line, the previous line maximising total minus move cost (linear distance transform). */
export function bestPreviousLines(totals: number[], config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS): number[] {
  const best = totals.map((_, index) => index)
  const value = (previous: number, line: number) => totals[previous] - config.blobLineMoveCost * Math.abs(line - previous)
  for (let line = 1; line < totals.length; line += 1) {
    if (value(best[line - 1], line) > value(best[line], line)) best[line] = best[line - 1]
  }
  for (let line = totals.length - 2; line >= 0; line -= 1) {
    if (value(best[line + 1], line) > value(best[line], line)) best[line] = best[line + 1]
  }
  return best
}

/** Per-beat Viterbi line between lower (left) and upper (right) blobs. Two-hand path of upstream blob_lines. */
export function blobLines(
  notes: SplitNote[],
  ticksPerBeat: number,
  hands = 2,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): BlobLine[] {
  if (hands !== 2) throw new Error('Only the two-hand split path is implemented.')
  if (!notes.length) return []
  let maxStartTick = 0
  for (const note of notes) maxStartTick = Math.max(maxStartTick, note.startTicks)
  const beats = Math.floor(maxStartTick / ticksPerBeat) + 1
  const onsets: number[][] = Array.from({ length: beats }, () => [])
  for (const note of notes) onsets[Math.floor(note.startTicks / ticksPerBeat)].push(note.pitch)

  const beatScores: number[][] = []
  const beatGaps: number[][] = []
  for (let beat = 0; beat < beats; beat += 1) {
    const pitches: number[] = []
    const from = Math.max(0, beat - config.blobContextBeats)
    const to = Math.min(beats - 1, beat + config.blobContextBeats)
    for (let b = from; b <= to; b += 1) {
      for (const pitch of onsets[b]) pitches.push(pitch)
    }
    pitches.sort((a, b) => a - b)
    const scores = lineScores(pitches, config)
    beatGaps.push(scores)
    beatScores.push(scores)
  }

  let totals = beatScores[0].slice()
  const back: number[][] = []
  for (let beat = 1; beat < beats; beat += 1) {
    const scores = beatScores[beat]
    const best = bestPreviousLines(totals, config)
    back.push(best)
    totals = best.map((previous, line) => totals[previous] - config.blobLineMoveCost * Math.abs(line - previous) + scores[line])
  }
  let bestLine = 0
  for (let line = 1; line < totals.length; line += 1) {
    if (totals[line] > totals[bestLine]) bestLine = line
  }
  const path = [bestLine]
  for (let index = back.length - 1; index >= 0; index -= 1) path.push(back[index][path[path.length - 1]])
  path.reverse()
  return path.map((line, beat) => ({
    line: config.blobLowestLine + line,
    clarity: config.blobClearGap > 0 ? Math.min(beatGaps[beat][line], config.blobClearGap) / config.blobClearGap : 0,
  }))
}

/** Two hands: left stays below the line, right stays above it. */
export function blobCost(
  slices: [number[], number[]],
  blob: BlobLine,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): number {
  const [left, right] = slices
  let wrong = 0
  for (const pitch of right) if (pitch < blob.line) wrong += 1
  for (const pitch of left) if (pitch >= blob.line) wrong += 1
  return wrong * config.blobSideCost * blob.clarity
}

export function splitCost(
  slices: [number[], number[]],
  onset: number,
  state: SplitState,
  blob: BlobLine,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): number {
  let cost = handCost(slices[0], onset, state.pitch[0], state.onset[0], state.run[0], config)
  cost += handCost(slices[1], onset, state.pitch[1], state.onset[1], state.run[1], config)
  cost += registerCost(slices[0], slices[1], config)
  return cost + blobCost(slices, blob, config)
}

export function nextState(
  state: SplitState,
  slices: [number[], number[]],
  onset: number,
  cost: number,
  cuts: number[],
  parent: SplitState | null,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): SplitState {
  const pitch: [number | null, number | null] = [state.pitch[0], state.pitch[1]]
  const onsetState: [number | null, number | null] = [state.onset[0], state.onset[1]]
  const run: [number, number] = [state.run[0], state.run[1]]
  for (let hand = 0; hand < 2; hand += 1) {
    const pitches = slices[hand]
    if (pitches.length) {
      pitch[hand] = sumPitches(pitches) / pitches.length
      run[hand] = nextRunLength(pitches, onset, state.onset[hand], state.run[hand], config)
      onsetState[hand] = onset
    }
  }
  return { pitch, onset: onsetState, run, cost: state.cost + cost, cuts, parent }
}
/** itertools.combinations_with_replacement(range(size + 1), hands - 1). */
export function cutOptions(size: number, hands = 2): number[][] {
  if (hands < 2) return [[]]
  const result: number[][] = []
  const current: number[] = []
  const choose = (start: number, remaining: number) => {
    if (remaining === 0) {
      result.push(current.slice())
      return
    }
    for (let value = start; value <= size; value += 1) {
      current.push(value)
      choose(value, remaining - 1)
      current.pop()
    }
  }
  choose(0, hands - 1)
  return result
}

function buildSplitOptions(pitches: number[]): SplitOption[] {
  return cutOptions(pitches.length, 2).map((cuts) => {
    const cut = cuts[0]
    return { cuts, slices: [pitches.slice(0, cut), pitches.slice(cut)] }
  })
}

/** Beam search over onset groups; each cut divides sorted pitches into contiguous left/right slices. */
export function searchSplits(
  groups: SplitNote[][],
  hands: number,
  blobs: BlobLine[],
  ticksPerBeat: number,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): number[][] {
  if (hands !== 2) throw new Error('Only the two-hand split path is implemented.')
  if (!groups.length) return []
  let beam: SplitState[] = [{
    pitch: [null, null],
    onset: [null, null],
    run: [0, 0],
    cost: 0.0,
    cuts: null,
    parent: null,
  }]
  for (const group of groups) {
    const pitches = group.map((note) => note.pitch).sort((a, b) => a - b)
    const onset = group[0].startSeconds
    const tick = group[0].startTicks
    const blob = blobs[Math.floor(tick / ticksPerBeat)]
    const options = buildSplitOptions(pitches)
    const candidates: SplitState[] = []
    for (const state of beam) {
      for (const option of options) {
        const cost = splitCost(option.slices, onset, state, blob, config)
        candidates.push(nextState(state, option.slices, onset, cost, option.cuts, state, config))
      }
    }
    candidates.sort((a, b) => a.cost - b.cost)
    beam = candidates.slice(0, config.beamWidth)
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

/** Assign each onset group's sorted pitches to contiguous low-to-high hand slices. */
export function assignGroups(
  groups: SplitNote[][],
  hands: number,
  blobs: BlobLine[],
  ticksPerBeat: number,
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): void {
  if (hands !== 2) throw new Error('Only the two-hand split path is implemented.')
  const names: Hand[] = ['left', 'right']
  const cutsPerGroup = searchSplits(groups, hands, blobs, ticksPerBeat, config)
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const cuts = cutsPerGroup[groupIndex] ?? []
    const ordered = groups[groupIndex].slice().sort((a, b) => a.pitch - b.pitch)
    for (let index = 0; index < ordered.length; index += 1) {
      let handIndex = 0
      for (const cut of cuts) if (index >= cut) handIndex += 1
      ordered[index].hand = names[Math.min(handIndex, names.length - 1)]
    }
  }
}

export function summarizeGroups(
  groups: SplitNote[][],
  config: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): { wideSpanGroups: number; fastRunChords: number } {
  let wideSpanGroups = 0
  let fastRunChords = 0
  const lastOnset: Record<Hand, number | null> = { left: null, right: null }
  const runLength: Record<Hand, number> = { left: 0, right: 0 }
  for (const group of groups) {
    const onset = group[0].startSeconds
    let wide = false
    for (const hand of ['left', 'right'] as const) {
      const pitches = group.filter((note) => note.hand === hand).map((note) => note.pitch)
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

/**
 * Split notes into two hands using the upstream algorithm. Only `channel` is changed on returned
 * notes; pitch, start/end, velocity, count, order and the original ParsedMidi/pedal are untouched.
 */
export function splitHandsTwoWay(
  performance: ParsedMidi,
  inputNotes: MidiNoteEvent[] = performance.notes,
  configInput: Partial<HandSplitOptions> = DEFAULT_HAND_SPLIT_OPTIONS,
): HandSplitResult {
  if (!inputNotes.length) {
    return { notes: [], stats: { left: 0, right: 0, onsetGroups: 0, wideSpanGroups: 0, fastRunChords: 0 } }
  }
  const config = normalizeHandSplitOptions(configInput)
  const timeline = buildMidiTimeline(performance)
  const notes = collectSplitNotes(inputNotes, timeline)
  const groups = groupNotes(notes, config)
  const blobs = blobLines(notes, timeline.ppq, 2, config)
  assignGroups(groups, 2, blobs, timeline.ppq, config)
  const handBySource = new Map<MidiNoteEvent, Hand>()
  for (const note of notes) if (note.hand) handBySource.set(note.source, note.hand)
  const output = inputNotes.map((note) => {
    const hand = handBySource.get(note)
    return {
      ...note,
      channel: hand === 'left' ? LEFT_HAND_CHANNEL : hand === 'right' ? RIGHT_HAND_CHANNEL : note.channel,
    }
  })
  let left = 0
  let right = 0
  for (const note of notes) {
    if (note.hand === 'left') left += 1
    else if (note.hand === 'right') right += 1
  }
  const summary = summarizeGroups(groups, config)
  return {
    notes: output,
    stats: { left, right, onsetGroups: groups.length, ...summary },
  }
}
