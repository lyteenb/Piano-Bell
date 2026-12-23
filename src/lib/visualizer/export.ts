import {
  AudioBufferSource, BufferTarget, CanvasSource, Mp4OutputFormat, Output, WebMOutputFormat,
} from 'mediabunny'
import type { EngravedBar, ParsedMidi, SyncMap } from '../types'
import { extractMonoAudio } from '../media'
import { ScoreStripRasterizer, type ScoreTimelineIndex } from '../scoreTimeline'
import type { ExportSettings, VisualSettings } from './settings'
import { TrifleRenderer, type StageAssets } from './renderer'

export interface ExportProgress {
  stage: 'preflight' | 'rendering' | 'encoding' | 'completed'
  frame: number
  totalFrames: number
  message: string
}

export interface ExportScoreOverlay {
  sync: SyncMap
  svg: SVGSVGElement
  timeline: ScoreTimelineIndex
  bars: EngravedBar[]
}

export interface ExportVideoOptions {
  song: ParsedMidi
  settings: VisualSettings
  assets?: StageAssets
  scoreOverlay?: ExportScoreOverlay | null
  exportSettings: ExportSettings
  audioBuffer?: AudioBuffer | null
  onProgress?: (progress: ExportProgress) => void
  signal?: AbortSignal
}

export function exportFrameCount(settings: ExportSettings): number {
  const frames = (settings.endSeconds - settings.startSeconds) * settings.fps
  const rounded = Math.round(frames)
  const normalized = rounded > 0 && Math.abs(frames - rounded) < 1e-9 ? rounded : frames
  return Math.max(0, Math.ceil(normalized))
}

function targetVideoBitrate(settings: ExportSettings): number {
  const crfFactor = settings.crf <= 16 ? 0.18 : settings.crf <= 18 ? 0.14 : settings.crf <= 20 ? 0.12 : settings.crf <= 23 ? 0.09 : settings.crf <= 28 ? 0.06 : 0.035
  const presetFactor = /ultra|super|very|faster/.test(settings.preset) ? 1.08 : /slow/.test(settings.preset) ? 0.88 : 1
  return Math.round(Math.max(1_000_000, Math.min(60_000_000, settings.width * settings.height * settings.fps * crfFactor * presetFactor)))
}

export async function encoderSupport(kind: ExportSettings['encoder'], width: number, height: number, fps: number): Promise<boolean> {
  if (typeof VideoEncoder === 'undefined') return false
  const codec = kind === 'h265' ? 'hevc' : kind === 'vp9' ? 'vp09.00.10.08' : kind === 'av1' ? 'av01.0.08M.08' : 'avc1.640028'
  try {
    const result = await VideoEncoder.isConfigSupported({ codec, width, height, framerate: fps, bitrate: 8_000_000 })
    return !!result.supported
  } catch {
    return false
  }
}

