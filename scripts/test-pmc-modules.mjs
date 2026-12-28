import assert from 'node:assert/strict'
import { writeMidi, parseMidiFile } from '../src/lib/midi.ts'
import {
  normalizeCleanupOptions,
  DEFAULT_CLEANUP_OPTIONS,
  DEFAULT_HAND_SPLIT_OPTIONS,

} from '../src/lib/types.ts'
import { buildPlaybackMidi, resolvePlaybackMidi, resolvePreview } from '../src/lib/cleanup.ts'
import { splitHands } from '../src/lib/handSplit.ts'
import { parseMeter, detectMeter, isCompoundMeter, barBeatsFromMeter } from '../src/lib/pmc/meter.ts'
import { detectKeySignatures } from '../src/lib/pmc/keySignature.ts'
import { chooseAppliedBpm, beatIsDottedQuarter, estimateFirstBeat, applyBpmAndFirstBeat } from '../src/lib/pmc/bpmFirstBeat.ts'
import { extractGlissRuns, assignGlissHands, glissSplitSpans, restoreGlissRuns } from '../src/lib/pmc/gliss.ts'
import { planPlayableGroup, applyPlayableReduction } from '../src/lib/pmc/playableReduction.ts'
import { applyTrimOverlaps } from '../src/lib/pmc/trimOverlaps.ts'
import { analyzeChords } from '../src/lib/pmc/chordAnalysis.ts'
import { parseChordSymbol, formatHarmonyXml, injectChordSymbolsIntoMusicXml } from '../src/lib/pmc/musicXmlChords.ts'
import { parseMusicXmlBars } from '../src/lib/scoreSync.ts'
import { analyzeMeasureQuality } from '../src/lib/pmc/measureQuality.ts'
import { routeQualityRepairs } from '../src/lib/pmc/repairStrategy.ts'

function makeParsed(notes, extras = {}) {
  const duration = notes.length ? Math.max(...notes.map((n) => n.end)) : 0
  return {
    name: 'test.mid',
    ppq: extras.ppq ?? 480,
    duration,
    tempos: extras.tempos ?? [{ time: 0, ticks: 0, bpm: 120 }],
    timeSignatures: extras.timeSignatures ?? [{ ticks: 0, time: 0, numerator: 4, denominator: 4 }],
    keySignatures: extras.keySignatures ?? [],
    notes: notes.map((n, i) => ({
      id: n.id ?? `n${i}`,
      track: n.track ?? 0,
      channel: n.channel ?? 0,
      pitch: n.pitch,
      velocity: n.velocity ?? 80,
      start: n.start,
      end: n.end,
      staff: n.staff,
    })),
    pedal: extras.pedal ?? [],
    trackCount: extras.trackCount ?? 1,
  }
}

// 1) meter.ts: 4/4, 3/4, 6/8 detection + compound meter geometry
{
  const m68 = parseMeter('6/8')
  assert.deepEqual(m68, { numerator: 6, denominator: 8 })
  assert.equal(isCompoundMeter(m68.numerator, m68.denominator), true)
  assert.equal(barBeatsFromMeter(m68.numerator, m68.denominator), 3)

  // Clear 3/4 waltz: bass every 3 beats (1.5s at 120bpm) + higher chords on beats 2 & 3
  const waltzNotes = []
  for (let bar = 0; bar < 8; bar++) {
    const t0 = bar * 1.5
    waltzNotes.push({ pitch: 36, velocity: 105, start: t0, end: t0 + 0.45 })
    waltzNotes.push({ pitch: 60, velocity: 72, start: t0 + 0.5, end: t0 + 0.9 })
    waltzNotes.push({ pitch: 64, velocity: 72, start: t0 + 0.5, end: t0 + 0.9 })
    waltzNotes.push({ pitch: 60, velocity: 70, start: t0 + 1.0, end: t0 + 1.4 })
    waltzNotes.push({ pitch: 64, velocity: 70, start: t0 + 1.0, end: t0 + 1.4 })
  }
  const waltz = makeParsed(waltzNotes)
  const det34 = detectMeter(waltz.notes, 120)
  assert.equal(det34.label, '3/4', `expected 3/4 waltz, got ${det34.label}`)

  // Clear 4/4 march: bass every 4 beats (2.0s)
  const marchNotes = []
  for (let bar = 0; bar < 8; bar++) {
    const t0 = bar * 2.0
    marchNotes.push({ pitch: 36, velocity: 110, start: t0, end: t0 + 0.45 })
    marchNotes.push({ pitch: 60, velocity: 75, start: t0 + 0.5, end: t0 + 0.9 })
    marchNotes.push({ pitch: 43, velocity: 90, start: t0 + 1.0, end: t0 + 1.45 })
    marchNotes.push({ pitch: 64, velocity: 75, start: t0 + 1.5, end: t0 + 1.9 })
  }
  const march = makeParsed(marchNotes)
  const det44 = detectMeter(march.notes, 120)
  assert.equal(det44.label, '4/4', `expected 4/4 march, got ${det44.label}`)
  console.log('✓ meter.ts (3/4, 4/4, 6/8 compound meter)')
}

