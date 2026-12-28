import assert from 'node:assert/strict'
import { zipSync } from 'fflate'
import { parseMidiFile, writeMidi } from '../src/lib/midi.ts'
import { resampleAudio } from '../src/lib/media.ts'
import { Radix2Fft } from '../src/lib/transkun/fft.ts'
import { semiCrfDecode } from '../src/lib/transkun/viterbi.ts'
import { cleanPerformanceMidi, buildPlaybackMidi } from '../src/lib/cleanup.ts'
import { dataFromNotes, renderRoll } from '../src/lib/duet/features.ts'
import { parseMusicXmlBars, performanceTimeToScoreBeat, scoreBeatToPerformanceTime, enforceMonotonicSyncPoints } from '../src/lib/scoreSync.ts'
import { DEFAULT_CLEANUP_OPTIONS, DEFAULT_HAND_SPLIT_OPTIONS } from '../src/lib/types.ts'

// 1. DuET pedal normalization (0/1 instead of 0/127)
{
  const notes = [{ id: 'n0', track: 0, channel: 0, pitch: 60, velocity: 80, start: 0.1, end: 0.5 }]
  const pedal = [{ time: 0.05, value: 127 }, { time: 0.8, value: 0 }, { time: 1.0, value: 64 }]
  const data = dataFromNotes(notes, pedal, 1.5)
  assert.deepEqual(data.pedalValue, [1, 0, 1], 'dataFromNotes must normalize pedalValue to binary {0,1}')
  const frameTimes = new Float64Array(50)
  for (let i = 0; i < 50; i++) frameTimes[i] = i / 50
  const roll = renderRoll({
    frameTimes,
    pitch: data.pitch, onset: data.onset, offset: data.offset,
    pedalTime: data.pedalTime, pedalValue: data.pedalValue, velocity: data.vel,
  })
  const pedalOffset = 352 * frameTimes.length
  let maxPedal = 0
  for (let i = 0; i < frameTimes.length; i++) maxPedal = Math.max(maxPedal, roll[pedalOffset + i])
  assert.equal(maxPedal, 1, 'renderRoll pedal channel must peak at 1.0, never 127.0')
  console.log('✓ DuET pedal normalization (0/1)')
}

// 2. writeMidi tied-tick priority (noteOff < pedalUp < pedalDown < noteOn) + active channels + program change
{
  const notes = [
    { id: 'a', track: 0, channel: 0, pitch: 60, velocity: 80, start: 0, end: 1 },
    { id: 'b', track: 0, channel: 2, pitch: 48, velocity: 75, start: 1, end: 2 },
  ]
  const pedal = [
    { time: 0, value: 100 },
    { time: 1, value: 0 },
    { time: 1, value: 127 },
    { time: 2, value: 0 },
  ]
  const bytes = writeMidi(notes, { pedal, pedalChannels: [0, 2], ppq: 480, tempoMicroseconds: 500000 })
  const parsed = parseMidiFile(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), 'test.mid')
  assert.equal(parsed.notes.length, 2, 'round-trip note count')
  const cc64 = parsed.channelEvents.filter((e) => (e.status & 0xf0) === 0xb0 && e.data1 === 64)
  const cc0 = cc64.filter((e) => (e.status & 0x0f) === 0)
  const cc2 = cc64.filter((e) => (e.status & 0x0f) === 2)
  assert.equal(cc0.length, 4, 'CC64 written to channel 0')
  assert.equal(cc2.length, 4, 'CC64 written to channel 2')
  // At t=1.0s, pedal up (0) must appear BEFORE pedal down (127) and BEFORE noteOn (pitch 48)
  const at1 = parsed.channelEvents.filter((e) => Math.abs(e.time - 1.0) < 1e-3)
  const idxOff = at1.findIndex((e) => (e.status & 0xf0) === 0x80)
  const idxPedUp = at1.findIndex((e) => (e.status & 0xf0) === 0xb0 && e.data1 === 64 && e.data2 === 0)
  const idxPedDown = at1.findIndex((e) => (e.status & 0xf0) === 0xb0 && e.data1 === 64 && e.data2 === 127)
  const idxOn = at1.findIndex((e) => (e.status & 0xf0) === 0x90)
  assert.ok(idxOff < idxPedUp && idxPedUp < idxPedDown && idxPedDown < idxOn, `wrong tied-tick event order: ${JSON.stringify(at1)}`)
  // Half-pedal value 100 preserved
  assert.ok(cc0.some((e) => e.data2 === 100), 'non-binary half-pedal value should be preserved in MIDI export')
  // Program change emitted
  const pcs = parsed.channelEvents.filter((e) => (e.status & 0xf0) === 0xc0)
  assert.equal(pcs.length, 2, 'GM Piano program change emitted for both channels')
  console.log('✓ writeMidi tied-tick priority, half-pedal, active channels & program change')
}

