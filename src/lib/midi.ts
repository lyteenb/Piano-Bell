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
  const pedalState = new Map<number, number>()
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
        denominator: Math.max(1, Math.round(Number(e.denominator ?? 4))),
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
        const clamped = Math.max(0, Math.min(127, Math.round(value)))
        pedalState.set(channel, clamped)
        let merged = 0
        for (const v of pedalState.values()) if (v > merged) merged = v
        const prevDown = lastPedalValue >= 64
        const nextDown = merged >= 64
        if (merged !== lastPedalValue && (nextDown !== prevDown || lastPedalValue < 0 || merged === 0 || merged === 127 || Math.abs(merged - lastPedalValue) >= 8)) {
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
  const endTime = pedal.reduce((t, p) => Math.max(t, p.time), retained.reduce((t, n) => Math.max(t, n.end), Math.max(seconds, 0)))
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
  tempos?: TempoEvent[]
  timeSignatures?: TimeSignatureEvent[]
  keySignatures?: KeySignatureEvent[]
  pedal?: Array<{ time: number; value: number }>
  /** CC64 destination channels. Defaults to [0]; callers exporting multi-channel MIDI pass all active note channels. */
  pedalChannels?: number[]
  /** Optional GM program number (default 0 = Acoustic Grand Piano). Pass -1 to omit. */
  program?: number
  name?: string
}

function midiChannel(value: unknown): number {
  const channel = Number(value)
  return Number.isFinite(channel) ? Math.max(0, Math.min(15, Math.round(channel))) : 0
}

