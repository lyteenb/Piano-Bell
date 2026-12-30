import { encodeStereoWav16 } from './wavEncoder'
import { getCachedPianoAudio, setCachedPianoAudio, sliceCachedPcm } from './pianoAudioCache'
export { encodeStereoWav16 }
import {
  ALL_FORMATS, AudioBufferSource, BlobSource, EncodedAudioPacketSource, EncodedPacketSink,
  Input, canEncodeAudio, type AudioCodec, type AudioSource,
} from 'mediabunny'
import type { ParsedMidi, PianoQuality } from '../types'
import { pianoSampleBank } from './pianoSamples'
import { SampledPiano } from './sampledPiano'
import { SynthPiano } from './playback'
import { DEFAULT_EXPORT_SETTINGS, type ExportSettings } from './settings'

export type ExportAudio =
  | { kind: 'original'; file: Blob; clipStart: number; clipEnd: number | null; offset: number }
  | { kind: 'synth'; quality: PianoQuality }

export interface PreparedAudio {
  codec: AudioCodec
  source: AudioSource
  chunks: () => AsyncGenerator<number>
  dispose?: () => void
}

export const SYNTH_RATE = 48000
export const LOSSLESS_KBPS = SYNTH_RATE * 2 * 32 / 1000

// The sample bank is shared with live playback. Stop waiting on cancellation
// without aborting another listener's sample downloads.
async function cancellable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  signal.throwIfAborted()
  let abort: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([work, cancelled])
  } finally {
    signal.removeEventListener('abort', abort!)
  }
}

// Prepare once per export. Keep the same instrument across chunk boundaries.
export async function midiRenderer(
  song: ParsedMidi, quality: PianoQuality, settings: ExportSettings, signal?: AbortSignal,
  notify?: (message: string) => void,
) {
  signal?.throwIfAborted()
  const cachedFull = getCachedPianoAudio(song, quality)
  if (cachedFull && cachedFull.totalFrames >= Math.round(settings.endSeconds * cachedFull.sampleRate) - cachedFull.sampleRate) {
    notify?.(`已复用 ${quality === 'high' ? '16' : '8'} 层钢琴合成缓存…`)
    return async (start: number, end: number) => {
      const sliced = sliceCachedPcm(cachedFull, start, end)
      const frames = Math.max(1, Math.round((end - start) * cachedFull.sampleRate))
      const ctx = new OfflineAudioContext(2, frames, cachedFull.sampleRate)
      const buf = ctx.createBuffer(2, frames, cachedFull.sampleRate)
      if (sliced) {
        buf.getChannelData(0).set(sliced.left.subarray(0, frames))
        buf.getChannelData(1).set(sliced.right.subarray(0, frames))
      }
      return buf
    }
  }
  if (!pianoSampleBank.isReadyFor(song, quality)) {
    notify?.('准备钢琴采样')
    await cancellable(pianoSampleBank.prepareSong(song, quality), signal)
  }
  const sampled = pianoSampleBank.isReadyFor(song, quality)
  notify?.(sampled ? '离线合成钢琴音轨' : '采样不可用，使用内置合成器')
  let tails: Float32Array[] = []
  return async (startSeconds: number, endSeconds: number) => {
    signal?.throwIfAborted()
    const frames = Math.max(1, Math.round((endSeconds - startSeconds) * SYNTH_RATE))
    const overlap = Math.min(960, Math.round((settings.endSeconds - endSeconds) * SYNTH_RATE))
    const rendered = await renderMidiAudio(song, quality,
      { ...settings, startSeconds, endSeconds: endSeconds + overlap / SYNTH_RATE }, signal, sampled)
    const result = overlap ? new AudioBuffer({ numberOfChannels: 2, sampleRate: SYNTH_RATE, length: frames }) : rendered
    for (let c = 0; c < 2; c++) {
      const previous = tails[c]
      const channel = rendered.getChannelData(c)
      if (previous) {
        const length = Math.min(previous.length, frames)
        for (let i = 0; i < length; i++) {
          const mix = i / length
          channel[i] = previous[i] * (1 - mix) + channel[i] * mix
        }
      }
      if (overlap) {
        result.getChannelData(c).set(channel.subarray(0, frames))
        tails[c] = channel.slice(frames)
      }
    }
    return result
  }
}