// 3. cleanup.ts: removeSemitonePairs on unsorted input + two-hand playableReduction
{
  const unsorted = [
    { id: 'late', track: 0, channel: 0, pitch: 80, velocity: 90, start: 5.0, end: 5.5 },
    { id: 'weak', track: 0, channel: 0, pitch: 61, velocity: 40, start: 0.0, end: 0.5 },
    { id: 'strong', track: 0, channel: 0, pitch: 60, velocity: 100, start: 0.01, end: 0.5 },
  ]
  const pedal = [{ time: 0, value: 127 }, { time: 1, value: 0 }]
  const cleaned = cleanPerformanceMidi(unsorted, {
    ...DEFAULT_CLEANUP_OPTIONS,
    enabled: true,
    minDurationMs: 0,
    minVelocity: 0,
    softVelocity: 0,
    removeSemitonePairs: true,
    semitoneWindowMs: 50,
  }, pedal)
  const ids = cleaned.notes.map((n) => n.id).sort()
  assert.deepEqual(ids, ['late', 'strong'], `removeSemitonePairs deleted wrong note: ${JSON.stringify(ids)}`)
  assert.equal(cleaned.pedal.length, 2, 'cleanPerformanceMidi must preserve pedal')

  // Two-hand wide chord (C3+G3 in LH, C5+G5 in RH -> total span 31 semitones, each hand 7 semitones!)
  const twoHandChord = [
    { id: 'lh1', track: 0, channel: 0, pitch: 48, velocity: 80, start: 0, end: 1 },
    { id: 'lh2', track: 0, channel: 0, pitch: 55, velocity: 80, start: 0, end: 1 },
    { id: 'rh1', track: 0, channel: 0, pitch: 72, velocity: 85, start: 0, end: 1 },
    { id: 'rh2', track: 0, channel: 0, pitch: 79, velocity: 85, start: 0, end: 1 },
  ]
  const reduced = cleanPerformanceMidi(twoHandChord, {
    ...DEFAULT_CLEANUP_OPTIONS,
    enabled: true,
    minDurationMs: 0,
    minVelocity: 0,
    softVelocity: 0,
    playableReduction: true,
    handSplit: { ...DEFAULT_HAND_SPLIT_OPTIONS, maxFingers: 5, hardSpan: 14 },
  })
  assert.equal(reduced.report.removedUnplayable, 0, 'normal two-hand chord spanning > 14 semitones must NOT be destroyed')
  assert.equal(reduced.notes.length, 4)

  // Unplayable cluster with maxFingers=1 must reduce to 2 notes
  const cluster = cleanPerformanceMidi(twoHandChord, {
    ...DEFAULT_CLEANUP_OPTIONS,
    enabled: true,
    minDurationMs: 0,
    minVelocity: 0,
    softVelocity: 0,
    playableReduction: true,
    handSplit: { ...DEFAULT_HAND_SPLIT_OPTIONS, maxFingers: 1, hardSpan: 48 },
  })
  assert.equal(cluster.report.removedUnplayable, 2, '4-note chord with maxFingers=1 must drop 2 notes')
  assert.equal(cluster.notes.length, 2)
  console.log('✓ cleanup.ts removeSemitonePairs, pedal preservation, and two-hand playableReduction')
}

// 4. scoreSync.ts: parseMusicXmlBars + forward/inverse + pickup + measureOffset
{
  const xml = `<?xml version="1.0"?><score-partwise><part id="P1">
    <measure number="0" implicit="yes"><attributes><divisions>24</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>24</duration></note>
    </measure>
    <measure number="1">
      <note><pitch><step>D</step><octave>4</octave></pitch><duration>96</duration></note>
    </measure>
    <measure number="2"><attributes><time><beats>3</beats><beat-type>4</beat-type></time></attributes>
      <note><pitch><step>E</step><octave>4</octave></pitch><duration>72</duration></note>
    </measure>
  </part></score-partwise>`
  const bars = parseMusicXmlBars(xml)
  assert.equal(bars.length, 3)
  assert.equal(bars[0].lengthBeats, 1)
  assert.equal(bars[0].pickup, true)
  assert.equal(bars[1].startBeat, 1)
  assert.equal(bars[1].lengthBeats, 4)
  assert.equal(bars[2].startBeat, 5)
  assert.equal(bars[2].lengthBeats, 3)

  const sync = {
    duration: 8,
    scoreDurationQuarters: 8,
    bpm: 120,
    bars,
    points: enforceMonotonicSyncPoints([
      { inputId: 0, scoreBar: 0, scoreBeat: 0, performanceTime: 0, pitch: 60 },
      { inputId: 1, scoreBar: 1, scoreBeat: 1, performanceTime: 1, pitch: 62 },
      { inputId: 2, scoreBar: 2, scoreBeat: 5, performanceTime: 5, pitch: 64 },
      { inputId: 3, scoreBar: 2, scoreBeat: 4.5, performanceTime: 5, pitch: 60 }, // simultaneous chord out-of-order
      { inputId: 4, scoreBar: 2, scoreBeat: 8, performanceTime: 8, pitch: 67 },
    ]),
  }
  const b = performanceTimeToScoreBeat(sync, 3.0, 0, bars)
  assert.ok(Math.abs(b - 3.0) < 0.25, `expected beat ~3, got ${b}`)
  const t = scoreBeatToPerformanceTime(sync, b, 0, bars)
  assert.ok(Math.abs(t - 3.0) < 0.1, `inverse round-trip failed: ${t}`)
  const shifted = performanceTimeToScoreBeat(sync, 3.0, 1, bars)
  assert.ok(shifted > b, `positive measureOffset should shift beat forward: ${b} -> ${shifted}`)
  console.log('✓ scoreSync.ts MusicXML bars, monotonic smoothing, forward/inverse & measureOffset')
}

// 5. buildPlaybackMidi never mutates raw performance
{
  const perf = {
    name: 'p', format: 0, ppq: 480, tracks: [], pedal: [{ time: 0.1, value: 127 }],
    tempos: [{ time: 0, bpm: 120, microsecondsPerBeat: 500000 }],
    timeSignatures: [{ tick: 0, time: 0, numerator: 4, denominator: 4 }],
    keySignatures: [], channelEvents: [], duration: 2, endTime: 2,
    cleanup: { inputNoteOnEvents: 2, retainedNotes: 2, unmatchedNoteOffEvents: 0, nonpositiveDurationNotes: 0, unclosedNoteOnEvents: 0 },
    notes: [
      { id: 'n1', track: 0, channel: 0, pitch: 40, velocity: 80, start: 0, end: 1 },
      { id: 'n2', track: 0, channel: 0, pitch: 76, velocity: 80, start: 0, end: 1 },
    ],
  }
  const res = buildPlaybackMidi(perf, { ...DEFAULT_CLEANUP_OPTIONS, splitHands: true })
  assert.equal(perf.notes[0].channel, 0)
  assert.equal(perf.notes[1].channel, 0)
  assert.ok(res.playback && res.cleaned?.handSplit)
  assert.equal(res.playback.pedal.length, 1)
  void zipSync
  console.log('✓ buildPlaybackMidi preserves raw MIDI and pedal')
}

