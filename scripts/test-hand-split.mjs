import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { writeMidi as writeMidiFile } from 'midi-file'
import { parseMidiFile, writeMidi } from '../src/lib/midi.ts'
import { buildPlaybackMidi, cleanPerformanceMidi } from '../src/lib/cleanup.ts'
import { DEFAULT_CLEANUP_OPTIONS, DEFAULT_HAND_SPLIT_OPTIONS, normalizeCleanupOptions, normalizeHandSplitOptions } from '../src/lib/types.ts'
import { WebMidiOut } from '../src/lib/visualizer/webMidi.ts'
import { TrifleRenderer } from '../src/lib/visualizer/renderer.ts'
import { DEFAULT_VISUAL_SETTINGS, normalizeVisualSettings } from '../src/lib/visualizer/settings.ts'
import {
  BEAM_WIDTH,
  BLOB_CLEAR_GAP,
  BLOB_CONTEXT_BEATS,
  BLOB_HIGHEST_LINE,
  BLOB_LINE_MOVE_COST,
  BLOB_LOWEST_LINE,
  BLOB_MAX_GAP,
  BLOB_SIDE_COST,
  COMFORT_SPAN,
  EXTRA_FINGER_COST,
  FAST_RUN_EXTRA_NOTE_COST,
  FAST_RUN_MIN_NOTES,
  FAST_RUN_SECONDS,
  GROUP_START_WINDOW_SECONDS,
  HARD_SPAN,
  HARD_SPAN_COST_PER_SEMITONE,
  LEFT_COMFORT_MAX,
  LEFT_HAND_CHANNEL,
  MAX_FINGERS,
  MIN_MOVE_SECONDS,
  MOVE_COST_WEIGHT,
  REGISTER_COST_PER_SEMITONE,
  RIGHT_COMFORT_MIN,
  RIGHT_HAND_CHANNEL,
  SPAN_COST_PER_SEMITONE,
  assignGroups,
  bestPreviousLines,
  blobCost,
  blobLines,
  buildMidiTimeline,
  collectSplitNotes,
  cutOptions,
  groupNotes,
  handCost,
  inFastRun,
  lineScores,
  meterBarBeatsAtTick,
  nextRunLength,
  nextState,
  registerCost,
  searchSplits,
  secondsToTick,
  spanCost,
  splitCost,
  splitHandsTwoWay,
  tickToSeconds,
} from '../src/lib/handSplit.ts'

function ok(value, message) {
  assert.ok(value, message)
}

function approx(actual, expected, message, epsilon = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= epsilon, `${message}: expected ${expected}, got ${actual}`)
}

function makeParsed(rawNotes, options = {}) {
  const ppq = options.ppq ?? 480
  const tempos = options.tempos ?? [{ time: 0, bpm: 120, microsecondsPerBeat: 500000 }]
  const timeSignatures = options.timeSignatures ?? [{ tick: 0, time: 0, numerator: 4, denominator: 4 }]
  const notes = rawNotes.map((entry, index) => {
    if (Array.isArray(entry)) {
      const [pitch, start, end, velocity = 80] = entry
      return { id: `note-${index}`, sourceId: index, track: 0, channel: 0, pitch, velocity, start, end }
    }
    return { id: entry.id ?? `note-${index}`, sourceId: index, track: entry.track ?? 0, channel: entry.channel ?? 0, ...entry }
  }).sort((a, b) => a.start - b.start || a.pitch - b.pitch)
  const duration = Math.max(0, ...notes.map((note) => note.end))
  return {
    name: 'hand-split-test.mid',
    format: 0,
    ppq,
    tracks: [{ index: 0, name: 'Test', noteCount: notes.length, channels: [0] }],
    notes,
    pedal: options.pedal ?? [],
    tempos,
    timeSignatures,
    keySignatures: [],
    channelEvents: [],
    duration,
    endTime: duration,
    cleanup: {
      inputNoteOnEvents: notes.length,
      retainedNotes: notes.length,
      unmatchedNoteOffEvents: 0,
      nonpositiveDurationNotes: 0,
      unclosedNoteOnEvents: 0,
    },
  }
}

function noteChannelsByPitch(notes) {
  return notes.map((note) => `${note.pitch}:${note.channel}`).join(' ')
}

function loadMidiFile(filePath) {
  const bytes = fs.readFileSync(filePath)
  return parseMidiFile(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), path.basename(filePath))
}

function midiBytesToBuffer(bytes) {
  const copy = new Uint8Array(bytes)
  return copy.buffer
}
function handConfig(overrides = {}) {
  return normalizeHandSplitOptions({ ...DEFAULT_HAND_SPLIT_OPTIONS, ...overrides })
}

// 1) Upstream constants (v1.5.19 hand_split_channels.py).
assert.equal(GROUP_START_WINDOW_SECONDS, 0.05)
assert.equal(BEAM_WIDTH, 32)
assert.equal(COMFORT_SPAN, 12)
assert.equal(HARD_SPAN, 14)
assert.equal(SPAN_COST_PER_SEMITONE, 3.0)
assert.equal(HARD_SPAN_COST_PER_SEMITONE, 20.0)
assert.equal(LEFT_COMFORT_MAX, 62)
assert.equal(RIGHT_COMFORT_MIN, 55)
assert.equal(REGISTER_COST_PER_SEMITONE, 1.0)
assert.equal(MOVE_COST_WEIGHT, 0.01)
assert.equal(MIN_MOVE_SECONDS, 0.05)
assert.equal(FAST_RUN_SECONDS, 0.25)
assert.equal(FAST_RUN_MIN_NOTES, 3)
assert.equal(FAST_RUN_EXTRA_NOTE_COST, 3.0)
assert.equal(MAX_FINGERS, 5)
assert.equal(EXTRA_FINGER_COST, 20.0)
assert.equal(BLOB_LOWEST_LINE, 21)
assert.equal(BLOB_HIGHEST_LINE, 108)
assert.equal(BLOB_CONTEXT_BEATS, 1)
assert.equal(BLOB_MAX_GAP, 12)
assert.equal(BLOB_LINE_MOVE_COST, 0.5)
assert.equal(BLOB_SIDE_COST, 4.0)
assert.equal(BLOB_CLEAR_GAP, 4)
assert.equal(RIGHT_HAND_CHANNEL, 0)
assert.equal(LEFT_HAND_CHANNEL, 2)