async function renderMidiAudio(
  song: ParsedMidi, quality: PianoQuality, settings: ExportSettings, signal: AbortSignal | undefined, sampled: boolean,
): Promise<AudioBuffer> {
  const { startSeconds, endSeconds } = settings
  // Render a lead-in so pedal tails and already-held notes survive a trim.
  const lead = Math.min(Math.round(startSeconds * SYNTH_RATE), SYNTH_RATE * 4)
  const origin = startSeconds - lead / SYNTH_RATE
  const length = Math.max(1, Math.round((endSeconds - startSeconds) * SYNTH_RATE))
  const ctx = new OfflineAudioContext(2, length + lead, SYNTH_RATE)
  const sampler = new SampledPiano(() => ctx)
  try {
    if (sampled) sampler.start(song, origin, 0.8, quality)
    else new SynthPiano().scheduleOffline(ctx, song, origin)
    const rendered = await cancellable(ctx.startRendering(), signal)
    signal?.throwIfAborted()
    if (!lead) return rendered
    const result = new AudioBuffer({ numberOfChannels: 2, length, sampleRate: SYNTH_RATE })
    for (let c = 0; c < 2; c++) result.getChannelData(c).set(rendered.getChannelData(c).subarray(lead))
    return result
  } finally {
    sampler.dispose()
  }
}

export async function prepareBuffer(
  input: AudioBuffer | ((start: number, end: number) => Promise<AudioBuffer>), settings: ExportSettings, signal?: AbortSignal,
): Promise<PreparedAudio> {
  const format = typeof input === 'function' ? { numberOfChannels: 2, sampleRate: SYNTH_RATE } : input
  const lossless = settings.audioQuality === 'lossless'
  const bitrate = 320_000
  const config = { numberOfChannels: format.numberOfChannels, sampleRate: format.sampleRate, bitrate }
  const codec = lossless ? 'pcm-f32' : 'opus'
  if (!lossless && !await canEncodeAudio(codec, config)) {
    throw new Error('当前设备无法编码 320 kbps 音频，请选择无损音频。')
  }
  const source = new AudioBufferSource(lossless ? { codec } : { codec, bitrate })
  return {
    codec, source,
    async *chunks() {
      signal?.throwIfAborted()
      // Feed the encoder in bounded chunks so cancellation remains responsive
      // even for uncompressed tracks, which can otherwise block the UI.
      const duration = settings.endSeconds - settings.startSeconds
      for (let offset = 0; offset < duration; offset += 20) {
        signal?.throwIfAborted()
        const buffer = typeof input === 'function'
          ? await input(settings.startSeconds + offset, Math.min(settings.endSeconds, settings.startSeconds + offset + 20))
          : input
        const chunk = buffer.sampleRate * 2
        if (buffer.length <= chunk) await source.add(buffer)
        else {
          for (let start = 0; start < buffer.length; start += chunk) {
            signal?.throwIfAborted()
            const length = Math.min(chunk, buffer.length - start)
            const part = new AudioBuffer({ numberOfChannels: buffer.numberOfChannels, length, sampleRate: buffer.sampleRate })
            for (let c = 0; c < buffer.numberOfChannels; c++) {
              part.getChannelData(c).set(buffer.getChannelData(c).subarray(start, start + length))
            }
            await source.add(part)
            yield offset + (start + length) / buffer.sampleRate
            await new Promise<void>(resolve => setTimeout(resolve, 0))
          }
        }
        if (typeof input !== 'function') break
      }
      await source.close()
    },
  }
}

