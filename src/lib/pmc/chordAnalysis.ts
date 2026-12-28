import { buildMidiTimeline, secondsToTick, tickToSeconds } from '../handSplit.ts'
import type { MidiNoteEvent, ParsedMidi } from '../types.ts'
import { barBeatsOfMidi } from './meter.ts'

export const NO_CHORD = 'N.C.'
const KEY_PITCHES = [0, 2, 4, 5, 7, 9, 11] as const
const CHORD_KIND_ENTRIES: ReadonlyArray<readonly [string, readonly number[]]> = [
  ['', [0, 4, 7]],
  ['m', [0, 3, 7]],
  ['+', [0, 4, 8]],
  ['dim', [0, 3, 6]],
  ['7', [0, 4, 7, 10]],
  ['maj7', [0, 4, 7, 11]],
  ['m7', [0, 3, 7, 10]],
  ['m7b5', [0, 3, 6, 10]],
]

const CHORDS: ReadonlyArray<typeof NO_CHORD | readonly [number, string, readonly number[]]> = [
  NO_CHORD,
  ...Array.from({ length: 12 }, (_, root) =>
    CHORD_KIND_ENTRIES.map(([kind, offsets]) => [root, kind, offsets.map((o) => (root + o) % 12)] as const),
  ).flat(),
]

const FRAMES_PER_BEAT = 2
const PICKUP_TOLERANCE_BEATS = 0.25
const CHORD_NOTE_CONCENTRATION = 10.0
const BASS_WEIGHT = 2
const PEDAL_TAIL_WEIGHT = 0.5
const PEDAL_TAIL_BEATS = 2
const BASS_ROOT_BONUS = 3.0
const BASS_TONE_BONUS = 1.0
const CHANGE_PROB = 0.02
const ONSET_CHANGE_PROB = 0.3
const ONSET_WINDOW_SECONDS = 0.05
const CHORD_ONSET_PITCHES = 3
const BASS_LIMIT = 60
const BASS_MIN_SHARE = 1 / 8
const MIN_WEIGHT_RATIO = 0.2
const MAX_PITCH_CLASSES = 6
const MIN_PITCH_CLASSES = 3
const CANDIDATE_COUNT = 3
const SLASH_PENALTY = 5
const DROPPED_PITCH_PENALTY = 4

const QUALITY_ORDER = [
  '', 'm', '7', 'maj7', 'm7', 'sus4', 'sus2', '6', 'm6', 'add9', 'madd9', '9', 'maj9', 'm9', '11', 'm11',
  '7sus4', 'dim', 'm7b5', 'dim7', 'aug', '5',
] as const

const CHORD_TEMPLATES: ReadonlyArray<{ quality: string; intervals: readonly number[] }> = [
  { quality: '', intervals: [0, 4, 7] },
  { quality: 'm', intervals: [0, 3, 7] },
  { quality: '7', intervals: [0, 4, 7, 10] },
  { quality: 'maj7', intervals: [0, 4, 7, 11] },
  { quality: 'm7', intervals: [0, 3, 7, 10] },
  { quality: 'sus4', intervals: [0, 5, 7] },
  { quality: 'sus2', intervals: [0, 2, 7] },
  { quality: '6', intervals: [0, 4, 7, 9] },
  { quality: 'm6', intervals: [0, 3, 7, 9] },
  { quality: 'add9', intervals: [0, 2, 4, 7] },
  { quality: 'madd9', intervals: [0, 2, 3, 7] },
  { quality: '9', intervals: [0, 2, 4, 7, 10] },
  { quality: 'maj9', intervals: [0, 2, 4, 7, 11] },
  { quality: 'm9', intervals: [0, 2, 3, 7, 10] },
  { quality: '11', intervals: [0, 2, 5, 7, 10] },
  { quality: '11', intervals: [0, 4, 5, 7, 10] },
  { quality: '11', intervals: [0, 2, 4, 5, 7, 10] },
  { quality: 'm11', intervals: [0, 3, 5, 7, 10] },
  { quality: 'm11', intervals: [0, 2, 3, 5, 10] },
  { quality: 'm11', intervals: [0, 2, 3, 5, 7, 10] },
  { quality: '7sus4', intervals: [0, 5, 7, 10] },
  { quality: 'dim', intervals: [0, 3, 6] },
  { quality: 'm7b5', intervals: [0, 3, 6, 10] },
  { quality: 'dim7', intervals: [0, 3, 6, 9] },
  { quality: 'aug', intervals: [0, 4, 8] },
  { quality: '5', intervals: [0, 7] },
]

