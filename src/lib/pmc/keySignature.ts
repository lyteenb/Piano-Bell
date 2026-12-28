import { buildMidiTimeline, secondsToTick, tickToSeconds } from '../handSplit.ts'
import type { KeySignatureEvent, KeySignatureSegmentSummary, MidiNoteEvent, ParsedMidi } from '../types.ts'
import { barBeatsOfMidi } from './meter.ts'

export const DEFAULT_KEY_CHANGE_COST = 4
const MAJOR_STEPS = [0, 2, 4, 5, 7, 9, 11] as const

// Exact upstream circle-of-fifths order (controls tie-breaking).
export const KEY_SIGNATURES: ReadonlyArray<readonly [string, number]> = [
  ['C', 0], ['G', 7], ['D', 2], ['A', 9], ['E', 4], ['B', 11],
  ['F#', 6], ['Db', 1], ['Ab', 8], ['Eb', 3], ['Bb', 10], ['F', 5],
]

const KEY_SCALES: ReadonlyArray<ReadonlySet<number>> = KEY_SIGNATURES.map(
  ([, tonic]) => new Set(MAJOR_STEPS.map((step) => (tonic + step) % 12)),
)

export function countAccidentals(pitchCounts: number[], keyIndex: number): number {
  const scale = KEY_SCALES[keyIndex]
  let total = 0
  for (let pc = 0; pc < 12; pc++) {
    if (!scale.has(pc)) total += pitchCounts[pc]
  }
  return total
}

export function barVotes(counts: number[][]): number[][] {
  return counts.map((bar) => {
    const costs = KEY_SIGNATURES.map((_, keyIndex) => countAccidentals(bar, keyIndex))
    let fewest = costs[0]
    for (let i = 1; i < costs.length; i++) if (costs[i] < fewest) fewest = costs[i]
    return costs.map((cost) => (cost === fewest ? 0 : 1))
  })
}

export function chooseKeySignatures(costs: number[][], changeCost = DEFAULT_KEY_CHANGE_COST): number[] {
  if (!costs.length) return []
  const keyCount = KEY_SIGNATURES.length
  let totals = [...costs[0]]
  const back: number[][] = []
  for (let b = 1; b < costs.length; b++) {
    let bestPrevious = 0
    for (let k = 1; k < keyCount; k++) {
      if (totals[k] < totals[bestPrevious]) bestPrevious = k
    }
    const stepBack = new Array<number>(keyCount)
    const nextTotals = new Array<number>(keyCount)
    for (let k = 0; k < keyCount; k++) {
      const stay = totals[k]
      const move = totals[bestPrevious] + changeCost
      const prev = stay <= move ? k : bestPrevious
      stepBack[k] = prev
      nextTotals[k] = (stay <= move ? stay : move) + costs[b][k]
    }
    back.push(stepBack)
    totals = nextTotals
  }
  let bestEnd = 0
  for (let k = 1; k < keyCount; k++) {
    if (totals[k] < totals[bestEnd]) bestEnd = k
  }
  const path = [bestEnd]
  for (let i = back.length - 1; i >= 0; i--) {
    path.push(back[i][path[path.length - 1]])
  }
  path.reverse()
  return path
}

export interface KeySignatureDetectionResult {
  events: KeySignatureEvent[]
  segments: KeySignatureSegmentSummary[]
}

/** Detect per-bar major key signatures using exact upstream Viterbi voting. */
export function detectKeySignatures(
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'>,
  notes: MidiNoteEvent[],
  changeCost = DEFAULT_KEY_CHANGE_COST,
): KeySignatureDetectionResult {
  if (!notes.length) return { events: [], segments: [] }
  const timeline = buildMidiTimeline(midi)
  const barTicks = Math.max(1, Math.round(timeline.ppq * barBeatsOfMidi(midi)))
  const onsets = notes.map((n) => ({
    tick: secondsToTick(n.start, timeline),
    pitch: n.pitch,
  }))
  let minTick = onsets[0].tick
  for (let i = 1; i < onsets.length; i++) if (onsets[i].tick < minTick) minTick = onsets[i].tick
  const firstBar = Math.floor(minTick / barTicks)
  const counts: number[][] = []
  for (const onset of onsets) {
    const index = Math.floor(onset.tick / barTicks) - firstBar
    while (counts.length <= index) counts.push(new Array<number>(12).fill(0))
    counts[index][((onset.pitch % 12) + 12) % 12] += 1
  }
  if (!counts.length) return { events: [], segments: [] }
  const path = chooseKeySignatures(barVotes(counts), changeCost)
  const segments: KeySignatureSegmentSummary[] = []
  let lastKeyIndex = -1
  for (let i = 0; i < path.length; i++) {
    const keyIndex = path[i]
    const barTotal = counts[i].reduce((sum, v) => sum + v, 0)
    const acc = countAccidentals(counts[i], keyIndex)
    if (segments.length > 0 && lastKeyIndex === keyIndex) {
      segments[segments.length - 1].notes += barTotal
      segments[segments.length - 1].accidentals += acc
      continue
    }
    const bar = firstBar + i
    const tick = segments.length === 0 ? 0 : bar * barTicks
    segments.push({
      bar: segments.length === 0 ? 1 : bar + 1,
      key: KEY_SIGNATURES[keyIndex][0],
      tick,
      notes: barTotal,
      accidentals: acc,
    })
    lastKeyIndex = keyIndex
  }
  const events: KeySignatureEvent[] = segments.map((seg) => ({
    tick: seg.tick,
    key: seg.key,
    time: tickToSeconds(seg.tick, timeline),
  }))
  return { events, segments }
}
