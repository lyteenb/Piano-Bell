import type { PianoQuality } from '../types'
import { pianoSampleBank } from './pianoSamples'
import {
  buildPianoSpans,
  chooseVelocityLayer,
  clampPianoPitch,
  damperSecondsForPitch,
  nearestHarmonicRoot,
  nearestPianoRoot,
  nearestReleaseNote,
  normalizePedal,
  pianoHarmonicSampleKey,
  pianoPedalSampleKey,
  pianoReleaseSampleKey,
  pianoVelocitySampleKey,
  type PedalTransition,
  type PianoNoteSpan,
} from './pianoTimeline'

const SYNTH_LOOKAHEAD_SECONDS = 0.75
const MIN_NOTE_SECONDS = 0.04
const MAX_SAMPLE_NOTE_SECONDS = 60
const MAX_SAMPLED_VOICES = 96
const VOICE_STEAL_FADE_SECONDS = 0.04
const VOICE_STEAL_PADDING_SECONDS = 0.06
const SAMPLE_MASTER_GAIN = 0.82
const RELEASE_SAMPLE_GAIN = 0.02
const HARMONIC_SAMPLE_GAIN = 0.85
const PEDAL_DOWN_GAIN = 0.09
const PEDAL_UP_GAIN = 0.06

interface SampleVoice {
  endAt: number
  nodes: AudioNode[]
  gain: GainNode
  source: AudioBufferSourceNode
  stealing: boolean
}

interface TransientVoice {
  endAt: number
  nodes: AudioNode[]
  source: AudioBufferSourceNode
}

interface SampledOutput {
  context: BaseAudioContext
  bus: GainNode
  compressor: DynamicsCompressorNode
  master: GainNode
}

function disconnectNodes(nodes: AudioNode[], source?: AudioBufferSourceNode): void {
  if (source) {
    try { source.stop() } catch { /* already stopped */ }
  }
  for (const node of nodes) {
    try { node.disconnect() } catch { /* noop */ }
  }
}

export class SampledPiano {
  private ctx: BaseAudioContext | null = null
  private output: SampledOutput | null = null
  private spans: PianoNoteSpan[] = []
  private nextIndex = 0
  private voices: SampleVoice[] = []
  private transients: TransientVoice[] = []
  private pedalTransitions: PedalTransition[] = []
  private pedalNextIndex = 0
  private volume = 0.8
  private quality: PianoQuality = 'fast'
  private random = () => Math.random()

  constructor(private readonly getContext: () => BaseAudioContext, private readonly destination?: () => AudioNode) {}

  private createOutput(ctx: BaseAudioContext): SampledOutput {
    if (this.output) {
      try { this.output.bus.disconnect() } catch { /* noop */ }
      try { this.output.compressor.disconnect() } catch { /* noop */ }
      try { this.output.master.disconnect() } catch { /* noop */ }
    }
    const bus = ctx.createGain()
    bus.gain.value = 1
    const compressor = ctx.createDynamicsCompressor()
    compressor.threshold.value = -8
    compressor.knee.value = 10
    compressor.ratio.value = 3
    compressor.attack.value = 0.004
    compressor.release.value = 0.2
    const master = ctx.createGain()
    master.gain.value = SAMPLE_MASTER_GAIN
    bus.connect(compressor)
    compressor.connect(master)
    master.connect(this.destination?.() ?? ctx.destination)
    return { context: ctx, bus, compressor, master }
  }

  private ensureOutput(): { ctx: BaseAudioContext; output: SampledOutput } {
    const ctx = this.getContext()
    if (this.ctx !== ctx || !this.output || this.output.context !== ctx) {
      this.ctx = ctx
      this.output = this.createOutput(ctx)
    }
    return { ctx, output: this.output }
  }

  stopAll(): void {
    for (const voice of this.voices) disconnectNodes(voice.nodes, voice.source)
    for (const transient of this.transients) disconnectNodes(transient.nodes, transient.source)
    this.voices = []
    this.transients = []
    this.spans = []
    this.pedalTransitions = []
    this.pedalNextIndex = 0
    this.nextIndex = 0
  }

  private pruneVoices(ctx: BaseAudioContext): void {
    if (!this.voices.length) return
    const now = ctx.currentTime
    let write = 0
    for (const voice of this.voices) {
      if (voice.endAt > now) this.voices[write++] = voice
      else disconnectNodes(voice.nodes, voice.source)
    }
    this.voices.length = write
  }

