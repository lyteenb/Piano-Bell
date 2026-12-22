import type { MidiNoteEvent, ParsedMidi, PianoQuality } from '../types'

export const PIANO_ROOT_NOTES = Array.from({ length: 30 }, (_, index) => 21 + index * 3) // A0..C8 every minor third
export const PIANO_HARMONIC_ROOTS = Array.from({ length: 23 }, (_, index) => 21 + index * 3) // A0..D#6 harmS roots
export const PIANO_RELEASE_NOTES = Array.from({ length: 88 }, (_, index) => 21 + index) // A0..C8 chromatic
export const PIANO_VELOCITY_LAYER_SETS: Record<PianoQuality, readonly number[]> = {
  fast: [1, 5, 10, 15],
  high: [1, 3, 5, 7, 9, 11, 13, 16],
}
export const pianoVelocitySampleKey = (layer: number, root: number): string => `v:${layer}:${root}`
export const pianoReleaseSampleKey = (pitch: number): string => `r:${pitch}`
export const pianoHarmonicSampleKey = (root: number): string => `h:${root}`
export const pianoPedalSampleKey = (name: string): string => `p:${name}`

export interface PedalTransition {
  time: number
  down: boolean
}

export interface PianoNoteSpan {
  note: MidiNoteEvent
  start: number
  end: number
}

export interface VelocityLayerChoice {
  layerIndex: number
  layer: number
  gain: number
}

export function normalizePedal(song: ParsedMidi): PedalTransition[] {
  const raw = Array.isArray(song.pedal) ? song.pedal : []
  const transitions: PedalTransition[] = []
  const sorted = raw
    .map((event, index) => ({
      time: Number(event.time),
      down: Number(event.value) >= 64,
      index,
    }))
    .filter((event) => Number.isFinite(event.time))
    .sort((a, b) => a.time - b.time || a.index - b.index)
  for (const event of sorted) {
    const time = Math.max(0, event.time)
    const previous = transitions[transitions.length - 1]
    if (previous && Math.abs(previous.time - time) < 1e-9) previous.down = event.down
    else transitions.push({ time, down: event.down })
  }
  return transitions
}

/**
 * Build a sorted note timeline with CC64 sustain-pedal applied.
 * A note released while the pedal is down keeps ringing until the next pedal-up.
 */
export function buildPianoSpans(song: ParsedMidi): PianoNoteSpan[] {
  const spans: PianoNoteSpan[] = []
  let sorted = true
  let previousStart = -Infinity
  for (const note of song.notes ?? []) {
    const start = Number(note.start)
    const end = Number(note.end)
    const pitch = Number(note.pitch)
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(pitch)) continue
    const clippedStart = Math.max(0, start)
    if (end <= clippedStart) continue
    if (clippedStart < previousStart) sorted = false
    previousStart = clippedStart
    spans.push({ note, start: clippedStart, end })
  }
  if (!sorted) spans.sort((a, b) => a.start - b.start || a.note.pitch - b.note.pitch)

  const pedal = normalizePedal(song)
  if (!pedal.length) return spans

  const times = pedal.map((transition) => transition.time)
  const nextUp = new Int32Array(pedal.length)
  let upcomingUp = -1
  for (let index = pedal.length - 1; index >= 0; index -= 1) {
    if (!pedal[index].down) upcomingUp = index
    nextUp[index] = upcomingUp
  }
  const songEnd = Number.isFinite(song.duration) ? Math.max(0, song.duration) : Infinity

  for (const span of spans) {
    // Find the pedal state at the keyboard release (`span.end`).
    let low = 0
    let high = times.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (times[middle] <= span.end) low = middle + 1
      else high = middle
    }
    const stateIndex = low - 1
    if (stateIndex < 0 || !pedal[stateIndex].down) continue
    const releaseIndex = nextUp[stateIndex]
    const pedalUp = releaseIndex >= 0 ? pedal[releaseIndex].time : songEnd
    if (Number.isFinite(pedalUp) && pedalUp > span.end) span.end = pedalUp
  }
  return spans
}

export function clampPianoPitch(pitch: number): number {
  if (!Number.isFinite(pitch)) return 60
  return Math.max(PIANO_ROOT_NOTES[0], Math.min(PIANO_ROOT_NOTES[PIANO_ROOT_NOTES.length - 1], Math.round(pitch)))
}

export function nearestPianoRoot(pitch: number): number {
  const clamped = clampPianoPitch(pitch)
  const index = Math.round((clamped - PIANO_ROOT_NOTES[0]) / 3)
  return PIANO_ROOT_NOTES[Math.max(0, Math.min(PIANO_ROOT_NOTES.length - 1, index))]
}

export function nearestHarmonicRoot(pitch: number): number | null {
  if (!Number.isFinite(pitch)) return null
  const rounded = Math.round(pitch)
  if (rounded < PIANO_HARMONIC_ROOTS[0] || rounded > PIANO_HARMONIC_ROOTS[PIANO_HARMONIC_ROOTS.length - 1]) return null
  const index = Math.round((rounded - PIANO_HARMONIC_ROOTS[0]) / 3)
  return PIANO_HARMONIC_ROOTS[Math.max(0, Math.min(PIANO_HARMONIC_ROOTS.length - 1, index))]
}

/**
 * Same layer mapping used by @tonejs/piano:
 * fast = velocitiesMap[4] = [1, 5, 10, 15], high = velocitiesMap[8] = [1, 3, 5, 7, 9, 11, 13, 16].
 * MIDI velocity maps onto the nearest recorded layer with a smooth 0.5–1.5 within-layer gain.
 */
export function chooseVelocityLayer(velocity: number, quality: PianoQuality = 'fast'): VelocityLayerChoice {
  const layers = PIANO_VELOCITY_LAYER_SETS[quality] ?? PIANO_VELOCITY_LAYER_SETS.fast
  const normalized = Math.max(0, Math.min(1, Number.isFinite(velocity) ? velocity / 127 : 80 / 127))
  const scaled = normalized * (layers.length - 0.01) - 0.5
  const layerIndex = Math.max(0, Math.min(layers.length - 1, Math.round(scaled)))
  const gain = Math.max(0.5, Math.min(1.5, 1 + scaled - layerIndex))
  return { layerIndex, layer: layers[layerIndex], gain }
}

export function nearestReleaseNote(pitch: number): number {
  return clampPianoPitch(pitch)
}

/** Register-dependent damper time (longer for bass strings, shorter for treble). */
export function damperSecondsForPitch(pitch: number): number {
  const normalized = Math.max(0, Math.min(1, (clampPianoPitch(pitch) - 21) / 87))
  return 0.45 - normalized * 0.30
}
