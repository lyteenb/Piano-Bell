import { ALL_FORMATS, AudioSampleSink, BlobSource, Input } from 'mediabunny'

export interface MonoAudio {
  pcm: Float32Array
  sourceSampleRate: number
  targetSampleRate: number
  duration: number
  channels: number
}

export function computePcmPeaks(pcm: Float32Array, buckets = 200): number[] {
  const out = new Array<number>(buckets).fill(0)
  if (!pcm.length) return out
  const size = Math.max(1, Math.floor(pcm.length / buckets))
  let max = 1e-6
  for (let b = 0; b < buckets; b++) {
    let peak = 0
    const start = b * size, end = Math.min(pcm.length, start + size)
    for (let i = start; i < end; i += 8) peak = Math.max(peak, Math.abs(pcm[i]))
    out[b] = peak
    max = Math.max(max, peak)
  }
  return out.map((v) => Math.min(1, Math.sqrt(v / max)))
}

export function sliceMonoAudio(audio: MonoAudio, startSeconds: number, endSeconds: number): MonoAudio {
  const rate = audio.targetSampleRate
  const from = Math.max(0, Math.min(audio.pcm.length, Math.round(startSeconds * rate)))
  const to = Math.max(from, Math.min(audio.pcm.length, Math.round(endSeconds * rate)))
  const pcm = audio.pcm.slice(from, to)
  return { ...audio, pcm, duration: pcm.length / rate }
}

function resampleLinear(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return input
  const ratio = from / to
  const length = Math.max(1, Math.round(input.length * ratio))
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    const pos = i * ratio
    const i0 = Math.floor(pos)
    const i1 = Math.min(input.length - 1, i0 + 1)
    const frac = pos - i0
    out[i] = (input[i0] ?? 0) * (1 - frac) + (input[i1] ?? 0) * frac
  }
  return out
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  try { return new DOMException('Aborted', 'AbortError') } catch { return new Error('Aborted') }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal)
}

/**
 * Extract the primary audio track of an audio/video file with MediaBunny + WebCodecs.
 * No file bytes leave the browser. Returns mono PCM resampled to 44.1 kHz by default.
 */
export async function extractMonoAudio(
  file: File | Blob,
  targetSampleRate = 44100,
  onProgress?: (progress: number, message: string) => void,
  signal?: AbortSignal,
): Promise<MonoAudio> {
  throwIfAborted(signal)
  onProgress?.(0.02, '读取媒体容器')
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS })
  try {
    const track = await input.getPrimaryAudioTrack()
    throwIfAborted(signal)
    if (!track) throw new Error('文件中没有可用的音轨。')
    const canDecode = await track.canDecode()
    throwIfAborted(signal)
    if (!canDecode) {
      throw new Error('当前浏览器无法处理该文件的主音轨，请转换为 WAV、MP3、FLAC、M4A 或常见 MP4/WebM。')
    }
    const duration = await input.computeDuration()
    throwIfAborted(signal)
    const sampleRate = await track.getSampleRate()
    const channels = await track.getNumberOfChannels()
    throwIfAborted(signal)
    onProgress?.(0.05, '处理频谱图中')
    const sink = new AudioSampleSink(track)
    const chunks: Array<{ timestamp: number; data: Float32Array }> = []
    let maxTimestamp = 0
    for await (const sample of sink.samples()) {
      throwIfAborted(signal)
      const mono = new Float32Array(sample.numberOfFrames)
      const plane = new Float32Array(sample.numberOfFrames)
      const channelCount = sample.numberOfChannels
      for (let ch = 0; ch < channelCount; ch++) {
        sample.copyTo(plane, { planeIndex: ch, format: 'f32-planar' })
        for (let i = 0; i < mono.length; i++) mono[i] += plane[i]
      }
      for (let i = 0; i < mono.length; i++) mono[i] /= channelCount
      const timestamp = Math.max(0, sample.timestamp)
      chunks.push({ timestamp, data: mono })
      maxTimestamp = Math.max(maxTimestamp, timestamp + sample.duration)
      sample.close()
      if (duration > 0) onProgress?.(0.05 + 0.65 * Math.min(1, maxTimestamp / duration), '处理频谱图中')
    }
    throwIfAborted(signal)
    if (!chunks.length) throw new Error('音轨中没有可用的音频样本。')
    const totalFrames = Math.ceil(Math.max(maxTimestamp, duration) * sampleRate)
    const sourcePcm = new Float32Array(totalFrames)
    for (const chunk of chunks) {
      throwIfAborted(signal)
      const offset = Math.round(chunk.timestamp * sampleRate)
      const count = Math.min(chunk.data.length, totalFrames - offset)
      if (count > 0) sourcePcm.set(chunk.data.subarray(0, count), offset)
    }
    onProgress?.(0.74, '重采样到 44.1 kHz')
    throwIfAborted(signal)
    const pcm = resampleLinear(sourcePcm, sampleRate, targetSampleRate)
    throwIfAborted(signal)
    onProgress?.(0.82, '音频准备完成')
    return {
      pcm,
      sourceSampleRate: sampleRate,
      targetSampleRate,
      duration: Math.max(maxTimestamp, pcm.length / targetSampleRate),
      channels,
    }
  } finally {
    input.dispose()
  }
}