/** Write a format-0, single-track MIDI using the supplied tempo map, or the initial tempo when no changes are present. */
export function writeMidi(notes: MidiNoteEvent[], options: MidiWriteOptions = {}): Uint8Array {
  const ppq = options.ppq ?? 480
  const initialTempo = Math.max(1, Math.round(options.tempoMicroseconds ?? 500000))
  const tempoSegs: Array<{ time: number; tick: number; us: number }> = [{ time: 0, tick: 0, us: initialTempo }]
  if (options.tempos && options.tempos.length > 1) {
    const sortedTempos = [...options.tempos]
      .filter((t) => Number.isFinite(t.time) && t.time > 1e-6 && Number.isFinite(t.microsecondsPerBeat) && t.microsecondsPerBeat > 0)
      .sort((a, b) => a.time - b.time)
    for (const t of sortedTempos) {
      const prev = tempoSegs[tempoSegs.length - 1]
      const dt = Math.max(0, t.time - prev.time)
      const nextTick = Math.max(prev.tick, Math.round(prev.tick + dt * (ppq / (prev.us / 1_000_000))))
      tempoSegs.push({ time: t.time, tick: nextTick, us: Math.max(1, Math.round(t.microsecondsPerBeat)) })
    }
  }
  const tempo = initialTempo
  const toTick = (seconds: number) => {
    const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
    if (tempoSegs.length === 1) {
      return Math.max(0, Math.round(s * (ppq / (tempo / 1_000_000))))
    }
    let idx = 0, hi = tempoSegs.length
    while (idx + 1 < hi) {
      const mid = (idx + hi) >>> 1
      if (tempoSegs[mid].time <= s) idx = mid
      else hi = mid
    }
    const seg = tempoSegs[idx]
    return Math.max(0, Math.round(seg.tick + (s - seg.time) * (ppq / (seg.us / 1_000_000))))
  }
  // Deterministic priority at tied ticks:
  // 0 = meta / program change, 1 = noteOff, 2 = CC64 pedal up, 3 = CC64 pedal down, 4 = noteOn
  interface Ev { tick: number; priority: number; order: number; bytes: number[] }
  const events: Ev[] = []
  let order = 0
  const activeChannels = new Set<number>()
  for (const note of notes) {
    const channel = midiChannel(note.channel)
    activeChannels.add(channel)
    const on = toTick(note.start)
    const off = Math.max(on + 1, toTick(note.end))
    events.push({ tick: off, priority: 1, order: order++, bytes: [0x80 | channel, note.pitch & 0x7f, 0] })
    events.push({ tick: on, priority: 4, order: order++, bytes: [0x90 | channel, note.pitch & 0x7f, Math.max(1, Math.min(127, Math.round(note.velocity)))] })
  }
  const pedalChannels = [...new Set((options.pedalChannels?.length ? options.pedalChannels : [0]).map(midiChannel))]
  const program = options.program === undefined ? 0 : options.program
  if (program >= 0 && program <= 127) {
    const programChannels = new Set<number>([...activeChannels, ...pedalChannels])
    for (const channel of [...programChannels].sort((a, b) => a - b)) {
      events.push({ tick: 0, priority: 0, order: order++, bytes: [0xc0 | channel, program & 0x7f] })
    }
  }
  for (const signature of options.timeSignatures ?? []) {
    if (!(signature.numerator > 0 && signature.denominator > 0)) continue
    const power = Math.max(0, Math.min(7, Math.round(Math.log2(signature.denominator))))
    events.push({
      tick: Number.isFinite(signature.time) ? toTick(signature.time) : signature.tick,
      priority: 0, order: order++,
      bytes: [0xff, 0x58, 4, Math.min(255, Math.round(signature.numerator)), power, signature.denominator === 4 ? 24 : 36, 8],
    })
  }
  for (const ks of options.keySignatures ?? []) {
    if (!ks?.key) continue
    const { sf, mi } = parseKeySignatureBytes(ks.key)
    const tick = Number.isFinite(ks.tick) && ks.tick >= 0 ? Math.round(ks.tick) : toTick(ks.time ?? 0)
    events.push({
      tick, priority: 0, order: order++,
      bytes: [0xff, 0x59, 0x02, sf & 0xff, mi ? 1 : 0],
    })
  }
  for (const p of options.pedal ?? []) {
    if (!Number.isFinite(p.time) || !Number.isFinite(p.value)) continue
    const tick = toTick(p.time)
    const value = Math.max(0, Math.min(127, Math.round(p.value)))
    const priority = value < 64 ? 2 : 3
    for (const channel of pedalChannels) {
      events.push({ tick, priority, order: order++, bytes: [0xb0 | channel, 64, value] })
    }
  }
  if (tempoSegs.length > 1) {
    for (let i = 1; i < tempoSegs.length; i++) {
      const seg = tempoSegs[i]
      const us = seg.us
      events.push({ tick: seg.tick, priority: 0, order: order++, bytes: [0xff, 0x51, 0x03, (us >> 16) & 255, (us >> 8) & 255, us & 255] })
    }
  }
  events.sort((a, b) => a.tick - b.tick || a.priority - b.priority || a.order - b.order)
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

/** Compact Beat-Mapped Sheet MIDI payload emitted by DuET's readable pipeline (PPQ=960, Format 1, 3 tracks). */
export interface BeatMappedMidiData {
  ppq: number
  lead_beats: number
  tempos_us: number[]
  time_signatures: Array<[number, number, number]>
  key_signatures: Array<[number, number, number]>
  /** [staff (0=RH, 1=LH), pitch, velocity, onsetTick, durTicks, sourceId] */
  notes: Array<[number, number, number, number, number, number?]>
  /** [tick, cc64Value] */
  pedal: Array<[number, number]>
}

const KEY_FIFTHS: Record<string, { sf: number; mi: number }> = {
  Cb: { sf: -7, mi: 0 }, Gb: { sf: -6, mi: 0 }, Db: { sf: -5, mi: 0 }, Ab: { sf: -4, mi: 0 },
  Eb: { sf: -3, mi: 0 }, Bb: { sf: -2, mi: 0 }, F: { sf: -1, mi: 0 }, C: { sf: 0, mi: 0 },
  G: { sf: 1, mi: 0 }, D: { sf: 2, mi: 0 }, A: { sf: 3, mi: 0 }, E: { sf: 4, mi: 0 },
  B: { sf: 5, mi: 0 }, 'F#': { sf: 6, mi: 0 }, 'C#': { sf: 7, mi: 0 },
}

function parseKeySignatureBytes(key: string): { sf: number; mi: number } {
  if (key.endsWith('m')) {
    const base = KEY_FIFTHS[key.slice(0, -1)]
    return { sf: base?.sf ?? 0, mi: 1 }
  }
  return KEY_FIFTHS[key] ?? { sf: 0, mi: 0 }
}

function encodeTrackChunk(trackBytes: number[]): number[] {
  return [...Array.from('MTrk').map((c) => c.charCodeAt(0)), ...u32be(trackBytes.length), ...trackBytes]
}

function encodeMetaName(name: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(name))
  return [0xff, 0x03, ...varLen(bytes.length), ...bytes]
}