/** Render every frame deterministically from the same Trifle renderer and mux with WebCodecs/MediaBunny. */
export async function exportWaterfallVideo(options: ExportVideoOptions): Promise<Blob> {
  const { song, settings, assets = {}, scoreOverlay = null, exportSettings, audioBuffer, onProgress, signal } = options
  const totalFrames = exportFrameCount(exportSettings)
  if (totalFrames <= 0) throw new Error('导出区间必须至少包含一帧。')
  if (exportSettings.width % 2 || exportSettings.height % 2) throw new Error('视频宽高必须是偶数。')
  if (typeof VideoEncoder === 'undefined') throw new Error('当前浏览器不支持 WebCodecs 视频编码，请使用桌面 Chrome/Edge。')
  const canvas = document.createElement('canvas')
  canvas.width = exportSettings.width
  canvas.height = exportSettings.height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建 2D 画布上下文。')
  const isWebM = exportSettings.encoder === 'vp9' || exportSettings.encoder === 'av1'
  const format = isWebM ? new WebMOutputFormat() : new Mp4OutputFormat()
  const target = new BufferTarget()
  const output = new Output({ format, target })
  const codec = exportSettings.encoder === 'h265' ? 'hevc' : exportSettings.encoder === 'av1' ? 'av1' : exportSettings.encoder === 'vp9' ? 'vp9' : 'avc'
  const videoSource = new CanvasSource(canvas, { codec, bitrate: targetVideoBitrate(exportSettings) })
  output.addVideoTrack(videoSource)
  let audioSource: AudioBufferSource | null = null
  if (audioBuffer && !isWebM) {
    audioSource = new AudioBufferSource({ codec: 'aac', bitrate: exportSettings.audioBitrateKbps * 1000 })
    output.addAudioTrack(audioSource)
  } else if (audioBuffer && isWebM) {
    audioSource = new AudioBufferSource({ codec: 'opus', bitrate: exportSettings.audioBitrateKbps * 1000 })
    output.addAudioTrack(audioSource)
  }
  const renderer = new TrifleRenderer()
  let rasterizer: ScoreStripRasterizer | null = null
  if (settings.score.enabled && scoreOverlay) {
    rasterizer = new ScoreStripRasterizer(scoreOverlay.svg, scoreOverlay.timeline, scoreOverlay.bars, settings.score.mainColor)
    onProgress?.({ stage: 'preflight', frame: 0, totalFrames, message: '准备叠加曲谱渲染缓存' })
    await rasterizer.prepare()
  }
  onProgress?.({ stage: 'preflight', frame: 0, totalFrames, message: '检查编码器' })
  await output.start()
  try {
    if (audioSource && audioBuffer) {
      onProgress?.({ stage: 'encoding', frame: 0, totalFrames, message: '编码音频' })
      await audioSource.add(audioBuffer)
      await audioSource.close()
    }
    for (let frame = 0; frame < totalFrames; frame++) {
      if (signal?.aborted) throw new DOMException('导出已取消', 'AbortError')
      const t = exportSettings.startSeconds + frame / exportSettings.fps
      renderer.drawWaterfall(ctx, canvas.width, canvas.height, song, t, settings, assets)
      if (rasterizer && scoreOverlay) {
        await rasterizer.drawOverlay(ctx, canvas.width, canvas.height, t, scoreOverlay.sync, settings.score, settings.scoreMeasureOffset)
      }
      await videoSource.add(frame / exportSettings.fps, 1 / exportSettings.fps)
      if (frame % 3 === 0 || frame === totalFrames - 1) {
        onProgress?.({ stage: 'rendering', frame: frame + 1, totalFrames, message: `渲染 ${frame + 1}/${totalFrames}` })
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
    }
    await videoSource.close()
    onProgress?.({ stage: 'encoding', frame: totalFrames, totalFrames, message: '封装视频文件' })
    await output.finalize()
    const buffer = target.buffer
    if (!buffer) throw new Error('视频封装未产生数据。')
    onProgress?.({ stage: 'completed', frame: totalFrames, totalFrames, message: '导出完成' })
    return new Blob([buffer], { type: isWebM ? 'video/webm' : 'video/mp4' })
  } catch (error) {
    try { await output.cancel() } catch { /* noop */ }
    throw error
  } finally {
    rasterizer?.dispose()
  }
}

export function sliceAudioBuffer(buffer: AudioBuffer, startSeconds: number, endSeconds: number): AudioBuffer {
  const sampleRate = buffer.sampleRate
  const start = Math.max(0, Math.min(buffer.length, Math.round(startSeconds * sampleRate)))
  const end = Math.max(start, Math.min(buffer.length, Math.round(endSeconds * sampleRate)))
  const length = Math.max(1, end - start)
  const output = new AudioBuffer({ numberOfChannels: buffer.numberOfChannels, length, sampleRate })
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const source = buffer.getChannelData(channel)
    const target = new Float32Array(length)
    target.set(source.subarray(start, Math.min(source.length, start + length)))
    output.copyToChannel(target, channel)
  }
  return output
}

export async function decodeAudioBufferForExport(file: File): Promise<AudioBuffer | null> {
  try {
    const ctx = new AudioContext({ sampleRate: 44100 })
    try {
      return await ctx.decodeAudioData(await file.arrayBuffer())
    } finally {
      await ctx.close().catch(() => undefined)
    }
  } catch {
    try {
      const mono = await extractMonoAudio(file, 44100)
      if (!mono.pcm.length) return null
      const buffer = new AudioBuffer({ numberOfChannels: 1, length: mono.pcm.length, sampleRate: mono.targetSampleRate })
      const copy = new Float32Array(mono.pcm.length)
      copy.set(mono.pcm)
      buffer.copyToChannel(copy, 0)
      return buffer
    } catch {
      return null
    }
  }
}
