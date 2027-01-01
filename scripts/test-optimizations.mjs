import assert from 'node:assert/strict'
import { injectChordSymbolsIntoMusicXml } from '../src/lib/pmc/musicXmlChords.ts'
import { encodeStereoWav16 } from '../src/lib/visualizer/wavEncoder.ts'
import { buildMetronomeBeats, filterSongByHand } from '../src/lib/visualizer/practiceTools.ts'
import { buildWaitGroups, isWaitGroupSatisfied } from '../src/lib/visualizer/webMidiIn.ts'
import { clearCachedPianoAudio, getCachedPianoAudio, hasCachedPianoAudio, setCachedPianoAudio, sliceCachedPcm, songAudioFingerprint } from '../src/lib/visualizer/pianoAudioCache.ts'

// 1. Key-signature-aware enharmonic chord respelling (Db major = -5 fifths, A major = +3 fifths)
const dbMajorXml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1"><part id="P1">
  <measure number="1">
    <attributes><divisions>4</divisions><key><fifths>-5</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
    <note><pitch><step>D</step><alter>-1</alter><octave>4</octave></pitch><duration>8</duration><voice>1</voice><staff>1</staff></note>
    <note><pitch><step>E</step><alter>-1</alter><octave>4</octave></pitch><duration>8</duration><voice>1</voice><staff>1</staff></note>
  </measure>
