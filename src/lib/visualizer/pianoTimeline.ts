import type { MidiNoteEvent, ParsedMidi, PianoQuality } from '../types'

export const PIANO_ROOT_NOTES = Array.from({ length: 30 }, (_, index) => 21 + index * 3) // A0..C8 every minor third
export const PIANO_HARMONIC_ROOTS = Array.from({ length: 23 }, (_, index) => 21 + index * 3) // A0..D#6 harmS roots
export const PIANO_RELEASE_NOTES = Array.from({ length: 88 }, (_, index) => 21 + index) // A0..C8 chromatic
export const PIANO_VELOCITY_LAYER_SETS: Record<PianoQuality, readonly number[]> = {
  fast: [1, 3, 5, 7, 9, 11, 13, 16],
  high: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
}
export const pianoVelocitySampleKey = (layer: number, root: number): string => `v:${layer}:${root}`

/** Return the true playback duration covering stored duration, every note end, and every pedal event. */
export function effectiveSongDuration(song: ParsedMidi | null | undefined): number {
  if (!song) return 0
  let max = Number.isFinite(song.duration) ? Math.max(0, song.duration) : 0
  for (const note of song.notes ?? []) {
    if (Number.isFinite(note.end) && note.end > max) max = note.end
  }
  for (const ev of song.pedal ?? []) {
    if (Number.isFinite(ev.time) && ev.time > max) max = ev.time
  }
  return max
}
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
  /** Original key-off time before sustain pedal extension. */
  keyOffTime?: number
  /** Damper-touch gain multiplier when caught by a slightly late pedal-down (< 1.0). */
  catchGainScale?: number
  /** True when sustain pedal extended this span past its keyboard release (`keyOffTime`). */
  pedalReleased?: boolean
  /** Smooth half-damping dip when sustain pedal lifts and immediately returns. */
  repedalDip?: { upTime: number; downTime: number; retainGainScale: number }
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
  const songEnd = effectiveSongDuration(song)

  const applyPedalExtension = (span: PianoNoteSpan, releaseIndex: number, damperSec: number): void => {
    const pedalUp = releaseIndex >= 0 ? pedal[releaseIndex].time : songEnd
    if (!Number.isFinite(pedalUp) || pedalUp <= span.end) return
    span.end = pedalUp
    span.pedalReleased = true
    // Rapid pedal refresh (pedalUp -> pedalDown within damper fall time):
    // felt dampers only partially mute the string before lifting again, leaving a warm residual tail.
    if (releaseIndex >= 0 && releaseIndex + 1 < pedal.length && pedal[releaseIndex + 1].down) {
      const nextDown = pedal[releaseIndex + 1].time
      const gap = nextDown - pedalUp
      const repedalWindow = Math.min(0.24, damperSec * 0.75)
      if (gap > 0 && gap <= repedalWindow) {
        const nextReleaseIdx = nextUp[releaseIndex + 1]
        const nextPedalUp = nextReleaseIdx >= 0 ? pedal[nextReleaseIdx].time : songEnd
        const tailCap = nextDown + Math.min(1.1, damperSec * 2.8)
        const extendedEnd = Math.min(songEnd, Math.min(Number.isFinite(nextPedalUp) ? nextPedalUp : songEnd, tailCap))
        if (extendedEnd > nextDown + 0.01) {
          span.repedalDip = {
            upTime: pedalUp,
            downTime: nextDown,
            retainGainScale: Math.max(0.22, Math.min(0.78, Math.exp((-2.6 * gap) / damperSec))),
          }
          span.end = extendedEnd
        }
      }
    }
  }

  for (const span of spans) {
    span.keyOffTime = span.end
    const damperSec = damperSecondsForPitch(span.note.pitch)
    // Find the pedal state at the keyboard release (`span.end`).
    let low = 0
    let high = times.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (times[middle] <= span.end) low = middle + 1
      else high = middle
    }
    const stateIndex = low - 1
    if (stateIndex >= 0 && pedal[stateIndex].down) {
      applyPedalExtension(span, nextUp[stateIndex], damperSec)
      continue
    }
    // Physical damper catch-pedal (matches Pianoteq 9):
    // When a key is released shortly before CC64 goes down, the felt damper is still
    // falling and the pedal catches the ringing string instead of instantly muting it.
    const nextIdx = stateIndex + 1
    if (nextIdx < pedal.length && pedal[nextIdx].down) {
      const gap = pedal[nextIdx].time - span.end
      const catchWindow = Math.min(0.22, damperSec * 0.65)
      if (gap > 0 && gap <= catchWindow) {
        const beforeEnd = span.end
        applyPedalExtension(span, nextUp[nextIdx], damperSec)
        if (span.end > beforeEnd) {
          span.catchGainScale = Math.max(0.28, Math.exp((-1.8 * gap) / damperSec))
        }
      }
    }
  }

  // Same-pitch re-strike damping: a new attack on the same key replaces the previous ringing span.
  const byPitch = new Map<number, PianoNoteSpan[]>()
  for (const span of spans) {
    const p = Math.round(span.note.pitch)
    const list = byPitch.get(p)
    if (list) list.push(span)
    else byPitch.set(p, [span])
  }
  for (const list of byPitch.values()) {
    for (let i = 0; i + 1 < list.length; i++) {
      const prev = list[i]
      const next = list[i + 1]
      if (prev.end > next.start && next.start > prev.start) {
        prev.end = next.start
        if (prev.repedalDip && prev.end <= prev.repedalDip.downTime) {
          delete prev.repedalDip
        }
      }
    }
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
 * Velocity layer mapping for Salamander Grand Piano V3:
 * fast = 8 layers [1, 3, 5, 7, 9, 11, 13, 16]
 * high = 16 layers [1..16] (full studio set)
 * Intersects with `availableLayers` when falling back to an older remote v2 manifest.
 */
export function chooseVelocityLayer(
  velocity: number,
  quality: PianoQuality = 'fast',
  availableLayers?: readonly number[],
): VelocityLayerChoice {
  const target = PIANO_VELOCITY_LAYER_SETS[quality] ?? PIANO_VELOCITY_LAYER_SETS.fast
  let layers: readonly number[] = target
  if (availableLayers && availableLayers.length > 0) {
    const avail = new Set(availableLayers)
    const filtered = target.filter((l) => avail.has(l))
    layers = filtered.length > 0 ? filtered : [...availableLayers].sort((a, b) => a - b)
  }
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