function encodeStaffTrack(
  trackName: string,
  notes: Array<{ pitch: number; vel: number; on: number; off: number }>,
  pedal: Array<{ tick: number; value: number }> = [],
): number[] {
  // Resolve same-pitch overlaps inside a single staff track so every note-on pairs cleanly with its note-off.
  const sortedNotes = notes
    .map((n) => ({
      pitch: Math.max(0, Math.min(127, Math.round(n.pitch))),
      vel: Math.max(1, Math.min(127, Math.round(n.vel))),
      on: Math.max(0, Math.round(n.on)),
      off: Math.max(Math.max(0, Math.round(n.on)) + 1, Math.round(n.off)),
    }))
    .sort((a, b) => a.on - b.on || a.pitch - b.pitch)
  const byPitch = new Map<number, typeof sortedNotes>()
  for (const n of sortedNotes) {
    const list = byPitch.get(n.pitch)
    if (list) list.push(n)
    else byPitch.set(n.pitch, [n])
  }
  for (const list of byPitch.values()) {
    for (let i = 0; i + 1 < list.length; i++) {
      if (list[i].off > list[i + 1].on) {
        list[i].off = Math.max(list[i].on + 1, list[i + 1].on)
      }
    }
  }
  interface Ev { tick: number; priority: number; order: number; bytes: number[] }
  const events: Ev[] = []
  let order = 0
  events.push({ tick: 0, priority: 0, order: order++, bytes: encodeMetaName(trackName) })
  events.push({ tick: 0, priority: 0, order: order++, bytes: [0xc0, 0x00] })
  for (const n of sortedNotes) {
    events.push({ tick: n.off, priority: 1, order: order++, bytes: [0x80, n.pitch, 0] })
    events.push({ tick: n.on, priority: 4, order: order++, bytes: [0x90, n.pitch, n.vel] })
  }
  for (const p of pedal) {
    const tick = Math.max(0, Math.round(p.tick))
    const value = Math.max(0, Math.min(127, Math.round(p.value)))
    events.push({ tick, priority: value < 64 ? 2 : 3, order: order++, bytes: [0xb0, 64, value] })
  }
  events.sort((a, b) => a.tick - b.tick || a.priority - b.priority || a.order - b.order)
  const out: number[] = []
  let prev = 0
  for (const ev of events) {
    out.push(...varLen(ev.tick - prev), ...ev.bytes)
    prev = ev.tick
  }
  out.push(...varLen(0), 0xff, 0x2f, 0x00)
  return out
}

/**
 * Write DuET's Format-1, 3-track, 960-PPQ Beat-Mapped Sheet MIDI (*_score.midi):
 * - Track 0: time/key signatures + beat-by-beat tempo map (every 960 ticks)
 * - Track 1: staff_0 (right hand, ch 0) + CC64 sustain pedal
 * - Track 2: staff_1 (left hand, ch 0)
 */
