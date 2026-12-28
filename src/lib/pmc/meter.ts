import type { MidiNoteEvent, ParsedMidi, SupportedMeter } from '../types.ts'

export const METERS: readonly SupportedMeter[] = ['4/4', '3/4', '6/8']

export const METER_BASS_MAX_PITCH = 54
export const METER_BASS_WEIGHT = 2.0
export const METER_MIN_ONSETS = 24
export const METER_COMPOUND_RATIO = 1.05
export const METER_MIN_SUBDIVISION = 0.5
export const METER_MIN_BAR_COHERENCE = 0.10
export const METER_MIN_MARGIN = 0.04
export const METER_HIGH_MARGIN = 0.20

export interface MeterTuple {
  numerator: number
  denominator: number
}

export interface MeterDetectionResult {
  meter: MeterTuple | null
  label: SupportedMeter | null
  confidence: 'high' | 'medium' | 'undetermined'
  reason: string
  evidence: {
    notes: number
    pulseSeconds: number
    subdivision3?: number
    subdivision2?: number
    barScores?: Record<string, number>
    margin?: number
  }
}

export function parseMeter(text: string): MeterTuple {
  const [numStr, denStr] = String(text).split('/')
  const numerator = Number.parseInt(numStr, 10)
  const denominator = Number.parseInt(denStr, 10)
  const label = `${numerator}/${denominator}` as SupportedMeter
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || !METERS.includes(label)) {
    throw new Error(`拍号仅支持 ${METERS.join(', ')}: ${text}`)
  }
  return { numerator, denominator }
}

export function midiMeter(midi: Pick<ParsedMidi, 'timeSignatures'>): MeterTuple {
  const sigs = midi.timeSignatures ?? []
  if (!sigs.length) return { numerator: 4, denominator: 4 }
  let earliest = sigs[0]
  for (let i = 1; i < sigs.length; i++) {
    if (sigs[i].tick < earliest.tick) earliest = sigs[i]
  }
  return {
    numerator: Math.max(1, Math.round(earliest.numerator || 4)),
    denominator: Math.max(1, Math.round(earliest.denominator || 4)),
  }
}

export function barBeatsFromMeter(numerator: number, denominator: number): number {
  return (numerator * 4) / denominator
}

export function barBeatsOfMidi(midi: Pick<ParsedMidi, 'timeSignatures'>): number {
  const { numerator, denominator } = midiMeter(midi)
  return barBeatsFromMeter(numerator, denominator)
}

export function isCompoundMeter(numerator: number, denominator: number): boolean {
  return denominator === 8 && numerator % 3 === 0
}

export function accentCoherence(onsets: Array<{ start: number; weight: number }>, period: number): number {
  let total = 0
  let re = 0
  let im = 0
  if (period <= 0) return 0
  const twoPiOverP = (2 * Math.PI) / period
  for (const onset of onsets) {
    total += onset.weight
    const angle = twoPiOverP * onset.start
    re += onset.weight * Math.cos(angle)
    im += onset.weight * Math.sin(angle)
  }
  return total > 0 ? Math.hypot(re, im) / total : 0
}

/** Infer meter among 4/4, 3/4, 6/8 using exact upstream Fourier accent coherence. */
export function detectMeter(notes: MidiNoteEvent[], bpm: number): MeterDetectionResult {
  const evidence: MeterDetectionResult['evidence'] = {
    notes: notes.length,
    pulseSeconds: bpm > 0 ? 60 / bpm : 0,
  }
  if (!Number.isFinite(bpm) || bpm <= 0 || notes.length < METER_MIN_ONSETS) {
    return { meter: null, label: null, confidence: 'undetermined', reason: '音符数量过少，保留原拍号', evidence }
  }
  let loudest = 1
  for (const n of notes) if (n.velocity > loudest) loudest = n.velocity
  const onsets = notes.map((n) => ({
    start: n.start,
    weight: Math.pow(n.velocity / loudest, 2) * (n.pitch <= METER_BASS_MAX_PITCH ? METER_BASS_WEIGHT : 1.0),
  }))

  const beat = 60 / bpm
  const sub3 = accentCoherence(onsets, beat / 3)
  const sub2 = accentCoherence(onsets, beat / 2)
  evidence.subdivision3 = sub3
  evidence.subdivision2 = sub2

  if (sub3 > sub2 * METER_COMPOUND_RATIO && sub3 >= METER_MIN_SUBDIVISION) {
    const score68 = accentCoherence(onsets, 2 * beat)
    const score98 = accentCoherence(onsets, 3 * beat)
    evidence.barScores = { '6/8': score68, '9/8': score98 }
    if (score98 > score68 + METER_MIN_MARGIN) {
      return { meter: null, label: null, confidence: 'undetermined', reason: '检测到三拍复拍子（9/8），保留原拍号', evidence }
    }
    return {
      meter: { numerator: 6, denominator: 8 },
      label: '6/8',
      confidence: sub3 >= 0.75 ? 'high' : 'medium',
      reason: '每拍三等分且强拍按两拍循环（6/8）',
      evidence,
    }
  }

  const score44 = accentCoherence(onsets, 4 * beat)
  const score34 = accentCoherence(onsets, 3 * beat)
  evidence.barScores = { '4/4': score44, '3/4': score34 }
  const bestLabel: SupportedMeter = score44 >= score34 ? '4/4' : '3/4'
  const bestScore = Math.max(score44, score34)
  const runnerUp = Math.min(score44, score34)
  const margin = bestScore - runnerUp
  evidence.margin = margin
  if (bestScore < METER_MIN_BAR_COHERENCE || margin < METER_MIN_MARGIN) {
    return { meter: null, label: null, confidence: 'undetermined', reason: '小节周期特征不够显著，保留原拍号', evidence }
  }
  return {
    meter: bestLabel === '4/4' ? { numerator: 4, denominator: 4 } : { numerator: 3, denominator: 4 },
    label: bestLabel,
    confidence: margin >= METER_HIGH_MARGIN ? 'high' : 'medium',
    reason: bestLabel === '4/4' ? '强拍每四拍循环（4/4）' : '强拍每三拍循环（3/4）',
    evidence,
  }
}
