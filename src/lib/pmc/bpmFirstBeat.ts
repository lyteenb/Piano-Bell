import type { BpmFixOptions, BpmFixSummary, MidiNoteEvent, ParsedMidi, TempoEvent, TimeSignatureEvent } from '../types.ts'
import { barBeatsFromMeter, detectMeter, isCompoundMeter, midiMeter, parseMeter } from './meter.ts'

export const DEFAULT_MIDI_TEMPO = 500_000
export const ROUND_MAX_END_DRIFT_MS = 50.0
export const ON_BEAT_WINDOW_SECONDS = 0.03
export const DOWNBEAT_WINDOW_SECONDS = 0.04
export const FIRST_BEAT_BASS_MAX_PITCH = 54
export const LEFT_HAND_CHANNEL = 2

export function endDriftMs(duration: number, trueBpm: number, appliedBpm: number): number {
  return Math.abs(trueBpm / appliedBpm - 1) * duration * 1000
}

export function chooseAppliedBpm(phaseBpm: number, duration: number): { bpm: number; endDriftMs: number; rounded: boolean } {
  const roundedBpm = Math.round(phaseBpm)
  const drift = endDriftMs(duration, phaseBpm, roundedBpm)
  if (drift <= ROUND_MAX_END_DRIFT_MS) {
    return { bpm: roundedBpm, endDriftMs: drift, rounded: true }
  }
  const appliedBpm = Math.round(phaseBpm * 100) / 100
  return { bpm: appliedBpm, endDriftMs: endDriftMs(duration, phaseBpm, appliedBpm), rounded: false }
}

function halfBeatCoherence(onsets: Array<{ t: number; w: number }>, totalWeight: number, bpm: number): number {
  if (totalWeight <= 0 || bpm <= 0) return 0
  const k = (4 * Math.PI * bpm) / 60
  let re = 0
  let im = 0
  for (const o of onsets) {
    const a = k * o.t
    re += o.w * Math.cos(a)
    im += o.w * Math.sin(a)
  }
  return Math.hypot(re, im) / totalWeight
}

/**
 * Browser-native phase-coherence BPM estimator matching upstream bpmfix_utils phase refinement.
 */
export function estimateBpmFromNotes(notes: MidiNoteEvent[], duration: number): { rawBpm: number; phaseBpm: number; bpm: number; coherence: number } {
  if (notes.length < 8) {
    return { rawBpm: 120, phaseBpm: 120, bpm: 120, coherence: 0 }
  }
  const sorted = [...notes].sort((a, b) => a.start - b.start)
  const onsets: Array<{ t: number; w: number }> = []
  let maxVel = 1
  for (const n of sorted) if (n.velocity > maxVel) maxVel = n.velocity
  for (const n of sorted) {
    const w = (n.velocity / maxVel) * (n.pitch <= FIRST_BEAT_BASS_MAX_PITCH ? 1.5 : 1.0)
    const last = onsets[onsets.length - 1]
    if (last && n.start - last.t <= 0.03) {
      last.w = Math.max(last.w, w)
    } else {
      onsets.push({ t: n.start, w })
    }
  }
  const totalWeight = onsets.reduce((s, o) => s + o.w, 0)
  let bestBpm = 120
  let bestScore = -1
  for (let bpm = 60; bpm <= 195; bpm += 0.25) {
    const coh = halfBeatCoherence(onsets, totalWeight, bpm)
    const beatCoh = halfBeatCoherence(onsets, totalWeight, bpm * 0.5)
    const prior = 1 - 0.06 * Math.abs(Math.log2(bpm / 118))
    const score = (0.72 * coh + 0.28 * beatCoh) * prior
    if (score > bestScore) {
      bestScore = score
      bestBpm = bpm
    }
  }
  let phaseBpm = bestBpm
  let bestCoh = -1
  for (let bpm = bestBpm - 1.0; bpm <= bestBpm + 1.0; bpm += 0.01) {
    const c = halfBeatCoherence(onsets, totalWeight, bpm)
    if (c > bestCoh) {
      bestCoh = c
      phaseBpm = bpm
    }
  }
  const refinedCenter = phaseBpm
  for (let bpm = refinedCenter - 0.02; bpm <= refinedCenter + 0.02; bpm += 0.0005) {
    const c = halfBeatCoherence(onsets, totalWeight, bpm)
    if (c > bestCoh) {
      bestCoh = c
      phaseBpm = bpm
    }
  }
  const chosen = chooseAppliedBpm(phaseBpm, Math.max(1, duration))
  return { rawBpm: bestBpm, phaseBpm, bpm: chosen.bpm, coherence: bestCoh }
}