// 2) keySignature.ts + writeMidi / parseMidiFile 0xFF 0x59 round-trip
{
  const notes = []
  const cScale = [48, 52, 55, 60, 62, 64, 65, 67, 69, 71, 72]
  for (let bar = 0; bar < 8; bar++) {
    for (let b = 0; b < 4; b++) {
      const t = bar * 2.0 + b * 0.5
      notes.push({ pitch: cScale[(bar * 4 + b) % cScale.length], velocity: 85, start: t, end: t + 0.45 })
      notes.push({ pitch: 48, velocity: 80, start: t, end: t + 0.45 })
    }
  }
  const aScale = [57, 61, 64, 66, 68, 69, 71, 73, 76]
  for (let bar = 8; bar < 16; bar++) {
    for (let b = 0; b < 4; b++) {
      const t = bar * 2.0 + b * 0.5
      notes.push({ pitch: aScale[(bar * 4 + b) % aScale.length], velocity: 85, start: t, end: t + 0.45 })
      notes.push({ pitch: 45, velocity: 80, start: t, end: t + 0.45 })
    }
  }
  const parsed = makeParsed(notes)
  const ks = detectKeySignatures(parsed, parsed.notes, 4)
  assert.ok(ks.events.length >= 2, `expected modulation (>=2 key signatures), got ${ks.events.length}`)
  assert.equal(ks.events[0].key, 'C', `expected opening C major, got ${ks.events[0].key}`)
  assert.equal(ks.events[ks.events.length - 1].key, 'A', `expected closing A major, got ${ks.events[ks.events.length - 1].key}`)

  const bytes = writeMidi(parsed.notes, {
    ppq: parsed.ppq,
    tempos: parsed.tempos,
    timeSignatures: parsed.timeSignatures,
    keySignatures: ks.events,
  })
  const reparsed = parseMidiFile(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), 'ks-test.mid')
  assert.ok(reparsed.keySignatures && reparsed.keySignatures.length >= 2, 'keySignatures must round-trip via 0xFF 0x59')
  assert.equal(reparsed.keySignatures[0].key, 'C')
  assert.equal(reparsed.keySignatures[reparsed.keySignatures.length - 1].key, 'A')
  console.log('✓ keySignature.ts (Viterbi modulation + 0xFF 0x59 MIDI round-trip)')
}

// 3) bpmFirstBeat.ts: BPM rounding, dotted-quarter 6/8, first-beat alignment
{
  const bpmRes = chooseAppliedBpm(120.02, 30)
  assert.equal(bpmRes.rounded, true)
  assert.equal(bpmRes.bpm, 120)

  const compoundNotes = []
  for (let i = 0; i < 16; i++) {
    for (let sub = 0; sub < 3; sub++) {
      const t = i * 0.5 + sub * (0.5 / 3)
      compoundNotes.push({ pitch: sub === 0 ? 48 : 64, velocity: sub === 0 ? 100 : 70, start: t, end: t + 0.12 })
    }
  }
  const compoundParsed = makeParsed(compoundNotes)
  assert.equal(typeof beatIsDottedQuarter(compoundParsed.notes, 120), 'boolean')

  const shiftedNotes = [{ pitch: 67, velocity: 70, start: 0.25, end: 0.48 }]
  for (let bar = 0; bar < 6; bar++) {
    const downbeat = 0.5 + bar * 2.0
    shiftedNotes.push({ pitch: 36, velocity: 110, start: downbeat, end: downbeat + 0.45 })
    shiftedNotes.push({ pitch: 60, velocity: 75, start: downbeat + 0.5, end: downbeat + 0.9 })
    shiftedNotes.push({ pitch: 64, velocity: 75, start: downbeat + 1.0, end: downbeat + 1.4 })
    shiftedNotes.push({ pitch: 67, velocity: 75, start: downbeat + 1.5, end: downbeat + 1.9 })
  }
  const shifted = makeParsed(shiftedNotes)
  const fb = estimateFirstBeat(shifted.notes, 500_000, 4)
  assert.ok(fb !== null && fb.firstBeatSeconds >= 0)

  const applied = applyBpmAndFirstBeat(shifted, shifted.notes, shifted.pedal, {
    ...DEFAULT_CLEANUP_OPTIONS.bpmFix,
    enabled: true,
    bpmMode: 'manual',
    manualBpm: 120,
    timeSignature: '4/4',
    firstBeatMode: 'manual',
    firstBeatSeconds: 0.5,
  })
  assert.equal(applied.summary.meter, '4/4')
  assert.equal(applied.notes.length, shifted.notes.length)
  assert.ok(applied.notes[0].start > shifted.notes[0].start, 'firstBeatSeconds=0.5 should pad lead-in time to align downbeat')
  console.log('✓ bpmFirstBeat.ts (BPM rounding, dotted-quarter check, first-beat alignment)')
}