  private pruneTransients(ctx: BaseAudioContext): void {
    if (!this.transients.length) return
    const now = ctx.currentTime
    let write = 0
    for (const transient of this.transients) {
      if (transient.endAt > now) this.transients[write++] = transient
      else disconnectNodes(transient.nodes, transient.source)
    }
    this.transients.length = write
  }

  private enforceVoiceLimit(ctx: BaseAudioContext): void {
    let liveVoices = 0
    for (const voice of this.voices) if (!voice.stealing) liveVoices += 1
    while (liveVoices >= MAX_SAMPLED_VOICES) {
      const victim = this.voices.find((voice) => !voice.stealing)
      if (!victim) break
      const now = ctx.currentTime
      try {
        victim.gain.gain.cancelAndHoldAtTime(now)
        victim.gain.gain.exponentialRampToValueAtTime(0.0001, now + VOICE_STEAL_FADE_SECONDS)
        victim.source.stop(now + VOICE_STEAL_FADE_SECONDS + 0.01)
      } catch { /* noop */ }
      victim.stealing = true
      victim.endAt = Math.min(victim.endAt, now + VOICE_STEAL_PADDING_SECONDS)
      liveVoices -= 1
    }
  }

  private scheduleOneShot(
    ctx: BaseAudioContext,
    output: SampledOutput,
    buffer: AudioBuffer,
    when: number,
    gainValue: number,
    rate = 1,
    fadeIn = 0.004,
  ): void {
    if (!(gainValue > 0) || !(rate > 0)) return
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = rate
    const gain = ctx.createGain()
    const attack = Math.max(0.002, Math.min(0.05, fadeIn))
    gain.gain.value = 0.0001
    gain.gain.setValueAtTime(0.0001, when)
    gain.gain.linearRampToValueAtTime(Math.max(0.0001, gainValue), when + attack)
    source.connect(gain)
    gain.connect(output.bus)
    source.start(when)
    const duration = buffer.duration / rate
    this.transients.push({ endAt: when + duration + 0.06, nodes: [source, gain], source })
  }