console.log('\nAll core fix unit tests passed!')

// 6. resampleAudio: exact output length + DC + sine preservation + anti-aliasing attenuation
{
  const makeSine = (sr, freq, seconds) => {
    const n = Math.round(sr * seconds)
    const buf = new Float32Array(n)
    for (let i = 0; i < n; i++) buf[i] = Math.sin((2 * Math.PI * freq * i) / sr)
    return buf
  }
  const rms = (arr, skip = 64) => {
    let s = 0, c = 0
    for (let i = skip; i < arr.length - skip; i++) { s += arr[i] * arr[i]; c++ }
    return Math.sqrt(s / Math.max(1, c))
  }
  for (const [from, to] of [[48000, 44100], [96000, 44100], [22050, 44100]]) {
    const input = makeSine(from, 440, 0.25)
    const out = resampleAudio(input, from, to)
    const expectedLen = Math.round((input.length * to) / from)
    assert.equal(out.length, expectedLen, `resampleAudio(${from}->${to}) length mismatch: ${out.length} !== ${expectedLen}`)
    const outRms = rms(out)
    assert.ok(outRms > 0.65 && outRms < 0.76, `440Hz sine RMS drifted for ${from}->${to}: ${outRms}`)
    const dc = new Float32Array(Math.round(from * 0.05)).fill(0.5)
    const dcOut = resampleAudio(dc, from, to)
    assert.ok(Math.abs(dcOut[Math.floor(dcOut.length / 2)] - 0.5) < 1e-4, `DC gain mismatch for ${from}->${to}`)
  }
  // High-frequency above target Nyquist (30 kHz at 96 kHz -> 44.1 kHz) must be strongly attenuated
  const ultra = makeSine(96000, 30000, 0.1)
  const ultraOut = resampleAudio(ultra, 96000, 44100)
  const ultraRms = rms(ultraOut)
  assert.ok(ultraRms < 0.08, `anti-aliasing filter failed to attenuate 30kHz tone: rms=${ultraRms}`)
  console.log(`✓ resampleAudio exact length, sine/DC preservation & anti-aliasing (30kHz rms=${ultraRms.toFixed(4)})`)
}

// 7. parseMidiFile timeSignature denominator + multi-tempo writeMidi timing round-trip
{
  const notes = [
    { id: 'n0', track: 0, channel: 0, pitch: 60, velocity: 80, start: 0.0, end: 0.5 },
    { id: 'n1', track: 0, channel: 0, pitch: 64, velocity: 80, start: 1.0, end: 1.5 },
    { id: 'n2', track: 0, channel: 0, pitch: 67, velocity: 80, start: 2.5, end: 3.0 },
  ]
  const bytes44 = writeMidi(notes, {
    ppq: 480,
    tempoMicroseconds: 500000, // 120 BPM for [0..1s)
    tempos: [
      { time: 0, microsecondsPerBeat: 500000, bpm: 120 },
      { time: 1.0, microsecondsPerBeat: 1000000, bpm: 60 }, // slows to 60 BPM at t=1.0s
    ],
    timeSignatures: [{ tick: 0, time: 0, numerator: 4, denominator: 4 }],
  })
  const parsed44 = parseMidiFile(bytes44.buffer.slice(bytes44.byteOffset, bytes44.byteOffset + bytes44.byteLength), 'tempo.mid')
  assert.equal(parsed44.timeSignatures[0].numerator, 4)
  assert.equal(parsed44.timeSignatures[0].denominator, 4, `4/4 denominator corrupted to ${parsed44.timeSignatures[0].denominator}`)
  assert.equal(parsed44.tempos.length, 2, 'multi-tempo events preserved')
  assert.ok(Math.abs(parsed44.notes[1].start - 1.0) < 0.005, `note1 timing drifted: ${parsed44.notes[1].start}`)
  assert.ok(Math.abs(parsed44.notes[2].start - 2.5) < 0.005, `note2 timing drifted after tempo change: ${parsed44.notes[2].start}`)

  const bytes68 = writeMidi(notes.slice(0, 1), {
    ppq: 480,
    tempoMicroseconds: 500000,
    timeSignatures: [{ tick: 0, time: 0, numerator: 6, denominator: 8 }],
  })
  const parsed68 = parseMidiFile(bytes68.buffer.slice(bytes68.byteOffset, bytes68.byteOffset + bytes68.byteLength), 'ts68.mid')
  assert.equal(parsed68.timeSignatures[0].numerator, 6)
  assert.equal(parsed68.timeSignatures[0].denominator, 8, `6/8 denominator corrupted to ${parsed68.timeSignatures[0].denominator}`)
  console.log('✓ parseMidiFile timeSignature denominator (4/4, 6/8) & multi-tempo writeMidi timing')
}

