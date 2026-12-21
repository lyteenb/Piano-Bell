import type { MidiNoteEvent, ParsedMidi } from '../types'

export class SynthPiano {
  private ctx: AudioContext | null = null
  private nodes: AudioNode[] = []

  ensureContext(): AudioContext {
    if (!this.ctx) this.ctx = new AudioContext({ latencyHint: 'interactive' })
    return this.ctx
  }

  async resume(): Promise<void> {
    const ctx = this.ensureContext()
    if (ctx.state === 'suspended') await ctx.resume()
  }

  stopAll(): void {
    for (const node of this.nodes) {
      try { (node as OscillatorNode).stop?.() } catch { /* already stopped */ }
      try { node.disconnect() } catch { /* noop */ }
    }
    this.nodes = []
  }

  scheduleSong(song: ParsedMidi, _startAt: number, fromTime = 0, volume = 0.8): void {
    const ctx = this.ensureContext()
    const now = ctx.currentTime + 0.04
    for (const note of song.notes) {
      if (note.end <= fromTime) continue
      const startOffset = Math.max(0, note.start - fromTime)
      const duration = Math.min(8, Math.max(0.04, note.end - Math.max(note.start, fromTime)))
      if (startOffset > song.duration - fromTime + 1) continue
      const when = now + startOffset
      const freq = 440 * 2 ** ((note.pitch - 69) / 12)
      const gain = ctx.createGain()
      const vel = Math.max(0.05, Math.min(1, note.velocity / 127)) * volume
      gain.gain.setValueAtTime(0.0001, when)
      gain.gain.exponentialRampToValueAtTime(Math.max(0.001, vel * 0.22), when + 0.012)
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, vel * 0.09), when + Math.min(0.6, duration * 0.45))
      gain.gain.exponentialRampToValueAtTime(0.0001, when + duration + 0.55)
      gain.connect(ctx.destination)
      this.nodes.push(gain)
      const partials: Array<[number, number, OscillatorType]> = [[1, 0.36, 'triangle'], [2, 0.1, 'sine'], [3, 0.055, 'sine'], [4.01, 0.028, 'sine']]
      for (const [mult, amp, type] of partials) {
        const osc = ctx.createOscillator()
        const pg = ctx.createGain()
        osc.type = type
        osc.frequency.setValueAtTime(freq * mult, when)
        pg.gain.setValueAtTime(amp, when)
        osc.connect(pg)
        pg.connect(gain)
        osc.start(when)
        osc.stop(when + duration + 0.6)
        this.nodes.push(osc, pg)
      }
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
        if (this.playing) this.synth.scheduleSong(this.song!, 0, t)
      }).catch(() => undefined)
    }
    this.lastDriftCheck = performance.now()
  }

  pause(): void {
    if (!this.playing) return
    this.baseTime = this.getTime()
    this.playing = false
    this.media?.pause()
    this.synth.stopAll()
  }

  stop(): void {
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
    this.synth.stopAll()
  }
}

export function findActiveNotes(song: ParsedMidi | null, time: number): MidiNoteEvent[] {
  if (!song) return []
  return song.notes.filter((n) => n.start <= time && n.end > time)
}