export async function decodeAudioFileFallback(file: File | Blob, targetSampleRate = 44100): Promise<MonoAudio> {
  const arrayBuffer = await file.arrayBuffer()
  const Ctx = window.AudioContext || (window as any).webkitAudioContext
  if (!Ctx) throw new Error('浏览器不支持 Web Audio。')
  const ctx = new Ctx({ sampleRate: targetSampleRate })
  try {
    let audio = await ctx.decodeAudioData(arrayBuffer.slice(0))
    if (audio.sampleRate !== targetSampleRate) {
      const offline = new OfflineAudioContext(audio.numberOfChannels, Math.ceil(audio.duration * targetSampleRate), targetSampleRate)
      const source = offline.createBufferSource()
      source.buffer = audio
      source.connect(offline.destination)
      source.start()
      audio = await offline.startRendering()
    }
    const mono = new Float32Array(audio.length)
    for (let ch = 0; ch < audio.numberOfChannels; ch++) {
      const data = audio.getChannelData(ch)
      for (let i = 0; i < mono.length; i++) mono[i] += data[i]
    }
    for (let i = 0; i < mono.length; i++) mono[i] /= audio.numberOfChannels
    return {
      pcm: mono,
      sourceSampleRate: audio.sampleRate,
      targetSampleRate,
      duration: audio.duration,
      channels: audio.numberOfChannels,
    }
  } finally {
    await ctx.close().catch(() => undefined)
  }
}

export async function checkWebGpuSupport(): Promise<{ supported: boolean; adapterInfo: string }> {
  if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) {
    return { supported: false, adapterInfo: 'navigator.gpu 不可用' }
  }
  try {
    const adapter = await navigator.gpu.requestAdapter()
    if (!adapter) return { supported: false, adapterInfo: '未找到可用的 WebGPU 适配器' }
    const info = (adapter as any).info
    const label = info ? [info.vendor, info.architecture, info.description].filter(Boolean).join(' ') : 'WebGPU Adapter'
    return { supported: true, adapterInfo: label || 'WebGPU Adapter' }
  } catch (error) {
    return { supported: false, adapterInfo: error instanceof Error ? error.message : 'WebGPU 初始化失败' }
  }
}

export function isVideoFile(file: File): boolean {
  return file.type.startsWith('video/') || /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(file.name)
}

export function isAudioFile(file: File): boolean {
  return file.type.startsWith('audio/') || /\.(wav|mp3|flac|ogg|m4a|aac|aiff?)$/i.test(file.name)
}

export function isMidiFile(file: File): boolean {
  return /\.(mid|midi|smf)$/i.test(file.name) || file.type === 'audio/midi' || file.type === 'audio/x-midi'
}