// 4) gliss.ts: detect, hand-assign, fill missing key, and restore glissando run
{
  const whiteKeys = [60, 62, 64, /* 65 missing */ 67, 69, 71, 72, 74, 76]
  const glissNotes = whiteKeys.map((pitch, idx) => ({
    id: `g${idx}`,
    track: 0,
    channel: 0,
    pitch,
    velocity: 78,
    start: 1.0 + idx * 0.032,
    end: 1.0 + idx * 0.032 + 0.06,
  }))
  const allNotes = [
    { id: 'b0', track: 0, channel: 0, pitch: 36, velocity: 90, start: 0.0, end: 0.9 },
    { id: 'b1', track: 0, channel: 0, pitch: 43, velocity: 90, start: 1.0, end: 1.4 },
    ...glissNotes,
  ]
  const parsed = makeParsed(allNotes)
  const glissOpts = { ...DEFAULT_CLEANUP_OPTIONS.gliss, enabled: true, fill: true }
  const extracted = extractGlissRuns(parsed, parsed.notes, glissOpts)
  assert.equal(extracted.runs.length, 1, `expected 1 glissando run, got ${extracted.runs.length}`)
  assert.equal(extracted.remainingNotes.length, 2, 'non-gliss bass notes must remain for normal split/cleanup')

  assignGlissHands(parsed, extracted.runs, extracted.remainingNotes)
  assert.equal(extracted.runs[0].hand, 'right', 'high ascending gliss above bass should be assigned to right hand')
  const spans = glissSplitSpans(extracted.runs)
  assert.equal(spans.length, 1)

  const restored = restoreGlissRuns(parsed, extracted.remainingNotes, extracted.runs, glissOpts)
  assert.ok(restored.filledTotal >= 1, `expected >=1 filled gliss note, got ${restored.filledTotal}`)
  assert.ok(restored.notes.some((n) => n.pitch === 65), 'missing F4 (65) in white-key gliss must be filled')
  console.log('✓ gliss.ts (extract, hand-assign, spans, even-spacing & missing-key fill)')
}

