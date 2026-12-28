import { buildMidiTimeline, HAND_CHANNELS, secondsToTick, tickToSeconds } from '../handSplit.ts'
import type { GlissOptions, GlissRunSummary, HandName, MidiNoteEvent, ParsedMidi } from '../types.ts'
import { barBeatsOfMidi } from './meter.ts'

const WHITE_KEYS = [0, 2, 4, 5, 7, 9, 11] as const
const BLACK_KEYS = [1, 3, 6, 8, 10] as const
const MAJOR_STEPS = [0, 2, 4, 5, 7, 9, 11] as const
const NOTE_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'] as const
const CORRECTED_SCALES = new Set(['white', 'black'])

const MIN_SEED_SECONDS = 0.08
const MAX_SEED_SECONDS = 3.0
const MIN_CENTER_PITCH = 60
const MIN_TOP_PITCH = 72
const LINE_TOLERANCE = 1.0
const GROW_TOLERANCE = 2.0
const CLAIM_LATE_TOLERANCE = 5.0
const CLAIM_EARLY_TOLERANCE = 2.0
const MAX_END_GAP_RATIO = 2.0
const MAX_END_NOTES = 2
const END_CHORD_NOTES = 2
const END_CHORD_SECONDS = 0.015
const REPEAT_BEATS = 2.0
const REPEAT_GROUP_SECONDS = 0.03
const REPEAT_MIN_PITCHES = 2
const MAX_LENGTH_BEATS = 0.25
const SPLIT_PITCH = 60

interface GlissNoteRef {
  note: MidiNoteEvent
  startTicks: number
  endTicks: number
}

export interface DetectedGlissRun {
  members: GlissNoteRef[]
  direction: 1 | -1
  scaleName: string
  scale: readonly number[]
  degreeScale: readonly number[]
  lowDegree: number
  highDegree: number
  startSeconds: number
  endSeconds: number
  startTick: number
  endTick: number
  startPitch: number
  repeated: number
  hand: HandName | null
}

export interface GlissExtraction {
  remainingNotes: MidiNoteEvent[]
  runs: DetectedGlissRun[]
  rejectedCount: number
}

function majorScale(root: number): number[] {
  return MAJOR_STEPS.map((s) => (root + s) % 12).sort((a, b) => a - b)
}

function scaleCandidates(): Array<[string, readonly number[]]> {
  const scales: Array<[string, readonly number[]]> = [
    ['white', WHITE_KEYS],
    ['black', BLACK_KEYS],
  ]
  for (let root = 1; root < 12; root++) {
    scales.push([`${NOTE_NAMES[root]} major`, majorScale(root)])
  }
  return scales
}

function blackWithGaps(scale: readonly number[]): boolean {
  const s = new Set(scale)
  return BLACK_KEYS.every((b) => s.has(b)) && s.size > BLACK_KEYS.length
}