// 2) Tempo/PPQ/meter conversion (variable tempo and meter are not assumed to be 120 BPM 4/4).
{
  const timeline = buildMidiTimeline({
    ppq: 480,
    tempos: [
      { time: 0, microsecondsPerBeat: 500000, bpm: 120 },
      { time: 1, microsecondsPerBeat: 1000000, bpm: 60 },
    ],
    timeSignatures: [
      { tick: 0, time: 0, numerator: 3, denominator: 4 },
      { tick: 960, time: 1, numerator: 6, denominator: 8 },
      { tick: 1440, time: 2, numerator: 4, denominator: 4 },
    ],
  })
  assert.equal(secondsToTick(0.5, timeline), 480)
  assert.equal(secondsToTick(1, timeline), 960)
  assert.equal(secondsToTick(2, timeline), 1440)
  assert.equal(secondsToTick(2.5, timeline), 1680)
  approx(tickToSeconds(480, timeline), 0.5, 'tickToSeconds 480')
  approx(tickToSeconds(960, timeline), 1, 'tickToSeconds 960')
  approx(tickToSeconds(1440, timeline), 2, 'tickToSeconds 1440')
  approx(tickToSeconds(1680, timeline), 2.5, 'tickToSeconds 1680')
  assert.equal(meterBarBeatsAtTick(0, timeline), 3)
  assert.equal(meterBarBeatsAtTick(959, timeline), 3)
  assert.equal(meterBarBeatsAtTick(960, timeline), 3)
  assert.equal(meterBarBeatsAtTick(1440, timeline), 4)
  const slowTimeline = buildMidiTimeline({ ppq: 480, tempos: [{ time: 0, bpm: 107, microsecondsPerBeat: 560000 }], timeSignatures: [] })
  assert.equal(secondsToTick(0.56, slowTimeline), 480)
  approx(tickToSeconds(480, slowTimeline), 0.56, '560000 tempo tick')
}{
  // Multiple set_tempo events at one tick: the last event wins when ParsedMidi.tempos is read back.
  const events = [
    { tick: 0, event: { type: 'setTempo', microsecondsPerBeat: 500000 } },
    { tick: 0, event: { type: 'noteOn', channel: 0, noteNumber: 60, velocity: 80 } },
    { tick: 480, event: { type: 'noteOff', channel: 0, noteNumber: 60, velocity: 0 } },
    { tick: 480, event: { type: 'setTempo', microsecondsPerBeat: 600000 } },
    { tick: 480, event: { type: 'setTempo', microsecondsPerBeat: 300000 } },
    { tick: 480, event: { type: 'noteOn', channel: 0, noteNumber: 64, velocity: 80 } },
    { tick: 720, event: { type: 'noteOff', channel: 0, noteNumber: 64, velocity: 0 } },
    { tick: 720, event: { type: 'noteOn', channel: 0, noteNumber: 67, velocity: 80 } },
    { tick: 960, event: { type: 'noteOff', channel: 0, noteNumber: 67, velocity: 0 } },
  ].sort((a, b) => a.tick - b.tick)
  const track = []
  let previousTick = 0
  for (const { tick, event } of events) {
    track.push({ ...event, deltaTime: tick - previousTick })
    previousTick = tick
  }
  track.push({ type: 'endOfTrack', deltaTime: 0 })
  const bytes = writeMidiFile({ header: { format: 0, numTracks: 1, ticksPerBeat: 480 }, tracks: [track] })
  const parsed = parseMidiFile(midiBytesToBuffer(bytes), 'duplicate-tempo.mid')
  assert.equal(parsed.tempos.length, 2)
  assert.equal(parsed.tempos[1].time, 0.5)
  assert.equal(parsed.tempos[1].microsecondsPerBeat, 300000)
  const timeline = buildMidiTimeline(parsed)
  assert.equal(secondsToTick(parsed.notes[1].start, timeline), 480)
  assert.equal(secondsToTick(parsed.notes[2].start, timeline), 720)
  approx(tickToSeconds(720, timeline), 0.65, 'last same-tick tempo wins')
}