// 5) playableReduction.ts: combination search, 3-removal cap, mergeFastChords, 3-hand player 1
{
  // 12-note chord (6 low + 6 high -> 2 over two-hand max 10)
  const bigChord = [36, 38, 40, 41, 43, 45, 60, 62, 64, 65, 67, 72].map((pitch, i) => ({
    id: `c${i}`, track: 0, channel: 0, pitch, velocity: 80, start: 0, end: 0.5,
  }))
  const parsed12 = makeParsed(bigChord)
  const dropped = planPlayableGroup(parsed12.notes, 5, 16, 3)
  assert.ok(dropped !== null && dropped.length === 2 && parsed12.notes.length - dropped.length === 10)

  const reduced12 = applyPlayableReduction(parsed12, parsed12.notes, {
    ...DEFAULT_CLEANUP_OPTIONS.playable,
    maxNotesPerHand: 5,
    maxSpan: 16,
    maxRemovalsPerGroup: 3,
    mergeFastChords: true,
  }, DEFAULT_HAND_SPLIT_OPTIONS, null)
  assert.equal(reduced12.notes.length, 10, `12-note two-hand chord should reduce to 10, got ${reduced12.notes.length}`)
  assert.ok(reduced12.notes.some((n) => n.pitch === 36), 'outer cost must preserve lowest bass note')
  assert.ok(reduced12.notes.some((n) => n.pitch === 72), 'outer cost must preserve highest melody note')

  // 14-note cluster -> exceeds maxRemovalsPerGroup=3 => unsolved group preserved!
  const impossible = Array.from({ length: 14 }, (_, i) => ({
    id: `u${i}`, track: 0, channel: 0, pitch: 48 + i, velocity: 80, start: 0, end: 0.5,
  }))
  const parsedImp = makeParsed(impossible)
  const reducedImp = applyPlayableReduction(parsedImp, parsedImp.notes, {
    ...DEFAULT_CLEANUP_OPTIONS.playable,
    maxNotesPerHand: 5,
    maxSpan: 12,
    maxRemovalsPerGroup: 3,
  }, DEFAULT_HAND_SPLIT_OPTIONS, null)
  assert.equal(reducedImp.notes.length, 14, 'unsolvable group (>maxRemovalsPerGroup) must be kept intact')
  assert.equal(reducedImp.unsolvedGroups, 1)

  // 3-hand player 1 reduction (left + right = 11 notes -> drop 1; second_right untouched)
  const notes3h = [
    ...[36, 38, 40, 41, 43, 45].map((p, i) => ({ id: `l${i}`, track: 0, channel: 2, pitch: p, velocity: 80, start: 0, end: 0.5 })),
    ...[60, 62, 64, 65, 67].map((p, i) => ({ id: `r${i}`, track: 0, channel: 0, pitch: p, velocity: 80, start: 0, end: 0.5 })),
    ...[84, 88, 91].map((p, i) => ({ id: `sr${i}`, track: 0, channel: 1, pitch: p, velocity: 80, start: 0, end: 0.5 })),
  ]
  const parsed3h = makeParsed(notes3h)
  const red3h = applyPlayableReduction(parsed3h, parsed3h.notes, {
    ...DEFAULT_CLEANUP_OPTIONS.playable,
    maxNotesPerHand: 5,
    maxSpan: 16,
    maxRemovalsPerGroup: 3,
  }, { ...DEFAULT_HAND_SPLIT_OPTIONS, hands: 3 }, ['left', 'right'])
  assert.equal(red3h.removedCount, 1, `3-hand player 1 should drop 1 note, dropped ${red3h.removedCount}`)
  assert.equal(red3h.notes.filter((n) => n.channel === 1).length, 3, 'second_right must not be reduced in 3-hand mode')
  console.log('✓ playableReduction.ts (combination search, 3-removal unsolved preservation, 3-hand player 1)')
}

// 6) trimOverlaps.ts: PedalGuard, arpeggio protection, same-pitch safety
{
  const notesPed = [
    { id: 'p1', track: 0, channel: 0, pitch: 60, velocity: 80, start: 0.0, end: 2.0 },
    { id: 'p2', track: 0, channel: 0, pitch: 64, velocity: 80, start: 0.5, end: 1.0 },
    { id: 'p3', track: 0, channel: 0, pitch: 67, velocity: 80, start: 1.5, end: 2.0 },
    { id: 'sp1', track: 0, channel: 2, pitch: 48, velocity: 80, start: 0.0, end: 1.2 },
    { id: 'sp2', track: 0, channel: 2, pitch: 48, velocity: 80, start: 0.6, end: 1.2 },
  ]
  const pedal = [
    { time: 0.0, value: 127 },
    { time: 1.2, value: 0 },
  ]
  const parsedPed = makeParsed(notesPed, { pedal })
  const trimmedWithPedal = applyTrimOverlaps(parsedPed, parsedPed.notes, pedal, { ...DEFAULT_CLEANUP_OPTIONS.trim, protectPedal: true }, DEFAULT_HAND_SPLIT_OPTIONS)
  const sp1 = trimmedWithPedal.notes.find((n) => n.id === 'sp1')
  assert.ok(sp1 && sp1.end <= 0.6, `same-pitch overlap must always trim <= 0.6, got ${sp1?.end}`)
  const p1With = trimmedWithPedal.notes.find((n) => n.id === 'p1')
  const trimmedNoPedal = applyTrimOverlaps(parsedPed, parsedPed.notes, pedal, { ...DEFAULT_CLEANUP_OPTIONS.trim, protectPedal: false }, DEFAULT_HAND_SPLIT_OPTIONS)
  const p1No = trimmedNoPedal.notes.find((n) => n.id === 'p1')
  assert.ok(p1With && p1No && p1With.end >= p1No.end, 'PedalGuard ON must protect sustained note at least as long as OFF')

  const arpNotes = [60, 64, 67].map((p, i) => ({
    id: `a${i}`, track: 0, channel: 0, pitch: p, velocity: 80, start: i * 0.06, end: 0.6,
  }))
  const parsedArp = makeParsed(arpNotes)
  const trimmedArp = applyTrimOverlaps(parsedArp, parsedArp.notes, [], { ...DEFAULT_CLEANUP_OPTIONS.trim, protectPedal: false }, DEFAULT_HAND_SPLIT_OPTIONS)
  assert.equal(trimmedArp.notes[0].end, 0.6, 'arpeggio note should be protected from trimming')
  assert.ok(trimmedArp.detail.arpeggioKept >= 1, 'arpeggioKept stat must increment')
  console.log('✓ trimOverlaps.ts (PedalGuard, same-pitch safety, arpeggio protection)')
}

