import { videoPosition, type SourceClip } from './videoTimeline'
import {
  BufferTarget, StreamTarget, MkvOutputFormat, Output, Quality, VideoSample, VideoSampleSource, canEncodeVideo,
} from 'mediabunny'
import { prepareBuffer, prepareOriginal, midiRenderer, type ExportAudio, type PreparedAudio } from './exportAudio'
import type { EngravedBar, ParsedMidi, SyncMap } from '../types'
import { ScoreStripRasterizer, type ScoreTimelineIndex } from '../scoreTimeline'
import { measureIndexAtBeat, performanceTimeToScoreBeat } from '../scoreSync'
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
  fileHandle?: FileSystemFileHandle
  audio?: ExportAudio
  sourceClip?: SourceClip
  audioBuffer?: AudioBuffer | null
  title?: string
  totalDuration?: number
  sync?: SyncMap
  bars?: EngravedBar[]
  onProgress?: (progress: ExportProgress) => void
  signal?: AbortSignal
}

export function exportFrameCount(settings: ExportSettings): number {
  const frames = (settings.endSeconds - settings.startSeconds) * settings.fps
  const rounded = Math.round(frames)
  const normalized = rounded > 0 && Math.abs(frames - rounded) < 1e-9 ? rounded : frames
  return Math.max(0, Math.ceil(normalized))
}

export const VIDEO_ENCODERS = { h264: 'avc', h265: 'hevc', vp9: 'vp9', av1: 'av1' } as const
export const VIDEO_LABELS = { h264: 'H.264', h265: 'H.265', vp9: 'VP9', av1: 'AV1' } as const
export const VIDEO_PRESETS = { low: '低', medium: '中', high: '高', highest: '最高' } as const

// Mediabunny derives the codec-specific quantizer and fallback bitrate from
// the same quality setting for the probe and the final encoder.
export type VideoOptions = Pick<ExportSettings, 'encoder' | 'width' | 'height' | 'fps' | 'preset'>
function videoConfig(settings: VideoOptions) {
  const quality = new Quality(settings.preset === 'highest' ? 'very-high' : settings.preset)
  return { codec: VIDEO_ENCODERS[settings.encoder], quality }
}

function createVideo(settings: VideoOptions, stream?: StreamTarget) {
  const canvas = document.createElement('canvas')
  canvas.width = settings.width
  canvas.height = settings.height
  // Use a CPU-backed canvas + immutable RGBX pixel snapshot per frame so offline
  // export cannot hit Windows GPU SharedImage/tile readback races (black blocks).
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true })
  if (!ctx) throw new Error('无法创建视频画布。')
  const target = new BufferTarget()
  const output = new Output({ format: new MkvOutputFormat(), target: stream ?? target })
  const video = new VideoSampleSource(videoConfig(settings))
  output.addVideoTrack(video, { frameRate: settings.fps })
  const addFrame = async (timestamp: number, duration: number) => {
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    const sample = new VideoSample(data, {
      format: 'RGBX',
      codedWidth: canvas.width,
      codedHeight: canvas.height,
      timestamp,
      duration,
    })
    try {
      await video.add(sample)
    } finally {
      sample.close()
    }
  }
  return { ctx, canvas, target, output, video, addFrame }
}

const probes = new Map<string, Promise<boolean>>()
export function videoCapability(settings: VideoOptions): Promise<boolean> {
  const { width, height, fps } = settings
  const { codec, quality } = videoConfig(settings)
  return canEncodeVideo(codec, { width, height, frameRate: fps, quality })
}

export function encoderSupport(settings: VideoOptions): Promise<boolean> {
  const { encoder, width, height, fps, preset } = settings
  const key = [encoder, width, height, fps, preset].join(':')
  const cached = probes.get(key)
  if (cached) return cached
  const check = async () => {
    if (typeof VideoEncoder === 'undefined') return false
    if (!await videoCapability(settings)) return false
    // Some drivers advertise support but fail on configure or the first frame.
    const { output, video, target, ctx, addFrame } = createVideo(settings)
    try {
      await output.start()
      ctx.fillRect(0, 0, width, height)
      await addFrame(0, 1 / fps)
      await video.close()
      await output.finalize()
      return !!target.buffer?.byteLength
    } catch {
      await output.cancel().catch(() => undefined)
      return false
    } finally {
      ctx.canvas.width = ctx.canvas.height = 0
    }
  }
  const pending = check().catch(() => false)
  probes.set(key, pending)
  void pending.then(ok => { if (!ok) probes.delete(key) })
  return pending
}

