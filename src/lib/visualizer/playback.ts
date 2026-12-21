import type { MidiNoteEvent, ParsedMidi } from '../types'

const SYNTH_LOOKAHEAD_SECONDS = 0.75
const MIN_SYNTH_NOTE_SECONDS = 0.04
const MAX_SYNTH_NOTE_SECONDS = 60
const SYNTH_RELEASE_SECONDS = 0.55
const SYNTH_VOICE_END_PADDING_SECONDS = 0.1
const MAX_SYNTH_VOICES = 64
const SUSTAIN_PEDAL_THRESHOLD = 64
const VOICE_STEAL_FADE_SECONDS = 0.04
const VOICE_STEAL_PADDING_SECONDS = 0.06

interface SynthVoice {
  endAt: number
  nodes: AudioNode[]
  gain: GainNode
  stealing: boolean
}

interface PedalTransition {
  time: number
  down: boolean
}

interface SynthNoteSpan {
  note: MidiNoteEvent
  start: number
  end: number
}

function releaseVoice(voice: SynthVoice): void {
  for (const node of voice.nodes) {
    try { (node as OscillatorNode).stop?.() } catch { /* already stopped */ }
    try { node.disconnect() } catch { /* noop */ }
  }
}

function disconnectVoice(voice: SynthVoice): void {
  for (const node of voice.nodes) {
    try { node.disconnect() } catch { /* noop */ }
  }
}

function normalizePedal(song: ParsedMidi): PedalTransition[] {
  const raw = Array.isArray(song.pedal) ? song.pedal : []
  const transitions: PedalTransition[] = []
  const sorted = raw
    .map((event, index) => ({
      time: Number(event.time),
      down: Number(event.value) >= SUSTAIN_PEDAL_THRESHOLD,
      index,
    }))
    .filter((event) => Number.isFinite(event.time))
    .sort((a, b) => a.time - b.time || a.index - b.index)
  for (const event of sorted) {
    const time = Math.max(0, event.time)
    const previous = transitions[transitions.length - 1]
    if (previous && Math.abs(previous.time - time) < 1e-9) previous.down = event.down
    else transitions.push({ time, down: event.down })
  }
  return transitions
}

/**
 * Build a sorted note timeline with CC64 sustain-pedal applied.
 * A note released while the pedal is down keeps ringing until the next pedal-up.
 */
function buildSynthSpans(song: ParsedMidi): SynthNoteSpan[] {
  const spans: SynthNoteSpan[] = []
  let sorted = true
  let previousStart = -Infinity
  for (const note of song.notes ?? []) {
    const start = Number(note.start)
    const end = Number(note.end)
    const pitch = Number(note.pitch)
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(pitch)) continue
    const clippedStart = Math.max(0, start)
    if (end <= clippedStart) continue
    if (clippedStart < previousStart) sorted = false
    previousStart = clippedStart
    spans.push({ note, start: clippedStart, end })
  }
  if (!sorted) spans.sort((a, b) => a.start - b.start || a.note.pitch - b.note.pitch)

  const pedal = normalizePedal(song)
  if (!pedal.length) return spans

  const times = pedal.map((transition) => transition.time)
  const nextUp = new Int32Array(pedal.length)
  let upcomingUp = -1
  for (let index = pedal.length - 1; index >= 0; index -= 1) {
    if (!pedal[index].down) upcomingUp = index
    nextUp[index] = upcomingUp
  }
  const songEnd = Number.isFinite(song.duration) ? Math.max(0, song.duration) : Infinity

  for (const span of spans) {
    // Find the pedal state at the keyboard release (`span.end`).
    let low = 0
    let high = times.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (times[middle] <= span.end) low = middle + 1
      else high = middle
    }
    const stateIndex = low - 1
    if (stateIndex < 0 || !pedal[stateIndex].down) continue
    const releaseIndex = nextUp[stateIndex]
    const pedalUp = releaseIndex >= 0 ? pedal[releaseIndex].time : songEnd
    if (Number.isFinite(pedalUp) && pedalUp > span.end) span.end = pedalUp
  }
  return spans
}

export class SynthPiano {
  private ctx: AudioContext | null = null
  private voices: SynthVoice[] = []
  private spans: SynthNoteSpan[] = []
  private nextIndex = 0
  private volume = 0.8