// 3) Cost branches.
approx(spanCost([]), 0, 'span empty')
approx(spanCost([60]), 0, 'span single')
approx(spanCost([60, 72]), 0, 'span comfort edge')
approx(spanCost([60, 73]), 3, 'span soft cost')
approx(spanCost([60, 74]), 6, 'span hard edge')
approx(spanCost([60, 76]), 46, 'span hard cost')
approx(registerCost([60, 63, 64], [55, 54, 50]), 9, 'register cost')
assert.equal(nextRunLength([60, 64], 0.1, 0, 3), 0)
assert.equal(nextRunLength([60], 0.2, 0.1, 2), 3)
assert.equal(nextRunLength([60], 0.5, 0.1, 2), 1)
assert.equal(nextRunLength([60], 0.1, null, 0), 1)
assert.equal(inFastRun(0.1, 0, 3), true)
assert.equal(inFastRun(0.1, 0, 2), false)
assert.equal(inFastRun(0.3, 0, 3), false)
approx(handCost([], 0, null, null, 0), 0, 'hand empty')
approx(handCost([60, 72], 0, null, null, 0), 0, 'hand comfort span')
approx(handCost([60, 73], 0, null, null, 0), 3, 'hand span cost')
approx(handCost([1, 2, 3, 4, 5, 6], 0, null, null, 0), 20, 'extra finger cost')
approx(handCost([64], 1.0, 60, 0.5, 1), 0.08, 'movement cost')
approx(handCost([64], 0.5001, 60, 0.5, 1), 0.8, 'minimum movement window')
approx(handCost([60, 64, 67], 0.1, 60, 0.0, 3), 3.6 + (0.01 * (191 / 3 - 60) / 0.1), 'fast run extra note cost')
const blobLine = { line: 65, clarity: 1 }
approx(blobCost([[50, 60], [70, 80]], blobLine), 0, 'blob cost clean')
approx(blobCost([[60, 66], [64, 70]], blobLine), 8, 'blob wrong side cost')
approx(blobCost([[60, 66], [64, 70]], { line: 65, clarity: 0.5 }), 4, 'blob clarity scaling')
assert.deepEqual(cutOptions(3, 2), [[0], [1], [2], [3]])
assert.deepEqual(bestPreviousLines([0, 0, 0]), [0, 1, 2])
// 3b) Configurable algorithm constants: normalization, every cost branch, blob Viterbi, beam width and shared cleanup usage.
{
  const custom = {
    ...DEFAULT_HAND_SPLIT_OPTIONS,
    groupStartWindowSeconds: 0.09,
    beamWidth: 64,
    comfortSpan: 9,
    hardSpan: 11,
    spanCostPerSemitone: 1.5,
    hardSpanCostPerSemitone: 9,
    leftComfortMax: 58,
    rightComfortMin: 61,
    registerCostPerSemitone: 2,
    moveCostWeight: 0.03,
    minMoveSeconds: 0.02,
    fastRunSeconds: 0.15,
    fastRunMinNotes: 4,
    fastRunExtraNoteCost: 6,
    maxFingers: 4,
    extraFingerCost: 12,
    blobLowestLine: 30,
    blobHighestLine: 90,
    blobContextBeats: 2,
    blobMaxGap: 8,
    blobLineMoveCost: 0.25,
    blobSideCost: 7,
    blobClearGap: 3,
  }
  assert.deepEqual(normalizeHandSplitOptions(custom), custom, 'all algorithm constants must round-trip')
  assert.deepEqual(normalizeHandSplitOptions({}), DEFAULT_HAND_SPLIT_OPTIONS)
  assert.equal(normalizeHandSplitOptions({ beamWidth: 0 }).beamWidth, 1)
  assert.equal(normalizeHandSplitOptions({ comfortSpan: 20, hardSpan: 10 }).hardSpan, 20)
  assert.equal(normalizeHandSplitOptions({ blobLowestLine: 80, blobHighestLine: 40 }).blobHighestLine, 80)
  assert.equal(normalizeHandSplitOptions({ fastRunMinNotes: 0 }).fastRunMinNotes, 1)
  const migrated = normalizeCleanupOptions({ maxNotesPerHand: 7, maxSpan: 19 })
  assert.equal(migrated.handSplit.maxFingers, 7, 'legacy maxNotesPerHand should migrate into shared maxFingers')
  assert.equal(migrated.handSplit.hardSpan, 19, 'legacy maxSpan should migrate into shared hardSpan')
  const legacyTight = normalizeCleanupOptions({ maxSpan: 8 }).handSplit
  assert.equal(legacyTight.hardSpan, 8)
  assert.equal(legacyTight.comfortSpan, 8, 'legacy maxSpan below default comfortSpan must stay within comfort <= hard')
  assert.deepEqual(normalizeCleanupOptions({ handSplit: custom }).handSplit, custom)
  assert.equal(normalizeCleanupOptions({ handSplit: { beamWidth: 12 } }).handSplit.maxFingers, DEFAULT_HAND_SPLIT_OPTIONS.maxFingers)

  const cfg = handConfig({
    comfortSpan: 5,
    hardSpan: 8,
    spanCostPerSemitone: 2,
    hardSpanCostPerSemitone: 7,
    leftComfortMax: 50,
    rightComfortMin: 70,
    registerCostPerSemitone: 0.5,
    maxFingers: 2,
    extraFingerCost: 11,
    moveCostWeight: 0.2,
    minMoveSeconds: 0.1,
    fastRunSeconds: 0.5,
    fastRunMinNotes: 2,
    fastRunExtraNoteCost: 4,
    blobSideCost: 9,
  })
  approx(spanCost([60, 66], cfg), 2, 'custom comfort/hard span cost')
  approx(spanCost([60, 72], cfg), 34, 'custom hard span cost')
  approx(registerCost([55], [60], cfg), 7.5, 'custom register cost')
  assert.equal(nextRunLength([60], 0.2, 0, 1, cfg), 2)
  assert.equal(nextRunLength([60], 0.6, 0, 1, cfg), 1)
  assert.equal(nextRunLength([60], 0.2, 0, 1, handConfig({ fastRunSeconds: 0 })), 1)
  assert.equal(inFastRun(0.2, 0, 2, cfg), true)
  assert.equal(inFastRun(0.2, 0, 1, cfg), false)
  assert.equal(inFastRun(0.2, 0, 2, handConfig({ fastRunSeconds: 0 })), false)
  assert.equal(inFastRun(0.2, 0, 2, handConfig({ fastRunMinNotes: 3 })), false)
  const baseHandCost = spanCost([60, 64, 67], cfg) + 11 + (0.2 * Math.abs(191 / 3 - 60) / 0.2)
  approx(handCost([60, 64, 67], 0.2, 60, 0, 1, cfg), baseHandCost, 'custom fastRunMinNotes keeps a short run inactive')
  approx(handCost([60, 64, 67], 0.2, 60, 0, 2, cfg), baseHandCost + (2 * 4 * (1 - 0.2 / 0.5)), 'custom hand cost composition')
  approx(handCost([64], 0.01, 60, 0, 0, cfg), 0.2 * 4 / 0.1, 'custom minMoveSeconds')
  approx(handCost([1, 2, 3], 0, null, null, 0, cfg), 11, 'custom maxFingers/extraFingerCost')

  const scoreCfg = handConfig({ blobLowestLine: 40, blobHighestLine: 45, blobMaxGap: 5 })
  const scores = lineScores([36, 48], scoreCfg)
  assert.equal(scores.length, 6)
  approx(scores[42 - 40], 5, 'custom blob range/max gap')
  approx(lineScores([36, 48], handConfig({ blobLowestLine: 40, blobHighestLine: 45, blobMaxGap: 2 }))[42 - 40], 2)
  assert.deepEqual(bestPreviousLines([10, 0, 1], handConfig({ blobLineMoveCost: 0 })), [0, 0, 0])
  assert.deepEqual(bestPreviousLines([10, 0, 1], handConfig({ blobLineMoveCost: 100 })), [0, 1, 2])
  approx(blobCost([[60, 70], [50]], { line: 65, clarity: 1 }, cfg), 18, 'custom blob side cost')

  const timeline = buildMidiTimeline(makeParsed([]))
  const placed = collectSplitNotes([
    { id: 'l0', track: 0, channel: 0, pitch: 40, velocity: 80, start: 0, end: 0.2 },
    { id: 'l1', track: 0, channel: 0, pitch: 43, velocity: 80, start: 0, end: 0.2 },
    { id: 'h0', track: 0, channel: 0, pitch: 72, velocity: 80, start: 0.5, end: 0.7 },
    { id: 'h1', track: 0, channel: 0, pitch: 76, velocity: 80, start: 0.5, end: 0.7 },
    { id: 'l2', track: 0, channel: 0, pitch: 40, velocity: 80, start: 1, end: 1.2 },
    { id: 'l3', track: 0, channel: 0, pitch: 43, velocity: 80, start: 1, end: 1.2 },
  ], timeline)
  const noContext = blobLines(placed, 480, 2, handConfig({ blobLowestLine: 50, blobHighestLine: 70, blobContextBeats: 0, blobClearGap: 2 }))
  assert.equal(noContext.length, 3)
  assert.ok(noContext.every((blob) => blob.line >= 50 && blob.line <= 70))
  assert.deepEqual(noContext.map((blob) => blob.line), [50, 50, 50], 'blobContextBeats=0 must only inspect the current beat')
  const context = blobLines(placed, 480, 2, handConfig({ blobLowestLine: 50, blobHighestLine: 70, blobContextBeats: 1, blobClearGap: 2 }))
  assert.ok(context.every((blob) => blob.line >= 50 && blob.line <= 70))
  assert.ok(context.some((blob) => blob.line > 50), 'blobContextBeats=1 should see the surrounding low/high blobs')
  assert.ok(context.every((blob) => blob.clarity === 1), 'custom blobClearGap=2 should saturate clarity to 1')
  const lowClarity = blobLines(placed, 480, 2, handConfig({ blobLowestLine: 50, blobHighestLine: 70, blobContextBeats: 1, blobClearGap: 24 }))
  assert.ok(lowClarity.some((blob) => blob.clarity < 1), 'custom blobClearGap must scale clarity')

  const nearby = makeParsed([[60, 0, 0.3], [64, 0.08, 0.38]])
  assert.equal(splitHandsTwoWay(nearby, nearby.notes, handConfig({ groupStartWindowSeconds: 0.05 })).stats.onsetGroups, 2)
  assert.equal(splitHandsTwoWay(nearby, nearby.notes, handConfig({ groupStartWindowSeconds: 0.1 })).stats.onsetGroups, 1)

  const beamParsed = makeParsed([
    [55, 0, 0.3], [62, 0, 0.3], [70, 0, 0.3],
    [58, 0.4, 0.7], [66, 0.4, 0.7], [70, 0.4, 0.7], [76, 0.4, 0.7], [81, 0.4, 0.7],
    [57, 0.8, 1.1], [63, 0.8, 1.1], [70, 0.8, 1.1],
    [98, 1.2, 1.5], [100, 1.2, 1.5], [104, 1.2, 1.5], [106, 1.2, 1.5], [108, 1.2, 1.5],
  ])
  const beamOne = splitHandsTwoWay(beamParsed, beamParsed.notes, handConfig({ beamWidth: 1 }))
  const beamFull = splitHandsTwoWay(beamParsed, beamParsed.notes, handConfig({ beamWidth: 32 }))
  assert.notEqual(noteChannelsByPitch(beamOne.notes), noteChannelsByPitch(beamFull.notes), 'beamWidth must affect beam search results')

  const cleanupWith = (handSplit = {}) => normalizeCleanupOptions({
    enabled: true,
    playableReduction: true,
    minDurationMs: 0,
    minVelocity: 0,
    softVelocity: 0,
    softShortMs: 0,
    handSplit: { ...DEFAULT_HAND_SPLIT_OPTIONS, ...handSplit },
  })
  const chord = makeParsed([[60, 0, 0.4], [64, 0, 0.4], [67, 0, 0.4]]).notes
  assert.equal(cleanPerformanceMidi(chord, cleanupWith()).report.removedUnplayable, 0)
  const fingerReduced = cleanPerformanceMidi(chord, cleanupWith({ maxFingers: 1 }))
  assert.equal(fingerReduced.report.removedUnplayable, 1, 'playableReduction must use shared maxFingers')
  assert.equal(fingerReduced.notes.length, 2)
  const widePair = makeParsed([[50, 0, 0.4], [64, 0, 0.4]]).notes
  assert.equal(cleanPerformanceMidi(widePair, cleanupWith({ hardSpan: 12 })).report.removedUnplayable, 0, 'two-hand wide pair is playable (one note per hand)')
  const unplayableSpread = makeParsed([[40, 0, 0.4], [53, 0, 0.4], [66, 0, 0.4]]).notes
  assert.equal(cleanPerformanceMidi(unplayableSpread, cleanupWith({ hardSpan: 14 })).report.removedUnplayable, 0)
  const spanReduced = cleanPerformanceMidi(unplayableSpread, cleanupWith({ hardSpan: 12 }))
  assert.equal(spanReduced.report.removedUnplayable, 1, 'playableReduction must use shared hardSpan across two hands')
  assert.equal(spanReduced.notes.length, 2)
  const staggered = makeParsed([[60, 0, 0.3], [64, 0.08, 0.38], [67, 0.16, 0.46]]).notes
  assert.equal(cleanPerformanceMidi(staggered, cleanupWith({ maxFingers: 1, groupStartWindowSeconds: 0.05 })).report.removedUnplayable, 0)
  assert.equal(cleanPerformanceMidi(staggered, cleanupWith({ maxFingers: 1, groupStartWindowSeconds: 0.2 })).report.removedUnplayable, 1, 'playableReduction must use shared groupStartWindowSeconds')

  const combinedRaw = makeParsed([[48, 0, 0.4], [52, 0, 0.4], [55, 0, 0.4], [72, 0, 0.4], [76, 0, 0.4]])
  const combinedOptions = normalizeCleanupOptions({
    enabled: true,
    playableReduction: true,
    minDurationMs: 0,
    minVelocity: 0,
    softVelocity: 0,
    softShortMs: 0,
    handSplit: { ...DEFAULT_HAND_SPLIT_OPTIONS, maxFingers: 1, hardSpan: 50, groupStartWindowSeconds: 0.1 },
  })
  const combined = buildPlaybackMidi(combinedRaw, combinedOptions)
  assert.equal(combinedRaw.notes.length, 5, 'shared config must not mutate raw DuET input')
  assert.equal(combined.playback.notes.length, 2)
  assert.equal(combined.cleaned.report.removedUnplayable, 3)
  assert.equal(combined.cleaned.handSplit.left + combined.cleaned.handSplit.right, 2)
  assert.ok(combined.playback.notes.every((note) => note.channel === 0 || note.channel === 2))
  const splitOnlyCustom = buildPlaybackMidi(nearby, normalizeCleanupOptions({ handSplit: { ...DEFAULT_HAND_SPLIT_OPTIONS, groupStartWindowSeconds: 0.1 } }))
  assert.equal(splitOnlyCustom.cleaned.handSplit.onsetGroups, 1, 'hand split playback must use configured groupStartWindowSeconds')
}

