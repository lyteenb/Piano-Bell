import { HAND_CHANNELS, splitHands } from './handSplit.ts'
import { parseDuetScoreMidiForPlayback } from './midi.ts'
import { applyBpmAndFirstBeat } from './pmc/bpmFirstBeat.ts'
import { assignGlissHands, extractGlissRuns, glissSplitSpans, restoreGlissRuns } from './pmc/gliss.ts'
import { detectKeySignatures } from './pmc/keySignature.ts'
import { applyPlayableReduction } from './pmc/playableReduction.ts'
import { applyTrimOverlaps } from './pmc/trimOverlaps.ts'
import {
  normalizeBpmFixOptions,
  normalizeGlissOptions,
  normalizeHandSplitOptions,
  normalizeKeySignatureOptions,
  normalizePlayableOptions,
  normalizeTrimOverlapsOptions,
} from './types.ts'
import type {
  CleanupOptions,
  CleanupReport,
  CleanedResult,
  DuetArtifacts,
  HandSplitStats,
  MidiNoteEvent,
  ParsedMidi,
} from './types.ts'

function cloneNotes(notes: MidiNoteEvent[]): MidiNoteEvent[] {
  return notes.map((n) => ({ ...n }))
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
 * First-pass deterministic rule cleaning (synced with piano-midi-cleanup `clean_midi_rules.py`).
 * Intentionally excludes `high_phantom` (tuned for Pianotrans pedal-extended notes, misfires on Transkun).
 */
export function cleanPerformanceMidi(
  inputNotes: MidiNoteEvent[],
  options: CleanupOptions,
  pedal: Array<{ time: number; value: number }> = [],
  midiContext?: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'>,
): CleanedResult {
  const report = emptyCleanupReport(inputNotes.length, inputNotes.length)
  if (!options.enabled) {
    return { notes: cloneNotes(inputNotes), pedal: pedal.map((p) => ({ ...p })), report }
  }

  const ppq = midiContext?.ppq ?? 480
  const tempoUs = midiContext?.tempos?.[0]?.microsecondsPerBeat ?? 500_000
  const secondsPerBeat = tempoUs / 1_000_000
  const minDur = options.minDurationMs / 1000
  const softBeats = options.softShortBeats ?? 0.25
  const softShortSec = softBeats > 0 ? softBeats * secondsPerBeat : 0
  const handSplit = normalizeHandSplitOptions(options.handSplit)
  const rawPlayable = options.playable
  const playableBase = normalizePlayableOptions(rawPlayable)
  const playableOpts = {
    ...playableBase,
    maxNotesPerHand: rawPlayable && rawPlayable.maxNotesPerHand !== 4
      ? playableBase.maxNotesPerHand
      : Math.min(playableBase.maxNotesPerHand, handSplit.maxFingers),
    maxSpan: rawPlayable && rawPlayable.maxSpan !== 12
      ? playableBase.maxSpan
      : (handSplit.hardSpan !== 14 ? handSplit.hardSpan : playableBase.maxSpan),
  }
  const trimOpts = normalizeTrimOverlapsOptions(options.trim)
  const ctxMidi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'> = midiContext ?? {
    ppq,
    tempos: [{ time: 0, bpm: 60_000_000 / tempoUs, microsecondsPerBeat: tempoUs }],
    timeSignatures: [{ tick: 0, time: 0, numerator: 4, denominator: 4 }],
  }

  let notes = cloneNotes(inputNotes)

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
    if (softShortSec > 0 && n.velocity < options.softVelocity && dur <= softShortSec) {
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
        const a = sorted[i]
        const b = sorted[j]
        const aWins = a.velocity > b.velocity || (a.velocity === b.velocity && a.end - a.start >= b.end - b.start)
        removed.add(aWins ? j : i)
        report.removedSemitonePairs++
        if (aWins) break
      }
    }
    notes = sorted.filter((_, index) => !removed.has(index))
  }

  // Standalone cleanPerformanceMidi calls (e.g. unit tests) also run playableReduction and trimOverlaps
  // when invoked directly outside buildPlaybackMidi.
  if (options.playableReduction) {
    const red = applyPlayableReduction(ctxMidi, notes, playableOpts, handSplit, null)
    notes = red.notes
    report.removedUnplayable = red.removedCount
    report.unsolvedPlayableGroups = red.unsolvedGroups
    report.mergedFastChords = red.mergedFastChords
    report.mergedFastChordNotes = red.mergedFastChordNotes
  }

  if (options.trimOverlaps) {
    const trimmed = applyTrimOverlaps(ctxMidi, notes, pedal, trimOpts, handSplit)
    notes = trimmed.notes
    report.trimmedOverlaps = trimmed.trimmedCount
    report.trimDetail = trimmed.detail
  }

  notes = notes.filter((n) => n.end > n.start)
  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch)
  report.outputNotes = notes.length
  report.changed =
    report.removedTooShort +
    report.removedTooQuiet +
    report.removedSoftShort +
    report.removedOutOfRange +
    report.removedSemitonePairs +
    report.removedUnplayable +
    (report.mergedFastChordNotes ?? 0) +
    report.trimmedOverlaps > 0
  return { notes, pedal: pedal.map((p) => ({ ...p })), report }
}

