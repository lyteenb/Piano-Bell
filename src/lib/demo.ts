import type { MidiNoteEvent, ParsedMidi } from './types'

export function createDemoPerformance(): ParsedMidi {
  const notes: MidiNoteEvent[] = []
  const chords = [
    [48, 52, 55, 60], [45, 48, 52, 57], [41, 45, 48, 53], [43, 47, 50, 55],
  ]
  const melody = [72, 74, 76, 79, 76, 74, 72, 67, 69, 72, 74, 76, 74, 72, 69, 67]
  const beat = 0.56
  let id = 0
  for (let bar = 0; bar < 16; bar++) {
    const chord = chords[bar % chords.length]
    const start = bar * 4 * beat
    for (let q = 0; q < 4; q++) {
      const t = start + q * beat
      if (q === 0) for (const p of chord) notes.push({ id: `demo-${id++}`, sourceId: id, track: 0, channel: 0, pitch: p, velocity: 64 + Math.round(chord.indexOf(p) * 4), start: t, end: t + 4 * beat - 0.03 })
      const arp = chord[(q + 1) % chord.length] + 12 + (bar % 4 === 3 ? 12 : 0)
      notes.push({ id: `demo-${id++}`, sourceId: id, track: 0, channel: 0, pitch: arp, velocity: 72, start: t + 0.01, end: t + beat * 0.82 })
    }
    const mel = melody[(bar * 2) % melody.length] + (bar >= 12 ? 12 : 0)
    notes.push({ id: `demo-${id++}`, sourceId: id, track: 0, channel: 0, pitch: mel, velocity: 92, start: start + beat * 0.25, end: start + beat * 0.9 })
    const mel2 = melody[(bar * 2 + 1) % melody.length] + (bar >= 12 ? 12 : 0)
    notes.push({ id: `demo-${id++}`, sourceId: id, track: 0, channel: 0, pitch: mel2, velocity: 86, start: start + beat * 2.25, end: start + beat * 2.9 })
  }
  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch)
  const duration = 16 * 4 * beat + 1
  const pedal = Array.from({ length: 16 }, (_, bar) => [
    { time: bar * 4 * beat + 0.02, value: 127 },
    { time: (bar + 1) * 4 * beat - 0.08, value: 0 },
  ]).flat().sort((a, b) => a.time - b.time)
  return {
    name: 'Piano Bell 示例演奏', format: 0, ppq: 480,
    tracks: [{ index: 0, name: 'Demo performance', noteCount: notes.length, channels: [0] }],
    notes, pedal,
    tempos: [{ time: 0, bpm: 107, microsecondsPerBeat: 560000 }],
    timeSignatures: [{ tick: 0, time: 0, numerator: 4, denominator: 4 }],
    keySignatures: [], channelEvents: [],
    duration, endTime: duration,
    cleanup: { inputNoteOnEvents: notes.length, retainedNotes: notes.length, unmatchedNoteOffEvents: 0, nonpositiveDurationNotes: 0, unclosedNoteOnEvents: 0 },
  }
}