export function writeBeatMappedScoreMidi(data: BeatMappedMidiData): Uint8Array {
  const ppq = Math.max(96, Math.round(data.ppq || 960))
  interface MetaEv { tick: number; priority: number; order: number; bytes: number[] }
  const meta: MetaEv[] = []
  let order = 0
  for (const [tick, num, den] of data.time_signatures ?? []) {
    if (!(num > 0 && den > 0)) continue
    const denPow = Math.max(0, Math.min(7, Math.round(Math.log2(den))))
    meta.push({
      tick: Math.max(0, Math.round(tick)), priority: 0, order: order++,
      bytes: [0xff, 0x58, 0x04, Math.max(1, Math.min(255, Math.round(num))), denPow, 24, 8],
    })
  }
  if (!meta.length) meta.push({ tick: 0, priority: 0, order: order++, bytes: [0xff, 0x58, 0x04, 4, 2, 24, 8] })
  for (const [tick, sf, mi] of data.key_signatures ?? []) {
    const sfByte = Math.max(-7, Math.min(7, Math.round(sf))) & 0xff
    meta.push({
      tick: Math.max(0, Math.round(tick)), priority: 1, order: order++,
      bytes: [0xff, 0x59, 0x02, sfByte, mi ? 1 : 0],
    })
  }
  const tempos = data.tempos_us?.length ? data.tempos_us : [500000]
  for (let b = 0; b < tempos.length; b++) {
    const us = Math.max(100_000, Math.min(3_000_000, Math.round(tempos[b])))
    meta.push({
      tick: b * ppq, priority: 2, order: order++,
      bytes: [0xff, 0x51, 0x03, (us >> 16) & 255, (us >> 8) & 255, us & 255],
    })
  }
  meta.sort((a, b) => a.tick - b.tick || a.priority - b.priority || a.order - b.order)
  const track0: number[] = []
  let prev = 0
  for (const ev of meta) {
    track0.push(...varLen(ev.tick - prev), ...ev.bytes)
    prev = ev.tick
  }
  track0.push(...varLen(0), 0xff, 0x2f, 0x00)

  const rhNotes: Array<{ pitch: number; vel: number; on: number; off: number }> = []
  const lhNotes: Array<{ pitch: number; vel: number; on: number; off: number }> = []
  for (const row of data.notes ?? []) {
    const [staff, pitch, vel, onsetTick, durTicks] = row
    const on = Math.max(0, Math.round(onsetTick))
    const off = on + Math.max(1, Math.round(durTicks))
    if (staff >= 1) lhNotes.push({ pitch, vel, on, off })
    else rhNotes.push({ pitch, vel, on, off })
  }
  const pedal = (data.pedal ?? []).map(([tick, value]) => ({ tick, value }))
  const track1 = encodeStaffTrack('staff_0', rhNotes, pedal)
  const track2 = encodeStaffTrack('staff_1', lhNotes)

  return new Uint8Array([
    ...Array.from('MThd').map((c) => c.charCodeAt(0)), ...u32be(6), ...u16be(1), ...u16be(3), ...u16be(ppq),
    ...encodeTrackChunk(track0),
    ...encodeTrackChunk(track1),
    ...encodeTrackChunk(track2),
  ])
}

/**
 * Parse a DuET score MIDI (*_score.midi) into a ParsedMidi suitable for Waterfall/Score playback:
 * preserves real-time Beat-Mapped playback seconds, original velocities, and CC64 pedal while
 * mapping staff_0 (RH) -> channel 0 and staff_1 (LH) -> channel 2 for two-hand coloring.
 */