// 7) handSplit.ts: 3-hand and 4-hand channel assignment
{
  const fourReg = []
  for (let b = 0; b < 8; b++) {
    const t = b * 0.5
    fourReg.push({ pitch: 33, start: t, end: t + 0.4 })
    fourReg.push({ pitch: 52, start: t, end: t + 0.4 })
    fourReg.push({ pitch: 72, start: t, end: t + 0.4 })
    fourReg.push({ pitch: 91, start: t, end: t + 0.4 })
  }
  const parsed4 = makeParsed(fourReg)
  const res3 = splitHands(parsed4, parsed4.notes, { ...DEFAULT_HAND_SPLIT_OPTIONS, hands: 3 })
  assert.equal(res3.stats.hands, 3)
  assert.ok((res3.stats.secondRight ?? 0) > 0, '3-hand split must populate second_right (ch 1)')
  assert.ok(res3.notes.some((n) => n.channel === 1))

  const res4 = splitHands(parsed4, parsed4.notes, { ...DEFAULT_HAND_SPLIT_OPTIONS, hands: 4 })
  assert.equal(res4.stats.hands, 4)
  assert.ok((res4.stats.secondLeft ?? 0) > 0 && (res4.stats.secondRight ?? 0) > 0, '4-hand split must populate both player 2 hands')
  assert.ok(res4.notes.some((n) => n.channel === 3) && res4.notes.some((n) => n.channel === 1))
  console.log('✓ handSplit.ts (3-hand & 4-hand channel assignment)')
}

// 8) chordAnalysis.ts: I - V - vi - IV progression in C major
{
  const prog = [
    [48, 60, 64, 67], // C
    [43, 59, 62, 67], // G
    [45, 60, 64, 69], // Am
    [41, 57, 60, 65], // F
  ]
  const notes = []
  for (let bar = 0; bar < 4; bar++) {
    for (const pitch of prog[bar]) {
      notes.push({ pitch, velocity: 85, start: bar * 2.0, end: bar * 2.0 + 1.9 })
    }
  }
  const parsed = makeParsed(notes)
  const chords = analyzeChords(parsed, parsed.notes, parsed.pedal)
  assert.ok(chords.length >= 4, `expected >=4 chords, got ${chords.length}`)
  const names = chords.map((c) => c.name)
  assert.ok(names.some((n) => n.startsWith('C')), `expected C chord in ${names.join(', ')}`)
  assert.ok(names.some((n) => n.startsWith('G')), `expected G chord in ${names.join(', ')}`)
  assert.ok(names.some((n) => n.startsWith('Am')), `expected Am chord in ${names.join(', ')}`)
  assert.ok(names.some((n) => n.startsWith('F')), `expected F chord in ${names.join(', ')}`)
  console.log('✓ chordAnalysis.ts (Magenta HMM Viterbi chord naming: ' + names.join(' → ') + ')')
}

