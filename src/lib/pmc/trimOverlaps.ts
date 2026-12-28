import { buildMidiTimeline, collectSplitNotes, groupNotes, HAND_CHANNELS, secondsToTick, tickToSeconds, type SplitNote } from '../handSplit.ts'
import type { HandSplitOptions, MidiNoteEvent, ParsedMidi, TrimOverlapsDetail, TrimOverlapsOptions } from '../types.ts'

export const BEAT_LINE_WINDOW_BEATS = 0.125
export const BEAT_LINE_MIN_LEAD_BEATS = 0.25
export const SUSTAIN_TOLERANCE_SECONDS = 0.1
export const ARPEGGIO_MAX_GAP_BEATS = 0.2
export const ARPEGGIO_MAX_SPAN_BEATS = 0.25
export const ARPEGGIO_MIN_PITCHES = 3
export const ARPEGGIO_STEP_SEMITONES = 2

const LEFT_CHANNELS = new Set<number>([HAND_CHANNELS.left, HAND_CHANNELS.second_left])

interface TrimNote {
  sn: SplitNote
  startTicks: number
  endTicks: number
  newEnd: number
  channel: number
  pitch: number
  keepThrough: number
  arpeggioKept: boolean
  harmony: Set<number> | null
  chord: boolean
  outer: boolean
}

class PedalGuard {
  readonly enabled: boolean
  private readonly timeline: ReturnType<typeof buildMidiTimeline>
  private readonly intervals = new Map<number, Array<[number, number]>>()
  private readonly starts = new Map<number, number[]>()
  private readonly unsupported = new Set<number>()
  private readonly pitches = new Map<string, TrimNote[]>()
  readonly accepted = new Set<string>()
  readonly rejectedSustain = new Set<string>()
  readonly rejectedUncertain = new Set<string>()

  constructor(
    timeline: ReturnType<typeof buildMidiTimeline>,
    notes: TrimNote[],
    pedal: Array<{ time: number; value: number; channel?: number }>,
    enabled: boolean,
  ) {
    this.enabled = enabled
    this.timeline = timeline

    // Build per-channel pedal intervals (global CC64 applies to every active note channel when unchanneled)
    const activeChannels = new Set<number>(notes.map((n) => n.channel))
    if (activeChannels.size === 0) activeChannels.add(0)
    const sortedPedal = [...pedal].sort((a, b) => a.time - b.time)
    const openStart = new Map<number, number>()
    const pedalOn = new Map<number, boolean>()

    for (const ev of sortedPedal) {
      const tick = secondsToTick(ev.time, timeline)
      const targets = ev.channel !== undefined ? [ev.channel] : [...activeChannels]
      // Half-pedal values (not 0 and not 127) are treated conservatively as binary >=64 in Transkun/DuET,
      // matching Piano-Bell's continuous pedal representation without falsely marking the whole song unsupported.
      const state = ev.value >= 64
      for (const ch of targets) {
        const wasOn = pedalOn.get(ch) ?? false
        if (state && !wasOn) {
          openStart.set(ch, tick)
        } else if (!state && wasOn) {
          const st = openStart.get(ch)
          openStart.delete(ch)
          if (st !== undefined) {
            const list = this.intervals.get(ch) ?? []
            list.push([st, tick])
            this.intervals.set(ch, list)
          }
        }
        pedalOn.set(ch, state)
      }
    }
    for (const [ch, st] of openStart.entries()) {
      const list = this.intervals.get(ch) ?? []
      list.push([st, Infinity])
      this.intervals.set(ch, list)
    }
    for (const [ch, list] of this.intervals.entries()) {
      this.starts.set(ch, list.map(([s]) => s))
    }

    for (const note of notes) {
      const key = `${note.channel}:${note.pitch}`
      const list = this.pitches.get(key) ?? []
      list.push(note)
      this.pitches.set(key, list)
    }
  }