export function parseDuetScoreMidiForPlayback(bytes: Uint8Array, name = 'score.midi'): ParsedMidi {
  const copy = bytes.slice()
  const parsed = parseMidiFile(copy.buffer, name)
  const rhTrackIdx = parsed.tracks.find((t) => t.name === 'staff_0')?.index
  const lhTrackIdx = parsed.tracks.find((t) => t.name === 'staff_1')?.index
  const hasNamedStaves = rhTrackIdx !== undefined && lhTrackIdx !== undefined
  const useThreeTrackFallback = !hasNamedStaves && parsed.format === 1 && parsed.tracks.length >= 3 && parsed.tracks[0].noteCount === 0
  const rhIdx = hasNamedStaves ? rhTrackIdx! : (useThreeTrackFallback ? 1 : -1)
  const lhIdx = hasNamedStaves ? lhTrackIdx! : (useThreeTrackFallback ? 2 : -1)

  const notes = parsed.notes.map((n) => {
    const isLeft = lhIdx >= 0 ? n.track === lhIdx : (rhIdx >= 0 ? n.track !== rhIdx : n.pitch < 60)
    return {
      ...n,
      staff: isLeft ? 1 : 0,
      channel: isLeft ? 2 : 0,
    }
  })
  const tracks = parsed.tracks.map((t) => {
    const tNotes = notes.filter((n) => n.track === t.index)
    const channels = [...new Set(tNotes.map((n) => n.channel))].sort((a, b) => a - b)
    return { ...t, noteCount: tNotes.length, channels }
  })
  return { ...parsed, tracks, notes }
}

function makeSecondsToTick(parsed: ParsedMidi): (seconds: number) => number {
  const ppq = parsed.ppq || 960
  const sortedTempos = [...(parsed.tempos ?? [])]
    .filter((t) => Number.isFinite(t.time) && t.microsecondsPerBeat > 0)
    .sort((a, b) => a.time - b.time)
  const segs: Array<{ time: number; tick: number; us: number }> = []
  if (!sortedTempos.length || sortedTempos[0].time > 1e-6) {
    segs.push({ time: 0, tick: 0, us: 500000 })
  }
  for (const t of sortedTempos) {
    if (!segs.length) {
      segs.push({ time: Math.max(0, t.time), tick: 0, us: Math.max(1, Math.round(t.microsecondsPerBeat)) })
      continue
    }
    const prev = segs[segs.length - 1]
    if (Math.abs(t.time - prev.time) <= 1e-9) {
      prev.us = Math.max(1, Math.round(t.microsecondsPerBeat))
      continue
    }
    const nextTick = prev.tick + Math.max(0, t.time - prev.time) * (ppq / (prev.us / 1_000_000))
    segs.push({ time: t.time, tick: nextTick, us: Math.max(1, Math.round(t.microsecondsPerBeat)) })
  }
  return (seconds: number) => {
    const s = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
    let lo = 0
    let hi = segs.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1
      if (segs[mid].time <= s) lo = mid
      else hi = mid - 1
    }
    const seg = segs[lo]
    return Math.max(0, Math.round(seg.tick + (s - seg.time) * (ppq / (seg.us / 1_000_000))))
  }
}

/**
 * Re-serialize a cleaned DuET Beat-Mapped score MIDI (Format 1, 3 tracks, PPQ=960)
 * preserving its exact Beat-Mapped tempo track, time/key signatures, staff_0/staff_1 split, and CC64 pedal.
 */