// 9) measureQuality.ts + repairStrategy.ts: MIDI & MusicXML detectors + candidate routing
{
  const badNotes = [
    // 11-note unplayable onset group (wide span + over hand limit)
    ...[36, 40, 43, 48, 52, 60, 64, 67, 72, 76, 84].map((p, i) => ({ id: `q${i}`, channel: i < 5 ? 2 : 0, pitch: p, velocity: 85, start: 0.0, end: 0.5 })),
    // Large hand jump within 0.08s
    { id: 'j1', channel: 0, pitch: 96, velocity: 85, start: 0.55, end: 0.8 },
    { id: 'j2', channel: 0, pitch: 60, velocity: 85, start: 0.62, end: 0.9 },
  ]
  const parsedBad = makeParsed(badNotes)
  const xmlBad = `<?xml version="1.0"?><score-partwise><part id="P1"><measure number="1"><attributes><divisions>24</divisions></attributes><note><duration>1</duration><type>64th</type><time-modification><actual-notes>7</actual-notes><normal-notes>4</normal-notes></time-modification></note><note><duration>1</duration><type>64th</type><time-modification><actual-notes>7</actual-notes><normal-notes>4</normal-notes></time-modification></note><note><duration>1</duration><type>64th</type><time-modification><actual-notes>7</actual-notes><normal-notes>4</normal-notes></time-modification></note><note><duration>1</duration><type>64th</type><time-modification><actual-notes>7</actual-notes><normal-notes>4</normal-notes></time-modification></note></measure></part></score-partwise>`
  const report = analyzeMeasureQuality(parsedBad, parsedBad.notes, DEFAULT_HAND_SPLIT_OPTIONS, xmlBad)
  assert.ok(report.measures.length >= 1)
  const allIssues = report.measures.flatMap((m) => m.issues)
  assert.ok(allIssues.length >= 2, `expected >=2 quality issues, got ${allIssues.length}`)
  const codes = new Set(allIssues.map((i) => i.code))
  assert.ok(codes.has('unplayable_onset_group') || codes.has('dense_chord') || codes.has('wide_hand_span'), `expected hand issue in ${[...codes].join(',')}`)

  const routed = routeQualityRepairs(parsedBad, parsedBad.notes, DEFAULT_HAND_SPLIT_OPTIONS, report)
  assert.ok(routed.length >= 1, 'must produce routed repair issues')
  assert.ok(routed[0].candidates.length >= 1, 'must produce deterministic repair candidates')
  console.log(`✓ measureQuality.ts + repairStrategy.ts (${allIssues.length} issues, ${routed.length} routed)`)
}

// 10) Full buildPlaybackMidi integration (standalone & DuET Beat-Mapped separation)
{
  const raw = makeParsed([
    { id: 'n1', pitch: 36, velocity: 95, start: 0.0, end: 0.9 },
    { id: 'n2', pitch: 60, velocity: 85, start: 0.0, end: 0.9 },
    { id: 'n3', pitch: 64, velocity: 85, start: 0.0, end: 0.9 },
    { id: 'n4', pitch: 67, velocity: 85, start: 0.0, end: 0.9 },
    { id: 'quiet', pitch: 62, velocity: 5, start: 0.1, end: 0.5 }, { id: 'soft', pitch: 65, velocity: 42, start: 0.2, end: 0.26 },
  ])
  const standalone = buildPlaybackMidi(raw, normalizeCleanupOptions({
    ...DEFAULT_CLEANUP_OPTIONS,
    useDuetMidi: false,
    enabled: true,
    splitHands: true,
    keySignature: { enabled: true, changeCost: 4 },
    trimOverlaps: true,
    trim: { ...DEFAULT_CLEANUP_OPTIONS.trim },
    gliss: { ...DEFAULT_CLEANUP_OPTIONS.gliss, enabled: true },
  }))
  assert.equal(standalone.cleaned.report.removedTooQuiet, 1)
  assert.equal(standalone.cleaned.report.removedSoftShort, 1)
  assert.ok(standalone.playback.keySignatures && standalone.playback.keySignatures.length >= 1)

  const legacy = { ...raw, keySignatures: undefined }
  const alignment = normalizeCleanupOptions({
    ...DEFAULT_CLEANUP_OPTIONS, enabled: true, useDuetMidi: false,
    bpmFix: { ...DEFAULT_CLEANUP_OPTIONS.bpmFix, enabled: true, firstBeatMode: 'manual', firstBeatSeconds: 0.25, exportOnly: true },
  })
  const preview = resolvePreview(alignment, legacy)
  const exported = resolvePlaybackMidi(legacy, null, alignment)
  assert.equal(preview.playback.notes[0].start, 0)
  assert.ok(exported.playback.playbackShift > 0)
  assert.deepEqual(exported.playback.keySignatures, [])
  alignment.bpmFix.exportOnly = false
  const synced = resolvePreview(alignment, legacy)
  assert.equal(synced.playback.notes[0].start, exported.playback.playbackShift)
  const duetScoreBytes = writeMidi([
    { id: 'd1', track: 0, channel: 0, staff: 0, pitch: 72, velocity: 90, start: 0.0, end: 0.5 },
    { id: 'd2', track: 0, channel: 2, staff: 1, pitch: 48, velocity: 90, start: 0.0, end: 0.5 },
    { id: 'd3', track: 0, channel: 0, staff: 0, pitch: 74, velocity: 5, start: 0.1, end: 0.5 },
  ], { ppq: 480, tempos: [{ time: 0, microsecondsPerBeat: 500000, bpm: 120 }] })
  const duetCleaned = resolvePlaybackMidi(raw, { scoreMidi: duetScoreBytes }, normalizeCleanupOptions({
    ...DEFAULT_CLEANUP_OPTIONS,
    useDuetMidi: true,
    cleanDuetMidi: true,
    splitHands: true,
    bpmFix: { ...DEFAULT_CLEANUP_OPTIONS.bpmFix, enabled: true, manualBpm: 90, bpmMode: 'manual' },
  }), false)
  assert.equal(duetCleaned.source, 'duet-cleaned')
  assert.equal(duetCleaned.cleaned.report.removedTooQuiet, 1)
  assert.equal(duetCleaned.cleaned.report.bpmFix, undefined, 'DuET Beat-Mapped MIDI must skip bpmFix')
  assert.equal(duetCleaned.playback.notes.find((n) => n.pitch === 48)?.channel, 2, 'DuET staff split must remain untouched')
  console.log('✓ cleanup.ts full 8-stage pipeline & DuET mode isolation')
}