function scaleDegree(pitch: number, scale: readonly number[]): number | null {
  const pc = ((pitch % 12) + 12) % 12
  const idx = scale.indexOf(pc)
  return idx >= 0 ? Math.floor(pitch / 12) * scale.length + idx : null
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

interface SeedLine {
  covered: number
  firstTime: number
  lastTime: number
  firstDegree: number
  lastDegree: number
}

function lowerBound(arr: number[], target: number): number {
  let lo = 0
  let hi = arr.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (arr[mid] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

function seedLines(notes: GlissNoteRef[], scale: readonly number[], opts: GlissOptions): SeedLine[] {
  const scaleSet = new Set(scale)
  const members = notes.filter((n) => scaleSet.has(((n.note.pitch % 12) + 12) % 12))
  if (members.length < opts.minDegrees * opts.minCoverage) return []
  const times = members.map((n) => n.note.start)
  const degrees = members.map((n) => scaleDegree(n.note.pitch, scale)!)
  const lines: SeedLine[] = []

  for (let first = 0; first < members.length; first++) {
    const low = lowerBound(times, times[first] + MIN_SEED_SECONDS)
    const high = lowerBound(times, times[first] + MAX_SEED_SECONDS)
    for (let last = low; last < high; last++) {
      const rise = degrees[last] - degrees[first]
      const absRise = Math.abs(rise)
      if (absRise < opts.minDegrees - 1) continue
      const duration = times[last] - times[first]
      if (duration <= 0 || duration / absRise > opts.maxSecondsPerDegree) continue
      const lowest = Math.min(degrees[first], degrees[last])
      const highest = Math.max(degrees[first], degrees[last])
      const coveredSet = new Set<number>()
      for (let k = first; k <= last; k++) {
        const pred = degrees[first] + (rise * (times[k] - times[first])) / duration
        if (Math.abs(degrees[k] - pred) <= LINE_TOLERANCE && degrees[k] >= lowest && degrees[k] <= highest) {
          coveredSet.add(degrees[k])
        }
      }
      const covered = coveredSet.size
      if (covered / (absRise + 1) >= opts.minCoverage) {
        lines.push({ covered, firstTime: times[first], lastTime: times[last], firstDegree: degrees[first], lastDegree: degrees[last] })
      }
    }
  }

  lines.sort((a, b) => b.covered - a.covered || a.firstTime - b.firstTime)
  const kept: SeedLine[] = []
  for (const line of lines) {
    const dir = Math.sign(line.lastDegree - line.firstDegree)
    const ok = kept.every((other) =>
      line.lastTime < other.firstTime || line.firstTime > other.lastTime || dir !== Math.sign(other.lastDegree - other.firstDegree),
    )
    if (ok) kept.push(line)
  }
  return kept
}

type FittedLine = [number, number, number] // [originTime, secondsPerDegreeSigned, startDegree]

function closestOnLine(
  candidates: Array<[number, GlissNoteRef]>,
  line: FittedLine,
  early: number,
  late: number,
  skip: Set<string>,
): Map<number, [number, GlissNoteRef]> {
  const [origin, spd, startDeg] = line
  const absSpd = Math.abs(spd)
  const chosen = new Map<number, [number, GlissNoteRef]>()
  if (absSpd <= 1e-12) return chosen
  for (const [deg, ref] of candidates) {
    if (skip.has(ref.note.id)) continue
    const pred = origin + (deg - startDeg) * spd
    const lateness = (ref.note.start - pred) / absSpd
    const dist = Math.abs(lateness)
    if (lateness >= -early && lateness <= late) {
      const prev = chosen.get(deg)
      if (!prev || dist < prev[0]) chosen.set(deg, [dist, ref])
    }
  }
  return chosen
}

function fitLine(members: Map<number, GlissNoteRef>): FittedLine {
  const degrees = [...members.keys()].sort((a, b) => a - b)
  const n = degrees.length
  let sumX = 0
  let sumY = 0
  let sumXX = 0
  let sumXY = 0
  for (const d of degrees) {
    const y = members.get(d)!.note.start
    sumX += d
    sumY += y
    sumXX += d * d
    sumXY += d * y
  }
  const denom = n * sumXX - sumX * sumX
  const slope = Math.abs(denom) > 1e-12 ? (n * sumXY - sumX * sumY) / denom : 0
  const intercept = (sumY - slope * sumX) / n
  return [intercept + slope * degrees[0], slope, degrees[0]]
}

function collectMembers(
  notes: GlissNoteRef[],
  scale: readonly number[],
  seed: SeedLine,
  taken: Set<string>,
): Map<number, GlissNoteRef> | null {
  const scaleSet = new Set(scale)
  const candidates: Array<[number, GlissNoteRef]> = []
  for (const ref of notes) {
    if (scaleSet.has(((ref.note.pitch % 12) + 12) % 12)) {
      candidates.push([scaleDegree(ref.note.pitch, scale)!, ref])
    }
  }
  const lowest = Math.min(seed.firstDegree, seed.lastDegree)
  const highest = Math.max(seed.firstDegree, seed.lastDegree)
  let line: FittedLine = [seed.firstTime, (seed.lastTime - seed.firstTime) / (seed.lastDegree - seed.firstDegree), seed.firstDegree]
  const inside = candidates.filter(([d, ref]) =>
    d >= lowest && d <= highest && ref.note.start >= seed.firstTime - 0.03 && ref.note.start <= seed.lastTime + 0.03,
  )
  const chosen = closestOnLine(inside, line, LINE_TOLERANCE, LINE_TOLERANCE, taken)
  if (chosen.size < 2) return null
  const memberMap = new Map<number, GlissNoteRef>()
  for (const [d, [, ref]] of chosen) memberMap.set(d, ref)
  line = fitLine(memberMap)

  for (const step of [-1, 1]) {
    let growing = true
    while (growing) {
      growing = false
      const keys = [...chosen.keys()]
      const edge = step > 0 ? Math.max(...keys) : Math.min(...keys)
      for (const degree of [edge + step, edge + 2 * step]) {
        const predicted = line[0] + (degree - line[2]) * line[1]
        let bestDist = Infinity
        let bestRef: GlissNoteRef | null = null
        for (const [value, ref] of candidates) {
          if (value !== degree || taken.has(ref.note.id)) continue
          const d = Math.abs(ref.note.start - predicted)
          if (d <= GROW_TOLERANCE * Math.abs(line[1]) && d < bestDist) {
            bestDist = d
            bestRef = ref
          }
        }
        if (bestRef) {
          chosen.set(degree, [bestDist, bestRef])
          growing = true
          break
        }
      }
    }
  }

  const allDegs = [...chosen.keys()]
  const lo = Math.min(...allDegs)
  const hi = Math.max(...allDegs)
  const finalInside = candidates.filter(([d]) => d >= lo && d <= hi)
  for (const [deg, item] of closestOnLine(finalInside, line, CLAIM_EARLY_TOLERANCE, CLAIM_LATE_TOLERANCE, taken)) {
    if (!chosen.has(deg)) chosen.set(deg, item)
  }
  const out = new Map<number, GlissNoteRef>()
  for (const [deg, [, ref]] of chosen) out.set(deg, ref)
  return out
}

function trimGaps(members: Map<number, GlissNoteRef>): void {
  while (members.size > MAX_END_NOTES + 1) {
    const ordered = [...members.keys()].sort((a, b) => members.get(a)!.note.start - members.get(b)!.note.start)
    const gaps: number[] = []
    for (let i = 0; i + 1 < ordered.length; i++) {
      gaps.push(members.get(ordered[i + 1])!.note.start - members.get(ordered[i])!.note.start)
    }
    const limit = MAX_END_GAP_RATIO * median(gaps)
    let trimmed = false
    for (let count = 1; count <= MAX_END_NOTES; count++) {
      if (gaps[count - 1] > limit) {
        for (let k = 0; k < count; k++) members.delete(ordered[k])
        trimmed = true
        break
      }
      if (gaps[gaps.length - count] > limit) {
        for (let k = ordered.length - count; k < ordered.length; k++) members.delete(ordered[k])
        trimmed = true
        break
      }
    }
    if (!trimmed) return
  }
}

function repeatedChordNote(ref: GlissNoteRef, notes: GlissNoteRef[], memberIds: Set<string>, secondsPerBeat: number): boolean {
  const start = ref.note.start
  const chord = new Set<number>()
  for (const other of notes) {
    if (Math.abs(other.note.start - start) <= REPEAT_GROUP_SECONDS && !memberIds.has(other.note.id)) {
      chord.add(other.note.pitch)
    }
  }
  if (!chord.size) return false
  chord.add(ref.note.pitch)
  const maxDist = REPEAT_BEATS * secondsPerBeat
  for (const other of notes) {
    const dist = Math.abs(other.note.start - start)
    if (other.note.pitch !== ref.note.pitch || memberIds.has(other.note.id) || dist <= REPEAT_GROUP_SECONDS || dist > maxDist) {
      continue
    }
    let overlap = 0
    const seen = new Set<number>()
    for (const third of notes) {
      if (Math.abs(third.note.start - other.note.start) <= REPEAT_GROUP_SECONDS && !seen.has(third.note.pitch)) {
        seen.add(third.note.pitch)
        if (chord.has(third.note.pitch)) overlap++
      }
    }
    if (overlap >= REPEAT_MIN_PITCHES) return true
  }
  return false
}

function dropChordEnds(members: Map<number, GlissNoteRef>, notes: GlissNoteRef[], secondsPerBeat: number): void {
  while (members.size > 2) {
    const memberIds = new Set<string>([...members.values()].map((r) => r.note.id))
    const ordered = [...members.keys()].sort((a, b) => members.get(a)!.note.start - members.get(b)!.note.start)
    let dropped = false
    for (const degree of [ordered[0], ordered[ordered.length - 1]]) {
      const ref = members.get(degree)!
      let struckWith = 0
      for (const other of notes) {
        if (!memberIds.has(other.note.id) && Math.abs(other.note.start - ref.note.start) <= END_CHORD_SECONDS) {
          struckWith++
        }
      }
      if (struckWith >= END_CHORD_NOTES || repeatedChordNote(ref, notes, memberIds, secondsPerBeat)) {
        members.delete(degree)
        dropped = true
        break
      }
    }
    if (!dropped) return
  }
}

function pitchesInOrder(refs: GlissNoteRef[], direction: 1 | -1): number[] {
  return refs.map((r) => r.note.pitch).sort((a, b) => (direction > 0 ? a - b : b - a))
}

/** Detect and extract glissando runs before cleanup/split/trim (exact upstream gliss.extract_runs). */
export function extractGlissRuns(
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'>,
  inputNotes: MidiNoteEvent[],
  opts: GlissOptions,
): GlissExtraction {
  const timeline = buildMidiTimeline(midi)
  const sorted = [...inputNotes].sort((a, b) => a.start - b.start || a.pitch - b.pitch)
  const refs: GlissNoteRef[] = sorted.map((note) => ({
    note,
    startTicks: secondsToTick(note.start, timeline),
    endTicks: Math.max(secondsToTick(note.start, timeline) + 1, secondsToTick(note.end, timeline)),
  }))
  const tempoUs = midi.tempos?.[0]?.microsecondsPerBeat || 500_000
  const secondsPerBeat = tempoUs / 1_000_000

  const runs: DetectedGlissRun[] = []
  let rejectedCount = 0
  const taken = new Set<string>()
  const occupied: Array<[number, number, 1 | -1]> = []

  const allSeeds: Array<{ seed: SeedLine; order: number; name: string; scale: readonly number[] }> = []
  const cands = scaleCandidates()
  for (let order = 0; order < cands.length; order++) {
    const [name, scale] = cands[order]
    for (const seed of seedLines(refs, scale, opts)) {
      allSeeds.push({ seed, order, name, scale })
    }
  }
  allSeeds.sort((a, b) => b.seed.covered - a.seed.covered || a.order - b.order || a.seed.firstTime - b.seed.firstTime)

  for (const { seed, name, scale } of allSeeds) {
    const direction: 1 | -1 = seed.lastDegree > seed.firstDegree ? 1 : -1
    if (occupied.some(([s, e, d]) => seed.firstTime <= e && seed.lastTime >= s && d === direction)) continue
    const members = collectMembers(refs, scale, seed, taken)
    if (!members || !members.size) continue
    trimGaps(members)
    dropChordEnds(members, refs, secondsPerBeat)
    if (!members.size) continue

    const degs = [...members.keys()]
    const lowest = Math.min(...degs)
    const highest = Math.max(...degs)
    const ordered = [...members.values()].sort((a, b) => a.note.start - b.note.start)
    const pitches = ordered.map((r) => r.note.pitch)
    const span = highest - lowest + 1
    const duration = ordered[ordered.length - 1].note.start - ordered[0].note.start
    const minP = Math.min(...pitches)
    const maxP = Math.max(...pitches)
    if (
      span < opts.minDegrees ||
      members.size < opts.minNotes ||
      members.size / span < opts.minCoverage ||
      duration <= 0 ||
      duration / (span - 1) > opts.maxSecondsPerDegree ||
      (minP + maxP) / 2 < MIN_CENTER_PITCH ||
      maxP < MIN_TOP_PITCH
    ) {
      continue
    }

    const memberIds = new Set<string>(ordered.map((r) => r.note.id))
    let repeated = 0
    for (const ref of ordered) {
      if (repeatedChordNote(ref, refs, memberIds, secondsPerBeat)) repeated++
    }
    const fast = duration / (span - 1) <= opts.fastScaleSecondsPerDegree
    const corrected = CORRECTED_SCALES.has(name) || blackWithGaps(scale) || fast
    if (repeated / ordered.length >= opts.maxRepeatedShare || !corrected) {
      rejectedCount++
      occupied.push([ordered[0].note.start, ordered[ordered.length - 1].note.start, direction])
      continue
    }

    const scaleName = CORRECTED_SCALES.has(name) || !blackWithGaps(scale) ? name : `black (${name})`
    const fillScale = CORRECTED_SCALES.has(name) || !blackWithGaps(scale) ? scale : BLACK_KEYS
    runs.push({
      members: ordered,
      direction,
      scaleName,
      scale: fillScale,
      degreeScale: scale,
      lowDegree: lowest,
      highDegree: highest,
      startSeconds: ordered[0].note.start,
      endSeconds: ordered[ordered.length - 1].note.start,
      startTick: ordered[0].startTicks,
      endTick: ordered[ordered.length - 1].startTicks,
      startPitch: pitchesInOrder(ordered, direction)[0],
      repeated,
      hand: null,
    })
    for (const id of memberIds) taken.add(id)
    occupied.push([ordered[0].note.start, ordered[ordered.length - 1].note.start, direction])
  }

  runs.sort((a, b) => a.startTick - b.startTick)
  const remainingNotes = inputNotes.filter((n) => !taken.has(n.id))
  return { remainingNotes, runs, rejectedCount }
}

export function assignGlissHands(
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'>,
  runs: DetectedGlissRun[],
  otherNotes: MidiNoteEvent[],
): void {
  const timeline = buildMidiTimeline(midi)
  const otherTicks = otherNotes.map((n) => ({ tick: secondsToTick(n.start, timeline), pitch: n.pitch }))
  for (const run of runs) {
    const pitches = otherTicks
      .filter((n) => n.tick >= run.startTick && n.tick <= run.endTick)
      .map((n) => n.pitch)
    const boundary = pitches.length ? median(pitches) : SPLIT_PITCH
    run.hand = run.startPitch >= boundary ? 'right' : 'left'
  }
}

export function glissSplitSpans(runs: DetectedGlissRun[]): Array<{ startTick: number; endTick: number; hand: 'left' | 'right' }> {
  return runs
    .filter((r): r is DetectedGlissRun & { hand: 'left' | 'right' } => r.hand === 'left' || r.hand === 'right')
    .map((r) => ({ startTick: r.startTick, endTick: r.endTick, hand: r.hand }))
}

export interface GlissRestoreResult {
  notes: MidiNoteEvent[]
  summaries: GlissRunSummary[]
  filledTotal: number
}

/** Restore repaired glissando runs after cleanup/split/trim (exact upstream gliss.restore_runs). */
export function restoreGlissRuns(
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'>,
  currentNotes: MidiNoteEvent[],
  runs: DetectedGlissRun[],
  opts: GlissOptions,
): GlissRestoreResult {
  if (!runs.length) return { notes: currentNotes, summaries: [], filledTotal: 0 }
  const timeline = buildMidiTimeline(midi)
  const barTicks = Math.max(1, Math.round(timeline.ppq * barBeatsOfMidi(midi)))
  let notes = currentNotes.map((n) => ({ ...n }))

  // 1. drop_run_hand_notes: remove notes struck during a glissando inside its pitch range
  const struckCounts: number[] = []
  const droppedIds = new Set<string>()
  for (const run of runs) {
    const pitches = run.members.map((m) => m.note.pitch)
    const lo = Math.min(...pitches)
    const hi = Math.max(...pitches)
    let count = 0
    for (const n of notes) {
      const st = secondsToTick(n.start, timeline)
      if (st >= run.startTick && st <= run.endTick && n.pitch >= lo && n.pitch <= hi) {
        droppedIds.add(n.id)
        count++
      }
    }
    struckCounts.push(count)
  }
  notes = notes.filter((n) => !droppedIds.has(n.id))

  // 2. release_run_hands: end notes held by the run's hand where the run starts
  const releasedCounts: number[] = []
  for (const run of runs) {
    if (!run.hand) {
      releasedCounts.push(0)
      continue
    }
    const ch = HAND_CHANNELS[run.hand]
    let count = 0
    for (const n of notes) {
      if (n.channel !== ch) continue
      const st = secondsToTick(n.start, timeline)
      const en = secondsToTick(n.end, timeline)
      if (st < run.startTick && run.startTick < en) {
        n.end = Math.max(n.start + 0.001, tickToSeconds(run.startTick, timeline))
        count++
      }
    }
    releasedCounts.push(count)
  }

  // Build existing tick view for overlap checks
  const existing = notes.map((n) => ({
    note: n,
    startTick: secondsToTick(n.start, timeline),
    endTick: secondsToTick(n.end, timeline),
  }))
  const soundingAny = (pitch: number, tick: number) =>
    existing.some((e) => e.note.pitch === pitch && e.startTick <= tick && tick < e.endTick)
  const soundingOnChannel = (ch: number, pitch: number, tick: number) =>
    existing.some((e) => e.note.pitch === pitch && e.note.channel === ch && e.startTick <= tick && tick < e.endTick)

  const additions: MidiNoteEvent[] = []
  const summaries: GlissRunSummary[] = []
  let filledTotal = 0
  let synthId = 0

  for (let rIdx = 0; rIdx < runs.length; rIdx++) {
    const run = runs[rIdx]
    const channel = run.hand ? HAND_CHANNELS[run.hand] : run.members[0].note.channel
    const staff = channel === HAND_CHANNELS.left || channel === HAND_CHANNELS.second_left ? 1 : 0
    const track = run.members[0].note.track
    const pitches = pitchesInOrder(run.members, run.direction)
    const ticks = run.members.map((m) => m.startTicks)
    const gaps: number[] = []
    for (let i = 0; i + 1 < ticks.length; i++) {
      if (ticks[i + 1] > ticks[i]) gaps.push(ticks[i + 1] - ticks[i])
    }
    const baseLen = gaps.length ? opts.lengthGapRatio * median(gaps) : timeline.ppq / 8
    const length = Math.max(1, Math.round(Math.min(baseLen, MAX_LENGTH_BEATS * timeline.ppq)))

    let placed = ticks.map((tick, idx) => ({
      tick,
      end: tick + length,
      pitch: pitches[idx],
      velocity: run.members[idx].note.velocity,
      filled: false,
      origId: run.members[idx].note.id,
    }))

    let filledCount = 0
    if (opts.fill) {
      const scaleSet = new Set(run.scale)
      const expanded: typeof placed = []
      for (let i = 0; i + 1 < placed.length; i++) {
        const cur = placed[i]
        const nxt = placed[i + 1]
        expanded.push(cur)
        const lo = Math.min(cur.pitch, nxt.pitch)
        const hi = Math.max(cur.pitch, nxt.pitch)
        const missing: number[] = []
        for (let p = lo + 1; p < hi; p++) {
          if (scaleSet.has(((p % 12) + 12) % 12)) missing.push(p)
        }
        if (cur.pitch > nxt.pitch) missing.reverse()
        for (let pos = 0; pos < missing.length; pos++) {
          const pitch = missing[pos]
          const tick = Math.round(cur.tick + ((nxt.tick - cur.tick) * (pos + 1)) / (missing.length + 1))
          if (soundingAny(pitch, tick)) continue
          const velocity = Math.round((cur.velocity + nxt.velocity) / 2)
          expanded.push({
            tick,
            end: tick + length,
            pitch,
            velocity,
            filled: true,
            origId: `gliss-fill-${rIdx}-${synthId++}`,
          })
          filledCount++
        }
      }
      expanded.push(placed[placed.length - 1])
      placed = expanded
    }

    const firstTick = placed[0].tick
    const lastTick = placed[placed.length - 1].tick
    for (let i = 0; i < placed.length; i++) {
      placed[i].tick = placed.length > 1 ? Math.round(firstTick + ((lastTick - firstTick) * i) / (placed.length - 1)) : firstTick
      placed[i].end = placed[i].tick + length
    }

    const written: typeof placed = []
    for (const item of placed) {
      if (soundingOnChannel(channel, item.pitch, item.tick)) continue
      let end = item.end
      for (const e of existing) {
        if (e.note.pitch === item.pitch && e.note.channel === channel && e.startTick > item.tick && e.startTick < end) {
          end = e.startTick
        }
      }
      for (const w of written) {
        if (w.pitch === item.pitch && w.tick > item.tick && w.tick < end) end = w.tick
      }
      if (end <= item.tick) continue
      item.end = end
      written.push(item)
      additions.push({
        id: item.origId,
        track,
        channel,
        staff,
        pitch: item.pitch,
        velocity: item.velocity,
        start: tickToSeconds(item.tick, timeline),
        end: tickToSeconds(item.end, timeline),
      })
    }

    filledTotal += filledCount
    summaries.push({
      bar: Math.floor(run.startTick / barTicks) + 1,
      beat: Math.round((((run.startTick % barTicks) / timeline.ppq) + 1) * 100) / 100,
      direction: run.direction > 0 ? 'up' : 'down',
      scaleName: run.scaleName,
      hand: run.hand ?? 'source',
      noteCount: written.length,
      filledCount,
      releasedCount: releasedCounts[rIdx],
      struckRemovedCount: struckCounts[rIdx],
    })
  }

  const combined = [...notes, ...additions].sort((a, b) => a.start - b.start || a.pitch - b.pitch)
  return { notes: combined, summaries, filledTotal }
}