export function writeCleanedDuetScoreMidi(duetPlayback: ParsedMidi, cleanedNotes: MidiNoteEvent[], keys = duetPlayback.keySignatures): Uint8Array {
  const ppq = duetPlayback.ppq || 960
  const toTick = makeSecondsToTick(duetPlayback)
  interface MetaEv { tick: number; priority: number; order: number; bytes: number[] }
  const meta: MetaEv[] = []
  let order = 0
  for (const ts of duetPlayback.timeSignatures ?? []) {
    const denPow = Math.max(0, Math.min(7, Math.round(Math.log2(Math.max(1, ts.denominator)))))
    meta.push({
      tick: Math.max(0, Math.round(Number.isFinite(ts.tick) ? ts.tick : toTick(ts.time))),
      priority: 0, order: order++,
      bytes: [0xff, 0x58, 0x04, Math.max(1, Math.min(255, Math.round(ts.numerator))), denPow, 24, 8],
    })
  }
  for (const ks of keys ?? []) {
    const { sf, mi } = parseKeySignatureBytes(ks.key)
    meta.push({
      tick: Math.max(0, Math.round(Number.isFinite(ks.tick) ? ks.tick : toTick(ks.time))),
      priority: 1, order: order++,
      bytes: [0xff, 0x59, 0x02, sf & 0xff, mi],
    })
  }
  for (const tp of duetPlayback.tempos ?? []) {
    const us = Math.max(1, Math.round(tp.microsecondsPerBeat))
    meta.push({
      tick: toTick(tp.time), priority: 2, order: order++,
      bytes: [0xff, 0x51, 0x03, (us >> 16) & 255, (us >> 8) & 255, us & 255],
    })
  }
  if (!meta.some((e) => e.bytes[1] === 0x51)) {
    meta.push({ tick: 0, priority: 2, order: order++, bytes: [0xff, 0x51, 0x03, 0x07, 0xa1, 0x20] })
  }
  meta.sort((a, b) => a.tick - b.tick || a.priority - b.priority || a.order - b.order)
  const track0: number[] = []
  let prev = 0
  for (const ev of meta) {
    track0.push(...varLen(ev.tick - prev), ...ev.bytes)
    prev = ev.tick
  }
  track0.push(...varLen(0), 0xff, 0x2f, 0x00)

  const rhNotes: Array<{ pitch: number; vel: number; on: number; off: number }> = []
  const lhNotes: Array<{ pitch: number; vel: number; on: number; off: number }> = []
  for (const n of cleanedNotes) {
    const on = toTick(n.start)
    const off = Math.max(on + 1, toTick(n.end))
    const isLeft = n.staff !== undefined ? n.staff >= 1 : n.channel === 2
    if (isLeft) lhNotes.push({ pitch: n.pitch, vel: n.velocity, on, off })
    else rhNotes.push({ pitch: n.pitch, vel: n.velocity, on, off })
  }
  const pedal = (duetPlayback.pedal ?? []).map((p) => ({ tick: toTick(p.time), value: p.value }))
  const track1 = encodeStaffTrack('staff_0', rhNotes, pedal)
  const track2 = encodeStaffTrack('staff_1', lhNotes)

  return new Uint8Array([
    ...Array.from('MThd').map((c) => c.charCodeAt(0)), ...u32be(6), ...u16be(1), ...u16be(3), ...u16be(ppq),
    ...encodeTrackChunk(track0),
    ...encodeTrackChunk(track1),
    ...encodeTrackChunk(track2),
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
  notes: Array<{
    pitch: number
    onsetSample: number
    durationSample: number
    velocity: number
    startSeconds?: number
    endSeconds?: number
  }>,
  sampleRate: number,
): MidiNoteEvent[] {
  return notes.map((n, index) => ({
    id: `note-${index}`,
    sourceId: index,
    track: 0,
    channel: 0,
    pitch: n.pitch,
    velocity: Math.max(1, Math.min(127, Math.round(n.velocity))),
    start: Number.isFinite(n.startSeconds) ? n.startSeconds! : n.onsetSample / sampleRate,
    end: Number.isFinite(n.endSeconds) ? n.endSeconds! : (n.onsetSample + n.durationSample) / sampleRate,
  }))
}

export function encodePerformance(song: ParsedMidi): Uint8Array {
  return writeMidi(song.notes, {
    pedal: song.pedal, ppq: song.ppq || 960,
    tempoMicroseconds: song.tempos[0]?.microsecondsPerBeat ?? 500000,
    tempos: song.tempos, timeSignatures: song.timeSignatures, keySignatures: song.keySignatures,
    pedalChannels: [...new Set(song.notes.map(n => n.channel))],
  })
}