// 4) Per-beat Viterbi blob line and line cost.
{
  const parsed = makeParsed([], {})
  const timeline = buildMidiTimeline(parsed)
  const notes = collectSplitNotes([
    { id: 'a', track: 0, channel: 0, pitch: 40, velocity: 80, start: 0, end: 0.2 },
    { id: 'b', track: 0, channel: 0, pitch: 43, velocity: 80, start: 0, end: 0.2 },
    { id: 'c', track: 0, channel: 0, pitch: 72, velocity: 80, start: 0, end: 0.2 },
    { id: 'd', track: 0, channel: 0, pitch: 76, velocity: 80, start: 0, end: 0.2 },
    { id: 'e', track: 0, channel: 0, pitch: 41, velocity: 80, start: 0.5, end: 0.7 },
    { id: 'f', track: 0, channel: 0, pitch: 44, velocity: 80, start: 0.5, end: 0.7 },
    { id: 'g', track: 0, channel: 0, pitch: 74, velocity: 80, start: 0.5, end: 0.7 },
    { id: 'h', track: 0, channel: 0, pitch: 78, velocity: 80, start: 0.5, end: 0.7 },
    { id: 'i', track: 0, channel: 0, pitch: 60, velocity: 80, start: 1.0, end: 1.2 },
  ], timeline)
  const groups = groupNotes(notes)
  assert.equal(groups.length, 3)
  const blobs = blobLines(notes, timeline.ppq, 2)
  assert.deepEqual(blobs, [
    { line: 56, clarity: 1 },
    { line: 53, clarity: 1 },
    { line: 53, clarity: 1 },
  ])
  const scores = lineScores([40, 41, 43, 44, 72, 74, 76, 78])
  assert.equal(scores.length, BLOB_HIGHEST_LINE - BLOB_LOWEST_LINE + 1)
  approx(scores[56 - BLOB_LOWEST_LINE], 11.5, 'line score 56')
  approx(scores[57 - BLOB_LOWEST_LINE], 12, 'line score 57')
}