export function beatIsDottedQuarter(notes: MidiNoteEvent[], bpm: number): boolean {
  if (!notes.length || bpm <= 0) return false
  const beat = 60 / bpm
  const coherence = (period: number) => {
    const k = (2 * Math.PI) / period
    let re = 0
    let im = 0
    for (const n of notes) {
      const a = k * n.start
      re += n.velocity * Math.cos(a)
      im += n.velocity * Math.sin(a)
    }
    return Math.hypot(re, im)
  }
  return coherence(beat / 3) > coherence(beat / 2)
}

function wrappedDistance(value: number, period: number): number {
  const mod = (((value + period / 2) % period) + period) % period
  return Math.abs(mod - period / 2)
}

export interface FirstBeatEstimate {
  firstBeatSeconds: number
  eighthCoherence: number
  bassShares: number[]
}

/** Exact 1:1 port of upstream bpmfix_utils.estimate_first_beat. */
export function estimateFirstBeat(
  notes: MidiNoteEvent[],
  tempoUs: number,
  beatsPerBar: number,
): FirstBeatEstimate | null {
  if (!notes.length || tempoUs <= 0 || beatsPerBar <= 0) return null
  const beat = tempoUs / 1_000_000
  const bar = beat * beatsPerBar
  let maxVel = 1
  for (const n of notes) if (n.velocity > maxVel) maxVel = n.velocity
  const weighted = notes.map((n) => ({
    start: n.start,
    weight: n.velocity / maxVel,
    pitch: n.pitch,
    channel: n.channel,
  }))
  const eighth = beat / 2
  let re = 0
  let im = 0
  let totalWeight = 0
  for (const item of weighted) {
    const angle = (2 * Math.PI * item.start) / eighth
    re += item.weight * Math.cos(angle)
    im += item.weight * Math.sin(angle)
    totalWeight += item.weight
  }
  const rawPhase = (Math.atan2(im, re) / (2 * Math.PI)) * eighth
  const eighthPhase = ((rawPhase % eighth) + eighth) % eighth
  const coherence = totalWeight > 0 ? Math.hypot(re, im) / totalWeight : 0

  const onGridWeight = (origin: number, period: number, window: number, list: typeof weighted) => {
    let sum = 0
    for (const item of list) {
      if (wrappedDistance(item.start - origin, period) < window) sum += item.weight
    }
    return sum
  }

  const phaseA = eighthPhase
  const phaseB = eighthPhase + eighth
  const beatPhase = onGridWeight(phaseB, beat, ON_BEAT_WINDOW_SECONDS, weighted)
    > onGridWeight(phaseA, beat, ON_BEAT_WINDOW_SECONDS, weighted) ? phaseB : phaseA

  const bass = weighted.filter((n) => n.channel === LEFT_HAND_CHANNEL || n.pitch <= FIRST_BEAT_BASS_MAX_PITCH)
  const intBars = Math.max(1, Math.round(beatsPerBar))
  const weights: number[] = []
  for (let idx = 0; idx < intBars; idx++) {
    weights.push(onGridWeight(beatPhase + idx * beat, bar, DOWNBEAT_WINDOW_SECONDS, bass))
  }
  const totalBass = weights.reduce((a, b) => a + b, 0) || 1.0
  let downbeat = 0
  for (let i = 1; i < weights.length; i++) {
    if (weights[i] > weights[downbeat]) downbeat = i
  }
  const bassShares = Array.from({ length: intBars }, (_, i) => weights[(downbeat + i) % intBars] / totalBass)
  const rawFirst = (((beatPhase + downbeat * beat + bar / 2) % bar) + bar) % bar - bar / 2
  return { firstBeatSeconds: rawFirst, eighthCoherence: coherence, bassShares }
}

export interface BpmFixAppliedResult {
  notes: MidiNoteEvent[]
  pedal: Array<{ time: number; value: number }>
  tempos: TempoEvent[]
  timeSignatures: TimeSignatureEvent[]
  summary: BpmFixSummary
}