// 8. Beat-grouped PAVA enforceMonotonicSyncPoints (rolled chords + mis-quantized outlier)
{
  const raw = [
    { inputId: 0, scoreBar: 0, scoreBeat: 0, performanceTime: 0.00, pitch: 60 },
    { inputId: 1, scoreBar: 0, scoreBeat: 0, performanceTime: 0.03, pitch: 64 }, // rolled chord
    { inputId: 2, scoreBar: 0, scoreBeat: 0, performanceTime: 0.06, pitch: 67 },
    { inputId: 3, scoreBar: 0, scoreBeat: 1, performanceTime: 0.50, pitch: 60 },
    { inputId: 4, scoreBar: 0, scoreBeat: 2, performanceTime: 0.42, pitch: 62 }, // outlier earlier than beat 1
    { inputId: 5, scoreBar: 0, scoreBeat: 3, performanceTime: 1.50, pitch: 64 },
    { inputId: 6, scoreBar: 1, scoreBeat: 4, performanceTime: 2.00, pitch: 67 },
  ]
  const clean = enforceMonotonicSyncPoints(raw)
  assert.ok(clean.length >= 4, `expected >=4 anchors, got ${clean.length}`)
  for (let i = 1; i < clean.length; i++) {
    assert.ok(clean[i].performanceTime > clean[i - 1].performanceTime, `non-strict time at ${i}: ${JSON.stringify(clean)}`)
    assert.ok(clean[i].scoreBeat > clean[i - 1].scoreBeat, `non-strict beat at ${i}: ${JSON.stringify(clean)}`)
  }
  const sync = { duration: 2.5, scoreDurationQuarters: 4, bpm: 120, points: clean }
  const b1 = performanceTimeToScoreBeat(sync, 0.25)
  const b2 = performanceTimeToScoreBeat(sync, 1.00)
  const b3 = performanceTimeToScoreBeat(sync, 1.75)
  assert.ok(b1 > 0 && b1 < b2 && b2 < b3 && b3 <= 4, `sync not strictly progressing: ${b1}, ${b2}, ${b3}`)
  console.log('✓ PAVA enforceMonotonicSyncPoints rolled-chord collapse & outlier smoothing')
}

// 9. Radix2Fft N/2 real-FFT parity vs naive DFT (N=64) & Hermitian symmetry (N=4096)
{
  const N = 64
  const samples = new Float64Array(N)
  for (let i = 0; i < N; i++) samples[i] = Math.sin(i * 0.37) + 0.4 * Math.cos(i * 1.13) - 0.1 * (i % 7)
  const fft = new Radix2Fft(N)
  fft.forwardReal(samples)
  let maxErr = 0
  for (let k = 0; k < N; k++) {
    let re = 0, im = 0
    for (let n = 0; n < N; n++) {
      const ang = (-2 * Math.PI * k * n) / N
      re += samples[n] * Math.cos(ang)
      im += samples[n] * Math.sin(ang)
    }
    maxErr = Math.max(maxErr, Math.abs(fft.re[k] - re), Math.abs(fft.im[k] - im))
  }
  assert.ok(maxErr < 1e-11, `Radix2Fft(64) diverged from naive DFT: maxErr=${maxErr}`)

  const N2 = 4096
  const sig2 = new Float64Array(N2)
  for (let i = 0; i < N2; i++) sig2[i] = Math.sin(i * 0.031) + 0.5 * Math.cos(i * 0.117)
  const fft2 = new Radix2Fft(N2)
  fft2.forwardReal(sig2)
  let timeEnergy = 0, freqEnergy = 0
  for (let i = 0; i < N2; i++) timeEnergy += sig2[i] * sig2[i]
  for (let k = 0; k < N2; k++) freqEnergy += fft2.re[k] * fft2.re[k] + fft2.im[k] * fft2.im[k]
  assert.ok(Math.abs(freqEnergy / N2 - timeEnergy) < 1e-8, `Parseval mismatch: ${freqEnergy / N2} vs ${timeEnergy}`)
  console.log(`✓ Radix2Fft N/2 real-FFT parity (maxErr=${maxErr.toExponential(2)}, Parseval OK)`)
}

// 10. semiCrfDecode cache-friendly loop matches reference (k -> e) bit-for-bit
{
  const refDecode = (score, t, nBatch, forcedStartPos) => {
    const at = (e, b, k) => score[(e * t + b) * nBatch + k]
    const q = new Float32Array(t * nBatch)
    const ptr = new Int32Array(Math.max(0, (t - 1) * nBatch))
    for (let k = 0; k < nBatch; k++) { const d = at(t - 1, t - 1, k); q[(t - 1) * nBatch + k] = d > 0 ? d : 0 }
    for (let i = 1; i < t; i++) {
      const begin = t - i - 1
      for (let k = 0; k < nBatch; k++) {
        let best = q[(t - i) * nBatch + k], sel = 0
        for (let e = t - i; e < t; e++) {
          const cand = q[e * nBatch + k] + at(e, begin, k)
          if (cand > best) { best = cand; sel = e - (t - i) + 1 }
        }
        ptr[(i - 1) * nBatch + k] = sel - 1
        const diag = at(begin, begin, k)
        q[begin * nBatch + k] = best + (diag > 0 ? diag : 0)
      }
    }
    const result = []
    for (let k = 0; k < nBatch; k++) {
      let j = forcedStartPos ? forcedStartPos[k] : 0
      const ivs = []
      while (j < t - 1) {
        const curSel = ptr[(t - j - 2) * nBatch + k]
        if (at(j, j, k) > 0) ivs.push({ begin: j, end: j })
        if (curSel < 0) j += 1
        else { const e = curSel + j + 1; ivs.push({ begin: j, end: e }); j = e }
      }
      if (at(t - 1, t - 1, k) > 0) ivs.push({ begin: t - 1, end: t - 1 })
      result.push(ivs)
    }
    return result
  }
  const T = 64, B = 18
  const score = new Float32Array(T * T * B)
  let seed = 42
  for (let i = 0; i < score.length; i++) { seed = (seed * 1664525 + 1013904223) >>> 0; score[i] = seed / 0x100000000 - 0.72 }
  const forced = new Int32Array(B)
  for (let k = 0; k < B; k++) forced[k] = k % 6
  assert.deepEqual(semiCrfDecode(score, T, B, forced), refDecode(score, T, B, forced))
  console.log('✓ semiCrfDecode cache-friendly loop matches reference bit-for-bit')
}