// 5) split_cost / next_state / search_splits / assign_groups.
{
  const group = [
    { pitch: 48, startTicks: 0, startSeconds: 0, hand: null },
    { pitch: 52, startTicks: 0, startSeconds: 0, hand: null },
    { pitch: 55, startTicks: 0, startSeconds: 0, hand: null },
    { pitch: 72, startTicks: 0, startSeconds: 0, hand: null },
    { pitch: 76, startTicks: 0, startSeconds: 0, hand: null },
  ]
  const initial = { pitch: [null, null], onset: [null, null], run: [0, 0], cost: 0, cuts: null, parent: null }
  const blob = { line: 64, clarity: 1 }
  const split = [[48, 52, 55], [72, 76]]
  const expectedCost = handCost([48, 52, 55], 0, null, null, 0) + handCost([72, 76], 0, null, null, 0) + registerCost([48, 52, 55], [72, 76]) + blobCost(split, blob)
  approx(splitCost(split, 0, initial, blob), expectedCost, 'split cost composition')
  const child = nextState(initial, split, 0.25, 1, [3], initial)
  approx(child.cost, 1, 'next state cost')
  approx(child.pitch[0], 155 / 3, 'next state left center')
  approx(child.pitch[1], 74, 'next state right center')
  approx(child.run[0], 0, 'chord resets single-note run')
  approx(child.run[1], 0, 'chord resets right run')
  assert.equal(child.cuts[0], 3)
  const cuts = searchSplits([group], 2, [blob], 480)
  assert.deepEqual(cuts, [[3]])
  assignGroups([group], 2, [blob], 480)
  assert.equal(group[0].hand, 'left')
  assert.equal(group[2].hand, 'left')
  assert.equal(group[3].hand, 'right')
  assert.equal(group[4].hand, 'right')
}

// 6) Deterministic integration scenarios.
{
  const parsed = makeParsed([
    [48, 0, 0.4], [52, 0, 0.4], [55, 0, 0.4], [72, 0, 0.4], [76, 0, 0.4],
    [50, 0.5, 0.9], [54, 0.5, 0.9], [57, 0.5, 0.9], [74, 0.5, 0.9],
  ])
  const snapshot = JSON.stringify(parsed)
  const result = splitHandsTwoWay(parsed)
  assert.equal(noteChannelsByPitch(result.notes), '48:2 52:2 55:2 72:0 76:0 50:2 54:2 57:2 74:0')
  assert.equal(result.notes.length, parsed.notes.length)
  for (let index = 0; index < result.notes.length; index += 1) {
    const before = parsed.notes[index]
    const after = result.notes[index]
    for (const field of ['id', 'sourceId', 'track', 'pitch', 'velocity', 'start', 'end']) {
      assert.equal(after[field], before[field], `note ${index} field ${field} changed`)
    }
    assert.equal(before.channel, 0, 'input note channel must not be mutated')
    assert.ok(after.channel === 0 || after.channel === 2, 'output channel must be 0 or 2')
  }
  assert.equal(JSON.stringify(parsed), snapshot, 'input ParsedMidi must not be mutated')
  assert.deepEqual(result.stats, { left: 6, right: 3, onsetGroups: 2, wideSpanGroups: 0, fastRunChords: 0 })
}
{
  const fast = makeParsed([[72, 0, 1], [74, 0.08, 1.08], [76, 0.16, 1.16], [77, 0.24, 1.24], [76, 0.32, 0.9], [79, 0.32, 0.9]])
  const result = splitHandsTwoWay(fast)
  assert.equal(noteChannelsByPitch(result.notes), '72:0 74:0 76:0 77:0 76:0 79:0')
  assert.equal(result.stats.fastRunChords, 1)
}
{
  const wide = makeParsed([[36, 0, 0.4], [48, 0, 0.4], [60, 0, 0.4], [72, 0, 0.4], [84, 0, 0.4], [96, 0, 0.4], [88, 0.5, 0.9], [91, 0.5, 0.9]])
  const result = splitHandsTwoWay(wide)
  assert.equal(noteChannelsByPitch(result.notes), '36:2 48:2 60:2 72:0 84:0 96:0 88:0 91:0')
  assert.equal(result.stats.wideSpanGroups, 1)
  assert.equal(result.stats.left + result.stats.right, wide.notes.length)
}
{
  const register = makeParsed([[64, 0, 0.4], [50, 0, 0.4], [65, 0.5, 0.9], [51, 0.5, 0.9]])
  const result = splitHandsTwoWay(register)
  assert.equal(noteChannelsByPitch(result.notes), '50:2 64:0 51:2 65:0')
}