  private soundEnd(channel: number, tick: number, latest: boolean): number {
    const intervals = this.intervals.get(channel)
    if (!intervals || !intervals.length) return tick
    const starts = this.starts.get(channel)!
    let lo = 0
    let hi = starts.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (starts[mid] <= tick) lo = mid + 1
      else hi = mid
    }
    const index = lo - 1
    const outcomes = new Set<number>([tick])
    for (let i = Math.max(0, index - 1); i <= Math.min(intervals.length - 1, index); i++) {
      const [start, end] = intervals[i]
      if (start < tick && tick < end) return end
      if (tick === start || tick === end) outcomes.add(end)
    }
    let best = tick
    for (const o of outcomes) {
      if (latest ? o > best : o < best) best = o
    }
    return best
  }

  private reason(note: TrimNote, tick: number): 'sustain' | 'uncertain' | null {
    if (!this.enabled) return null
    if (tick <= note.startTicks || this.unsupported.has(note.channel)) return 'uncertain'
    const samePitch = this.pitches.get(`${note.channel}:${note.pitch}`) ?? []
    for (const other of samePitch) {
      if (other !== note && other.startTicks <= note.endTicks && other.endTicks >= tick) {
        return 'uncertain'
      }
    }
    const oldEnd = this.soundEnd(note.channel, note.endTicks, true)
    const newEnd = this.soundEnd(note.channel, tick, false)
    if (oldEnd !== newEnd) {
      const oldSec = Number.isFinite(oldEnd) ? tickToSeconds(oldEnd, this.timeline) : Infinity
      const newSec = Number.isFinite(newEnd) ? tickToSeconds(newEnd, this.timeline) : Infinity
      if (oldSec - newSec > SUSTAIN_TOLERANCE_SECONDS) return 'sustain'
    }
    return null
  }

  allow(note: TrimNote, tick: number): boolean {
    const id = note.sn.source.id
    const r = this.reason(note, tick)
    if (r === 'sustain') {
      this.rejectedSustain.add(id)
      return false
    }
    if (r === 'uncertain') {
      this.rejectedUncertain.add(id)
      return false
    }
    this.accepted.add(id)
    return true
  }
}

type TrimRule = 'fastFigure' | 'harmonyChange' | 'chordChange' | 'outerLine' | 'outOfReach' | 'beatLine'

function releaseNote(note: TrimNote, tick: number, rule: TrimRule, guard: PedalGuard, counts: Record<TrimRule, number>): void {
  if (note.newEnd <= tick) return
  if (tick <= note.keepThrough) {
    note.arpeggioKept = true
    return
  }
  if (guard.allow(note, tick)) {
    note.newEnd = tick
    counts[rule] += 1
  }
}

function isArpeggio(groups: TrimNote[][]): boolean {
  const pitches = new Set<number>()
  for (const g of groups) for (const n of g) pitches.add(n.pitch)
  if (pitches.size < ARPEGGIO_MIN_PITCHES) return false
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      for (const a of groups[i]) {
        for (const b of groups[j]) {
          if (Math.abs(a.pitch - b.pitch) <= ARPEGGIO_STEP_SEMITONES) return false
        }
      }
    }
  }
  return true
}

function markArpeggios(groups: TrimNote[][], ppq: number): void {
  const maxGap = ARPEGGIO_MAX_GAP_BEATS * ppq
  const maxSpan = ARPEGGIO_MAX_SPAN_BEATS * ppq
  const onsets = groups.map((g) => g[0].startTicks)
  let start = 0
  for (let index = 1; index <= groups.length; index++) {
    if (index < groups.length && onsets[index] - onsets[index - 1] < maxGap) continue
    const chain = groups.slice(start, index)
    if (chain.length > 1 && onsets[index - 1] - onsets[start] <= maxSpan && isArpeggio(chain)) {
      for (const g of chain) {
        for (const n of g) n.keepThrough = onsets[index - 1]
      }
    }
    start = index
  }
}

export interface TrimOverlapsResult {
  notes: MidiNoteEvent[]
  trimmedCount: number
  detail: TrimOverlapsDetail
}

/**
 * Exact 1:1 port of upstream trim_overlaps.py (fast figures, harmony changes, chord changes,
 * outer line steps, out-of-reach, beat lines, PedalGuard, and arpeggio protection) plus
 * same-pitch hard overlap cleanup.
 */