// 11) Stereo power-spectrum averaging vs mono cancellation + Beat-Mapped Format-1 score.midi round-trip
{
  const { TranskunMelFrontEnd } = await import('../src/lib/transkun/melFrontEnd.ts')
  const { parseDuetScoreMidiForPlayback, writeBeatMappedScoreMidi, writeCleanedDuetScoreMidi } = await import('../src/lib/midi.ts')
  const { resolvePlaybackMidi } = await import('../src/lib/cleanup.ts')
  const { normalizeCleanupOptions } = await import('../src/lib/types.ts')

  // Minimal synthetic MelFrontEnd buffers (win=64, hop=32, 4 mels, 1 window)
  const win = 64, hop = 32, nMels = 4, rfftBins = win / 2 + 1
  const melWeights = new Float32Array(nMels * 4).fill(1)
  const melOffsets = new Int32Array([0, 4, 8, 12])
  const melFirst = new Int32Array([1, 5, 9, 13])
  const melLast = new Int32Array([4, 8, 12, 16])
  const hann = new Float32Array(win)
  for (let i = 0; i < win; i++) hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / win))
  const buffers = {
    params: { windowSize: win, hopSize: hop, nMels, nWindows: 1, rfftBins, eps: 1e-5, fs: 44100, segmentSizeSeconds: 1, segmentHopSeconds: 1 },
    windows: [hann],
    melWeights, melOffsets, melFirst, melLast,
    symbols: new Int32Array([60]),
  }
  const mel = new TranskunMelFrontEnd(buffers)
  const N = 256
  const L = new Float32Array(N), R = new Float32Array(N), mid = new Float32Array(N)
  for (let i = 0; i < N; i++) {
    const v = Math.sin((2 * Math.PI * 4 * i) / win)
    L[i] = v
    R[i] = -v // exact anti-phase: waveform mean cancels to 0, power-spectrum mean stays full energy!
    mid[i] = 0.5 * (L[i] + R[i])
  }
  const stereoFeat = mel.compute([L, R]).features
  const monoFeat = mel.compute(mid).features
  let maxStereo = 0, maxMono = 0
  for (let i = 0; i < stereoFeat.length; i++) {
    if (stereoFeat[i] > maxStereo) maxStereo = stereoFeat[i]
    if (monoFeat[i] > maxMono) maxMono = monoFeat[i]
  }
  assert.ok(maxMono < 1e-4, `anti-phase mono should be silent, got ${maxMono}`)
  assert.ok(maxStereo > 0.5, `stereo power-spectrum mean must preserve anti-phase energy, got ${maxStereo}`)
  console.log('✓ TranskunMelFrontEnd stereo power-spectrum averaging preserves anti-phase energy')

  // Beat-Mapped Format-1 3-track 960-PPQ score.midi round-trip
  const bmData = {
    ppq: 960,
    lead_beats: 4,
    tempos_us: [420000, 420000, 420000, 420000, 400000, 440000, 410000, 430000, 420000, 420000, 420000, 420000],
    time_signatures: [[0, 4, 4]],
    key_signatures: [[3840, 1, 0]],
    notes: [
      [0, 62, 66, 3811, 480, 0],
      [0, 59, 62, 3840, 480, 1],
      [1, 36, 47, 3846, 3840, 2],
      [1, 38, 12, 7680, 10, 3], // quiet+short note to test cleanDuetMidi removal
    ],
    pedal: [[4101, 127], [7744, 0]],
  }
  const bmBytes = writeBeatMappedScoreMidi(bmData)
  const bmParsed = parseDuetScoreMidiForPlayback(bmBytes, 'test_score.midi')
  assert.equal(bmParsed.format, 1)
  assert.equal(bmParsed.ppq, 960)
  assert.equal(bmParsed.tracks.length, 3)
  assert.equal(bmParsed.tracks[1].name, 'staff_0')
  assert.equal(bmParsed.tracks[2].name, 'staff_1')
  assert.equal(bmParsed.notes.length, 4)
  assert.equal(bmParsed.pedal.length, 2)
  assert.equal(bmParsed.keySignatures[0].key, 'G')
  assert.equal(bmParsed.notes.filter((n) => n.channel === 0 && n.staff === 0).length, 2)
  assert.equal(bmParsed.notes.filter((n) => n.channel === 2 && n.staff === 1).length, 2)
  const duetArtifacts = { scoreMidi: bmBytes }
  const resDuet = resolvePlaybackMidi(bmParsed, duetArtifacts, normalizeCleanupOptions({ useDuetMidi: true, cleanDuetMidi: false }), false)
  assert.equal(resDuet.source, 'duet')
  assert.equal(resDuet.playback.notes.length, 4)
  const resCleanDuet = resolvePlaybackMidi(bmParsed, duetArtifacts, normalizeCleanupOptions({ useDuetMidi: true, cleanDuetMidi: true, minDurationMs: 30, minVelocity: 35 }), false)
  assert.equal(resCleanDuet.source, 'duet-cleaned')
  assert.equal(resCleanDuet.playback.notes.length, 3)
  assert.equal(resCleanDuet.playback.notes.filter((n) => n.staff === 1).length, 1)
  const cleanedBytes = writeCleanedDuetScoreMidi(resCleanDuet.duetMidi, resCleanDuet.playback.notes)
  const cleanedParsed = parseDuetScoreMidiForPlayback(cleanedBytes, 'test_score_cleaned.midi')
  assert.equal(cleanedParsed.format, 1)
  assert.equal(cleanedParsed.ppq, 960)
  assert.equal(cleanedParsed.tracks.length, 3)
  assert.equal(cleanedParsed.notes.length, 3)
  assert.equal(cleanedParsed.pedal.length, 2)
  assert.equal(cleanedParsed.keySignatures[0].key, 'G')