/** Apply upstream BPM fix, meter detection/override, and first-beat alignment. */
export function applyBpmAndFirstBeat(
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures' | 'duration'>,
  inputNotes: MidiNoteEvent[],
  inputPedal: Array<{ time: number; value: number }>,
  options: BpmFixOptions,
): BpmFixAppliedResult {
  const ppq = Math.max(1, Math.round(midi.ppq || 480))
  const origTempoUs = midi.tempos?.[0]?.microsecondsPerBeat || DEFAULT_MIDI_TEMPO
  const originalBpm = Math.round((60_000_000 / origTempoUs) * 100) / 100
  const duration = midi.duration || (inputNotes.length ? Math.max(...inputNotes.map((n) => n.end)) : 0)

  let appliedBpm = originalBpm
  let phaseBpm: number | null = null
  if (options.bpmMode === 'manual') {
    appliedBpm = Math.round(Math.max(20, Math.min(300, options.manualBpm)) * 100) / 100
  } else if (options.bpmMode === 'auto') {
    const est = estimateBpmFromNotes(inputNotes, duration)
    appliedBpm = est.bpm
    phaseBpm = est.phaseBpm
  }

  let meter = midiMeter(midi)
  let meterLabel: string | null = null
  let meterConfidence: BpmFixSummary['meterConfidence']
  if (options.timeSignature === 'auto') {
    const det = detectMeter(inputNotes, appliedBpm)
    meterConfidence = det.confidence
    if (det.meter && det.label) {
      meter = det.meter
      meterLabel = det.label
    }
  } else if (options.timeSignature !== 'keep') {
    meter = parseMeter(options.timeSignature)
    meterLabel = options.timeSignature
  }

  let dottedQuarterAdjusted = false
  if (meterLabel && isCompoundMeter(meter.numerator, meter.denominator) && beatIsDottedQuarter(inputNotes, appliedBpm)) {
    dottedQuarterAdjusted = true
    if (phaseBpm !== null && duration > 0) {
      appliedBpm = chooseAppliedBpm(phaseBpm * 1.5, duration).bpm
    } else {
      appliedBpm = Math.round(appliedBpm * 1.5 * 100) / 100
    }
  }

  const targetTempoUs = Math.max(1, Math.round(60_000_000 / appliedBpm))
  const beatsPerBar = barBeatsFromMeter(meter.numerator, meter.denominator)
  const barTicks = Math.max(1, Math.round(ppq * beatsPerBar))
  const ticksPerSecond = ppq / (targetTempoUs / 1_000_000)

  let firstBeatSeconds: number | null = null
  let shiftTicks = 0
  let paddingBars = 0
  if (options.firstBeatMode === 'auto') {
    const est = estimateFirstBeat(inputNotes, targetTempoUs, beatsPerBar)
    if (est) firstBeatSeconds = est.firstBeatSeconds
  } else if (options.firstBeatMode === 'manual') {
    firstBeatSeconds = options.firstBeatSeconds
  }

  if (firstBeatSeconds !== null && Number.isFinite(firstBeatSeconds)) {
    const userOffsetTicks = Math.round(firstBeatSeconds * ticksPerSecond)
    shiftTicks = -userOffsetTicks
    if (inputNotes.length > 0) {
      let earliestTick = Infinity
      for (const n of inputNotes) {
        const tick = Math.round(n.start * ticksPerSecond)
        if (tick < earliestTick) earliestTick = tick
      }
      if (earliestTick + shiftTicks < 0) {
        paddingBars = Math.ceil(-(earliestTick + shiftTicks) / barTicks)
        shiftTicks += paddingBars * barTicks
      }
    }
  }

  const shiftSeconds = shiftTicks / ticksPerSecond
  const notes = inputNotes.map((n) => ({
    ...n,
    start: Math.max(0, n.start + shiftSeconds),
    end: Math.max(0, n.end + shiftSeconds),
  }))
  const pedal = inputPedal.map((p) => ({
    ...p,
    time: Math.max(0, p.time + shiftSeconds),
  }))

  const tempos: TempoEvent[] = options.bpmMode === 'keep' && options.firstBeatMode === 'off' && !dottedQuarterAdjusted && midi.tempos?.length
    ? midi.tempos.map((t) => ({ ...t }))
    : [{ time: 0, bpm: appliedBpm, microsecondsPerBeat: targetTempoUs }]

  const timeSignatures: TimeSignatureEvent[] = meterLabel
    ? [{ tick: 0, time: 0, numerator: meter.numerator, denominator: meter.denominator }]
    : (midi.timeSignatures?.length
      ? midi.timeSignatures.map((ts) => ({ ...ts }))
      : [{ tick: 0, time: 0, numerator: 4, denominator: 4 }])

  return {
    notes,
    pedal,
    tempos,
    timeSignatures,
    summary: {
      originalBpm,
      appliedBpm,
      bpmSource: options.bpmMode,
      meter: meterLabel ?? `${meter.numerator}/${meter.denominator}`,
      meterConfidence,
      dottedQuarterAdjusted,
      firstBeatSeconds,
      shiftTicks,
      shiftSeconds,
      paddingBars,
    },
  }
}
