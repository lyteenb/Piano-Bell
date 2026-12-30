import { scoreBeatToPerformanceTime } from '../scoreSync.ts'
import type { EngravedBar, MidiNoteEvent, ParsedMidi, SyncMap } from '../types.ts'
import { effectiveSongDuration } from './pianoTimeline.ts'

export type HandPlayMode = 'both' | 'right' | 'left'

export interface MetronomeBeat {
  time: number
  downbeat: boolean
}

/** True when a note belongs to left hand (channels 2/3 or staff >= 1). */
export function isLeftHandNote(note: Pick<MidiNoteEvent, 'channel' | 'staff'>): boolean {
  return note.channel === 2 || note.channel === 3 || (note.staff !== undefined && note.staff >= 1)
}

/** Filter a ParsedMidi by hand without changing timeline metadata or total duration. */
export function filterSongByHand(song: ParsedMidi, mode: HandPlayMode): ParsedMidi {
  if (mode === 'both') return song
  const wantLeft = mode === 'left'
  const notes = song.notes.filter((note) => isLeftHandNote(note) === wantLeft)
  return { ...song, notes }
}

/** Build ordered metronome click timestamps aligned to engraved score bars (or MIDI tempo map when un-engraved). */
export function buildMetronomeBeats(
  song: ParsedMidi | null,
  sync?: SyncMap | null,
  bars?: EngravedBar[],
  measureOffset = 0,
): MetronomeBeat[] {
  if (!song) return []
  const duration = Math.max(effectiveSongDuration(song), sync?.duration ?? 0)
  if (duration <= 0) return []

  const beats: MetronomeBeat[] = []
  if (sync && sync.points.length > 0 && bars && bars.length > 0) {
    for (const bar of bars) {
      const compound = bar.denominator === 8 && bar.numerator % 3 === 0
      const step = compound ? 1.5 : 1.0
      for (let b = 0; b < bar.lengthBeats - 1e-4; b += step) {
        const time = scoreBeatToPerformanceTime(sync, bar.startBeat + b, measureOffset, bars)
        if (!Number.isFinite(time) || time < 0 || time > duration + 0.05) continue
        if (beats.length > 0 && time <= beats[beats.length - 1].time + 0.04) continue
        beats.push({ time, downbeat: b < 1e-4 && !bar.pickup })
      }
    }
    if (beats.length > 0) return beats
  }

  // Fallback: derive beats directly from MIDI tempos & first time signature
  const tempos = song.tempos?.length
    ? [...song.tempos].sort((a, b) => a.time - b.time)
    : [{ time: 0, microsecondsPerBeat: 500_000, bpm: 120 }]
  const firstSig = song.timeSignatures?.[0] ?? { numerator: 4, denominator: 4 }
  const compound = firstSig.denominator === 8 && firstSig.numerator % 3 === 0
  const beatsPerBar = compound ? Math.max(1, Math.round(firstSig.numerator / 3)) : Math.max(1, firstSig.numerator)
  const beatMultiplier = compound ? 1.5 : 4 / Math.max(1, firstSig.denominator)

  let t = 0
  let beatIdx = 0
  let segIdx = 0
  const maxBeats = 20_000
  while (t <= duration + 0.01 && beatIdx < maxBeats) {
    while (segIdx + 1 < tempos.length && tempos[segIdx + 1].time <= t + 1e-4) segIdx += 1
    const bpm = Math.max(20, Math.min(360, tempos[segIdx].bpm || 120))
    const secPerBeat = (60 / bpm) * beatMultiplier
    beats.push({ time: t, downbeat: beatIdx % beatsPerBar === 0 })
    t += secPerBeat
    beatIdx += 1
  }
  return beats
}
