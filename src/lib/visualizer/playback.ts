import { DEFAULT_PIANO_QUALITY, type MidiNoteEvent, type ParsedMidi, type PianoQuality } from '../types'
import { pianoSampleBank } from './pianoSamples'
import { SampledPiano } from './sampledPiano'
import { buildPianoSpans, effectiveSongDuration, type PianoNoteSpan } from './pianoTimeline'

const SYNTH_LOOKAHEAD_SECONDS = 0.75
const MIN_SYNTH_NOTE_SECONDS = 0.04
const MAX_SYNTH_NOTE_SECONDS = 60
const SYNTH_RELEASE_SECONDS = 0.55
const SYNTH_VOICE_END_PADDING_SECONDS = 0.1
const MAX_SYNTH_VOICES = 64
const VOICE_STEAL_FADE_SECONDS = 0.04
const VOICE_STEAL_PADDING_SECONDS = 0.06

interface SynthVoice {
  endAt: number
  nodes: AudioNode[]
  gain: GainNode
  stealing: boolean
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

/**
 * Legacy oscillator fallback. Its voice recipe (triangle + 3 sine partials, the same envelope) is kept
 * unchanged so playback remains available while Salamander samples load, or when sample loading fails.
 */
export class SynthPiano {
  private ctx: AudioContext | null = null
  private voices: SynthVoice[] = []
  private spans: PianoNoteSpan[] = []
  private nextIndex = 0
  private volume = 0.8

  constructor(private readonly getSharedContext?: () => AudioContext) {}

  ensureContext(): AudioContext {
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = this.getSharedContext ? this.getSharedContext() : new AudioContext({ latencyHint: 'interactive' })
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

  scheduleOffline(ctx: OfflineAudioContext, song: ParsedMidi, origin: number): void {
    for (const span of buildPianoSpans(song)) {
      const start = Math.max(span.start, origin)
      if (span.end <= start || start >= origin + ctx.length / ctx.sampleRate) continue
      this.scheduleVoice(span.note, start - origin, Math.max(0.04, span.end - start), ctx)
    }
  }

  private scheduleVoice(note: MidiNoteEvent, when: number, duration: number, ctx: BaseAudioContext = this.ensureContext()): void {
    const pitch = Number(note.pitch)
    const freq = 440 * 2 ** ((pitch - 69) / 12)
    if (!Number.isFinite(freq) || freq <= 0) return
    if (ctx instanceof AudioContext) this.enforceVoiceLimit(ctx)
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

  start(song: ParsedMidi, fromTime = 0, volume = 0.8, rate = 1): void {
    this.stopAll()
    const ctx = this.ensureContext()
    const safeRate = Number.isFinite(rate) ? Math.max(0.25, Math.min(2, rate)) : 1
    this.volume = volume
    const spans = buildPianoSpans(song)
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
        const duration = Math.min(MAX_SYNTH_NOTE_SECONDS, Math.max(MIN_SYNTH_NOTE_SECONDS, (span.end - time) / safeRate))
        this.scheduleVoice(span.note, ctx.currentTime + 0.02, duration)
      }
    }
    this.nextIndex = firstFuture
    this.scheduleAhead(time, safeRate)
  }

  /** Schedule only notes entering the short look-ahead window instead of building thousands of nodes at once. */
  scheduleAhead(currentTime: number, rate = 1): void {
    const ctx = this.ctx
    if (!ctx || ctx.state === 'closed') return
    const safeRate = Number.isFinite(rate) ? Math.max(0.25, Math.min(2, rate)) : 1
    this.pruneVoices(ctx)
    if (!this.spans.length || this.nextIndex >= this.spans.length) return
    const horizon = currentTime + SYNTH_LOOKAHEAD_SECONDS * safeRate
    while (this.nextIndex < this.spans.length) {
      const span = this.spans[this.nextIndex]
      if (span.start > horizon) break
      this.nextIndex += 1
      if (span.end <= currentTime) continue
      const delay = Math.max(0, (span.start - currentTime) / safeRate)
      const when = ctx.currentTime + Math.max(0.015, delay + 0.01)
      const duration = Math.min(MAX_SYNTH_NOTE_SECONDS, Math.max(MIN_SYNTH_NOTE_SECONDS, (span.end - Math.max(span.start, currentTime)) / safeRate))
      this.scheduleVoice(span.note, when, duration)
    }
  }