const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const
const FLAT_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'] as const
const FLAT_KEYS = new Set([5, 10, 3, 8, 1])
const KIND_NAMES: Record<string, string> = { '+': 'aug' }

export interface ChordSegment {
  startTick: number
  endTick: number
  start: number
  end: number
  bar: number
  beat: number
  name: string
  candidates: string[]
  bass: string
  pitchClasses: string[]
}

interface AnalyzedNote {
  startTick: number
  endTick: number
  start: number
  pitch: number
  soundEndTick: number
}

function buildPedalIntervals(
  pedal: Array<{ time: number; value: number }>,
  timeline: ReturnType<typeof buildMidiTimeline>,
): Array<[number, number]> {
  const sorted = [...pedal].sort((a, b) => a.time - b.time)
  const intervals: Array<[number, number]> = []
  let startTick: number | null = null
  for (const ev of sorted) {
    const tick = secondsToTick(ev.time, timeline)
    const down = ev.value >= 64
    if (down && startTick === null) startTick = tick
    else if (!down && startTick !== null) {
      intervals.push([startTick, tick])
      startTick = null
    }
  }
  return intervals
}

function buildAnalyzedNotes(
  notes: MidiNoteEvent[],
  pedal: Array<{ time: number; value: number }>,
  timeline: ReturnType<typeof buildMidiTimeline>,
): AnalyzedNote[] {
  const intervals = buildPedalIntervals(pedal, timeline)
  const starts = intervals.map(([s]) => s)
  const soundEnd = (tick: number) => {
    let lo = 0
    let hi = starts.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (starts[mid] <= tick) lo = mid + 1
      else hi = mid
    }
    const idx = lo - 1
    return idx >= 0 ? Math.max(tick, intervals[idx][1]) : tick
  }
  const out: AnalyzedNote[] = []
  for (const n of notes) {
    const st = secondsToTick(n.start, timeline)
    const en = secondsToTick(n.end, timeline)
    if (en > st) {
      out.push({ startTick: st, endTick: en, start: n.start, pitch: n.pitch, soundEndTick: soundEnd(en) })
    }
  }
  out.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch)
  return out
}