export function applyTrimOverlaps(
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'>,
  inputNotes: MidiNoteEvent[],
  pedal: Array<{ time: number; value: number }>,
  options: TrimOverlapsOptions,
  handSplit: HandSplitOptions,
): TrimOverlapsResult {
  const timeline = buildMidiTimeline(midi)
  const clones = inputNotes.map((n) => ({ ...n }))
  const splitNotes = collectSplitNotes(clones, timeline)
  const trimNotes: TrimNote[] = splitNotes.map((sn) => {
    const endTicks = Math.max(sn.startTicks + 1, secondsToTick(sn.source.end, timeline))
    return {
      sn,
      startTicks: sn.startTicks,
      endTicks,
      newEnd: endTicks,
      channel: sn.source.channel,
      pitch: sn.pitch,
      keepThrough: sn.startTicks,
      arpeggioKept: false,
      harmony: null,
      chord: false,
      outer: false,
    }
  })

  const byId = new Map<string, TrimNote>(trimNotes.map((tn) => [tn.sn.source.id, tn]))
  const guard = new PedalGuard(timeline, trimNotes, pedal, options.protectPedal)

  // Mark harmonies across all hands
  const allGroups = groupNotes(splitNotes, handSplit)
  for (const g of allGroups) {
    const pcs = new Set<number>(g.map((sn) => ((sn.pitch % 12) + 12) % 12))
    const harmony = pcs.size >= options.harmonyMinPitchClasses ? pcs : null
    for (const sn of g) {
      const tn = byId.get(sn.source.id)
      if (tn) tn.harmony = harmony
    }
  }

  // Group by channel
  const notesByChannel = new Map<number, SplitNote[]>()
  for (const sn of splitNotes) {
    const ch = sn.source.channel
    const list = notesByChannel.get(ch) ?? []
    list.push(sn)
    notesByChannel.set(ch, list)
  }

  const groupsByChannel = new Map<number, TrimNote[][]>()
  for (const [ch, list] of notesByChannel.entries()) {
    const gs = groupNotes(list, handSplit).map((g) => g.map((sn) => byId.get(sn.source.id)!))
    markArpeggios(gs, timeline.ppq)
    groupsByChannel.set(ch, gs)
  }

  const fastFigureChannels = new Set<number>(options.fastFigureHands.map((h) => HAND_CHANNELS[h]))
  const counts: Record<TrimRule, number> = {
    fastFigure: 0,
    harmonyChange: 0,
    chordChange: 0,
    outerLine: 0,
    outOfReach: 0,
    beatLine: 0,
  }

  for (const channel of [...groupsByChannel.keys()].sort((a, b) => a - b)) {
    const groups = groupsByChannel.get(channel)!
    if (!groups.length) continue

    // 1. Fast figure trimming
    if (fastFigureChannels.has(channel)) {
      const maxGap = options.fastFigureBeats * timeline.ppq
      const onsets = groups.map((g) => g[0].startTicks)
      const inFigure = new Array<boolean>(groups.length).fill(false)
      let start = 0
      for (let i = 1; i <= groups.length; i++) {
        if (i === groups.length || onsets[i] - onsets[i - 1] > maxGap) {
          if (i - start >= options.fastFigureMinOnsets) {
            for (let k = start; k < i; k++) inFigure[k] = true
          }
          start = i
        }
      }
      for (let i = 0; i + 1 < groups.length; i++) {
        if (inFigure[i] && inFigure[i + 1]) {
          for (const note of groups[i]) releaseNote(note, onsets[i + 1], 'fastFigure', guard, counts)
        }
      }
    }

    // 2. Outer line, harmony change, chord change, out of reach
    const outerSign = LEFT_CHANNELS.has(channel) ? -1 : 1
    let held: TrimNote[] = []
    for (const group of groups) {
      const onset = group[0].startTicks
      held = held.filter((n) => n.newEnd > onset)
      let outer = group[0]
      for (let i = 1; i < group.length; i++) {
        if (outerSign * group[i].pitch > outerSign * outer.pitch) outer = group[i]
      }
      for (const note of held) {
        if (note.outer && Math.abs(note.pitch - outer.pitch) <= options.outerStepSemitones) {
          releaseNote(note, onset, 'outerLine', guard, counts)
        }
      }
      held = held.filter((n) => n.newEnd > onset)

      const harmony = group[0].harmony
      if (harmony) {
        for (const note of held) {
          if (!harmony.has(((note.pitch % 12) + 12) % 12)) {
            releaseNote(note, onset, 'harmonyChange', guard, counts)
          }
        }
        held = held.filter((n) => n.newEnd > onset)
      }

      if (group.length > 1) {
        for (const note of held) {
          if (note.chord) releaseNote(note, onset, 'chordChange', guard, counts)
        }
        held = held.filter((n) => n.newEnd > onset)
      }

      if (held.length > 0) {
        const combinedPitches = new Set<number>()
        let minP = Infinity
        let maxP = -Infinity
        for (const n of held) {
          combinedPitches.add(n.pitch)
          if (n.pitch < minP) minP = n.pitch
          if (n.pitch > maxP) maxP = n.pitch
        }
        for (const n of group) {
          combinedPitches.add(n.pitch)
          if (n.pitch < minP) minP = n.pitch
          if (n.pitch > maxP) maxP = n.pitch
        }
        if (combinedPitches.size > handSplit.maxFingers || maxP - minP > handSplit.hardSpan) {
          for (const note of held) releaseNote(note, onset, 'outOfReach', guard, counts)
          held = held.filter((n) => n.newEnd > onset)
        }
      }

      for (const note of group) {
        note.chord = group.length > 1
        note.outer = note === outer
      }
      held.push(...group)
    }

    // 3. Beat lines
    const windowTicks = BEAT_LINE_WINDOW_BEATS * timeline.ppq
    const minLeadTicks = BEAT_LINE_MIN_LEAD_BEATS * timeline.ppq
    let beatHeld: TrimNote[] = []
    for (const group of groups) {
      const onset = group[0].startTicks
      beatHeld = beatHeld.filter((n) => n.newEnd > onset)
      const line = Math.round(onset / timeline.ppq) * timeline.ppq
      if (Math.abs(onset - line) <= windowTicks) {
        for (const note of beatHeld) {
          if (note.newEnd > line && line - note.startTicks > minLeadTicks) {
            releaseNote(note, onset, 'beatLine', guard, counts)
          }
        }
        beatHeld = beatHeld.filter((n) => n.newEnd > onset)
      }
      beatHeld.push(...group)
    }
  }

  // Write back shortened times
  for (const tn of trimNotes) {
    if (tn.newEnd !== tn.endTicks) {
      tn.sn.source.end = Math.max(tn.sn.source.start + 0.001, tickToSeconds(tn.newEnd, timeline))
    }
  }

  // Safety pass: same-track same-channel same-pitch hard overlap
  let samePitch = 0
  const byKey = new Map<string, MidiNoteEvent[]>()
  for (const note of clones) {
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
        samePitch++
      }
    }
  }

  let sustainKept = 0
  for (const id of guard.rejectedSustain) if (!guard.accepted.has(id)) sustainKept++
  let uncertainKept = 0
  for (const id of guard.rejectedUncertain) {
    if (!guard.rejectedSustain.has(id) && !guard.accepted.has(id)) uncertainKept++
  }
  const arpeggioKept = trimNotes.reduce((acc, n) => acc + (n.arpeggioKept ? 1 : 0), 0)
  const detail: TrimOverlapsDetail = {
    protectPedal: options.protectPedal,
    sustainTrimmed: guard.accepted.size,
    sustainKept,
    uncertainKept,
    arpeggioKept,
    fastFigure: counts.fastFigure,
    harmonyChange: counts.harmonyChange,
    chordChange: counts.chordChange,
    outerLine: counts.outerLine,
    outOfReach: counts.outOfReach,
    beatLine: counts.beatLine,
    samePitch,
  }
  return {
    notes: clones,
    trimmedCount: guard.accepted.size + samePitch,
    detail,
  }
}