// 11) 11 / m11 chord recognition + MusicXML <harmony> injection
{
  const parsedSlash = parseChordSymbol('E7/G#')
  assert.ok(parsedSlash && parsedSlash.rootStep === 'E' && parsedSlash.kindValue === 'dominant' && parsedSlash.bassStep === 'G' && parsedSlash.bassAlter === 1)
  const xmlSlash = formatHarmonyXml(parsedSlash)
  assert.ok(xmlSlash.includes('<bass-step>G</bass-step><bass-alter>1</bass-alter>'))
  assert.ok(xmlSlash.includes('<kind text="7">dominant</kind>'))

  const parsedM11 = parseChordSymbol('Dm11')
  assert.ok(parsedM11 && parsedM11.kindValue === 'minor-11th' && parsedM11.kindText === 'm11')
  const parsed11 = parseChordSymbol('G11')
  assert.ok(parsed11 && parsed11.kindValue === 'dominant-11th' && parsed11.kindText === '11')

  // Real MIDI with Dm7/11 -> G11 -> C/E -> E7/G# -> Am
  const chordMidi = makeParsed([
    ...[38, 50, 53, 57, 60, 67].map((p) => ({ pitch: p, velocity: 86, start: 0.0, end: 1.9 })),
    ...[43, 53, 57, 60, 62].map((p) => ({ pitch: p, velocity: 86, start: 2.0, end: 3.9 })),
    ...[40, 60, 67, 72, 76, 79].map((p) => ({ pitch: p, velocity: 86, start: 4.0, end: 5.9 })),
    ...[44, 64, 71, 74, 76].map((p) => ({ pitch: p, velocity: 86, start: 6.0, end: 7.9 })),
    ...[45, 60, 64, 69].map((p) => ({ pitch: p, velocity: 86, start: 8.0, end: 9.9 })),
  ])
  const detected = analyzeChords(chordMidi, chordMidi.notes, [])
  const names = detected.map((c) => c.name)
  assert.ok(names.includes('G11'), `expected G11 chord in ${names.join(', ')}`)
  assert.ok(names.includes('C/E'), `expected C/E chord in ${names.join(', ')}`)
  assert.ok(names.includes('E7/G#'), `expected E7/G# chord in ${names.join(', ')}`)

  const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
<part id="P1">
  <measure number="1"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>D</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><staff>1</staff></note></measure>
  <measure number="2"><note><pitch><step>G</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><staff>1</staff></note></measure>
  <measure number="3"><note><pitch><step>C</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><staff>1</staff></note></measure>
  <measure number="4"><note><pitch><step>E</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><staff>1</staff></note></measure>
  <measure number="5"><note><pitch><step>A</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><staff>1</staff></note></measure>
</part></score-partwise>`

  const barsBefore = parseMusicXmlBars(sampleXml)
  const injected = injectChordSymbolsIntoMusicXml(sampleXml, chordMidi, null)
  const barsAfter = parseMusicXmlBars(injected)
  assert.deepEqual(barsAfter, barsBefore, 'Injecting <harmony> must not alter measure lengths or boundaries')
  assert.ok(injected.includes('<harmony placement="above">'), 'Injected MusicXML must contain <harmony>')
  assert.ok(injected.includes('<kind text="11">dominant-11th</kind>'), 'Injected MusicXML must emit dominant-11th for G11')
  assert.ok(injected.includes('<bass-step>E</bass-step>'), 'Injected MusicXML must preserve slash bass C/E')
  assert.ok(injected.includes('<bass-step>G</bass-step><bass-alter>1</bass-alter>'), 'Injected MusicXML must preserve slash bass E7/G#')
  assert.ok(!injected.includes('<rehearsal'), 'Must not inject key/rehearsal boxes')
  assert.ok(!injected.includes('light-light'), 'Must not inject modulation double barlines')
  console.log('✓ musicXmlChords.ts (11/m11 templates + <harmony> injection: ' + names.join(' → ') + ')')
}

console.log('\nAll piano-midi-cleanup module tests passed!')

// 12) Regression: Beat 3 has a 2-note <chord/> and Beat 4 is a <rest/>; Bb starting at Beat 4 must roll to Bar 2 Beat 1
{
  const restXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1"><part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
<part id="P1">
  <measure number="1">
    <attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time><staves>2</staves></attributes>
    <note><pitch><step>B</step><alter>-1</alter><octave>3</octave></pitch><duration>48</duration><voice>1</voice><staff>1</staff></note>
    <note><pitch><step>F</step><octave>3</octave></pitch><duration>24</duration><voice>1</voice><staff>1</staff></note>
    <note><chord/><pitch><step>C</step><octave>4</octave></pitch><duration>24</duration><voice>1</voice><staff>1</staff></note>
    <note><rest/><duration>24</duration><voice>1</voice><staff>1</staff></note>
    <backup><duration>96</duration></backup>
    <note><pitch><step>B</step><alter>-1</alter><octave>1</octave></pitch><duration>72</duration><voice>2</voice><staff>2</staff></note>
    <note><rest/><duration>24</duration><voice>2</voice><staff>2</staff></note>
  </measure>
  <measure number="2">
    <note><pitch><step>D</step><octave>4</octave></pitch><duration>96</duration><voice>1</voice><staff>1</staff></note>
    <backup><duration>96</duration></backup>
    <note><pitch><step>B</step><alter>-1</alter><octave>1</octave></pitch><duration>96</duration><voice>2</voice><staff>2</staff></note>
  </measure>
</part></score-partwise>`
  const restMidi = makeParsed([
    { pitch: 46, velocity: 80, start: 0.0, end: 1.4 },
    { pitch: 53, velocity: 80, start: 1.0, end: 1.45 },
    { pitch: 60, velocity: 80, start: 1.0, end: 1.45 },
    { pitch: 34, velocity: 88, start: 2.0, end: 3.9 },
    { pitch: 62, velocity: 86, start: 2.0, end: 3.9 },
  ])
  const forcedSegs = [
    { startTick: 1440, endTick: 3840, start: 1.5, end: 4.0, bar: 1, beat: 4, name: 'Bb', candidates: ['Bb'], bass: 'Bb', pitchClasses: ['Bb', 'D', 'F'] },
  ]
  const restInjected = injectChordSymbolsIntoMusicXml(restXml, restMidi, null, forcedSegs)
  const m1Xml = /<measure number="1">([\s\S]*?)<\/measure>/.exec(restInjected)?.[1] ?? ''
  const m2Xml = /<measure number="2">([\s\S]*?)<\/measure>/.exec(restInjected)?.[1] ?? ''
  assert.ok(!m1Xml.includes('<harmony'), 'beat-4 rest must never get a <harmony> via preceding <chord/> advance')
  assert.ok(m2Xml.includes('<harmony') && m2Xml.includes('<root-step>B</root-step><root-alter>-1</root-alter>'), 'Bb rolling off beat-4 rest must land on Measure 2 Beat 1')
  console.log('✓ musicXmlChords.ts (<chord/> onset fix + rest-beat roll forward to next bar)')
}