function inferKeyChordsFast(
  pitchVectors: Float32Array, // frameCount * 12
  frameCount: number,
  changeProbs: number[],
  bassClasses: Array<number | null>,
  keyChangeProb = 0.001,
  outOfKeyProb = 0.01,
  concentration = CHORD_NOTE_CONCENTRATION,
  bassRootBonus = BASS_ROOT_BONUS,
  bassToneBonus = BASS_TONE_BONUS,
): Array<[number, number]> {
  if (frameCount === 0) return []
  const C = CHORDS.length // 97
  const K = 12
  const S = K * C

  // Key-chord distribution (12 x 97)
  const dist = new Float64Array(S)
  const logDist = new Float32Array(S)
  for (let k = 0; k < K; k++) {
    const keySet = new Set(KEY_PITCHES.map((o) => (k + o) % 12))
    let rowSum = 0
    dist[k * C + 0] = 1.0 // NO_CHORD has in_key=0, out_of_key=0 -> 1.0
    rowSum += 1.0
    for (let c = 1; c < C; c++) {
      const pcs = (CHORDS[c] as readonly [number, string, readonly number[]])[2]
      let inK = 0
      let outK = 0
      for (const pc of pcs) {
        if (keySet.has(pc)) inK++
        else outK++
      }
      const p = Math.pow(1 - outOfKeyProb, inK) * Math.pow(outOfKeyProb, outK)
      dist[k * C + c] = p
      rowSum += p
    }
    for (let c = 0; c < C; c++) {
      dist[k * C + c] /= rowSum
      logDist[k * C + c] = Math.log(dist[k * C + c])
    }
  }

  // Unit chord pitch vectors (97 x 12)
  const chordVecs = new Float32Array(C * 12)
  for (let c = 1; c < C; c++) {
    const pcs = (CHORDS[c] as readonly [number, string, readonly number[]])[2]
    const norm = Math.sqrt(pcs.length)
    for (const pc of pcs) chordVecs[c * 12 + pc] = 1 / norm
  }

  // Frame log-likelihoods (frameCount x 97)
  const frameLoglik = new Float32Array(frameCount * C)
  for (let f = 0; f < frameCount; f++) {
    const pvOff = f * 12
    const flOff = f * C
    const bass = bassClasses[f]
    for (let c = 1; c < C; c++) {
      let dot = 0
      const cvOff = c * 12
      for (let pc = 0; pc < 12; pc++) dot += pitchVectors[pvOff + pc] * chordVecs[cvOff + pc]
      let ll = concentration * dot
      if (bass !== null) {
        const pcs = (CHORDS[c] as readonly [number, string, readonly number[]])[2]
        if (bass === pcs[0]) ll += bassRootBonus
        else if (pcs.includes(bass)) ll += bassToneBonus
      }
      frameLoglik[flOff + c] = ll
    }
  }

  // Cache same-key transition log-probs per distinct changeProb (only 2 values: 0.02 and 0.3!)
  const sameKeyTransCache = new Map<number, { logStay: number; logChange: Float32Array }>()
  const logKeyChangeBase = Math.log(keyChangeProb / 11)

  const getSameKeyTrans = (prob: number) => {
    let cached = sameKeyTransCache.get(prob)
    if (cached) return cached
    const logStay = Math.log((1 - keyChangeProb) * (1 - prob))
    const logChange = new Float32Array(K * C * C)
    const prefix = (1 - keyChangeProb) * prob
    const invCm1 = 1 / (C - 1)
    for (let k = 0; k < K; k++) {
      const kOff = k * C * C
      const dOff = k * C
      for (let c1 = 0; c1 < C; c1++) {
        const prevTerm = dist[dOff + c1] * invCm1
        const rowOff = kOff + c1 * C
        for (let c2 = 0; c2 < C; c2++) {
          logChange[rowOff + c2] = Math.log(prefix * (dist[dOff + c2] + prevTerm))
        }
      }
    }
    cached = { logStay, logChange }
    sameKeyTransCache.set(prob, cached)
    return cached
  }

  let loglik = new Float32Array(S)
  const negLog12 = -Math.log(12)
  for (let k = 0; k < K; k++) {
    for (let c = 0; c < C; c++) {
      loglik[k * C + c] = negLog12 + logDist[k * C + c] + frameLoglik[c]
    }
  }

  const paths = new Int32Array(frameCount * S)
  const keyMaxVal = new Float32Array(K)
  const keyMaxIdx = new Int32Array(K)

  for (let f = 1; f < frameCount; f++) {
    const prob = changeProbs[f - 1]
    const { logStay, logChange } = getSameKeyTrans(prob)

    // Precompute best state inside each key (for O(1) cross-key transitions!)
    let top1Key = 0
    let top1Val = -Infinity
    let top2Key = 1
    let top2Val = -Infinity
    for (let k = 0; k < K; k++) {
      let bestV = -Infinity
      let bestS = k * C
      const base = k * C
      for (let c = 0; c < C; c++) {
        const v = loglik[base + c]
        if (v > bestV) {
          bestV = v
          bestS = base + c
        }
      }
      keyMaxVal[k] = bestV
      keyMaxIdx[k] = bestS
      if (bestV > top1Val) {
        top2Val = top1Val
        top2Key = top1Key
        top1Val = bestV
        top1Key = k
      } else if (bestV > top2Val) {
        top2Val = bestV
        top2Key = k
      }
    }

    const nextLoglik = new Float32Array(S)
    const fOff = f * C
    const pOff = f * S
    for (let k = 0; k < K; k++) {
      const otherKey = k === top1Key ? top2Key : top1Key
      const otherBestVal = keyMaxVal[otherKey]
      const otherBestState = keyMaxIdx[otherKey]
      const kOff = k * C
      const tKeyOff = k * C * C
      for (let c2 = 0; c2 < C; c2++) {
        // Cross-key candidate
        let bestVal = otherBestVal + logKeyChangeBase + logDist[kOff + c2]
        let bestPrev = otherBestState
        // Same-key candidates
        for (let c1 = 0; c1 < C; c1++) {
          const trans = c1 === c2 ? logStay : logChange[tKeyOff + c1 * C + c2]
          const val = loglik[kOff + c1] + trans
          if (val > bestVal) {
            bestVal = val
            bestPrev = kOff + c1
          }
        }
        paths[pOff + kOff + c2] = bestPrev
        nextLoglik[kOff + c2] = bestVal + frameLoglik[fOff + c2]
      }
    }
    loglik = nextLoglik
  }

  let bestFinal = 0
  for (let s = 1; s < S; s++) if (loglik[s] > loglik[bestFinal]) bestFinal = s
  const result = new Array<[number, number]>(frameCount)
  let cur = bestFinal
  for (let f = frameCount - 1; f >= 0; f--) {
    result[f] = [Math.floor(cur / C), cur % C]
    if (f > 0) cur = paths[f * S + cur]
  }
  return result
}