// 7) MIDI export uses note.channel and duplicates CC64 to requested pedal channels only.
{
  const notes = [
    { id: 'l', track: 0, channel: 2, pitch: 48, velocity: 90, start: 0, end: 0.5 },
    { id: 'r', track: 0, channel: 0, pitch: 72, velocity: 80, start: 0.25, end: 0.75 },
  ]
  const pedal = [{ time: 0, value: 127 }, { time: 1, value: 0 }]
  const splitBytes = writeMidi(notes, { pedal, pedalChannels: [0, 2], ppq: 480, tempoMicroseconds: 500000 })
  const parsed = parseMidiFile(midiBytesToBuffer(splitBytes), 'split.mid')
  assert.deepEqual(parsed.notes.map((note) => note.channel).sort(), [0, 2])
  const cc = parsed.channelEvents.filter((event) => (event.status & 0xf0) === 0xb0 && event.data1 === 64)
  const cc0 = cc.filter((event) => (event.status & 0x0f) === 0).map((event) => [event.time, event.data2])
  const cc2 = cc.filter((event) => (event.status & 0x0f) === 2).map((event) => [event.time, event.data2])
  assert.deepEqual(cc0.map((event) => event[1]), [127, 0])
  assert.deepEqual(cc2.map((event) => event[1]), [127, 0])
  assert.equal(cc0.length, 2)
  assert.equal(cc2.length, 2)
  for (let index = 0; index < 2; index += 1) approx(cc0[index][0], cc2[index][0], 'pedal channel timing')
  approx(cc0[0][0], 0, 'pedal start time')
  approx(cc0[1][0], 1, 'pedal end time')
  const defaultBytes = writeMidi(notes, { pedal, ppq: 480, tempoMicroseconds: 500000 })
  const defaultMidi = parseMidiFile(midiBytesToBuffer(defaultBytes), 'default.mid')
  const defaultCc = defaultMidi.channelEvents.filter((event) => (event.status & 0xf0) === 0xb0 && event.data1 === 64)
  assert.equal(defaultCc.length, 2)
  assert.ok(defaultCc.every((event) => (event.status & 0x0f) === 0), 'without pedalChannels CC64 should stay on channel 0')
  assert.deepEqual(defaultMidi.notes.map((note) => note.channel).sort(), [0, 2])
}

// 8) Playback integration: hand split is independent from cleanup and never alters DuET input.
{
  assert.deepEqual(normalizeCleanupOptions(undefined), DEFAULT_CLEANUP_OPTIONS)
  assert.equal(DEFAULT_CLEANUP_OPTIONS.useDuetMidi, true)
  assert.equal(DEFAULT_CLEANUP_OPTIONS.cleanDuetMidi, false)
  assert.equal(DEFAULT_CLEANUP_OPTIONS.enabled, false)
  assert.equal(DEFAULT_CLEANUP_OPTIONS.splitHands, false)
  assert.equal(normalizeCleanupOptions(undefined, { skipDuet: true }).useDuetMidi, false)
  assert.equal(normalizeCleanupOptions(undefined, { skipDuet: true }).splitHands, true, 'skipDuet must default splitHands on')
  assert.equal(normalizeCleanupOptions({ enabled: false, splitHands: undefined }).splitHands, true, 'legacy project without useDuetMidi preserves splitHands default on')
  assert.equal(normalizeCleanupOptions({ useDuetMidi: false, splitHands: false }).splitHands, false, 'explicit off must be preserved')
  assert.equal(normalizeCleanupOptions({ useDuetMidi: true, enabled: true, splitHands: true }).enabled, false, 'useDuetMidi forces standalone enabled off')
  assert.equal(normalizeCleanupOptions({ useDuetMidi: true, enabled: true, splitHands: true }).splitHands, false, 'useDuetMidi forces standalone splitHands off')
  assert.equal(normalizeCleanupOptions({}).enabled, false)

  const parsed = makeParsed(
    [
      [48, 0, 0.4, 90], [52, 0, 0.4, 90], [55, 0, 0.4, 90],
      [72, 0, 0.4, 90], [76, 0, 0.4, 90],
      [50, 0.5, 0.9, 20],
      [74, 0.5, 0.9, 90],
    ],
    {
      pedal: [{ time: 0.25, value: 127 }, { time: 1.25, value: 0 }],
      tempos: [
        { time: 0, bpm: 120, microsecondsPerBeat: 500000 },
        { time: 1, bpm: 90, microsecondsPerBeat: 666667 },
      ],
      timeSignatures: [
        { tick: 0, time: 0, numerator: 4, denominator: 4 },
        { tick: 960, time: 1, numerator: 6, denominator: 8 },
      ],
    },
  )
  const snapshot = JSON.stringify(parsed)

  const splitOnly = buildPlaybackMidi(parsed, normalizeCleanupOptions(undefined, { skipDuet: true }))
  assert.ok(splitOnly.playback && splitOnly.cleaned)
  assert.equal(splitOnly.cleaned.report.inputNotes, 7)
  assert.equal(splitOnly.cleaned.report.outputNotes, 7)
  assert.equal(splitOnly.cleaned.handSplit?.left, 4)
  assert.equal(splitOnly.cleaned.handSplit?.right, 3)
  assert.equal(splitOnly.cleaned.handSplit.left + splitOnly.cleaned.handSplit.right, 7)
  assert.deepEqual(splitOnly.playback.notes.map((note) => note.channel).sort(), [0, 0, 0, 2, 2, 2, 2])
  assert.deepEqual(splitOnly.playback.pedal, parsed.pedal)
  assert.deepEqual(splitOnly.playback.tempos, parsed.tempos)
  assert.deepEqual(splitOnly.playback.timeSignatures, parsed.timeSignatures)
  assert.equal(splitOnly.playback.ppq, parsed.ppq)
  assert.equal('handSplit' in splitOnly.cleaned.report, false)

  const cleanedAndSplit = buildPlaybackMidi(parsed, normalizeCleanupOptions({ enabled: true }))
  assert.ok(cleanedAndSplit.playback && cleanedAndSplit.cleaned)
  assert.equal(cleanedAndSplit.cleaned.report.removedTooQuiet, 1)
  assert.equal(cleanedAndSplit.cleaned.report.outputNotes, 6)
  assert.equal(cleanedAndSplit.cleaned.handSplit.left + cleanedAndSplit.cleaned.handSplit.right, 6)
  assert.equal(cleanedAndSplit.playback.notes.length, 6)
  assert.ok(cleanedAndSplit.playback.notes.every((note) => note.channel === 0 || note.channel === 2))
  assert.deepEqual(cleanedAndSplit.playback.pedal, parsed.pedal)
  assert.deepEqual(cleanedAndSplit.cleaned.notes, cleanedAndSplit.playback.notes)

  const disabled = buildPlaybackMidi(parsed, normalizeCleanupOptions({ splitHands: false }))
  assert.equal(disabled.playback, parsed, 'both options off should reuse the unmodified performance object')
  assert.equal(disabled.cleaned, null)
  assert.ok(parsed.notes.every((note) => note.channel === 0))

  const cleanupOnly = buildPlaybackMidi(parsed, normalizeCleanupOptions({ enabled: true, splitHands: false }))
  assert.ok(cleanupOnly.playback && cleanupOnly.cleaned)
  assert.equal(cleanupOnly.cleaned.handSplit, undefined)
  assert.equal(cleanupOnly.playback.notes.length, 6)
  assert.ok(cleanupOnly.playback.notes.every((note) => note.channel === 0), 'cleanup without hand split must keep original channels')

  assert.equal(JSON.stringify(parsed), snapshot, 'playback builders must not mutate the raw performance MIDI')
}

