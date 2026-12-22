import { parseMidi, type MidiEvent } from 'midi-file'
import type {
  KeySignatureEvent,
  MidiNoteEvent,
  ParsedMidi,
  TempoEvent,
  TimeSignatureEvent,
} from './types'

const KEY_NAMES: Record<number, string> = {
  '-7': 'Cb', '-6': 'Gb', '-5': 'Db', '-4': 'Ab', '-3': 'Eb', '-2': 'Bb', '-1': 'F',
  '0': 'C', '1': 'G', '2': 'D', '3': 'A', '4': 'E', '5': 'B', '6': 'F#', '7': 'C#',
}

interface TimedEvent {
  tick: number
  track: number
  order: number
  event: MidiEvent & Record<string, any>
}

function keyName(key: number, scale: number): string {
  if (scale === 1) return `${KEY_NAMES[key] ?? 'C'}m`
  return KEY_NAMES[key] ?? 'C'
}

export function parseMidiFile(buffer: ArrayBuffer, name = 'performance.mid'): ParsedMidi {
  const midi = parseMidi(new Uint8Array(buffer)) as any
  if (!midi.header || midi.header.format === 2) {
    throw new Error('Only synchronous MIDI format 0/1 is supported.')
  }
  const ppq = Number(midi.header.ticksPerBeat)
  if (!Number.isFinite(ppq) || ppq <= 0) {
    throw new Error('Only PPQ MIDI time division is supported (SMPTE timing is not supported).')
  }
  const tracks: MidiEvent[][] = midi.tracks ?? []
  const events: TimedEvent[] = []
  tracks.forEach((track, trackIndex) => {
    let tick = 0
    track.forEach((event, order) => {
      tick += Number(event.deltaTime ?? 0)
      events.push({ tick, track: trackIndex, order, event: event as any })
    })
  })
  events.sort((a, b) => a.tick - b.tick || a.track - b.track || a.order - b.order)

  const active = new Map<string, number[]>()
  const notes: MidiNoteEvent[] = []
  const pedal: Array<{ time: number; value: number }> = []
  const pedalState = new Map<number, boolean>()
  const tempos: TempoEvent[] = []
  const timeSignatures: TimeSignatureEvent[] = []
  const keySignatures: KeySignatureEvent[] = []
  const channelEvents: ParsedMidi['channelEvents'] = []
  const trackNames = new Map<number, string>()
  const trackChannels = tracks.map(() => new Set<number>())
  const cleanup = {
    inputNoteOnEvents: 0,
    retainedNotes: 0,
    unmatchedNoteOffEvents: 0,
    nonpositiveDurationNotes: 0,
    unclosedNoteOnEvents: 0,
  }

  let tempo = 500000
  let previousTick = 0
  let seconds = 0
  let maxTick = 0
  let lastPedalValue = -1

  for (const { tick, track, event: e } of events) {
    maxTick = Math.max(maxTick, tick)
    seconds += ((tick - previousTick) * tempo) / 1_000_000 / ppq
    previousTick = tick

    if (e.type === 'setTempo') {
      tempo = Math.max(1, Number(e.microsecondsPerBeat ?? 500000))
      const tempoEvent = { time: seconds, microsecondsPerBeat: tempo, bpm: 60_000_000 / tempo }
      if (!tempos.length || Math.abs(tempos[tempos.length - 1].time - seconds) > 1e-9) tempos.push(tempoEvent)
      else tempos[tempos.length - 1] = tempoEvent
    } else if (e.type === 'timeSignature') {
      timeSignatures.push({
        tick,
        time: seconds,
        numerator: Number(e.numerator ?? 4),
        denominator: 2 ** Number(e.denominator ?? 2),
      })
    } else if (e.type === 'keySignature') {
      keySignatures.push({ tick, time: seconds, key: keyName(Number(e.key ?? 0), Number(e.scale ?? 0)) })
    } else if (e.type === 'trackName') {
      trackNames.set(track, String(e.text ?? `Track ${track + 1}`))
    } else if (e.type === 'noteOn' || e.type === 'noteOff') {
      const channel = Number(e.channel ?? 0)
      const pitch = Number(e.noteNumber ?? 0)
      const velocity = Number(e.velocity ?? 0)
      trackChannels[track]?.add(channel)
      const key = `${track}:${channel}:${pitch}`
      const queue = active.get(key) ?? []
      if (e.type === 'noteOn' && velocity > 0) {
        cleanup.inputNoteOnEvents += 1
        queue.push(notes.length)
        notes.push({
          id: `note-${notes.length}`,
          track,
          channel,
          pitch,
          velocity,
          start: seconds,
          end: Number.NaN,
        })
        active.set(key, queue)
      } else {
        const noteId = queue.shift()
        if (noteId === undefined) {
          cleanup.unmatchedNoteOffEvents += 1
        } else {
          if (seconds <= notes[noteId].start) cleanup.nonpositiveDurationNotes += 1
          else notes[noteId].end = seconds
        }
        if (queue.length) active.set(key, queue)
        else active.delete(key)
      }
      channelEvents.push({
        time: seconds,
        status: (e.type === 'noteOn' && velocity > 0 ? 0x90 : 0x80) | (channel & 0x0f),
        data1: pitch & 0x7f,
        data2: (e.type === 'noteOn' ? velocity : 0) & 0x7f,
      })
    } else if (e.type === 'controller') {
      const channel = Number(e.channel ?? 0)
      const controllerType = Number(e.controllerType ?? 0)
      const value = Number(e.value ?? 0)
      trackChannels[track]?.add(channel)
      channelEvents.push({
        time: seconds,
        status: 0xb0 | (channel & 0x0f),
        data1: controllerType & 0x7f,
        data2: value & 0x7f,
      })
      if (controllerType === 64) {
        pedalState.set(channel, value >= 64)
        const merged = [...pedalState.values()].some(Boolean) ? 127 : 0
        if (merged !== lastPedalValue) {
          pedal.push({ time: seconds, value: merged })
          lastPedalValue = merged
        }
      }
    } else if (e.type === 'programChange') {
      const channel = Number(e.channel ?? 0)
      trackChannels[track]?.add(channel)
      channelEvents.push({ time: seconds, status: 0xc0 | (channel & 0x0f), data1: Number(e.programNumber ?? 0) & 0x7f, data2: 0 })
    } else if (e.type === 'pitchBend') {
      const channel = Number(e.channel ?? 0)
      const value = Math.max(0, Math.min(16383, Number(e.value ?? 0) + 8192))
      trackChannels[track]?.add(channel)
      channelEvents.push({ time: seconds, status: 0xe0 | (channel & 0x0f), data1: value & 0x7f, data2: (value >> 7) & 0x7f })
    }
  }

  // DuET drops unclosed and nonpositive notes. Keeping that rule makes the browser input identical.
  for (const queue of active.values()) cleanup.unclosedNoteOnEvents += queue.length
  const retained: MidiNoteEvent[] = []
  for (const note of notes) {
    if (Number.isFinite(note.end) && note.end > note.start) {
      note.id = `note-${retained.length}`
      note.sourceId = retained.length
      retained.push(note)
    }
  }
  retained.sort((a, b) => a.start - b.start || a.track - b.track || a.pitch - b.pitch)
  cleanup.retainedNotes = retained.length

  if (!tempos.length || tempos[0].time > 1e-9) {
    tempos.unshift({ time: 0, microsecondsPerBeat: 500000, bpm: 120 })
  }
  if (!timeSignatures.length) {
    timeSignatures.push({ tick: 0, time: 0, numerator: 4, denominator: 4 })
  }
  const endTime = Math.max(seconds, ...retained.map((n) => n.end), ...pedal.map((p) => p.time), 0)
  channelEvents.sort((a, b) => a.time - b.time)

  return {
    name,
    format: Number(midi.header.format ?? 0),
    ppq,
    tracks: tracks.map((_, index) => {
      const trackNotes = retained.filter((n) => n.track === index)
      return {
        index,
        name: trackNames.get(index) ?? `Track ${index + 1}`,
        noteCount: trackNotes.length,
        channels: [...(trackChannels[index] ?? [])].sort((a, b) => a - b),
      }
    }),
    notes: retained,
    pedal,
    tempos,
    timeSignatures,
    keySignatures,
    channelEvents,
    duration: endTime,
    endTime,
    cleanup,
  }
}