  ensureContext(): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioContext({ latencyHint: 'interactive' })
    }
    return this.ctx
  }

  async resume(): Promise<void> {
    const ctx = this.ensureContext()
    if (ctx.state === 'suspended') await ctx.resume()
  }

  stopAll(): void {
    for (const voice of this.voices) releaseVoice(voice)
    this.voices = []
    this.spans = []
    this.nextIndex = 0
  }

  private pruneVoices(ctx: AudioContext): void {
    if (!this.voices.length) return
    const now = ctx.currentTime
    let write = 0
    for (const voice of this.voices) {
      if (voice.endAt > now) {
        this.voices[write++] = voice
      } else if (voice.stealing) {
        releaseVoice(voice)
      } else {
        disconnectVoice(voice)
      }
    }
    this.voices.length = write
  }

  private enforceVoiceLimit(ctx: AudioContext): void {
    let liveVoices = 0
    for (const voice of this.voices) if (!voice.stealing) liveVoices += 1
    while (liveVoices >= MAX_SYNTH_VOICES) {
      const victim = this.voices.find((voice) => !voice.stealing)
      if (!victim) break
      const now = ctx.currentTime
      try {
        victim.gain.gain.cancelAndHoldAtTime(now)
        victim.gain.gain.exponentialRampToValueAtTime(0.0001, now + VOICE_STEAL_FADE_SECONDS)
      } catch {
        try { victim.gain.gain.cancelScheduledValues(now) } catch { /* noop */ }
      }
      victim.stealing = true
      victim.endAt = Math.min(victim.endAt, now + VOICE_STEAL_PADDING_SECONDS)
      liveVoices -= 1
    }
  }

  private scheduleVoice(note: MidiNoteEvent, when: number, duration: number): void {
    const ctx = this.ensureContext()
    const pitch = Number(note.pitch)
    const freq = 440 * 2 ** ((pitch - 69) / 12)
    if (!Number.isFinite(freq) || freq <= 0) return
    this.enforceVoiceLimit(ctx)
    const velocity = Number.isFinite(note.velocity) ? note.velocity : 80
    const gain = ctx.createGain()
    const vel = Math.max(0.05, Math.min(1, velocity / 127)) * this.volume
    const releaseAt = when + duration + SYNTH_RELEASE_SECONDS
    gain.gain.value = 0.0001
    gain.gain.setValueAtTime(0.0001, when)
    gain.gain.exponentialRampToValueAtTime(Math.max(0.001, vel * 0.22), when + 0.012)
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, vel * 0.09), when + Math.min(0.6, duration * 0.45))
    gain.gain.exponentialRampToValueAtTime(0.0001, releaseAt)
    gain.connect(ctx.destination)
    const nodes: AudioNode[] = [gain]
    const partials: Array<[number, number, OscillatorType]> = [
      [1, 0.36, 'triangle'], [2, 0.1, 'sine'], [3, 0.055, 'sine'], [4.01, 0.028, 'sine'],
    ]
    for (const [mult, amp, type] of partials) {
      const osc = ctx.createOscillator()
      const pg = ctx.createGain()
      osc.type = type
      osc.frequency.setValueAtTime(freq * mult, when)
      pg.gain.setValueAtTime(amp, when)
      osc.connect(pg)
      pg.connect(gain)
      osc.start(when)
      osc.stop(releaseAt + 0.05)
      nodes.push(osc, pg)
    }
    this.voices.push({ endAt: releaseAt + SYNTH_VOICE_END_PADDING_SECONDS, nodes, gain, stealing: false })
  }

  start(song: ParsedMidi, fromTime = 0, volume = 0.8): void {
    this.stopAll()
    const ctx = this.ensureContext()
    this.volume = volume
    const spans = buildSynthSpans(song)
    this.spans = spans
    const time = Math.max(0, Number.isFinite(fromTime) ? fromTime : 0)
    let firstFuture = spans.length
    for (let index = 0; index < spans.length; index += 1) {
      const span = spans[index]
      if (span.start >= time) {
        firstFuture = index
        break
      }
      if (span.end > time) {
        const duration = Math.min(MAX_SYNTH_NOTE_SECONDS, Math.max(MIN_SYNTH_NOTE_SECONDS, span.end - time))
        this.scheduleVoice(span.note, ctx.currentTime + 0.02, duration)
      }
    }
    this.nextIndex = firstFuture
    this.scheduleAhead(time)
  }

  /** Schedule only notes entering the short look-ahead window instead of building thousands of nodes at once. */
  scheduleAhead(currentTime: number): void {
    const ctx = this.ctx
    if (!ctx || ctx.state === 'closed') return
    this.pruneVoices(ctx)
    if (!this.spans.length || this.nextIndex >= this.spans.length) return
    const horizon = currentTime + SYNTH_LOOKAHEAD_SECONDS
    while (this.nextIndex < this.spans.length) {
      const span = this.spans[this.nextIndex]
      if (span.start > horizon) break
      this.nextIndex += 1
      if (span.end <= currentTime) continue
      const delay = Math.max(0, span.start - currentTime)
      const when = ctx.currentTime + Math.max(0.015, delay + 0.01)
      const duration = Math.min(MAX_SYNTH_NOTE_SECONDS, Math.max(MIN_SYNTH_NOTE_SECONDS, span.end - Math.max(span.start, currentTime)))
      this.scheduleVoice(span.note, when, duration)
    }
  }

  dispose(): void {
    this.stopAll()
    const ctx = this.ctx
    this.ctx = null
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => undefined)
    }
  }
}