const override = writeCleanedDuetScoreMidi(resCleanDuet.duetMidi, resCleanDuet.playback.notes, [{ tick: 0, time: 0, key: 'D' }])
const changed = parseDuetScoreMidiForPlayback(override, 'changed.midi')
assert.equal(changed.keySignatures[0].key, 'D')
for (const field of ['tempos', 'timeSignatures', 'notes', 'pedal']) assert.deepEqual(changed[field], cleanedParsed[field])
assert.equal(normalizeCleanupOptions().bpmFix.exportOnly, true)
assert.equal(normalizeCleanupOptions({ bpmFix: { firstBeatMode: 'manual' } }).bpmFix.exportOnly, false)
const { encodePerformance } = await import('../src/lib/midi.ts')
const huge = Array.from({ length: 150000 }, (_, i) => ({
  id: String(i), pitch: 60 + i % 12, start: i / 40, end: i / 40 + 0.08, velocity: 65, channel: i % 4, track: 0,
}))
const stress = parseMidiFile(encodePerformance({
  ...bmParsed, notes: huge, pedal: [{ time: 0, value: 127 }, { time: 1, value: 0 }],
  tempos: [{ time: 0, bpm: 120, microsecondsPerBeat: 500000 }],
  timeSignatures: [{ time: 0, numerator: 4, denominator: 4 }, { time: 2, numerator: 3, denominator: 4 }],
}).buffer)
assert.equal(stress.notes.length, huge.length)
assert.deepEqual(stress.timeSignatures.map(t => [t.tick, t.numerator]), [[0, 4], [4 * stress.ppq, 3]])
assert.deepEqual([...new Set(stress.channelEvents.filter(e => e.data1 === 64 && e.status >> 4 === 11).map(e => e.status & 15))], [0, 1, 2, 3])
console.log('✓ 150k notes, changing meter, four pedal channels and DuET key override')
  console.log('✓ Beat-Mapped Format-1 score.midi, parseDuetScoreMidiForPlayback & writeCleanedDuetScoreMidi round-trip OK')
}

// 12) Physical damper catch-pedal sustainment, same-pitch re-strike clamp, and 8/16-layer mapping
{
  const { buildPianoSpans, chooseVelocityLayer, PIANO_VELOCITY_LAYER_SETS } = await import('../src/lib/visualizer/pianoTimeline.ts')
  assert.equal(PIANO_VELOCITY_LAYER_SETS.fast.length, 8)
  assert.equal(PIANO_VELOCITY_LAYER_SETS.high.length, 16)
  // Fallback when remote manifest only has 10 v2 layers
  const fb = chooseVelocityLayer(100, 'high', [1, 3, 5, 7, 9, 10, 11, 13, 15, 16])
  assert.ok([1, 3, 5, 7, 9, 10, 11, 13, 15, 16].includes(fb.layer))

  const song = {
    name: 'catch-pedal', format: 0, ppq: 480, tracks: [], tempos: [], timeSignatures: [], keySignatures: [], channelEvents: [],
    duration: 5.0, endTime: 5.0,
    cleanup: { inputNoteOnEvents: 4, retainedNotes: 4, unmatchedNoteOffEvents: 0, nonpositiveDurationNotes: 0, unclosedNoteOnEvents: 0 },
    notes: [
      { id: '0', track: 0, channel: 0, pitch: 40, velocity: 80, start: 0.5, end: 0.90 }, // bass ends 80ms before pedDown (0.98) -> CAUGHT!
      { id: '1', track: 0, channel: 0, pitch: 72, velocity: 80, start: 0.5, end: 0.65 }, // ends 330ms before pedDown (0.98) -> NOT caught
      { id: '2', track: 0, channel: 0, pitch: 60, velocity: 80, start: 1.0, end: 1.15 }, // during pedal -> sustained
      { id: '3', track: 0, channel: 0, pitch: 60, velocity: 85, start: 1.5, end: 1.65 }, // re-strike clamps #2 to 1.5s
    ],
    pedal: [{ time: 0.98, value: 127 }, { time: 2.5, value: 0 }],
  }
  const spans = buildPianoSpans(song)
  const byId = new Map(spans.map((s) => [s.note.id, s]))
  assert.ok(Math.abs(byId.get('0').end - 2.5) < 1e-6, `bass catch-pedal should sustain to 2.5s, got ${byId.get('0').end}`)
  assert.ok(byId.get('0').catchGainScale > 0.25 && byId.get('0').catchGainScale < 0.99, `expected catchGainScale attenuation, got ${byId.get('0').catchGainScale}`)
  assert.ok(Math.abs(byId.get('1').end - 0.65) < 1e-6, `note ending 330ms early must NOT be caught, got ${byId.get('1').end}`)
  assert.ok(Math.abs(byId.get('2').end - 1.5) < 1e-6, `re-strike must clamp previous C4 to 1.5s, got ${byId.get('2').end}`)
  assert.ok(Math.abs(byId.get('3').end - 2.5) < 1e-6, `second C4 should sustain to 2.5s, got ${byId.get('3').end}`)
  assert.equal(byId.get('3').pedalReleased, true)
  console.log('✓ Physical damper catch-pedal, re-strike damping, and 8/16-layer piano mapping OK')
}