export async function prepareOriginal(
  audio: Extract<ExportAudio, { kind: 'original' }>, settings: ExportSettings, signal?: AbortSignal,
): Promise<PreparedAudio> {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(audio.file) })
  try {
    const track = await input.getPrimaryAudioTrack()
    if (!track) throw new Error('源文件中未找到音轨，请切换到 MIDI 合成。')
    const codec = await track.getCodec()
    const decoderConfig = await track.getDecoderConfig()
    if (!codec || !decoderConfig) throw new Error('无法原样复制此音轨，请切换到 MIDI 合成。')
    const source = new EncodedAudioPacketSource(codec)
    const sink = new EncodedPacketSink(track)
    const origin = audio.clipStart - audio.offset
    const start = origin + settings.startSeconds
    const from = Math.max(audio.clipStart, start)
    const to = Math.min(audio.clipEnd ?? Infinity, origin + settings.endSeconds)
    if (to <= from) throw new Error('所选区间和原音频没有交集，请调整区间或音频偏移。')
    const bits = /^pcm-[suf](\d+)/.exec(codec)?.[1]
    const stride = bits ? Number(bits) / 8 * decoderConfig.numberOfChannels : 0
    // Matroska rounds timestamps to milliseconds. Count PCM frames directly
    // so repeated trims do not accumulate rounding errors or duplicate samples.
    const first = await sink.getPacket(stride ? Math.max(0, from - 0.05) : from) ?? await sink.getFirstPacket()
    if (!first || first.timestamp >= to) throw new Error('所选区间没有原音频。')
    return {
      codec, source, dispose: () => input.dispose(),
      async *chunks() {
        let wrote = false
        let nextPcmTime: number | undefined
        let packets = 0
        for await (const packet of sink.packets(first)) {
          signal?.throwIfAborted()
          let timestamp = packet.timestamp
          let data = packet.data
          let end = Math.min(to, timestamp + packet.duration)
          if (stride) {
            if (data.length % stride) throw new Error('源 PCM 音频帧不完整。')
            const rate = decoderConfig.sampleRate
            if (nextPcmTime !== undefined && Math.abs(timestamp - nextPcmTime) <= 0.0011) timestamp = nextPcmTime
            const frames = data.length / stride
            nextPcmTime = timestamp + frames / rate
            if (timestamp >= to) break
            const left = Math.max(0, Math.round((from - timestamp) * rate))
            const right = Math.min(frames, Math.round((to - timestamp) * rate))
            if (right <= left) continue
            data = data.subarray(left * stride, right * stride)
            end = timestamp + right / rate
            timestamp += left / rate
          } else if (timestamp >= to) {
            break
          } else if (timestamp < from - 1e-6) {
            // Never include compressed audio from before the requested cut.
            continue
          }
          const shifted = packet.clone({ data, timestamp: Math.max(0, timestamp - start), duration: end - timestamp })
          await source.add(shifted, wrote ? undefined : { decoderConfig })
          wrote = true
        yield shifted.timestamp + shifted.duration
          if (++packets % 128 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0))
        }
        if (!wrote) throw new Error('所选区间没有完整音频帧，请扩大导出范围。')
        await source.close()
      },
    }
  } catch (error) {
    input.dispose()
    throw error
  }
}

/** Offline-synthesize a full piano track (Salamander 8/16-layer or fallback synth) to lossless 16-bit WAV, with session caching. */
export async function exportPianoWav(
  song: ParsedMidi,
  quality: PianoQuality,
  options?: {
    startSeconds?: number
    endSeconds?: number
    signal?: AbortSignal
    onProgress?: (progress: number, message: string) => void
  },
): Promise<{ blob: Blob; fromCache: boolean }> {
  const signal = options?.signal
  const isFullTrack = options?.startSeconds === undefined && options?.endSeconds === undefined
  const layerLabel = quality === 'high' ? '16 层' : '8 层'
  if (isFullTrack) {
    const cached = getCachedPianoAudio(song, quality)
    if (cached) {
      options?.onProgress?.(1, `已命中 ${layerLabel} 合成缓存，直接导出 WAV`)
      return { blob: cached.wavBlob, fromCache: true }
    }
  }
  const startSeconds = Math.max(0, options?.startSeconds ?? 0)
  const rawEnd = options?.endSeconds ?? (song.endTime ?? song.duration)
  const endSeconds = Math.max(startSeconds + 0.1, rawEnd + 1.2) // allow tail decay
  const settings: ExportSettings = {
    ...DEFAULT_EXPORT_SETTINGS,
    startSeconds,
    endSeconds,
  }
  options?.onProgress?.(0.04, `正在准备 ${layerLabel} 钢琴采样…`)
  const renderChunk = await midiRenderer(song, quality, settings, signal, (msg) => options?.onProgress?.(0.08, msg))
  const chunkSpan = 10
  const total = Math.max(0.1, endSeconds - startSeconds)
  const pcmChunks: Array<{ left: Float32Array; right: Float32Array }> = []
  let totalFrames = 0
  for (let t = startSeconds; t < endSeconds - 1e-4; t += chunkSpan) {
    signal?.throwIfAborted()
    const next = Math.min(endSeconds, t + chunkSpan)
    const buf = await renderChunk(t, next)
    const left = new Float32Array(buf.getChannelData(0))
    const right = new Float32Array(buf.getChannelData(1))
    pcmChunks.push({ left, right })
    totalFrames += Math.min(left.length, right.length)
    const frac = Math.min(0.95, 0.1 + ((next - startSeconds) / total) * 0.85)
    options?.onProgress?.(frac, `正在合成 ${layerLabel} 钢琴音频… ${Math.round(frac * 100)}%`)
  }
  options?.onProgress?.(0.98, '正在封装 16-bit WAV 音频…')
  const blob = encodeStereoWav16(pcmChunks, SYNTH_RATE)
  if (isFullTrack) {
    setCachedPianoAudio(song, quality, {
      sampleRate: SYNTH_RATE,
      totalFrames,
      chunks: pcmChunks,
      wavBlob: blob,
    })
  }
  options?.onProgress?.(1, `${layerLabel} WAV 音频已导出并缓存`)
  return { blob, fromCache: false }
}