function detectChordsForSet(pcs: number[], names: readonly string[]): string[] {
  const unique = Array.from(new Set(pcs))
  const bassPc = pcs[0]
  const matches: Array<{ name: string; rank: number }> = []
  for (let root = 0; root < 12; root++) {
    const rel = unique.map((pc) => (pc - root + 12) % 12).sort((a, b) => a - b)
    for (let qIdx = 0; qIdx < CHORD_TEMPLATES.length; qIdx++) {
      const tpl = CHORD_TEMPLATES[qIdx]
      if (tpl.intervals.length !== rel.length) continue
      let same = true
      for (let i = 0; i < rel.length; i++) {
        if (rel[i] !== tpl.intervals[i]) {
          same = false
          break
        }
      }
      if (!same) continue
      const slash = bassPc !== root ? `/${names[bassPc]}` : ''
      const name = `${names[root]}${tpl.quality}${slash}`
      const rank = qIdx + (slash ? SLASH_PENALTY : 0)
      matches.push({ name, rank })
    }
  }
  matches.sort((a, b) => a.rank - b.rank)
  return matches.slice(0, CANDIDATE_COUNT).map((m) => m.name)
}

function nameChord(
  pcSets: number[][],
  inferredRoot: number,
  inferredKind: string,
  names: readonly string[],
  bassPitch: number,
): { candidates: string[]; chosenIndex: number | null } {
  const scored = new Map<string, { score: number; dropped: number }>()
  for (let dropped = 0; dropped < pcSets.length; dropped++) {
    const found = detectChordsForSet(pcSets[dropped], names)
    for (const name of found) {
      const m = /^([A-G][#b]?)(.*?)(?:\/([A-G][#b]?))?$/.exec(name)
      if (!m) continue
      const rootName = m[1]
      const rootIdx = names.indexOf(rootName)
      if (rootIdx !== inferredRoot) continue
      const quality = m[2]
      const bass = m[3]
      const qRank = QUALITY_ORDER.indexOf(quality as (typeof QUALITY_ORDER)[number])
      const score = (qRank >= 0 ? qRank : 2 * QUALITY_ORDER.length) + (bass ? SLASH_PENALTY : 0) + DROPPED_PITCH_PENALTY * dropped
      const prev = scored.get(name)
      if (!prev || score < prev.score) scored.set(name, { score, dropped })
    }
  }
  const ranked = [...scored.entries()].sort((a, b) => a[1].score - b[1].score)
  if (ranked.length) {
    return {
      candidates: ranked.slice(0, CANDIDATE_COUNT).map(([name]) => name),
      chosenIndex: ranked[0][1].dropped,
    }
  }
  const fallbackName = `${names[inferredRoot]}${KIND_NAMES[inferredKind] ?? inferredKind}${bassPitch % 12 !== inferredRoot ? `/${names[bassPitch % 12]}` : ''}`
  return { candidates: [fallbackName], chosenIndex: null }
}

/** Exact upstream chord_analysis HMM + chord naming in pure TypeScript. */
export function analyzeChords(
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'>,
  inputNotes: MidiNoteEvent[],
  pedal: Array<{ time: number; value: number }> = [],
): ChordSegment[] {
  if (!inputNotes.length) return []
  const timeline = buildMidiTimeline(midi)
  const notes = buildAnalyzedNotes(inputNotes, pedal, timeline)
  if (!notes.length) return []

  const frameTicks = timeline.ppq / FRAMES_PER_BEAT
  let songEndTick = 0
  for (const n of notes) if (n.soundEndTick > songEndTick) songEndTick = n.soundEndTick
  const frameCount = Math.ceil(songEndTick / frameTicks)
  const beatsPerBar = barBeatsOfMidi(midi)
  const barTicks = beatsPerBar * timeline.ppq
  const firstTick = notes[0].startTick
  const nearestBar = Math.round(firstTick / barTicks) * barTicks
  const firstBar = Math.abs(firstTick - nearestBar) <= PICKUP_TOLERANCE_BEATS * timeline.ppq
    ? nearestBar
    : Math.ceil(firstTick / barTicks) * barTicks
  const startFrame = Math.round(firstBar / frameTicks)
  if (startFrame >= frameCount) return []

  const winFrames = frameCount - startFrame
  // Build frame pitch vectors
  const pitchVectors = new Float32Array(winFrames * 12)
  const addWeighted = (st: number, en: number, pitch: number, weight: number) => {
    const fStart = Math.max(0, Math.floor(st / frameTicks) - startFrame)
    const fEnd = Math.min(winFrames, Math.ceil(en / frameTicks) - startFrame)
    const pc = ((pitch % 12) + 12) % 12
    for (let f = fStart; f < fEnd; f++) {
      const f0 = (startFrame + f) * frameTicks
      const f1 = f0 + frameTicks
      const overlap = Math.min(en, f1) - Math.max(st, f0)
      if (overlap > 0) pitchVectors[f * 12 + pc] += overlap * weight
    }
  }
  for (const n of notes) {
    const w = n.pitch < BASS_LIMIT ? BASS_WEIGHT : 1
    addWeighted(n.startTick, n.endTick, n.pitch, w)
    const tailEnd = Math.min(n.soundEndTick, n.endTick + PEDAL_TAIL_BEATS * timeline.ppq)
    if (tailEnd > n.endTick) addWeighted(n.endTick, tailEnd, n.pitch, w * PEDAL_TAIL_WEIGHT)
  }
  for (let f = 0; f < winFrames; f++) {
    let normSq = 0
    const off = f * 12
    for (let pc = 0; pc < 12; pc++) normSq += pitchVectors[off + pc] * pitchVectors[off + pc]
    if (normSq > 0) {
      const inv = 1 / Math.sqrt(normSq)
      for (let pc = 0; pc < 12; pc++) pitchVectors[off + pc] *= inv
    }
  }

  // Change probabilities
  const allChangeProbs = new Array<number>(Math.max(0, frameCount - 1)).fill(CHANGE_PROB)
  const groups: AnalyzedNote[][] = []
  for (const n of notes) {
    const last = groups[groups.length - 1]
    if (last && n.start - last[0].start <= ONSET_WINDOW_SECONDS) last.push(n)
    else groups.push([n])
  }
  let sounding: AnalyzedNote[] = []
  for (const g of groups) {
    const start = g[0].startTick
    sounding = sounding.filter((n) => n.soundEndTick > start)
    const pcs = new Set<number>(g.map((n) => n.pitch))
    let lowest = Infinity
    for (const p of pcs) if (p < lowest) lowest = p
    const newBass = lowest < BASS_LIMIT && sounding.every((n) => lowest < n.pitch)
    sounding.push(...g)
    if (pcs.size >= CHORD_ONSET_PITCHES || newBass) {
      const frame = Math.round(start / frameTicks)
      if (frame > 0 && frame < frameCount) allChangeProbs[frame - 1] = ONSET_CHANGE_PROB
    }
  }
  const winChangeProbs = allChangeProbs.slice(startFrame, frameCount - 1)

  // Frame basses
  const allBasses = new Array<number | null>(frameCount).fill(null)
  for (const n of notes) {
    if (n.pitch >= BASS_LIMIT) continue
    const f0 = Math.floor(n.startTick / frameTicks)
    const f1 = Math.min(frameCount, Math.ceil(n.endTick / frameTicks))
    for (let f = Math.max(0, f0); f < f1; f++) {
      if (allBasses[f] === null || n.pitch < allBasses[f]!) allBasses[f] = n.pitch
    }
  }
  const winBasses = allBasses.slice(startFrame, frameCount).map((p) => (p === null ? null : ((p % 12) + 12) % 12))

  const keyChords = inferKeyChordsFast(pitchVectors, winFrames, winChangeProbs, winBasses)

  // Collapse runs
  const runs: Array<{ first: number; end: number; key: number; chordIdx: number }> = []
  for (let f = 0; f < keyChords.length; f++) {
    const [key, chordIdx] = keyChords[f]
    const last = runs[runs.length - 1]
    if (last && last.chordIdx === chordIdx) last.end = f + 1
    else runs.push({ first: f, end: f + 1, key, chordIdx })
  }

  const segments: ChordSegment[] = []
  let cursor = 0
  let active: typeof notes = []
  for (const run of runs) {
    if (run.chordIdx === 0) continue // NO_CHORD
    const stTick = Math.round((run.first + startFrame) * frameTicks)
    const enTick = Math.min(Math.round((run.end + startFrame) * frameTicks), songEndTick)
    if (enTick <= stTick) continue

    const weights = new Map<number, number>()
    const pitchSpans = new Map<number, number>()
    while (cursor < notes.length && notes[cursor].startTick < enTick) active.push(notes[cursor++])
    active = active.filter(n => n.soundEndTick > stTick)
    for (const n of active) {
      const overlap = Math.min(n.soundEndTick, enTick) - Math.max(n.startTick, stTick)
      if (overlap > 0) {
        const pc = ((n.pitch % 12) + 12) % 12
        weights.set(pc, (weights.get(pc) ?? 0) + overlap)
        pitchSpans.set(n.pitch, (pitchSpans.get(n.pitch) ?? 0) + overlap)
      }
    }
    if (!pitchSpans.size) continue
    const len = enTick - stTick
    let bass: number | null = null
    for (const [pitch, span] of pitchSpans.entries()) {
      if (span >= len * BASS_MIN_SHARE && (bass === null || pitch < bass)) bass = pitch
    }
    if (bass === null) bass = Math.min(...pitchSpans.keys())

    const strongest = Math.max(...weights.values())
    const bassPc = ((bass % 12) + 12) % 12
    const ranked = [...weights.entries()]
      .filter(([pc, w]) => pc !== bassPc && w >= strongest * MIN_WEIGHT_RATIO)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_PITCH_CLASSES - 1)
      .map(([pc]) => pc)
    const pcSets: number[][] = []
    for (let count = ranked.length; count >= Math.min(MIN_PITCH_CLASSES - 1, ranked.length); count--) {
      const sub = ranked.slice(0, count).sort((a, b) => ((a - bassPc + 12) % 12) - ((b - bassPc + 12) % 12))
      pcSets.push([bassPc, ...sub])
    }
    if (!pcSets.length) pcSets.push([bassPc])

    const names = FLAT_KEYS.has(run.key) ? FLAT_NAMES : SHARP_NAMES
    const chordEntry = CHORDS[run.chordIdx] as readonly [number, string, readonly number[]]
    const { candidates, chosenIndex } = nameChord(pcSets, chordEntry[0], chordEntry[1], names, bass)
    const tones = chosenIndex !== null
      ? pcSets[chosenIndex].map((pc) => names[pc])
      : chordEntry[2].map((pc) => names[pc])

    const beats = Math.floor((stTick / timeline.ppq) * 100 + 1e-6) / 100
    segments.push({
      startTick: stTick,
      endTick: enTick,
      start: tickToSeconds(stTick, timeline),
      end: tickToSeconds(enTick, timeline),
      bar: Math.floor(beats / beatsPerBar) + 1,
      beat: Math.round(((beats % beatsPerBar) + 1) * 100) / 100,
      name: candidates[0],
      candidates,
      bass: names[bassPc],
      pitchClasses: tones,
    })
  }
  return segments
}