// 13) 960-PPQ Transkun performance quantization & rapid pedal-switch repedalDip
{
  const { registerHooks } = await import('node:module')
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith('.json')) {
        return { url: new URL(specifier, context.parentURL).href, shortCircuit: true }
      }
      if (specifier.startsWith('./') && context.parentURL?.includes('/src/lib/') && !/\.[a-z]+$/.test(specifier)) {
        try { return nextResolve(specifier + '.ts', context) } catch { /* fallthrough */ }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      if (url.endsWith('.json')) {
        return { format: 'module', source: `export default ${readFileSync(fileURLToPath(url), 'utf8')}`, shortCircuit: true }
      }
      if (url.endsWith('/src/lib/workers.ts')) {
        return { format: 'module', source: 'export const preloadEngraving = () => {}; export const runDuetInference = async () => { throw new Error("stub") }; export const runEngraving = async () => { throw new Error("stub") };', shortCircuit: true }
      }
      return nextLoad(url, context)
    },
  })
  const { performanceFromTranskun } = await import('../src/lib/pipeline.ts')
  const { buildPianoSpans } = await import('../src/lib/visualizer/pianoTimeline.ts')
  const perf = performanceFromTranskun({
    sampleRate: 44100,
    noteCount: 2,
    notes: [
      { pitch: 74, onsetSample: 44100, durationSample: 22050, velocity: 78 },
      { pitch: 56, onsetSample: 44108, durationSample: 22050, velocity: 60 }, // within 0.18ms -> snaps to same 960-PPQ tick -> sorted pitch ascending
    ],
    pedal: [{ sample: 44105, on: true }, { sample: 88200, on: false }],
  }, 'quant-test')
  assert.equal(perf.ppq, 960)
  assert.equal(perf.notes[0].pitch, 56)
  assert.equal(perf.notes[1].pitch, 74)
  assert.equal(perf.notes[0].start, perf.notes[1].start)
  assert.ok(Math.abs(perf.notes[0].start * 1920 - Math.round(perf.notes[0].start * 1920)) < 1e-9)

  // Verify single-step rounding avoids intermediate 44.1 kHz sample flip at .5 tick boundary
  const boundarySec = 1000.499 / 1920 // sample = Math.round(22980.207) = 22980 -> 1000.490; try 1000.4995:
  const flipSec = 1001.498 / 1920 // check sample rounding flip programmatically
  let chosenSec = boundarySec
  for (let tick = 100; tick < 5000; tick++) {
    const s = (tick + 0.499) / 1920
    const viaSample = Math.round((Math.round(s * 44100) / 44100) * 1920)
    if (viaSample === tick + 1) { chosenSec = s; break }
  }
  const expectedTick = Math.round(chosenSec * 1920)
  assert.notEqual(Math.round((Math.round(chosenSec * 44100) / 44100) * 1920), expectedTick, 'test timestamp should differ via intermediate sample rounding')
  const exactPerf = performanceFromTranskun({
    sampleRate: 44100,
    noteCount: 1,
    notes: [{
      pitch: 60,
      onsetSample: Math.round(chosenSec * 44100),
      durationSample: 22050,
      velocity: 80,
      startSeconds: chosenSec,
      endSeconds: chosenSec + 0.5,
    }],
    pedal: [{ sample: Math.round(chosenSec * 44100), on: true, timeSeconds: chosenSec }],
  }, 'no-double-round')
  assert.equal(Math.round(exactPerf.notes[0].start * 1920), expectedTick)
  assert.equal(Math.round(exactPerf.pedal[0].time * 1920), expectedTick)

  const repedalSong = {
    name: 'repedal', format: 0, ppq: 960, tracks: [], tempos: [], timeSignatures: [], keySignatures: [], channelEvents: [],
    duration: 5.0, endTime: 5.0,
    cleanup: { inputNoteOnEvents: 3, retainedNotes: 3, unmatchedNoteOffEvents: 0, nonpositiveDurationNotes: 0, unclosedNoteOnEvents: 0 },
    notes: [
      { id: 'r0', track: 0, channel: 0, pitch: 48, velocity: 80, start: 0.2, end: 0.5 }, // sustained across rapid pedal refresh at 1.0 -> 1.08
      { id: 'r1', track: 0, channel: 0, pitch: 60, velocity: 80, start: 0.2, end: 0.5 }, // clamped by re-strike at 1.04 -> clears repedalDip
      { id: 'r2', track: 0, channel: 0, pitch: 60, velocity: 82, start: 1.04, end: 1.2 },
    ],
    pedal: [
      { time: 0.1, value: 127 },
      { time: 1.0, value: 0 },
      { time: 1.08, value: 127 },
      { time: 3.0, value: 0 },
    ],
  }
  const rspans = new Map(buildPianoSpans(repedalSong).map((s) => [s.note.id, s]))
  assert.equal(rspans.get('r0').pedalReleased, true)
  assert.ok(rspans.get('r0').repedalDip, 'expected repedalDip on rapid pedal refresh')
  assert.ok(rspans.get('r0').repedalDip.retainGainScale > 0.22 && rspans.get('r0').repedalDip.retainGainScale < 0.78)
  assert.ok(rspans.get('r0').end > 1.08, `expected residual extension past pedalDown, got ${rspans.get('r0').end}`)
  assert.ok(Math.abs(rspans.get('r1').end - 1.04) < 1e-6, 'same-pitch re-strike should clamp r1')
  assert.equal(rspans.get('r1').repedalDip, undefined, 'clamping before repedalDip.downTime must clear repedalDip')
  console.log('✓ 960-PPQ Transkun quantization & rapid pedal-switch repedalDip OK')
}

