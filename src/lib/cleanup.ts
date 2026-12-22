import { splitHandsTwoWay } from './handSplit.ts'
import { normalizeHandSplitOptions } from './types.ts'
import type { CleanupOptions, CleanupReport, CleanedResult, MidiNoteEvent, ParsedMidi } from './types.ts'

function cloneNotes(notes: MidiNoteEvent[]): MidiNoteEvent[] {
  return notes.map((n) => ({ ...n }))
}

/**
 * Optional performance-MIDI cleanup, inspired by piano-midi-cleanup but tuned conservatively for
 * Transkun. It is never used as DuET input: it only builds the playback / exported performance MIDI.
 */
export function cleanPerformanceMidi(
  inputNotes: MidiNoteEvent[],
  options: CleanupOptions,
): CleanedResult {
  const report: CleanupReport = {
    inputNotes: inputNotes.length,
    outputNotes: inputNotes.length,
    removedTooShort: 0,
    removedTooQuiet: 0,
    removedSoftShort: 0,
    removedOutOfRange: 0,
    removedSemitonePairs: 0,
    removedUnplayable: 0,
    trimmedOverlaps: 0,
    changed: false,
  }
  if (!options.enabled) {
    return { notes: cloneNotes(inputNotes), pedal: [], report }
  }

  const minDur = options.minDurationMs / 1000
  const softShort = options.softShortMs / 1000
  const handSplit = normalizeHandSplitOptions(options.handSplit)
  let notes = cloneNotes(inputNotes)

  // Deterministic first-pass rules. No high-phantom rule is included: it was tuned for Pianotrans'
  // pedal-extended durations and misfires on Transkun.
  notes = notes.filter((n) => {
    const dur = n.end - n.start
    if (n.pitch < 21 || n.pitch > 108) {
      report.removedOutOfRange++
      return false
    }
    if (dur < minDur) {
      report.removedTooShort++
      return false
    }
    if (n.velocity < options.minVelocity) {
      report.removedTooQuiet++
      return false
    }
    if (n.velocity < options.softVelocity && dur <= softShort) {
      report.removedSoftShort++
      return false
    }
    return true
  })

  if (options.removeSemitonePairs) {
    const removed = new Set<number>()
    const sorted = [...notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch)
    for (let i = 0; i < sorted.length; i++) {
      if (removed.has(i)) continue
      for (let j = i + 1; j < sorted.length; j++) {
        if (sorted[j].start - sorted[i].start > options.semitoneWindowMs / 1000) break
        if (removed.has(j) || Math.abs(sorted[j].pitch - sorted[i].pitch) !== 1) continue
        const a = sorted[i], b = sorted[j]
        const aWins = a.velocity > b.velocity || (a.velocity === b.velocity && a.end - a.start >= b.end - b.start)
        removed.add(aWins ? j : i)
        report.removedSemitonePairs++
        if (aWins) break
      }
    }
    notes = notes.filter((_, index) => !removed.has(index))
  }

  if (options.playableReduction) {
    const sorted = [...notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch)
    const groups: MidiNoteEvent[][] = []
    for (const note of sorted) {
      const last = groups[groups.length - 1]
      if (last && note.start - last[0].start <= handSplit.groupStartWindowSeconds) last.push(note)
      else groups.push([note])
    }
    const keep = new Set<string>()
    const maxTotal = handSplit.maxFingers * 2
    for (const group of groups) {
      let current = [...group]
      while (current.length > maxTotal || (current.length > 1 && Math.max(...current.map((n) => n.pitch)) - Math.min(...current.map((n) => n.pitch)) > handSplit.hardSpan)) {
        const pitches = current.map((n) => n.pitch)
        const lo = Math.min(...pitches), hi = Math.max(...pitches)
        const scores = current.map((n) => {
          const hasOctave = current.some((m) => m !== n && m.pitch % 12 === n.pitch % 12 && Math.abs(m.pitch - n.pitch) === 12)
          let cost = hasOctave ? 1 : 3
          if (n.pitch === hi || n.pitch === lo) cost += 5
          cost += n.velocity / 1000
          return cost
        })
        let drop = 0
        for (let i = 1; i < current.length; i++) if (scores[i] < scores[drop]) drop = i
        current.splice(drop, 1)
        report.removedUnplayable++
      }
      for (const n of current) keep.add(n.id)
    }
    notes = notes.filter((n) => keep.has(n.id))
  }

  if (options.trimOverlaps) {
    const byKey = new Map<string, MidiNoteEvent[]>()
    for (const note of notes) {
      const key = `${note.track}:${note.channel}:${note.pitch}`
      const list = byKey.get(key) ?? []
      list.push(note)
      byKey.set(key, list)
    }
    for (const list of byKey.values()) {
      list.sort((a, b) => a.start - b.start)
      for (let i = 0; i + 1 < list.length; i++) {
        if (list[i].end > list[i + 1].start && list[i + 1].start > list[i].start) {
          list[i].end = list[i + 1].start
          report.trimmedOverlaps++
        }
      }
    }
  }

  notes = notes.filter((n) => n.end > n.start)
  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch)
  report.outputNotes = notes.length
  report.changed =
    report.removedTooShort + report.removedTooQuiet + report.removedSoftShort + report.removedOutOfRange +
    report.removedSemitonePairs + report.removedUnplayable + report.trimmedOverlaps > 0
  return { notes, pedal: [], report }
}
export interface PlaybackMidiResult {
  playback: ParsedMidi | null
  cleaned: CleanedResult | null
}

function emptyCleanupReport(inputNotes: number, outputNotes: number): CleanupReport {
  return {
    inputNotes,
    outputNotes,
    removedTooShort: 0,
    removedTooQuiet: 0,
    removedSoftShort: 0,
    removedOutOfRange: 0,
    removedSemitonePairs: 0,
    removedUnplayable: 0,
    trimmedOverlaps: 0,
    changed: false,
  }
}

/**
 * Build the playback/export performance MIDI from the raw performance.
 * DuET always receives the raw `performance` itself; only the returned playback copy is cleaned
 * and/or hand-split. Hand split is independent of the cleanup master switch and defaults to on.
 */
export function buildPlaybackMidi(performance: ParsedMidi | null, options: CleanupOptions): PlaybackMidiResult {
  if (!performance) return { playback: null, cleaned: null }
  const splitHands = options.splitHands !== false
  if (!options.enabled && !splitHands) return { playback: performance, cleaned: null }

  const handSplitOptions = normalizeHandSplitOptions(options.handSplit)
  const effectiveOptions = { ...options, handSplit: handSplitOptions }
  const cleanedBase = options.enabled ? cleanPerformanceMidi(performance.notes, effectiveOptions) : null
  const baseNotes = cleanedBase?.notes ?? cloneNotes(performance.notes)
  const split = splitHands ? splitHandsTwoWay(performance, baseNotes, handSplitOptions) : null
  const playbackNotes = split?.notes ?? baseNotes
  let duration = performance.duration
  for (const note of playbackNotes) if (note.end > duration) duration = note.end
  const playback: ParsedMidi = {
    ...performance,
    notes: playbackNotes,
    pedal: performance.pedal,
    duration,
  }
  if (!cleanedBase && !split) return { playback, cleaned: null }
  const report = cleanedBase?.report ?? emptyCleanupReport(performance.notes.length, playbackNotes.length)
  return {
    playback,
    cleaned: {
      notes: playbackNotes,
      pedal: performance.pedal,
      report,
      ...(split ? { handSplit: split.stats } : {}),
    },
  }
}
