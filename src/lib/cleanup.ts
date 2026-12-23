import { splitHandsTwoWay } from './handSplit.ts'
import { parseDuetScoreMidiForPlayback } from './midi.ts'
import { normalizeHandSplitOptions } from './types.ts'
import type { CleanupOptions, CleanupReport, CleanedResult, DuetArtifacts, HandSplitStats, MidiNoteEvent, ParsedMidi } from './types.ts'

function cloneNotes(notes: MidiNoteEvent[]): MidiNoteEvent[] {
  return notes.map((n) => ({ ...n }))
}

/**
 * Optional performance-MIDI cleanup, inspired by piano-midi-cleanup but tuned conservatively for
 * Transkun. It is never used as DuET input: it only builds the playback / exported performance MIDI.
 */
function canPlayTwoHands(pitches: number[], maxFingers: number, hardSpan: number): boolean {
  const n = pitches.length
  if (n <= 1) return true
  if (n > maxFingers * 2) return false
  const sorted = [...pitches].sort((a, b) => a - b)
  const minSplit = Math.max(0, n - maxFingers)
  const maxSplit = Math.min(n, maxFingers)
  for (let k = minSplit; k <= maxSplit; k++) {
    if (k > 1 && sorted[k - 1] - sorted[0] > hardSpan) continue
    if (n - k > 1 && sorted[n - 1] - sorted[k] > hardSpan) continue
    return true
  }
  return false
}

export function cleanPerformanceMidi(
  inputNotes: MidiNoteEvent[],
  options: CleanupOptions,
  pedal: Array<{ time: number; value: number }> = [],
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
    return { notes: cloneNotes(inputNotes), pedal: pedal.map((p) => ({ ...p })), report }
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
    notes = sorted.filter((_, index) => !removed.has(index))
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
    for (const group of groups) {
      let current = [...group]
      while (!canPlayTwoHands(current.map((n) => n.pitch), handSplit.maxFingers, handSplit.hardSpan)) {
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
  return { notes, pedal: pedal.map((p) => ({ ...p })), report }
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
  const splitHands = options.splitHands === true
  if (!options.enabled && !splitHands) return { playback: performance, cleaned: null }

  const handSplitOptions = normalizeHandSplitOptions(options.handSplit)
  const effectiveOptions = { ...options, handSplit: handSplitOptions }
  const cleanedBase = options.enabled ? cleanPerformanceMidi(performance.notes, effectiveOptions, performance.pedal) : null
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

function handCounts(notes: MidiNoteEvent[]): HandSplitStats {
  let left = 0
  let right = 0
  for (const n of notes) {
    if (n.channel === 2 || (n.staff !== undefined && n.staff >= 1)) left++
    else right++
  }
  return { left, right, onsetGroups: 0, wideSpanGroups: 0, fastRunChords: 0 }
}

export interface ActivePlaybackResolution extends PlaybackMidiResult {
  source: 'duet' | 'duet-cleaned' | 'performance-cleaned' | 'performance-hands' | 'performance'
  duetMidi: ParsedMidi | null
}

/**
 * Resolve the active MIDI used by Score playback, Waterfall, and option-driven MIDI export:
 * - useDuetMidi ON + DuET ready + cleanDuetMidi OFF -> raw DuET Beat-Mapped score.midi (staff_0/staff_1)
 * - useDuetMidi ON + DuET ready + cleanDuetMidi ON  -> cleaned DuET Beat-Mapped score.midi (no hand re-split)
 * - otherwise -> standalone piano-midi-cleanup / raw performance MIDI
 */
export function resolvePlaybackMidi(
  performance: ParsedMidi | null,
  duet: DuetArtifacts | null,
  options: CleanupOptions,
  skipDuet = false,
): ActivePlaybackResolution {
  const canUseDuet = !skipDuet && options.useDuetMidi && !!duet?.scoreMidi && duet.scoreMidi.byteLength > 0
  if (canUseDuet && duet) {
    const duetMidi = parseDuetScoreMidiForPlayback(duet.scoreMidi, 'score.midi')
    if (options.cleanDuetMidi) {
      const handSplitOptions = normalizeHandSplitOptions(options.handSplit)
      const cleanedBase = cleanPerformanceMidi(
        duetMidi.notes,
        { ...options, enabled: true, splitHands: false, handSplit: handSplitOptions },
        duetMidi.pedal,
      )
      let duration = duetMidi.duration
      for (const note of cleanedBase.notes) if (note.end > duration) duration = note.end
      const playback: ParsedMidi = { ...duetMidi, notes: cleanedBase.notes, pedal: cleanedBase.pedal, duration }
      return {
        playback,
        cleaned: { notes: cleanedBase.notes, pedal: cleanedBase.pedal, report: cleanedBase.report, handSplit: handCounts(cleanedBase.notes) },
        source: 'duet-cleaned',
        duetMidi,
      }
    }
    return {
      playback: duetMidi,
      cleaned: {
        notes: duetMidi.notes,
        pedal: duetMidi.pedal,
        report: emptyCleanupReport(duetMidi.notes.length, duetMidi.notes.length),
        handSplit: handCounts(duetMidi.notes),
      },
      source: 'duet',
      duetMidi,
    }
  }
  const standalone = buildPlaybackMidi(performance, { ...options, useDuetMidi: false, cleanDuetMidi: false })
  const source = options.enabled ? 'performance-cleaned' : options.splitHands ? 'performance-hands' : 'performance'
  return { ...standalone, source, duetMidi: null }
}
