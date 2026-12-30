import { DEFAULT_PIANO_QUALITY, type MidiNoteEvent, type ParsedMidi, type PianoQuality } from '../types'
import { pianoSampleBank } from './pianoSamples'
import { SampledPiano } from './sampledPiano'
import { buildPianoSpans, effectiveSongDuration, type PianoNoteSpan } from './pianoTimeline'
import { filterSongByHand, type HandPlayMode, type MetronomeBeat } from './practiceTools'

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

  constructor(private readonly getSharedContext?: () => AudioContext, private readonly output?: () => AudioNode) {}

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
    gain.connect(this.output?.() ?? ctx.destination)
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
  private rawSong: ParsedMidi | null = null
  private song: ParsedMidi | null = null
  private handMode: HandPlayMode = 'both'
  private metronomeEnabled = false
  private metronomeBeats: MetronomeBeat[] = []
  private nextMetronomeIndex = 0
  private loopStart: number | null = null
  private loopEnd: number | null = null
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
  private monitor: GainNode | null = null
  private level = 1
  private synth = new SynthPiano(() => this.ensureAudioContext(), () => this.monitor!)
  private sampler = new SampledPiano(() => this.ensureAudioContext(), () => this.monitor!)
  private activePiano: 'synth' | 'sample' | null = null
  private pianoQuality: PianoQuality = DEFAULT_PIANO_QUALITY
  private playbackRate = 1
  private followingMedia = false
  private mediaGeneration = 0
  onMediaError?: (message: string) => void

  private detachMedia = () => {
    this.mediaGeneration++
    this.followingMedia = false
    this.media?.removeEventListener('loadedmetadata', this.metadataReady)
    this.media?.removeEventListener('error', this.mediaFailed)
    this.media?.removeEventListener('pause', this.interrupted)
    this.media?.removeEventListener('timeupdate', this.checkBoundary)
    this.media?.pause()
  }

  private metadataReady = () => {
    if (this.usesOriginalAudio()) this.alignMedia(this.baseTime)
  }

  private interrupted = () => {
    // A browser or OS interruption should restore a usable play button.
    if (!this.followingMedia || !this.media?.paused) return
    if (this.media.ended) this.checkBoundary()
    else this.pause()
  }

  private mediaFailed = () => {
    if (!this.usesOriginalAudio() || !this.playing) return
    this.pause()
    this.onMediaError?.('原音频播放失败，请检查浏览器的格式支持或切换到 MIDI 合成。')
  }

  private checkBoundary = () => {
    if (!this.followingMedia || !this.media || this.media.seeking) return
    const end = this.mediaLimit()
    if (!this.media.ended && this.media.currentTime < end) return
    this.baseTime = Math.min(this.duration, Math.min(end, this.media.currentTime) - this.mediaClipStart + this.mediaOffset)
    this.anchorWall = performance.now()
    this.followingMedia = false
    this.mediaGeneration++
    this.media.pause()
  }

  // Only explicit transport changes seek the source. While it is buffering,
  // keep the notes and cursor on the media clock instead of chasing wall time.
  private alignMedia(time: number) {
    const media = this.media
    if (!media || !this.audioEnabled) return
    const generation = ++this.mediaGeneration
    const target = this.mediaTarget(time)
    const limit = this.mediaLimit()
    const active = this.playing && target >= this.mediaClipStart && target < limit
    this.followingMedia = active
    if (!active) media.pause()
    try {
      if (media.error) { this.mediaFailed(); return }
      const at = Math.max(0, Math.min(Math.max(this.mediaClipStart, target), limit))
      if (media.readyState >= 1 && Math.abs(media.currentTime - at) > 0.002) media.currentTime = at
      if (!active) return
      if (media.playbackRate !== this.playbackRate) media.playbackRate = this.playbackRate
      if (media.paused || media.readyState === 0) {
        void media.play().catch(() => {
          if (this.mediaGeneration === generation) this.mediaFailed()
        })
      }
    } catch { this.mediaFailed() }
  }
  private playToken = 0

  private ensureAudioContext(): AudioContext {
    if (!this.audioContext || this.audioContext.state === 'closed') {
      this.audioContext = new AudioContext({ latencyHint: 'interactive' })
      this.monitor = this.audioContext.createGain()
      this.monitor.gain.value = this.level
      this.monitor.connect(this.audioContext.destination)
    }
    return this.audioContext
  }

  // Only preview voices pass through this bus. Offline rendering keeps its mix.
  setVolume(value: number): void {
    if (!Number.isFinite(value)) return
    this.level = Math.max(0, Math.min(1, value))
    if (this.monitor) {
      const gain = this.monitor.gain
      const now = this.monitor.context.currentTime
      gain.cancelScheduledValues(now)
      gain.setTargetAtTime(this.level, now, 0.012)
    }
    if (this.media && this.audioEnabled) this.applyMediaVolume(this.media)
  }

  private applyMediaVolume(media: HTMLMediaElement) {
    media.muted = this.level === 0
    media.volume = this.level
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
    this.rawSong = song
    this.song = filterSongByHand(song, this.handMode)
    this.duration = effectiveSongDuration(song)
    this.stop()
    pianoSampleBank.retainSong(song, this.pianoQuality)
  }

  setHandMode(mode: HandPlayMode): void {
    if (this.handMode === mode) return
    this.handMode = mode
    if (!this.rawSong) return
    const nextSong = filterSongByHand(this.rawSong, mode)
    this.song = nextSong
    if (this.playing && !this.usesOriginalAudio()) {
      const time = this.getTime()
      this.baseTime = time
      this.anchorWall = performance.now()
      this.synth.stopAll()
      this.sampler.stopAll()
      this.startPianoForToken(nextSong, ++this.playToken)
    }
  }

  setMetronome(enabled: boolean, beats?: MetronomeBeat[]): void {
    this.metronomeEnabled = enabled
    if (beats) this.metronomeBeats = beats
    this.syncMetronomeCursor(this.getTime())
  }

  setLoopRange(startSeconds: number | null, endSeconds: number | null): void {
    if (
      startSeconds !== null && endSeconds !== null &&
      Number.isFinite(startSeconds) && Number.isFinite(endSeconds) &&
      endSeconds > startSeconds + 0.05
    ) {
      this.loopStart = Math.max(0, startSeconds)
      this.loopEnd = Math.min(Math.max(this.duration, endSeconds), endSeconds)
    } else {
      this.loopStart = null
      this.loopEnd = null
    }
  }

  private syncMetronomeCursor(time: number): void {
    const beats = this.metronomeBeats
    let lo = 0
    let hi = beats.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (beats[mid].time < time - 0.015) lo = mid + 1
      else hi = mid
    }
    this.nextMetronomeIndex = lo
  }

  private scheduleMetronome(currentTime: number): void {
    if (!this.metronomeEnabled || !this.metronomeBeats.length) return
    const ctx = this.audioContext
    const out = this.monitor
    if (!ctx || !out || ctx.state !== 'running') return
    const rate = Math.max(0.25, this.playbackRate)
    const horizon = currentTime + 0.14 * rate
    while (this.nextMetronomeIndex < this.metronomeBeats.length) {
      const beat = this.metronomeBeats[this.nextMetronomeIndex]
      if (beat.time > horizon) break
      this.nextMetronomeIndex += 1
      if (beat.time < currentTime - 0.04) continue
      const delay = Math.max(0, (beat.time - currentTime) / rate)
      const when = ctx.currentTime + Math.max(0.004, delay)
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'triangle'
      osc.frequency.setValueAtTime(beat.downbeat ? 1240 : 880, when)
      osc.frequency.exponentialRampToValueAtTime(beat.downbeat ? 620 : 440, when + 0.025)
      gain.gain.setValueAtTime(0.0001, when)
      gain.gain.linearRampToValueAtTime(beat.downbeat ? 0.34 : 0.2, when + 0.003)
      gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.032)
      osc.connect(gain)
      gain.connect(out)
      osc.start(when)
      osc.stop(when + 0.038)
    }
  }

  /** Play an immediate crisp preview tone when a user strikes a key on a connected MIDI keyboard. */
  triggerLiveNote(pitch: number, velocity = 90): void {
    void this.resumeAudioContext().then(() => {
      const ctx = this.audioContext
      const out = this.monitor
      if (!ctx || !out || ctx.state !== 'running') return
      const freq = 440 * Math.pow(2, (pitch - 69) / 12)
      const now = ctx.currentTime + 0.002
      const peak = Math.max(0.05, Math.min(0.42, (velocity / 127) * 0.36))
      const osc = ctx.createOscillator()
      const overtone = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'triangle'
      overtone.type = 'sine'
      osc.frequency.setValueAtTime(freq, now)
      overtone.frequency.setValueAtTime(freq * 2, now)
      const overGain = ctx.createGain()
      overGain.gain.value = 0.2
      gain.gain.setValueAtTime(0.0001, now)
      gain.gain.linearRampToValueAtTime(peak, now + 0.008)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.42)
      osc.connect(gain)
      overtone.connect(overGain)
      overGain.connect(gain)
      gain.connect(out)
      osc.start(now)
      overtone.start(now)
      osc.stop(now + 0.45)
      overtone.stop(now + 0.45)
    }).catch(() => undefined)
  }

  setDuration(seconds: number): void {
    this.duration = Math.max(effectiveSongDuration(this.song), Number.isFinite(seconds) ? seconds : 0)
    if (this.baseTime >= this.duration) this.seek(this.duration)
  }

  setMedia(element: HTMLMediaElement | null, url: string | null, offsetSeconds = 0, enabled = true, clipStart = 0, clipEnd: number | null = null): void {
    this.pause()
    this.detachMedia()
    this.media = element
    this.mediaOffset = offsetSeconds
    this.mediaClipStart = Number.isFinite(clipStart) ? Math.max(0, clipStart) : 0
    this.mediaClipEnd = clipEnd !== null && Number.isFinite(clipEnd) ? clipEnd : null
    this.audioEnabled = enabled
    if (element && url && enabled) {
      this.applyMediaVolume(element)
      element.addEventListener('loadedmetadata', this.metadataReady)
      element.addEventListener('error', this.mediaFailed)
      element.addEventListener('pause', this.interrupted)
      element.addEventListener('timeupdate', this.checkBoundary)
      this.alignMedia(this.baseTime)
    }
    if (!enabled) this.prepareSamplesForSong()
  }

  private mediaTarget(time: number): number {
    return this.mediaClipStart + time - this.mediaOffset
  }

  private mediaLimit(): number {
    const duration = this.media?.duration
    return Math.min(this.mediaClipEnd ?? Infinity, duration && Number.isFinite(duration) ? duration : Infinity)
  }

  setMediaOffset(offset: number): void {
    if (!Number.isFinite(offset) || offset === this.mediaOffset) return
    this.baseTime = this.getTime()
    this.anchorWall = performance.now()
    this.mediaOffset = offset
    this.alignMedia(this.baseTime)
  }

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
    if (this.followingMedia && this.media) {
      if (!this.media.readyState) return this.baseTime
      const clock = this.media.currentTime - this.mediaClipStart + this.mediaOffset
      return Math.max(0, Math.min(this.duration, clock))
    }
    const elapsed = ((performance.now() - this.anchorWall) / 1000) * this.playbackRate
    return Math.min(this.duration, Math.max(0, this.baseTime + elapsed))
  }

  isPlaying(): boolean { return this.playing }

  play(): void {
    if (!this.song || this.duration <= 0 || this.playing) return
    if (this.loopStart !== null && this.loopEnd !== null) {
      if (this.baseTime < this.loopStart - 0.05 || this.baseTime >= this.loopEnd - 0.02) this.baseTime = this.loopStart
    } else if (this.baseTime >= this.duration - 0.001) {
      this.baseTime = 0
    }
    this.syncMetronomeCursor(this.baseTime)
    if (this.metronomeEnabled) void this.resumeAudioContext()
    this.anchorWall = performance.now()
    this.playing = true
    const token = ++this.playToken
    const t = this.baseTime


    if (this.usesOriginalAudio() && this.media) {
      this.activePiano = null
      this.synth.stopAll()
      this.sampler.stopAll()
      this.alignMedia(t)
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
    this.followingMedia = false
    this.mediaGeneration++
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
    this.followingMedia = false
    this.alignMedia(0)
    this.synth.stopAll()
    this.sampler.stopAll()
    this.activePiano = null
  }

  seek(seconds: number): void {
    const target = Math.max(0, Math.min(this.duration, seconds))
    this.syncMetronomeCursor(target)
    if (this.usesOriginalAudio()) {
      this.baseTime = target
      this.anchorWall = performance.now()
      this.alignMedia(target)
      return
    }
    const wasPlaying = this.playing
    this.pause()
    this.baseTime = target
    if (wasPlaying) this.play()
  }

  tick(): number {
    const t = this.getTime()
    if (this.playing) {
      if (this.loopStart !== null && this.loopEnd !== null && t >= this.loopEnd) {
        this.seek(this.loopStart)
        return this.loopStart
      }
      if (this.activePiano === 'sample') this.sampler.scheduleAhead(t, this.playbackRate)
      else if (this.activePiano === 'synth') this.synth.scheduleAhead(t, this.playbackRate)
      this.scheduleMetronome(t)
    }
    if (this.playing && this.usesOriginalAudio()) {
      if (this.followingMedia) this.checkBoundary()
      else if (this.baseTime < this.mediaOffset && t >= this.mediaOffset) {
        this.baseTime = this.mediaOffset
        this.anchorWall = performance.now()
        this.alignMedia(this.baseTime)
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
    this.detachMedia()
    this.media = null
    this.synth.dispose()
    this.sampler.dispose()
    this.activePiano = null
    const ctx = this.audioContext
    this.monitor = null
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