  dispose(): void {
    this.stopAll()
    const ctx = this.ctx
    this.ctx = null
    if (!this.getSharedContext && ctx && ctx.state !== 'closed') {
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
  private audioContext: AudioContext | null = null
  private synth = new SynthPiano(() => this.ensureAudioContext())
  private sampler = new SampledPiano(() => this.ensureAudioContext())
  private activePiano: 'synth' | 'sample' | null = null
  private pianoQuality: PianoQuality = DEFAULT_PIANO_QUALITY
  private playbackRate = 1
  private lastDriftCheck = 0
  private playToken = 0

  private ensureAudioContext(): AudioContext {
    if (!this.audioContext || this.audioContext.state === 'closed') {
      this.audioContext = new AudioContext({ latencyHint: 'interactive' })
    }
    return this.audioContext
  }

  private async resumeAudioContext(): Promise<void> {
    const ctx = this.ensureAudioContext()
    if (ctx.state === 'suspended') await ctx.resume()
  }

  private usesOriginalAudio(): boolean {
    return !!this.media && this.audioEnabled
  }

  private prepareSamplesForSong(): void {
    if (!this.song || this.usesOriginalAudio()) return
    void pianoSampleBank.prepareSong(this.song, this.pianoQuality)
  }

  private startPianoForToken(song: ParsedMidi, token: number): void {
    if (this.usesOriginalAudio()) return
    const quality = this.pianoQuality
    if (pianoSampleBank.isReadyFor(song, quality)) {
      this.synth.stopAll()
      this.sampler.start(song, this.getTime(), 0.8, quality, this.playbackRate)
      this.activePiano = 'sample'
      return
    }
    this.sampler.stopAll()
    this.synth.start(song, this.getTime(), 0.8, this.playbackRate)
    this.activePiano = 'synth'
    if (pianoSampleBank.getStatus().state === 'error') return
    void pianoSampleBank.prepareSong(song, quality).then((status) => {
      if (status.state !== 'ready') return
      if (!this.playing || token !== this.playToken || this.pianoQuality !== quality || this.usesOriginalAudio() || this.song !== song || this.activePiano === 'sample') return
      const time = this.getTime()
      this.synth.stopAll()
      this.sampler.start(song, time, 0.8, quality, this.playbackRate)
      this.activePiano = 'sample'
    })
  }

  setPianoQuality(quality: PianoQuality): void {
    if (this.pianoQuality === quality) return
    this.pianoQuality = quality
    const song = this.song
    if (!song) return
    if (this.usesOriginalAudio()) {
      pianoSampleBank.retainSong(song, quality)
      return
    }
    if (!this.playing) {
      void pianoSampleBank.prepareSong(song, quality)
      return
    }
    const token = this.playToken
    if (pianoSampleBank.isReadyFor(song, quality)) {
      const time = this.getTime()
      this.synth.stopAll()
      this.sampler.stopAll()
      this.sampler.start(song, time, 0.8, quality, this.playbackRate)
      this.activePiano = 'sample'
      return
    }
    // Keep the current piano/synth voice running while the new layer set loads, then switch at the same position.
    void pianoSampleBank.prepareSong(song, quality).then((status) => {
      if (status.state !== 'ready') return
      if (!this.playing || token !== this.playToken || this.song !== song || this.pianoQuality !== quality || this.usesOriginalAudio()) return
      const time = this.getTime()
      this.synth.stopAll()
      this.sampler.stopAll()
      this.sampler.start(song, time, 0.8, quality, this.playbackRate)
      this.activePiano = 'sample'
    })
  }

  setSong(song: ParsedMidi): void {
    this.pause()
    this.song = song
    this.duration = effectiveSongDuration(song)
    this.stop()
    pianoSampleBank.retainSong(song, this.pianoQuality)
  }

  setDuration(seconds: number): void {
    this.duration = Math.max(effectiveSongDuration(this.song), Number.isFinite(seconds) ? seconds : 0)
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
    if (!enabled) this.prepareSamplesForSong()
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

  getPlaybackRate(): number { return this.playbackRate }
  setPlaybackRate(rate: number): void {
    const next = Number.isFinite(rate) ? Math.max(0.25, Math.min(2, rate)) : 1
    if (Math.abs(next - this.playbackRate) < 1e-4) return
    if (this.playing) {
      this.baseTime = this.getTime()
      this.anchorWall = performance.now()
    }
    this.playbackRate = next
    if (this.media) {
      try { this.media.playbackRate = next } catch { /* noop */ }
    }
    if (this.playing && !this.usesOriginalAudio() && this.song) {
      this.synth.stopAll()
      this.sampler.stopAll()
      this.startPianoForToken(this.song, ++this.playToken)
    }
  }

  getDuration(): number { return this.duration }

  getTime(): number {
    if (!this.playing) return Math.min(this.duration, Math.max(0, this.baseTime))
    const elapsed = ((performance.now() - this.anchorWall) / 1000) * this.playbackRate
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
    this.lastDriftCheck = performance.now()

    if (this.usesOriginalAudio() && this.media) {
      this.activePiano = null
      this.synth.stopAll()
      this.sampler.stopAll()
      const target = this.mediaTarget(t)
      if (target >= 0 && target < this.mediaLimit()) {
        this.media.currentTime = target
        try { this.media.playbackRate = this.playbackRate } catch { /* noop */ }
        this.media.play().catch(() => undefined)
      }
      return
    }

    const song = this.song
    this.resumeAudioContext().then(() => {
      if (!this.playing || token !== this.playToken || this.usesOriginalAudio()) return
      this.startPianoForToken(song, token)
    }).catch((error) => {
      if (this.playing && token === this.playToken) console.error('Piano Bell synth playback failed', error)
    })
  }

  pause(): void {
    if (!this.playing) return
    this.baseTime = this.getTime()
    this.playing = false
    this.playToken += 1
    this.media?.pause()
    this.synth.stopAll()
    this.sampler.stopAll()
    this.activePiano = null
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
    this.sampler.stopAll()
    this.activePiano = null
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
    if (this.playing) {
      if (this.activePiano === 'sample') this.sampler.scheduleAhead(t, this.playbackRate)
      else if (this.activePiano === 'synth') this.synth.scheduleAhead(t, this.playbackRate)
    }
    if (this.playing && this.usesOriginalAudio()) {
      const now = performance.now()
      if (now - this.lastDriftCheck > 250) {
        this.lastDriftCheck = now
        const target = this.mediaTarget(t)
        if (target >= 0 && target < this.mediaLimit() && Math.abs(this.media!.currentTime - target) > 0.08) {
          this.media!.currentTime = target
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
    this.sampler.dispose()
    this.activePiano = null
    const ctx = this.audioContext
    this.audioContext = null
    if (ctx && ctx.state !== 'closed') {
      void ctx.close().catch(() => undefined)
    }
  }
}

export function findActiveNotes(song: ParsedMidi | null, time: number): MidiNoteEvent[] {
  if (!song) return []
  return song.notes.filter((n) => n.start <= time && n.end > time)
}