// 10. Effective song duration & held final note regression
{
  const { effectiveSongDuration, buildPianoSpans } = await import('../src/lib/visualizer/pianoTimeline.ts')
  const { performanceFromTranskun } = await import('../src/lib/pipeline.ts')
  const heldPerf = performanceFromTranskun({
    sampleRate: 44100,
    noteCount: 2,
    notes: [
      { pitch: 48, onsetSample: 4410, durationSample: 44100 * 10, velocity: 80, startSeconds: 0.1, endSeconds: 10.1 },
      { pitch: 60, onsetSample: 88200, durationSample: 22050, velocity: 80, startSeconds: 2.0, endSeconds: 2.5 },
    ],
    pedal: [{ sample: 4410, on: true, timeSeconds: 0.1 }],
  }, 'held-final-note')
  assert.ok(heldPerf.duration >= 10.09, `performanceFromTranskun must cover earlier-starting held note, got ${heldPerf.duration}`)

  const staleSong = {
    ...heldPerf,
    duration: 2.5,
    endTime: 2.5,
  }
  assert.ok(effectiveSongDuration(staleSong) >= 10.09, `effectiveSongDuration must heal truncated duration, got ${effectiveSongDuration(staleSong)}`)
  const healedSpans = buildPianoSpans(staleSong)
  const heldSpan = healedSpans.find((s) => s.note.pitch === 48)
  assert.ok(heldSpan && heldSpan.end >= 10.09, `buildPianoSpans must keep held note to true song end, got ${heldSpan?.end}`)
  console.log('✓ effectiveSongDuration & held final note regression OK')
}

// 11. Continuous A4 PDF greedy system packing
{
  const { planVerticalSlices, findPageForMeasure } = await import('../src/lib/scorePdfLayout.ts')
  const svgW = 1000
  const maxSliceH = svgW * (273 / 190) // ~1436.84
  // 12 evenly spaced systems, each 220px tall with 40px gap (pitch 260px, bottom = 20 + i*260 + 220)
  const systems = Array.from({ length: 12 }, (_, i) => ({
    top: 20 + i * 260,
    bottom: 240 + i * 260,
    fromMeasure: i * 4 + 1,
    toMeasure: (i + 1) * 4,
  }))
  const svgH = systems[systems.length - 1].bottom + 40
  const slices = planVerticalSlices(svgW, svgH, systems)
  // Expected:
  // Page 1: systems 0..4 (bottom=1280 <= 1436.84; sys 5 bottom=1540 > 1436.84) -> measures 1..20
  // Cut at (1280 + 1320)/2 = 1300
  // Page 2: systems 5..9 (bottom=2580, height=1280 <= 1436.84; sys 10 bottom=2840, height=1540 > 1436.84) -> measures 21..40
  // Cut at (2580 + 2620)/2 = 2600
  // Page 3: systems 10..11 (bottom=3100) -> measures 41..48
  assert.equal(slices.length, 3, `expected 3 packed pages, got ${slices.length}: ${JSON.stringify(slices)}`)
  assert.equal(slices[0].fromMeasure, 1)
  assert.equal(slices[0].toMeasure, 20)
  assert.equal(slices[1].fromMeasure, 21)
  assert.equal(slices[1].toMeasure, 40)
  assert.equal(slices[2].fromMeasure, 41)
  assert.equal(slices[2].toMeasure, 48)
  for (let i = 0; i < slices.length; i++) {
    assert.ok(slices[i].y1 - slices[i].y0 <= maxSliceH + 1e-6, `slice ${i} overflowed maxSliceH`)
    if (i > 0) assert.equal(slices[i].y0, slices[i - 1].y1, 'slices must be contiguous')
  }
  assert.ok(slices[0].y1 > systems[4].bottom && slices[0].y1 < systems[5].top, 'cut 0 must lie inside gap')
  assert.ok(slices[1].y1 > systems[9].bottom && slices[1].y1 < systems[10].top, 'cut 1 must lie inside gap')
  assert.equal(findPageForMeasure(slices, 1), 1)
  assert.equal(findPageForMeasure(slices, 20), 1)
  assert.equal(findPageForMeasure(slices, 21), 2)
  assert.equal(findPageForMeasure(slices, 40), 2)
  assert.equal(findPageForMeasure(slices, 41), 3)
  assert.equal(findPageForMeasure(slices, 99), 3)
  assert.equal(findPageForMeasure([], 5), 1)
  console.log('✓ planVerticalSlices greedy A4 packing & findPageForMeasure OK')
}

// Key motion is evaluated directly from the note interval, including after long holds.
{
  const { keyTravel } = await import('../src/lib/visualizer/renderer.ts')
  const held = (time) => keyTravel(time, 1, 8)
  assert.equal(held(0.9), 0)
  assert.ok(held(1.02) > 0 && held(1.02) < held(1.04))
  assert.equal(held(7.99), 1)
  assert.equal(held(8), 1)
  assert.ok(held(8.04) > 0 && held(8.04) < 1)
  assert.equal(held(8.09), 0)
  let previous = 1
  for (let ms = 1; ms <= 200; ms++) {
    const position = held(8 + ms / 1000)
    assert.ok(position >= 0 && position <= previous, 'key must return without bouncing')
    previous = position
  }
  assert.equal(held(8.2), 0)
  assert.ok(keyTravel(1.035, 1, 1.02) > 0, 'a short note must still return after note-off')
  assert.equal(keyTravel(1, 1, 1), 0)
  console.log('Key attack, long hold, release and short note travel OK')
}