</part></score-partwise>`

const dbSegments = [
  { startTick: 0, endTick: 960, start: 0, end: 1, bar: 1, beat: 1, name: 'A#m/C#', root: 'A#', quality: 'm', bass: 'C#', score: 1, candidates: [] },
  { startTick: 960, endTick: 1920, start: 1, end: 2, bar: 1, beat: 3, name: 'D#m', root: 'D#', quality: 'm', bass: null, score: 1, candidates: [] },
]
const chordMidi = {
  name: 'chord-test', duration: 4, endTime: 4, ppq: 480,
  tempos: [{ ticks: 0, time: 0, bpm: 120 }],
  timeSignatures: [{ ticks: 0, time: 0, numerator: 4, denominator: 4 }],
  notes: [
    { pitch: 61, start: 0, end: 1, velocity: 80, channel: 0, staff: 0 },
    { pitch: 63, start: 1, end: 2, velocity: 80, channel: 0, staff: 0 },
  ],
  pedals: [], tracks: [],
}
const dbInjected = injectChordSymbolsIntoMusicXml(dbMajorXml, chordMidi, null, dbSegments)
assert.ok(dbInjected.includes('<root-step>B</root-step><root-alter>-1</root-alter>'), 'A#m in Db major should respell to Bbm')
assert.ok(dbInjected.includes('<bass-step>D</bass-step><bass-alter>-1</bass-alter>'), '/C# in Db major should respell to /Db')
assert.ok(dbInjected.includes('<root-step>E</root-step><root-alter>-1</root-alter>'), 'D#m in Db major should respell to Ebm')
assert.ok(!dbInjected.includes('<root-step>A</root-step><root-alter>1</root-alter>'), 'Should not retain A# in Db major')

const aMajorXml = dbMajorXml.replace('<fifths>-5</fifths>', '<fifths>3</fifths>')
const sharpSegments = [
  { startTick: 0, endTick: 960, start: 0, end: 1, bar: 1, beat: 1, name: 'Dbm', root: 'Db', quality: 'm', bass: null, score: 1, candidates: [] },
]
const sharpInjected = injectChordSymbolsIntoMusicXml(aMajorXml, chordMidi, null, sharpSegments)
assert.ok(sharpInjected.includes('<root-step>C</root-step><root-alter>1</root-alter>'), 'Dbm in A major (+3) should respell to C#m')

// 2. Stereo 16-bit RIFF WAVE encoder
const wavBlob = encodeStereoWav16([
  { left: new Float32Array([0, 0.5, -0.5, 1]), right: new Float32Array([0, -0.25, 0.25, -1]) },
], 48000)
const wavBuf = new Uint8Array(await wavBlob.arrayBuffer())
const view = new DataView(wavBuf.buffer)
assert.equal(String.fromCharCode(...wavBuf.slice(0, 4)), 'RIFF')
assert.equal(String.fromCharCode(...wavBuf.slice(8, 12)), 'WAVE')
assert.equal(view.getUint16(22, true), 2, 'Stereo 2 channels')
assert.equal(view.getUint32(24, true), 48000, '48 kHz sample rate')
assert.equal(view.getUint16(34, true), 16, '16-bit PCM')
assert.equal(wavBuf.byteLength, 44 + 4 * 4, 'Exact header + 4 stereo 16-bit frames')
assert.equal(view.getInt16(44 + 4, true), Math.round(0.5 * 32767))
assert.equal(view.getInt16(44 + 12, true), 32767)
assert.equal(view.getInt16(44 + 14, true), -32768)

// 3. Hand solo filtering
const mockSong = {
  name: 'test',
  duration: 4,
  endTime: 4,
  ppq: 480,
  tempos: [{ ticks: 0, time: 0, bpm: 120 }],
  timeSignatures: [{ ticks: 0, time: 0, numerator: 4, denominator: 4 }],
  notes: [
    { pitch: 72, start: 0, end: 0.5, velocity: 80, channel: 0, staff: 0 }, // RH
    { pitch: 48, start: 0.01, end: 0.5, velocity: 70, channel: 1, staff: 1 }, // LH
    { pitch: 67, start: 1.0, end: 1.5, velocity: 80, channel: 0, staff: 0 }, // RH
  ],
  pedals: [],
  tracks: [],
}
assert.equal(filterSongByHand(mockSong, 'both').notes.length, 3)
assert.deepEqual(filterSongByHand(mockSong, 'right').notes.map(n => n.pitch), [72, 67])
assert.deepEqual(filterSongByHand(mockSong, 'left').notes.map(n => n.pitch), [48])

// 4. Metronome beat generation
const beats = buildMetronomeBeats(mockSong, null, [])
assert.ok(beats.length >= 8, '120 BPM over 4s should yield >= 8 beats')
assert.equal(beats[0].downbeat, true, 'Beat 1 is accented')
assert.equal(beats[1].downbeat, false, 'Beat 2 is unaccented')
assert.equal(beats[4].downbeat, true, 'Measure 2 beat 1 is accented')
assert.ok(Math.abs(beats[1].time - 0.5) < 1e-6, '120 BPM beat interval is 0.5s')

// 5. Wait Mode onset grouping & satisfaction
const groupsBoth = buildWaitGroups(mockSong, 'both', 0.05)
assert.equal(groupsBoth.length, 2, '0.00s and 0.01s should merge into one chord group')
assert.deepEqual(groupsBoth[0].pitches.sort((a, b) => a - b), [48, 72])
assert.equal(isWaitGroupSatisfied(groupsBoth[0].pitches, new Set([72])), false)
assert.equal(isWaitGroupSatisfied(groupsBoth[0].pitches, new Set([48, 72, 60])), true)
const groupsRH = buildWaitGroups(mockSong, 'right', 0.05)
assert.deepEqual(groupsRH.map(g => g.pitches), [[72], [67]])


// 6. Dual-layer piano audio cache (8-layer & 16-layer stored independently & sliced cleanly)
clearCachedPianoAudio()
const cloneSong = JSON.parse(JSON.stringify(mockSong))
assert.equal(songAudioFingerprint(mockSong), songAudioFingerprint(cloneSong), 'Cloned identical MIDI must hash identically')
assert.equal(hasCachedPianoAudio(mockSong, 'fast'), false)
setCachedPianoAudio(mockSong, 'fast', {
  sampleRate: 48000,
  totalFrames: 4,
  chunks: [{ left: new Float32Array([0.1, 0.2, 0.3, 0.4]), right: new Float32Array([-0.1, -0.2, -0.3, -0.4]) }],
  wavBlob: wavBlob,
})
setCachedPianoAudio(mockSong, 'high', {
  sampleRate: 48000,
  totalFrames: 4,
  chunks: [{ left: new Float32Array([0.5, 0.6, 0.7, 0.8]), right: new Float32Array([-0.5, -0.6, -0.7, -0.8]) }],
  wavBlob: wavBlob,
})
assert.equal(hasCachedPianoAudio(cloneSong, 'fast'), true, '8-layer cache stays hot after caching 16-layer')
assert.equal(hasCachedPianoAudio(cloneSong, 'high'), true, '16-layer cache stays hot alongside 8-layer')
const hitHigh = getCachedPianoAudio(cloneSong, 'high')
assert.ok(hitHigh)
const sliced = sliceCachedPcm(hitHigh, 0, 4 / 48000)
assert.ok(sliced && Math.abs(sliced.left[1] - 0.6) < 1e-6 && Math.abs(sliced.right[3] + 0.8) < 1e-6)
clearCachedPianoAudio()

// Long scores must not alias when an interior event missed by the old stride changes.
const longSong = { ...mockSong,
  notes: Array.from({ length: 3000 }, (_, i) => ({ ...mockSong.notes[0], start: i / 4, end: i / 4 + 0.2 })),
  pedal: Array.from({ length: 300 }, (_, i) => ({ time: i, value: i % 2 ? 0 : 127 })),
}
const key = songAudioFingerprint(longSong)
for (const [event, field] of [[longSong.notes[1], 'pitch'], [longSong.notes[1024], 'velocity'],
  [longSong.notes.at(-1), 'velocity'], [longSong.pedal[119], 'value'], [longSong.notes[5], 'end']]) {
  const before = event[field]
  event[field] += field === 'end' ? 0.00001 : 1
  assert.notEqual(songAudioFingerprint(longSong), key)
  event[field] = before
}
const { AUDIO_BUDGET } = await import('../src/lib/visualizer/pianoAudioCache.ts')
const fake = { totalFrames: 4, sampleRate: 48000, chunks: [], wavBlob: { size: AUDIO_BUDGET / 2 + 1 } }
setCachedPianoAudio(mockSong, 'fast', fake)
setCachedPianoAudio(mockSong, 'high', fake)
assert.equal(hasCachedPianoAudio(mockSong, 'fast'), false)
assert.equal(hasCachedPianoAudio(mockSong, 'high'), true)
clearCachedPianoAudio()

// 7. Compact pcm16Chunks cache slicing & 8/16 coexistence
const pcm16 = new Int16Array([0, 0, 16384, -16384, 32767, -32768, 8192, -8192])
setCachedPianoAudio(mockSong, 'fast', { totalFrames: 4, sampleRate: 48000, chunks: [], pcm16Chunks: [pcm16], wavBlob })
setCachedPianoAudio(mockSong, 'high', { totalFrames: 4, sampleRate: 48000, chunks: [], pcm16Chunks: [pcm16], wavBlob })
assert.equal(hasCachedPianoAudio(mockSong, 'fast'), true)
assert.equal(hasCachedPianoAudio(mockSong, 'high'), true)
const sliced16 = sliceCachedPcm(getCachedPianoAudio(mockSong, 'high'), 1 / 48000, 3 / 48000)
assert.ok(sliced16 && Math.abs(sliced16.left[0] - 16384 / 32767) < 1e-4 && Math.abs(sliced16.right[1] + 1) < 1e-4)
clearCachedPianoAudio()

console.log('ALL OPTIMIZATION UNIT TESTS PASSED')