export class PlaybackEngine {
  private song: ParsedMidi | null = null
  private baseTime = 0
  private anchorWall = 0
  private playing = false
  private duration = 0
  private media: HTMLMediaElement | null = null
  private mediaOffset = 0
  private mediaClipStart = 0
  private mediaClipEnd: number | null = null
  private audioEnabled = true
  private synth = new SynthPiano()
  private lastDriftCheck = 0
  private playToken = 0

  setSong(song: ParsedMidi): void {
    this.pause()
    this.song = song
    this.duration = Math.max(0, song.duration)
    this.stop()
  }

  setDuration(seconds: number): void {
    this.duration = Math.max(this.song?.duration ?? 0, seconds)
    if (this.baseTime >= this.duration) this.seek(this.duration)
  }

  setMedia(element: HTMLMediaElement | null, url: string | null, offsetSeconds = 0, enabled = true, clipStart = 0, clipEnd: number | null = null): void {
    this.pause()
    this.media = element
    this.mediaOffset = offsetSeconds
    this.mediaClipStart = Number.isFinite(clipStart) ? Math.max(0, clipStart) : 0
    this.mediaClipEnd = clipEnd !== null && Number.isFinite(clipEnd) ? clipEnd : null
    this.audioEnabled = enabled
    void url
  }

  private mediaTarget(time: number): number {
    return this.mediaClipStart + time - this.mediaOffset
  }

  private mediaLimit(): number {
    if (this.mediaClipEnd !== null) return this.mediaClipEnd
    const duration = this.media?.duration
    return typeof duration === 'number' && Number.isFinite(duration) ? duration : Infinity
  }

  setAudioEnabled(enabled: boolean): void { this.audioEnabled = enabled }
  setMediaOffset(offset: number): void { this.mediaOffset = offset }

  getDuration(): number { return this.duration }

  getTime(): number {
    if (!this.playing) return Math.min(this.duration, Math.max(0, this.baseTime))
    const elapsed = (performance.now() - this.anchorWall) / 1000
    return Math.min(this.duration, Math.max(0, this.baseTime + elapsed))
  }

  isPlaying(): boolean { return this.playing }

  play(): void {
    if (!this.song || this.duration <= 0 || this.playing) return
    if (this.baseTime >= this.duration - 0.001) this.baseTime = 0
    this.anchorWall = performance.now()
    this.playing = true
    const token = ++this.playToken
    const t = this.baseTime
    const usesMedia = !!this.media && this.audioEnabled
    if (usesMedia && this.media) {
      const target = this.mediaTarget(t)
      if (target >= 0 && target < this.mediaLimit()) {
        this.media.currentTime = target
        this.media.play().catch(() => undefined)
      }
    } else {
      this.synth.resume().then(() => {
        if (this.playing && token === this.playToken) this.synth.start(this.song!, this.getTime())
      }).catch((error) => {
        if (this.playing && token === this.playToken) console.error('Piano Bell synth playback failed', error)
      })
    }
    this.lastDriftCheck = performance.now()
  }

  pause(): void {
    if (!this.playing) return
    this.baseTime = this.getTime()
    this.playing = false
    this.playToken += 1
    this.media?.pause()
    this.synth.stopAll()
  }

  stop(): void {
    this.playToken += 1
    this.playing = false
    this.baseTime = 0
    this.media?.pause()
    if (this.media) {
      const mediaDuration = this.media.duration
      const reset = Number.isFinite(mediaDuration) && mediaDuration > 0 ? Math.min(this.mediaClipStart, mediaDuration) : this.mediaClipStart
      this.media.currentTime = Math.max(0, reset)
    }
    this.synth.stopAll()
  }

  seek(seconds: number): void {
    const target = Math.max(0, Math.min(this.duration, seconds))
    const wasPlaying = this.playing
    this.pause()
    this.baseTime = target
    if (wasPlaying) this.play()
  }

  /** Call from requestAnimationFrame; applies small media drift corrections like Trifle's AudioPlayback. */
  tick(): number {
    const t = this.getTime()
    if (this.playing) this.synth.scheduleAhead(t)
    if (this.playing && this.media && this.audioEnabled) {
      const now = performance.now()
      if (now - this.lastDriftCheck > 250) {
        this.lastDriftCheck = now
        const target = this.mediaTarget(t)
        if (target >= 0 && target < this.mediaLimit() && Math.abs(this.media.currentTime - target) > 0.08) {
          this.media.currentTime = target
        }
      }
    }
    if (this.playing && t >= this.duration) {
      this.pause()
      this.baseTime = this.duration
    }
    return t
  }

  dispose(): void {
    this.pause()
    this.playToken += 1
    this.playing = false
    this.media?.pause()
    this.synth.dispose()
  }
}

export function findActiveNotes(song: ParsedMidi | null, time: number): MidiNoteEvent[] {
  if (!song) return []
  return song.notes.filter((n) => n.start <= time && n.end > time)
}