export interface PlaybackMidiResult {
  playback: ParsedMidi | null
  cleaned: CleanedResult | null
}

/**
 * Full upstream postprocess.py pipeline for performance MIDI:
 * 1. Optional BPM fix, meter detect/override & first-beat alignment
 * 2. Optional Viterbi key signature detection & write
 * 3. Optional glissando extraction (keeps runs safe during cleanup/split/trim)
 * 4. Rule cleaning (without high_phantom)
 * 5. Playable reduction (pre-split for 2-hand; post-split for 3-hand player 1)
 * 6. Hand split (2/3/4 hands, with playable limits & gliss hand clearance)
 * 7. Full musical overlap trim (PedalGuard + arpeggio protection + 4 rules)
 * 8. Optional glissando restore (even spacing, length normalization, optional key fill)
 *
 * DuET always receives the raw `performance` itself; only the returned playback copy is transformed.
 */
const duetCache = new WeakMap<Uint8Array, ParsedMidi>()
const keyCache = new WeakMap<ParsedMidi, { key: string; result: ReturnType<typeof detectKeySignatures> }>()

export function buildPlaybackMidi(performance: ParsedMidi | null, options: CleanupOptions): PlaybackMidiResult {
  if (!performance) return { playback: null, cleaned: null }
  const splitEnabled = options.splitHands === true
  const cleanupEnabled = options.enabled === true
  const bpmOpts = normalizeBpmFixOptions(options.bpmFix)
  const keyOpts = normalizeKeySignatureOptions(options.keySignature)
  const glissOpts = normalizeGlissOptions(options.gliss)
  const handSplitOpts = normalizeHandSplitOptions(options.handSplit)
  const playableOpts = normalizePlayableOptions(options.playable)
  const trimOpts = normalizeTrimOverlapsOptions(options.trim)

  const runBpm = cleanupEnabled && bpmOpts.enabled && (bpmOpts.bpmMode !== 'keep' || bpmOpts.timeSignature !== 'keep' || bpmOpts.firstBeatMode !== 'off')
  const runKeys = cleanupEnabled && keyOpts.enabled
  const runGliss = cleanupEnabled && glissOpts.enabled

  if (!cleanupEnabled && !splitEnabled) return { playback: performance, cleaned: null }

  let workingNotes = cloneNotes(performance.notes)
  let workingPedal = performance.pedal.map((p) => ({ ...p }))
  let workingTempos = performance.tempos.map((t) => ({ ...t }))
  let workingTimeSigs = performance.timeSignatures.map((ts) => ({ ...ts }))
  let workingKeySigs = (performance.keySignatures ?? []).map((ks) => ({ ...ks }))

  const report = emptyCleanupReport(performance.notes.length, performance.notes.length)

  // Step 1: BPM / Meter / First Beat
  if (runBpm) {
    const bpmRes = applyBpmAndFirstBeat(performance, workingNotes, workingPedal, bpmOpts)
    workingNotes = bpmRes.notes
    workingPedal = bpmRes.pedal
    workingTempos = bpmRes.tempos
    workingTimeSigs = bpmRes.timeSignatures
    report.bpmFix = bpmRes.summary
    report.changed = true
  }

  const midiMeta: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures' | 'notes'> = {
    ppq: performance.ppq,
    tempos: workingTempos,
    timeSignatures: workingTimeSigs,
    notes: workingNotes,
  }

  // Step 2: Key signature detection
  if (runKeys) {
    const key = JSON.stringify([keyOpts.changeCost, runBpm && bpmOpts])
    const saved = keyCache.get(performance)
    const keyRes = saved?.key === key ? saved.result : detectKeySignatures(midiMeta, workingNotes, keyOpts.changeCost)
    keyCache.set(performance, { key, result: keyRes })
    if (keyRes.events.length) {
      workingKeySigs = keyRes.events
      report.keySegments = keyRes.segments
      report.changed = true
    }
  }

  // Step 3: Glissando extraction (before cleaning/playable/split/trim)
  let extractedGliss: ReturnType<typeof extractGlissRuns> | null = null
  if (runGliss) {
    extractedGliss = extractGlissRuns(midiMeta, workingNotes, glissOpts)
    workingNotes = extractedGliss.remainingNotes
    report.glissRejected = extractedGliss.rejectedCount
  }

  // Step 4: Rule cleaning (duration / velocity / soft-short-beats / semitone pairs)
  if (cleanupEnabled) {
    const rulesOnly = cleanPerformanceMidi(
      workingNotes,
      { ...options, playableReduction: false, trimOverlaps: false },
      workingPedal,
      midiMeta,
    )
    workingNotes = rulesOnly.notes
    report.removedOutOfRange = rulesOnly.report.removedOutOfRange
    report.removedTooShort = rulesOnly.report.removedTooShort
    report.removedTooQuiet = rulesOnly.report.removedTooQuiet
    report.removedSoftShort = rulesOnly.report.removedSoftShort
    report.removedSemitonePairs = rulesOnly.report.removedSemitonePairs
  }

  // Step 5a: 2-hand playable reduction runs BEFORE hand split (upstream postprocess.py)
  const useThreeHandPlayable = splitEnabled && handSplitOpts.hands === 3
  if (cleanupEnabled && options.playableReduction && !useThreeHandPlayable) {
    const red = applyPlayableReduction(midiMeta, workingNotes, playableOpts, handSplitOpts, null)
    workingNotes = red.notes
    report.removedUnplayable = red.removedCount
    report.unsolvedPlayableGroups = red.unsolvedGroups
    report.mergedFastChords = red.mergedFastChords
    report.mergedFastChordNotes = red.mergedFastChordNotes
  }

  // Step 6: Hand split (2/3/4 hands, with gliss hand assignment + playable limits)
  let splitStats: HandSplitStats | undefined
  if (splitEnabled) {
    if (extractedGliss && extractedGliss.runs.length) {
      assignGlissHands(midiMeta, extractedGliss.runs, workingNotes)
    }
    const limits: [number, number] | null =
      cleanupEnabled && options.playableReduction && handSplitOpts.hands === 2
        ? [playableOpts.maxNotesPerHand, playableOpts.maxSpan]
        : null
    const glissSpans =
      extractedGliss && extractedGliss.runs.length && handSplitOpts.hands === 2
        ? glissSplitSpans(extractedGliss.runs)
        : null
    const split = splitHands(midiMeta, workingNotes, handSplitOpts, { limits, glissSpans })
    workingNotes = split.notes
    splitStats = split.stats
  }

  // Step 5b: 3-hand playable reduction runs AFTER 3-hand split, targeting player 1 (left + right)
  if (cleanupEnabled && options.playableReduction && useThreeHandPlayable) {
    const red = applyPlayableReduction(midiMeta, workingNotes, playableOpts, handSplitOpts, ['left', 'right'])
    workingNotes = red.notes
    report.removedUnplayable = red.removedCount
    report.unsolvedPlayableGroups = red.unsolvedGroups
    report.mergedFastChords = red.mergedFastChords
    report.mergedFastChordNotes = red.mergedFastChordNotes
  }

  // Step 7: Full musical overlap trimming (runs AFTER hand split so per-hand rules & PedalGuard work!)
  if (cleanupEnabled && options.trimOverlaps) {
    const trimmed = applyTrimOverlaps(midiMeta, workingNotes, workingPedal, trimOpts, handSplitOpts)
    workingNotes = trimmed.notes
    report.trimmedOverlaps = trimmed.trimmedCount
    report.trimDetail = trimmed.detail
  }

  // Step 8: Glissando restore
  if (extractedGliss && extractedGliss.runs.length) {
    const restored = restoreGlissRuns(midiMeta, workingNotes, extractedGliss.runs, glissOpts)
    workingNotes = restored.notes
    report.glissRuns = restored.summaries
    report.glissFilledNotes = restored.filledTotal
    if (restored.summaries.length > 0) report.changed = true
  }

  workingNotes = workingNotes.filter((n) => n.end > n.start)
  workingNotes.sort((a, b) => a.start - b.start || a.pitch - b.pitch)

  if (splitStats) {
    const finalCounts = handCounts(workingNotes)
    splitStats = {
      ...splitStats,
      left: finalCounts.left,
      right: finalCounts.right,
      ...(splitStats.hands && splitStats.hands >= 3 ? { secondRight: finalCounts.secondRight ?? 0 } : {}),
      ...(splitStats.hands === 4 ? { secondLeft: finalCounts.secondLeft ?? 0 } : {}),
    }
  }

  report.outputNotes = workingNotes.length
  report.changed =
    report.changed ||
    report.removedTooShort +
      report.removedTooQuiet +
      report.removedSoftShort +
      report.removedOutOfRange +
      report.removedSemitonePairs +
      report.removedUnplayable +
      (report.mergedFastChordNotes ?? 0) +
      report.trimmedOverlaps >
      0

  const playbackShift = report.bpmFix?.shiftSeconds ?? 0
  let duration = Math.max(0, performance.duration + playbackShift)
  for (const note of workingNotes) if (note.end > duration) duration = note.end

  const playback: ParsedMidi = {
    ...performance,
    playbackShift,
    notes: workingNotes,
    pedal: workingPedal,
    tempos: workingTempos,
    timeSignatures: workingTimeSigs,
    keySignatures: workingKeySigs,
    duration,
    endTime: workingPedal.reduce((t, p) => Math.max(t, p.time), duration),
  }

  return {
    playback,
    cleaned: {
      notes: workingNotes,
      pedal: workingPedal,
      report,
      ...(splitStats ? { handSplit: splitStats } : {}),
    },
  }
}