// 9) Web MIDI emits on each note's hand channel (0x90 | channel / 0x80 | channel).
{
  const output = new WebMidiOut()
  const sent = []
  const timers = []
  const fakeOutput = { send(message) { sent.push([...message]) } }
  output.output = fakeOutput
  output.enabled = true
  const song = makeParsed([[48, 0, 0.5, 90], [72, 0, 1.0, 80]])
  song.notes[0].channel = 2
  song.notes[1].channel = 0
  const originalSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return 0 }
  try {
    output.tick(song, 0, true)
  } finally {
    globalThis.setTimeout = originalSetTimeout
  }
  assert.deepEqual(sent, [[0x92, 48, 90], [0x90, 72, 80]])
  assert.deepEqual(timers.map((timer) => timer.ms), [500, 1000])
  sent.length = 0
  for (const timer of timers) timer.fn()
  assert.deepEqual(sent, [[0x82, 48, 0], [0x80, 72, 0]])
}

// 10) Waterfall renderer colors channel 0 (right) and channel 2 (left) differently.
{
  const renderer = new TrifleRenderer()
  const left = { id: 'l', track: 0, channel: 2, pitch: 48, velocity: 80, start: 0, end: 0.5 }
  const right = { id: 'r', track: 0, channel: 0, pitch: 72, velocity: 80, start: 0, end: 0.5 }
  const leftColor = renderer.noteColor(left, DEFAULT_VISUAL_SETTINGS)
  const rightColor = renderer.noteColor(right, DEFAULT_VISUAL_SETTINGS)
  assert.notEqual(leftColor, rightColor, 'left/right hand channels must use distinct waterfall colors')
  assert.equal(leftColor, 'rgba(70, 130, 255, 1)')
  assert.equal(rightColor, 'rgba(116, 226, 255, 1)')
}
// 10b) Keyboard defaults, legacy v2->v3 Petrichor migration, and edge-to-edge enforcement.
{
  assert.equal(DEFAULT_VISUAL_SETTINGS.keyboard.x, 0)
  assert.equal(DEFAULT_VISUAL_SETTINGS.keyboard.width, 1)
  const legacy = normalizeVisualSettings({
    keyboard: { x: 0.5, width: 0.5, y: 0.82, height: 0.21, whiteColor: 'ffffffff', blackColor: '101010ff' },
  })
  assert.equal(legacy.effectControlsVersion, 3, 'legacy profiles should migrate to v3 Petrichor defaults')
  assert.equal(legacy.keyboard.x, 0)
  assert.equal(legacy.keyboard.width, 1)
  assert.equal(legacy.keyboard.y, DEFAULT_VISUAL_SETTINGS.keyboard.y)
  assert.equal(legacy.keyboard.height, DEFAULT_VISUAL_SETTINGS.keyboard.height)

  const preview = normalizeVisualSettings({
    effectControlsVersion: 3,
    keyboard: { y: 838 / 1080, height: 230 / 1080 },
    lookAheadSeconds: 5,
    introEnabled: false,
  })
  assert.equal(preview.keyboard.y, (1080 - 248) / 1080)
  assert.equal(preview.keyboard.height, 248 / 1080)
  assert.equal(preview.lookAheadSeconds, 5)
  assert.equal(preview.introEnabled, false)
  assert.equal(DEFAULT_VISUAL_SETTINGS.lookAheadSeconds, 3)

  const v3 = normalizeVisualSettings({
    effectControlsVersion: 3,
    keyboard: { x: 0.5, width: 0.5, y: 0.82, height: 0.21, whiteColor: 'ffffffff', blackColor: '101010ff' },
  })
  assert.equal(v3.keyboard.x, 0, 'v3 keyboard x should be normalized to the left edge')
  assert.equal(v3.keyboard.width, 1, 'v3 keyboard width should be normalized to full bleed')
  assert.equal(v3.keyboard.y, 0.82, 'v3 keyboard y should be preserved')
  assert.equal(v3.keyboard.height, 0.21, 'v3 keyboard height should be preserved')
  assert.equal(v3.keyboard.whiteColor, 'ffffffff', 'v3 keyboard color should be preserved')
}

// 8) 3144-note performance benchmark (must stay in the millisecond range on this desktop target).
{
  const notes = []
  let id = 0
  for (let bar = 0; bar < 262; bar += 1) {
    const t = bar * 2
    const add = (pitch, start, end) => notes.push({
      id: `long-${id}`, sourceId: id++, track: 0, channel: 0, pitch, velocity: 80, start, end,
    })
    add(59, t, t + 0.25); add(62, t, t + 0.25); add(36, t, t + 2)
    add(55, t + 0.25, t + 0.5); add(52, t + 0.5, t + 0.75)
    add(59, t + 0.75, t + 1.25); add(62, t + 0.75, t + 1.25); add(67, t + 0.9, t + 1.1)
    add(55, t + 1.25, t + 1.75); add(52, t + 1.5, t + 2); add(64, t + 1.65, t + 1.85); add(55, t + 1.75, t + 2)
  }
  const longParsed = makeParsed(notes)
  const started = performance.now()
  const result = splitHandsTwoWay(longParsed)
  const elapsed = performance.now() - started
  ok(result.notes.length === 3144, `long MIDI note count changed: ${result.notes.length}`)
  ok(result.stats.left + result.stats.right === 3144, 'long MIDI hand counts must sum to note count')
  ok(new Set(result.notes.map((note) => note.channel)).size === 2, 'long MIDI should contain both hand channels')
  ok(elapsed < 1000, `3144-note split took too long: ${elapsed.toFixed(1)}ms`)
  console.log(`3144-note split: ${elapsed.toFixed(1)}ms (left ${result.stats.left}, right ${result.stats.right}, ${result.stats.onsetGroups} groups)`)
}