  private scheduleSampledVoice(
    ctx: BaseAudioContext,
    output: SampledOutput,
    span: PianoNoteSpan,
    when: number,
    duration: number,
    offsetBufferSeconds = 0,
    playbackRate = 1,
  ): void {
    const pitch = clampPianoPitch(Number(span.note.pitch))
    const root = nearestPianoRoot(pitch)
    const choice = chooseVelocityLayer(Number(span.note.velocity), this.quality, pianoSampleBank.getAvailableLayers())
    const buffer = pianoSampleBank.getSample(pianoVelocitySampleKey(choice.layer, root), this.quality)
    if (!buffer) return

    const rate = 2 ** ((pitch - root) / 12)
    const offset = Math.max(0, Math.min(Math.max(0, buffer.duration - 0.02), offsetBufferSeconds))
    const remaining = (buffer.duration - offset) / rate
    if (remaining <= 0.02) return

    if (!(ctx instanceof OfflineAudioContext)) this.enforceVoiceLimit(ctx)
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.playbackRate.value = rate
    const gain = ctx.createGain()
    const voiceGain = Math.max(0.0005, choice.gain * this.volume)
    const attack = Math.min(0.005, Math.max(0.002, remaining * 0.1))
    gain.gain.value = 0.0001
    gain.gain.setValueAtTime(0.0001, when)
    gain.gain.linearRampToValueAtTime(voiceGain, when + attack)

    const damper = damperSecondsForPitch(pitch)
    const safeRate = Math.max(0.25, playbackRate)
    const soundDuration = Math.min(duration, remaining)
    const releaseAt = when + soundDuration
    // Smooth partial damping envelope when a short note was caught by a slightly late pedal-down
    let holdGain = voiceGain
    let lastAnchorAt = when + attack
    if (span.catchGainScale !== undefined && span.catchGainScale < 0.99 && span.keyOffTime !== undefined) {
      const catchAt = when + Math.max(0.006, (span.keyOffTime - span.start - offsetBufferSeconds) / safeRate)
      if (catchAt > lastAnchorAt && catchAt < releaseAt - 0.015) {
        const catchEnd = Math.min(releaseAt - 0.005, catchAt + 0.045)
        holdGain = Math.max(0.0005, voiceGain * span.catchGainScale)
        gain.gain.setValueAtTime(voiceGain, catchAt)
        gain.gain.exponentialRampToValueAtTime(holdGain, catchEnd)
        lastAnchorAt = catchEnd
      }
    }
    // Rapid pedal refresh (pedalUp -> pedalDown): partial felt damping dip + warm residual tail
    if (span.repedalDip) {
      const dipUpAt = when + (span.repedalDip.upTime - span.start - offsetBufferSeconds) / safeRate + 0.015
      const dipDownAt = when + (span.repedalDip.downTime - span.start - offsetBufferSeconds) / safeRate
      if (dipUpAt > lastAnchorAt + 0.005 && dipDownAt > dipUpAt + 0.008 && dipDownAt < releaseAt - 0.02) {
        const repedalGain = Math.max(0.0005, holdGain * span.repedalDip.retainGainScale)
        const tailGain = Math.max(0.0004, repedalGain * 0.42)
        gain.gain.setValueAtTime(holdGain, dipUpAt)
        gain.gain.exponentialRampToValueAtTime(repedalGain, dipDownAt)
        gain.gain.exponentialRampToValueAtTime(tailGain, releaseAt)
        holdGain = tailGain
        lastAnchorAt = releaseAt
      }
    }
    const dampedBeforeSampleEnd = duration < remaining - 0.01
    const releaseStart = releaseAt + (span.pedalReleased ? 0.018 : 0)
    const damperTail = damper * 2.0
    if (dampedBeforeSampleEnd) {
      if (releaseStart > lastAnchorAt + 0.001) {
        gain.gain.setValueAtTime(holdGain, releaseStart)
      }
      // Natural 2-stage acoustic damper curve: felt contact damping -> soundboard residual tail
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, holdGain * 0.14), releaseStart + damper * 0.85)
      gain.gain.exponentialRampToValueAtTime(0.0001, releaseStart + damperTail)
    }
    source.connect(gain)
    gain.connect(output.bus)
    source.start(when, offset)

    let endAt: number
    if (dampedBeforeSampleEnd) {
      const stopAt = releaseStart + damperTail + 0.06
      try { source.stop(stopAt) } catch { /* noop */ }
      endAt = stopAt + 0.04
    } else {
      endAt = when + remaining + 0.05
    }
    this.voices.push({ endAt, nodes: [source, gain], gain, source, stealing: false })

    if (!dampedBeforeSampleEnd) return
    const velocityNorm = Math.max(0.05, Math.min(1, Number(span.note.velocity) / 127))
    const chordReleaseScale = span.pedalReleased ? 0.35 : 1.0
    const releaseNote = nearestReleaseNote(pitch)
    const releaseBuffer = pianoSampleBank.getSample(pianoReleaseSampleKey(releaseNote), this.quality)
    if (releaseBuffer) {
      const releaseRate = 2 ** ((pitch - releaseNote) / 12)
      const releaseGain = RELEASE_SAMPLE_GAIN * velocityNorm * chordReleaseScale * (0.7 + this.random() * 0.3)
      this.scheduleOneShot(ctx, output, releaseBuffer, releaseStart, releaseGain, releaseRate, 0.003)
    }
    const harmonicRoot = nearestHarmonicRoot(pitch)
    if (harmonicRoot !== null) {
      const harmonicBuffer = pianoSampleBank.getSample(pianoHarmonicSampleKey(harmonicRoot), this.quality)
      if (harmonicBuffer) {
        const harmonicRate = 2 ** ((pitch - harmonicRoot) / 12)
        const harmonicGain = HARMONIC_SAMPLE_GAIN * velocityNorm * chordReleaseScale * (0.65 + this.random() * 0.35)
        this.scheduleOneShot(ctx, output, harmonicBuffer, releaseStart, harmonicGain, harmonicRate, 0.003)
      }
    }
  }

  start(song: Parameters<typeof buildPianoSpans>[0], fromTime = 0, volume = 0.8, quality: PianoQuality = 'fast', playbackRate = 1): void {
    this.stopAll()
    const { ctx, output } = this.ensureOutput()
    const safeRate = Number.isFinite(playbackRate) ? Math.max(0.25, Math.min(2, playbackRate)) : 1
    this.volume = volume
    this.quality = quality
    const spans = buildPianoSpans(song)
    this.spans = spans
    this.pedalTransitions = normalizePedal(song)
    const time = Math.max(0, Number.isFinite(fromTime) ? fromTime : 0)
    const pedalStart = this.pedalTransitions.findIndex((transition) => transition.time >= time - 0.005)
    this.pedalNextIndex = pedalStart >= 0 ? pedalStart : this.pedalTransitions.length

    let firstFuture = spans.length
    for (let index = 0; index < spans.length; index += 1) {
      const span = spans[index]
      if (span.start >= time) {
        firstFuture = index
        break
      }
      if (span.end > time) {
        const pitch = clampPianoPitch(Number(span.note.pitch))
        const root = nearestPianoRoot(pitch)
        const choice = chooseVelocityLayer(Number(span.note.velocity), quality, pianoSampleBank.getAvailableLayers())
        const buffer = pianoSampleBank.getSample(pianoVelocitySampleKey(choice.layer, root), quality)
        const rate = 2 ** ((pitch - root) / 12)
        const elapsed = Math.max(0, time - span.start)
        const offset = buffer ? Math.min(Math.max(0, buffer.duration - 0.02), elapsed * rate) : 0
        const duration = Math.min(MAX_SAMPLE_NOTE_SECONDS, Math.max(MIN_NOTE_SECONDS, (span.end - time) / safeRate))
        this.scheduleSampledVoice(ctx, output, span, ctx instanceof OfflineAudioContext ? 0 : ctx.currentTime + 0.02, duration, offset, safeRate)
      }
    }
    this.nextIndex = firstFuture
    this.scheduleAhead(time, safeRate)
  }

  scheduleAhead(currentTime: number, playbackRate = 1): void {
    const ctx = this.ctx
    const output = this.output
    if (!ctx || !output || ctx.state === 'closed') return
    const safeRate = Number.isFinite(playbackRate) ? Math.max(0.25, Math.min(2, playbackRate)) : 1
    this.pruneVoices(ctx)
    this.pruneTransients(ctx)
    // Offline contexts schedule the complete interval before the clock starts.
    const offline = ctx instanceof OfflineAudioContext
    const horizon = currentTime + (offline ? ctx.length / ctx.sampleRate : SYNTH_LOOKAHEAD_SECONDS * safeRate)

    while (this.pedalNextIndex < this.pedalTransitions.length) {
      const transition = this.pedalTransitions[this.pedalNextIndex]
      if (transition.time > horizon) break
      this.pedalNextIndex += 1
      if (transition.time < currentTime - 0.02) continue
      const delay = Math.max(0, (transition.time - currentTime) / safeRate)
      const when = offline ? delay : ctx.currentTime + Math.max(0.015, delay + 0.01)
      const names = transition.down ? ['down1', 'down2'] : ['up1', 'up2']
      const buffer = pianoSampleBank.getSample(pianoPedalSampleKey(names[this.random() > 0.5 ? 1 : 0]), this.quality)
      if (!buffer) continue
      const baseGain = transition.down ? PEDAL_DOWN_GAIN : PEDAL_UP_GAIN
      const gain = baseGain * this.volume * (0.6 + this.random() * 0.5)
      this.scheduleOneShot(ctx, output, buffer, when, gain, 1, 0.004)
    }

    if (!this.spans.length || this.nextIndex >= this.spans.length) return
    while (this.nextIndex < this.spans.length) {
      const span = this.spans[this.nextIndex]
      if (span.start > horizon) break
      this.nextIndex += 1
      if (span.end <= currentTime) continue
      const delay = Math.max(0, (span.start - currentTime) / safeRate)
      const when = offline ? delay : ctx.currentTime + Math.max(0.015, delay + 0.01)
      const duration = Math.min(MAX_SAMPLE_NOTE_SECONDS, Math.max(MIN_NOTE_SECONDS, (span.end - Math.max(span.start, currentTime)) / safeRate))
      this.scheduleSampledVoice(ctx, output, span, when, duration, 0, safeRate)
    }
  }

  dispose(): void {
    this.stopAll()
    if (this.output) {
      try { this.output.bus.disconnect() } catch { /* noop */ }
      try { this.output.compressor.disconnect() } catch { /* noop */ }
      try { this.output.master.disconnect() } catch { /* noop */ }
    }
    this.output = null
    this.ctx = null
  }
}