function handCounts(notes: MidiNoteEvent[]): HandSplitStats {
  let left = 0
  let right = 0
  let secondRight = 0
  let secondLeft = 0
  for (const n of notes) {
    if (n.channel === HAND_CHANNELS.left || (n.channel !== HAND_CHANNELS.second_left && n.staff !== undefined && n.staff >= 1)) left++
    else if (n.channel === HAND_CHANNELS.second_left) secondLeft++
    else if (n.channel === HAND_CHANNELS.second_right) secondRight++
    else right++
  }
  return {
    hands: secondLeft > 0 ? 4 : secondRight > 0 ? 3 : 2,
    left,
    right,
    ...(secondRight > 0 ? { secondRight } : {}),
    ...(secondLeft > 0 ? { secondLeft } : {}),
    onsetGroups: 0,
    wideSpanGroups: 0,
    fastRunChords: 0,
  }
}

export interface ActivePlaybackResolution extends PlaybackMidiResult {
  source: 'duet' | 'duet-cleaned' | 'performance-cleaned' | 'performance-hands' | 'performance'
  duetMidi: ParsedMidi | null
}

/**
 * Resolve the active MIDI used by Score playback, Waterfall, and option-driven MIDI export:
 * - useDuetMidi ON + DuET ready -> parse DuET's Beat-Mapped score.midi directly; if cleanDuetMidi is ON,
 *   apply cleanup rules (keeping DuET's original staff split intact, never running hand-split).
 * - useDuetMidi OFF (or skipDuet / DuET unavailable) -> use performance MIDI with optional cleanup/hand-split.
 */