// 9) Optional live parity against upstream hibikiwtnb/piano-midi-cleanup hand_split_channels.py --hands 2.
function buildParityMidi(filePath) {
  const ppq = 480
  const events = []
  const add = (tick, event) => events.push({ tick, event })
  add(0, { type: 'setTempo', microsecondsPerBeat: 560000 })
  add(0, { type: 'timeSignature', numerator: 3, denominator: 4 })
  add(1920, { type: 'setTempo', microsecondsPerBeat: 400000 })
  add(1920, { type: 'timeSignature', numerator: 6, denominator: 8 })
  add(3840, { type: 'setTempo', microsecondsPerBeat: 700000 })
  add(3840, { type: 'timeSignature', numerator: 4, denominator: 4 })
  const addNote = (tick, pitch, duration, velocity = 80) => {
    add(tick, { type: 'noteOn', channel: 0, noteNumber: pitch, velocity })
    add(tick + duration, { type: 'noteOff', channel: 0, noteNumber: pitch, velocity: 0 })
  }
  const chords = [[36, 43, 48, 52, 55], [38, 45, 50, 54, 57], [40, 47, 52, 56, 59], [41, 48, 53, 57, 60]]
  const melody = [72, 74, 76, 79, 76, 74, 72, 67, 69, 72, 74, 76]
  let tick = 0
  for (let bar = 0; bar < 12; bar += 1) {
    for (const pitch of chords[bar % chords.length]) addNote(tick, pitch, 360, 64 + (pitch % 24))
    addNote(tick + 60, melody[bar % melody.length], 300, 96)
    addNote(tick + 420, melody[(bar + 3) % melody.length] + 12, 240, 84)
    if (bar % 3 === 0) for (const pitch of [36, 48, 60, 72, 84, 96]) addNote(tick + 720, pitch, 220, 90)
    if (bar % 4 === 1) {
      const run = [72, 74, 76, 77, 79, 81]
      for (let index = 0; index < run.length; index += 1) addNote(tick + 720 + index * 70, run[index], 60, 88 - index)
      addNote(tick + 720 + run.length * 70, 76, 160, 90)
      addNote(tick + 720 + run.length * 70, 79, 160, 90)
    }
    if (bar % 4 === 3) {
      addNote(tick + 60, 64, 200)
      addNote(tick + 60, 50, 200)
      addNote(tick + 360, 62, 180, 70)
      addNote(tick + 360, 44, 180, 70)
    }
    tick += bar < 3 ? 1440 : bar < 6 ? 960 : 1280
  }
  for (let index = 0, pedalTick = 10; index < 10; index += 1, pedalTick += 500) {
    add(pedalTick, { type: 'controller', channel: 0, controllerType: 64, value: 127 })
    add(pedalTick + 300, { type: 'controller', channel: 0, controllerType: 64, value: 0 })
  }
  events.sort((a, b) => a.tick - b.tick || ((a.event.type === 'noteOff' ? -1 : 1) - (b.event.type === 'noteOff' ? -1 : 1)))
  const track = []
  let previous = 0
  for (const { tick: eventTick, event } of events) {
    track.push({ ...event, deltaTime: eventTick - previous })
    previous = eventTick
  }
  const bytes = writeMidiFile({ header: { format: 0, numTracks: 1, ticksPerBeat: ppq }, tracks: [track] })
  fs.writeFileSync(filePath, Buffer.from(bytes))
}

const upstreamScript = process.env.PIANO_MIDI_CLEANUP_PY
if (upstreamScript) {
  const python = process.env.PIANO_MIDI_CLEANUP_PYTHON || 'python'
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piano-bell-handparity-'))
  try {
    const originalPath = path.join(tempDir, 'original.mid')
    const pythonPath = path.join(tempDir, 'python.mid')
    buildParityMidi(originalPath)
    fs.copyFileSync(originalPath, pythonPath)
    const run = spawnSync(python, [upstreamScript, '--hands', '2', pythonPath], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: path.dirname(upstreamScript) },
    })
    if (run.status !== 0) {
      throw new Error(`upstream hand split failed (${run.status}): ${run.stderr || run.stdout}`)
    }
    const original = loadMidiFile(originalPath)
    const pythonResult = loadMidiFile(pythonPath)
    const tsResult = splitHandsTwoWay(original)
    const key = (note) => `${note.start.toFixed(5)}|${note.pitch}|${note.end.toFixed(5)}|${note.velocity}`
    const tsRows = tsResult.notes.map((note) => ({ key: key(note), channel: note.channel })).sort((a, b) => a.key.localeCompare(b.key))
    const pyRows = pythonResult.notes.map((note) => ({ key: key(note), channel: note.channel })).sort((a, b) => a.key.localeCompare(b.key))
    assert.equal(tsRows.length, pyRows.length, 'upstream/TS note count mismatch')
    const mismatches = []
    for (let index = 0; index < tsRows.length; index += 1) {
      if (tsRows[index].key !== pyRows[index].key || tsRows[index].channel !== pyRows[index].channel) {
        mismatches.push({ index, ts: tsRows[index], python: pyRows[index] })
      }
    }
    assert.deepEqual(mismatches, [], 'TS hand split channels differ from upstream Python')
    const pythonLeft = pyRows.filter((row) => row.channel === LEFT_HAND_CHANNEL).length
    const pythonRight = pyRows.filter((row) => row.channel === RIGHT_HAND_CHANNEL).length
    assert.equal(tsResult.stats.left, pythonLeft)
    assert.equal(tsResult.stats.right, pythonRight)
    console.log(`upstream Python parity: ${tsRows.length} notes matched (left ${pythonLeft}, right ${pythonRight})`)
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
} else {
  console.log('upstream Python parity: skipped (set PIANO_MIDI_CLEANUP_PY and PIANO_MIDI_CLEANUP_PYTHON to enable)')
}

console.log('hand split unit + regression tests: ok')