function waitForVideo(video: HTMLVideoElement, event: 'loadeddata' | 'seeked', signal?: AbortSignal) {
  signal?.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer)
      video.removeEventListener(event, ready)
      video.removeEventListener('error', failed)
      signal?.removeEventListener('abort', aborted)
    }
    const ready = () => { finish(); resolve() }
    const failed = () => { finish(); reject(new Error('背景视频读取失败或定位超时，请重新选择视频。')) }
    const aborted = () => { finish(); reject(signal?.reason) }
    const timer = setTimeout(failed, 15000)
    video.addEventListener(event, ready)
    video.addEventListener('error', failed)
    signal?.addEventListener('abort', aborted, { once: true })
  })
}

function validateRange(s: ExportSettings, duration: number) {
  if (![s.startSeconds, s.endSeconds, duration].every(Number.isFinite) || s.startSeconds < 0
    || s.endSeconds <= s.startSeconds || s.endSeconds > duration + 1e-6) throw new Error('导出区间超出曲目范围。')
  if (![s.width, s.height, s.fps].every(v => Number.isInteger(v) && v > 0)
    || s.width % 2 || s.height % 2) throw new Error('请使用有效帧率与偶数宽高。')
}

export async function exportWaterfallVideo(options: ExportVideoOptions): Promise<Blob> {
  const { song, settings, scoreOverlay, exportSettings: s, audio, audioBuffer, title, sync, bars, onProgress, signal } = options
  const duration = options.totalDuration ?? song.duration
  validateRange(s, duration)
  const totalFrames = exportFrameCount(s)
  if (!Number.isSafeInteger(totalFrames) || totalFrames < 1) throw new Error('导出区间无效。')
  const notify = (message: string) => onProgress?.({ stage: 'preflight', frame: 0, totalFrames, message })
  signal?.throwIfAborted()
  if (!window.isSecureContext) throw new Error('视频导出需要安全环境，请使用 localhost 或 HTTPS。')
  notify('检查视频编码器')
  if (!await encoderSupport(s)) throw new Error(`${VIDEO_LABELS[s.encoder]} 无法编码 ${s.width}×${s.height} @ ${s.fps} FPS，请更换编码或降低分辨率。`)
  signal?.throwIfAborted()
  let writable: FileSystemWritableFileStream | undefined
  const stream = options.fileHandle ? new StreamTarget(new WritableStream({
    write: chunk => writable!.write(chunk as FileSystemWriteChunkType),
  }), { chunked: true }) : undefined
  const { ctx, canvas, target, output, video, addFrame } = createVideo(s, stream)
  const renderer = new TrifleRenderer({ softwareCanvas: true })
  const assets = { ...options.assets }
  let background: HTMLVideoElement | undefined
  let rasterizer: ScoreStripRasterizer | null = null
  let track: PreparedAudio | undefined
  try {
    if (settings.background.type === 'video') {
      const src = assets.backgroundVideo?.currentSrc || assets.backgroundVideo?.src
      if (!src) throw new Error('请先选择背景视频。')
      // Do not sample the playing preview. Seek an independent decoder for every output timestamp.
      background = document.createElement('video')
      background.muted = true
      background.playsInline = true
      background.preload = 'auto'
      const ready = waitForVideo(background, 'loadeddata', signal)
      background.src = src
      await ready
      if (!(background.duration > 0 && Number.isFinite(background.duration))) throw new Error('无法确定背景视频时长。')
      assets.backgroundVideo = background
    } else if (settings.background.type === 'image') {
      if (!assets.backgroundImage) throw new Error('请先选择背景图片。')
      await assets.backgroundImage.decode()
    }
    if (settings.score.enabled && scoreOverlay) {
      rasterizer = new ScoreStripRasterizer(scoreOverlay.svg, scoreOverlay.timeline, scoreOverlay.bars, settings.score.mainColor)
      notify('准备曲谱')
      await rasterizer.prepare()
    }
    signal?.throwIfAborted()
    if (audio?.kind === 'original') {
      notify('读取原音轨')
      track = await prepareOriginal(audio, s, signal)
    } else if (audioBuffer || audio?.kind === 'synth') {
      const buffer = audioBuffer ?? await midiRenderer(song, audio?.quality ?? 'fast', s, signal, notify)
      track = await prepareBuffer(buffer, s, signal)
    }
    signal?.throwIfAborted()
    if (track) {
      if (!output.format.getSupportedAudioCodecs().includes(track.codec)) throw new Error('MKV 无法直接封装该原音轨，请切换到 MIDI 合成。')
      output.addAudioTrack(track.source)
    }
    writable = await options.fileHandle?.createWritable()
    signal?.throwIfAborted()
    await output.start()
    const chunks = track?.chunks()
    let audioUntil = 0
    if (track) notify(audio?.kind === 'original' ? '复制原音轨' : '写入钢琴音轨')
    for (let frame = 0; frame < totalFrames; frame++) {
      signal?.throwIfAborted()
      const elapsed = frame / s.fps
      while (chunks && (audioUntil <= elapsed || frame === totalFrames - 1)) {
        signal?.throwIfAborted()
        const next = await chunks.next()
        if (next.done) { audioUntil = Infinity; break }
        audioUntil = next.value
      }
      const t = s.startSeconds + elapsed
      if (background) {
        const { position: pos } = videoPosition(t, background.duration, settings.background.video.offsetSeconds,
          settings.background.video.loop, options.sourceClip)
        if (Math.abs(background.currentTime - pos) > 1e-6) {
          const sought = waitForVideo(background, 'seeked', signal)
          background.currentTime = pos
          await sought
        }
        if (background.readyState < 2) await waitForVideo(background, 'loadeddata', signal)
      }
      let currentBar: number | undefined
      if (sync && bars?.length) {
        const beat = performanceTimeToScoreBeat(sync, t, settings.scoreMeasureOffset, bars)
        const index = measureIndexAtBeat(bars, beat)
        currentBar = bars[index]?.number ?? index + 1
      }
      ctx.resetTransform()
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      renderer.drawWaterfall(ctx, canvas.width, canvas.height, song, t, settings, assets, {
        hud: { showTopHud: !rasterizer, title, currentBar, totalBars: bars?.length, progress: t / duration },
      })
      if (rasterizer && scoreOverlay) {
        ctx.save()
        await rasterizer.drawOverlay(ctx, canvas.width, canvas.height, t, scoreOverlay.sync, settings.score, settings.scoreMeasureOffset)
        ctx.restore()
      }
      signal?.throwIfAborted()
      await addFrame(elapsed, Math.min(1 / s.fps, s.endSeconds - t))
      if (frame % 3 === 0 || frame === totalFrames - 1) {
        onProgress?.({ stage: 'rendering', frame: frame + 1, totalFrames, message: `渲染 ${frame + 1}/${totalFrames}` })
        await new Promise<void>(resolve => setTimeout(resolve, 0))
      }
    }
    signal?.throwIfAborted()
    await video.close()
    onProgress?.({ stage: 'encoding', frame: totalFrames, totalFrames, message: '封装 MKV' })
    await output.finalize()
    signal?.throwIfAborted()
    if (writable && options.fileHandle) {
      await writable.close()
      writable = undefined
      return options.fileHandle.getFile()
    }
    if (!target.buffer?.byteLength) throw new Error('未生成有效的 MKV 文件。')
    onProgress?.({ stage: 'completed', frame: totalFrames, totalFrames, message: '导出完成' })
    return new Blob([target.buffer], { type: 'video/x-matroska' })
  } catch (error) {
    await output.cancel().catch(() => undefined)
    await writable?.abort().catch(() => undefined)
    throw error
  } finally {
    track?.dispose?.()
    rasterizer?.dispose()
    if (background) {
      background.removeAttribute('src')
      background.load()
    }
    canvas.width = canvas.height = 0
  }
}