function varLen(value: number): number[] {
  let v = Math.max(0, Math.round(value)) & 0x0fffffff
  const stack = [v & 0x7f]
  v >>= 7
  while (v > 0) {
    stack.unshift((v & 0x7f) | 0x80)
    v >>= 7
  }
  return stack
}

function u32be(v: number): number[] {
  return [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]
}

function u16be(v: number): number[] {
  return [(v >>> 8) & 255, v & 255]
}

export interface MidiWriteOptions {
  ppq?: number
  tempoMicroseconds?: number
  pedal?: Array<{ time: number; value: number }>
  /** CC64 destination channels. Defaults to [0]; hand-split playback MIDI passes [0, 2]. */
  pedalChannels?: number[]
  name?: string
}

function midiChannel(value: unknown): number {
  const channel = Number(value)
  return Number.isFinite(channel) ? Math.max(0, Math.min(15, Math.round(channel))) : 0
}

/** Write a format-0, single-track MIDI with real performance seconds re-expressed at a fixed display tempo. */
export function writeMidi(notes: MidiNoteEvent[], options: MidiWriteOptions = {}): Uint8Array {
  const ppq = options.ppq ?? 480
  const tempo = options.tempoMicroseconds ?? 500000
  const ticksPerSecond = ppq / (tempo / 1_000_000)
  const toTick = (seconds: number) => Math.max(0, Math.round(seconds * ticksPerSecond))
  interface Ev { tick: number; order: number; bytes: number[] }
  const events: Ev[] = []
  let order = 0
  for (const note of notes) {
    const channel = midiChannel(note.channel)
    const on = toTick(note.start)
    const off = Math.max(on + 1, toTick(note.end))
    events.push({ tick: off, order: order++, bytes: [0x80 | channel, note.pitch & 0x7f, 0] })
    events.push({ tick: on, order: order++, bytes: [0x90 | channel, note.pitch & 0x7f, Math.max(1, Math.min(127, Math.round(note.velocity)))] })
  }
  const pedalChannels = [...new Set((options.pedalChannels ?? [0]).map(midiChannel))]
  for (const p of options.pedal ?? []) {
    const tick = toTick(p.time)
    const value = Math.max(0, Math.min(127, Math.round(p.value)))
    for (const channel of pedalChannels) {
      events.push({ tick, order: order++, bytes: [0xb0 | channel, 64, value] })
    }
  }
  events.sort((a, b) => a.tick - b.tick || a.order - b.order)
  const track: number[] = []
  track.push(...varLen(0), 0xff, 0x51, 0x03, (tempo >> 16) & 255, (tempo >> 8) & 255, tempo & 255)
  let prev = 0
  for (const ev of events) {
    track.push(...varLen(ev.tick - prev), ...ev.bytes)
    prev = ev.tick
  }
  track.push(...varLen(0), 0xff, 0x2f, 0x00)
  return new Uint8Array([
    ...Array.from('MThd').map((c) => c.charCodeAt(0)), ...u32be(6), ...u16be(0), ...u16be(1), ...u16be(ppq),
    ...Array.from('MTrk').map((c) => c.charCodeAt(0)), ...u32be(track.length), ...track,
  ])
}

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function notesFromTranskun(
  notes: Array<{ pitch: number; onsetSample: number; durationSample: number; velocity: number }>,
  sampleRate: number,
): MidiNoteEvent[] {
  return notes.map((n, index) => ({
    id: `note-${index}`,
    sourceId: index,
    track: 0,
    channel: 0,
    pitch: n.pitch,
    velocity: Math.max(1, Math.min(127, Math.round(n.velocity))),
    start: n.onsetSample / sampleRate,
    end: (n.onsetSample + n.durationSample) / sampleRate,
  }))
}