export function resolvePlaybackMidi(
  performance: ParsedMidi | null,
  duet: Pick<DuetArtifacts, 'scoreMidi'> | null,
  options: CleanupOptions,
  skipDuet = false,
): ActivePlaybackResolution {
  if (!skipDuet && options.useDuetMidi && duet?.scoreMidi?.byteLength) {
    const duetMidi = duetCache.get(duet.scoreMidi) ?? parseDuetScoreMidiForPlayback(duet.scoreMidi, `${(performance?.name ?? 'score').replace(/\.[^.]+$/, '')}_score.midi`)
    duetCache.set(duet.scoreMidi, duetMidi)
    if (!options.cleanDuetMidi) {
      return {
        source: 'duet',
        duetMidi,
        playback: duetMidi,
        cleaned: {
          notes: duetMidi.notes,
          pedal: duetMidi.pedal,
          report: emptyCleanupReport(duetMidi.notes.length, duetMidi.notes.length),
          handSplit: handCounts(duetMidi.notes),
        },
      }
    }
    // Apply cleanup pipeline onto DuET's score MIDI while preserving DuET's staff/channel split (splitHands=false)
    const duetCleanupOpts: CleanupOptions = {
      ...options,
      enabled: true,
      splitHands: false,
      bpmFix: { ...options.bpmFix, enabled: false }, // Never distort DuET's Beat-Mapped tempo track
    }
    const built = buildPlaybackMidi(duetMidi, duetCleanupOpts)
    const playback = built.playback ?? duetMidi
    return {
      source: 'duet-cleaned',
      duetMidi,
      playback,
      cleaned: built.cleaned
        ? { ...built.cleaned, handSplit: handCounts(playback.notes) }
        : {
            notes: playback.notes,
            pedal: playback.pedal,
            report: emptyCleanupReport(duetMidi.notes.length, playback.notes.length),
            handSplit: handCounts(playback.notes),
          },
    }
  }

  const standaloneOptions: CleanupOptions = {
    ...options,
    useDuetMidi: false,
    cleanDuetMidi: false,
  }
  const built = buildPlaybackMidi(performance, standaloneOptions)
  const source: ActivePlaybackResolution['source'] = standaloneOptions.enabled
    ? 'performance-cleaned'
    : standaloneOptions.splitHands
      ? 'performance-hands'
      : 'performance'
  return { source, duetMidi: null, ...built }
}

export interface PreviewInput {
  performance: ParsedMidi | null
  duet: Pick<DuetArtifacts, 'scoreMidi'> | null
  skipDuet: boolean
}

export function resolvePreview(options: CleanupOptions, performance: ParsedMidi | null,
  duet: PreviewInput['duet'] = null, skipDuet = false) {
  return resolvePlaybackMidi(performance, duet, options.bpmFix.exportOnly
    ? { ...options, bpmFix: { ...options.bpmFix, firstBeatMode: 'off' } }
    : options, skipDuet)
}
