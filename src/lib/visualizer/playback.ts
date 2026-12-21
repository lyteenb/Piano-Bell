import type { MidiNoteEvent, ParsedMidi } from '../types'

const SYNTH_LOOKAHEAD_SECONDS = 0.75
const MIN_SYNTH_NOTE_SECONDS = 0.04
const MAX_SYNTH_NOTE_SECONDS = 60
const SYNTH_RELEASE_SECONDS = 0.55
const SYNTH_VOICE_END_PADDING_SECONDS = 0.1

interface SynthVoice {
  endAt: number
  nodes: AudioNode[]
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

export class SynthPiano {
  private ctx: AudioContext | null = null
  private voices: SynthVoice[] = []
  private notes: MidiNoteEvent[] = []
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
    this.notes = []
    this.nextIndex = 0
  }

  private pruneVoices(ctx: AudioContext): void {
    if (!this.voices.length) return
    const now = ctx.currentTime
    let write = 0
    for (const voice of this.voices) {
      if (voice.endAt > now) {
        this.voices[write++] = voice
      } else {
        disconnectVoice(voice)
      }
    }
    this.voices.length = write
  }

  private scheduleVoice(note: MidiNoteEvent, when: number, duration: number): void {
    const ctx = this.ensureContext()
    const pitch = Number(note.pitch)
    const freq = 440 * 2 ** ((pitch - 69) / 12)
    if (!Number.isFinite(freq) || freq <= 0) return
    const velocity = Number.isFinite(note.velocity) ? note.velocity : 80
    const gain = ctx.createGain()
    const vel = Math.max(0.05, Math.min(1, velocity / 127)) * this.volume
    const releaseAt = when + duration + SYNTH_RELEASE_SECONDS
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
    this.voices.push({ endAt: releaseAt + SYNTH_VOICE_END_PADDING_SECONDS, nodes })
  }

  start(song: ParsedMidi, fromTime = 0, volume = 0.8): void {
    this.stopAll()
    const ctx = this.ensureContext()
    this.volume = volume
    const validNotes = song.notes.filter((note) =>
      Number.isFinite(note.start) && Number.isFinite(note.end) && note.end > note.start && Number.isFinite(note.pitch),
    )
    const sorted = validNotes.every((note, index) => index === 0 || note.start >= validNotes[index - 1].start)
      ? validNotes
      : [...validNotes].sort((a, b) => a.start - b.start || a.pitch - b.pitch)
    this.notes = sorted
    const time = Math.max(0, Number.isFinite(fromTime) ? fromTime : 0)
    let firstFuture = sorted.length
    for (let index = 0; index < sorted.length; index++) {
      const note = sorted[index]
      if (note.start >= time) {
        firstFuture = index
        break
      }
      if (note.end > time) {
        const duration = Math.min(MAX_SYNTH_NOTE_SECONDS, Math.max(MIN_SYNTH_NOTE_SECONDS, note.end - time))
        this.scheduleVoice(note, ctx.currentTime + 0.02, duration)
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
    if (!this.notes.length || this.nextIndex >= this.notes.length) return
    const horizon = currentTime + SYNTH_LOOKAHEAD_SECONDS
    while (this.nextIndex < this.notes.length) {
      const note = this.notes[this.nextIndex]
      if (note.start > horizon) break
      this.nextIndex += 1
      if (note.end <= currentTime) continue
      const delay = Math.max(0, note.start - currentTime)
      const when = ctx.currentTime + Math.max(0.015, delay + 0.01)
      const duration = Math.min(MAX_SYNTH_NOTE_SECONDS, Math.max(MIN_SYNTH_NOTE_SECONDS, note.end - Math.max(note.start, currentTime)))
      this.scheduleVoice(note, when, duration)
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
