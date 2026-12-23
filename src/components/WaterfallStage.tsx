import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Accordion, ActionIcon, Badge, Button, ColorInput, Group, NumberInput, Progress, SegmentedControl,
  Select, Slider, Stack, Switch, Text, Tooltip,
} from '@mantine/core'
import { notifications } from '@mantine/notifications'
import {
  IconPlayerPause, IconPlayerPlay, IconPlayerStop, IconRotateClockwise, IconMaximize, IconMinimize,
  IconEyeOff, IconEye, IconDownload, IconPhoto, IconVideo, IconDeviceFloppy, IconAdjustmentsHorizontal, IconX, IconChevronUp, IconPin, IconPinFilled,
} from '@tabler/icons-react'
import type { AudioSourceMode, ParsedMidi, PianoQuality, SyncMap } from '../lib/types'
import { canUseOriginalAudio, normalizeAudioSource } from '../lib/store'
import {
  cloneSettings, cssColor, DEFAULT_EXPORT_SETTINGS, DEFAULT_VISUAL_SETTINGS, fromHexInput, toHexInput,
  TRIFLE_CHANNEL_COLORS, type ExportSettings, type VisualSettings,
} from '../lib/visualizer/settings'
import { TrifleRenderer, type StageAssets } from '../lib/visualizer/renderer'
import { PlaybackEngine } from '../lib/visualizer/playback'
import { effectiveSongDuration } from '../lib/visualizer/pianoTimeline'
import { WebMidiOut } from '../lib/visualizer/webMidi'
import { decodeAudioBufferForExport, encoderSupport, exportFrameCount, exportWaterfallVideo, sliceAudioBuffer } from '../lib/visualizer/export'
import { PianoSampleStatusLine } from './PianoSampleStatusLine'
import { ScoreView, type ScoreViewHandle } from './ScoreView'

interface WaterfallStageProps {
  song: ParsedMidi
  sourceUrl: string | null
  sourceKind: 'audio' | 'video' | 'midi' | null
  audioSource: AudioSourceMode
  onAudioSourceChange: (next: AudioSourceMode) => void
  pianoQuality: PianoQuality
  onPianoQualityChange: (quality: PianoQuality) => void
  sourceFile: Blob | null
  sourceName: string
  title: string
  clipStart?: number
  clipEnd?: number | null
  musicxml?: string
  sync?: SyncMap
  settings: VisualSettings
  onSettingsChange: (settings: VisualSettings) => void
  onSaveMidi?: () => void
  midiExportLabel?: string
  uiHidden?: boolean
  onUiHiddenChange?: (hidden: boolean) => void
}

function SliderSetting({ label, value, min, max, step = 0.01, onChange, unit }: {
  label: string; value: number; min: number; max: number; step?: number; onChange: (v: number) => void; unit?: string
}) {
  return (
    <div className="inspector-slider">
      <div className="inspector-slider-head"><span>{label}</span><span className="mono">{Number.isInteger(step) ? value : value.toFixed(2)}{unit ?? ''}</span></div>
      <Slider min={min} max={max} step={step} value={value} onChange={onChange} size="xs" color="felt" />
    </div>
  )
}

function SwitchSetting({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return <Switch label={label} checked={checked} onChange={(e) => onChange(e.currentTarget.checked)} size="xs" color="felt" />
}

function formatTime(t: number): string {
  if (!Number.isFinite(t)) return '00:00.00'
  const m = Math.floor(t / 60)
  const s = t - m * 60
  return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`
}

type InspectorSection = 'notes' | 'keyboard' | 'contact' | 'glow' | 'background' | 'score' | 'audio' | 'export'

export function WaterfallStage({
  song, sourceUrl, sourceKind, audioSource, onAudioSourceChange, pianoQuality, onPianoQualityChange, sourceFile, sourceName, title, clipStart = 0, clipEnd = null, musicxml, sync,
  settings, onSettingsChange, onSaveMidi, midiExportLabel = '导出当前 MIDI', uiHidden: uiHiddenProp, onUiHiddenChange,
}: WaterfallStageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const scoreRef = useRef<ScoreViewHandle>(null)
  const mediaRef = useRef<HTMLMediaElement>(null)
  const bgImageRef = useRef<HTMLImageElement>(null)
  const bgVideoRef = useRef<HTMLVideoElement>(null)
  const engineRef = useRef<PlaybackEngine | null>(null)
  const rendererRef = useRef(new TrifleRenderer())
  const webMidiRef = useRef(new WebMidiOut())
  const rafRef = useRef(0)
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null)
  const stageSizeRef = useRef({ width: 0, height: 0, dpr: 1 })
  const timeLabelRef = useRef<HTMLSpanElement>(null)
  const timeRangeRef = useRef<HTMLInputElement>(null)
  const transportDockRef = useRef<HTMLDivElement>(null)
  const dirtyCanvasRef = useRef(true)
  const lastScoreSyncRef = useRef(0)
  const lastClockSyncRef = useRef(0)
  const lastBgVideoSyncRef = useRef(0)
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const playingRef = useRef(false)
  const audioSourceRef = useRef(audioSource)
  audioSourceRef.current = audioSource
  const pianoQualityRef = useRef(pianoQuality)
  pianoQualityRef.current = pianoQuality
  const appliedAudioSourceRef = useRef<AudioSourceMode>(audioSource)
  const [playing, setPlaying] = useState(false)
  const [localHiddenUi, setLocalHiddenUi] = useState(false)
  const hiddenUi = uiHiddenProp !== undefined ? uiHiddenProp : localHiddenUi
  const setHiddenUi = (next: boolean) => {
    if (onUiHiddenChange) onUiHiddenChange(next)
    else setLocalHiddenUi(next)
  }
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [dockPinned, setDockPinned] = useState(false)
  const [scrubbing, setScrubbing] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const bgImageUrlRef = useRef('')
  const bgVideoUrlRef = useRef('')
  const loopActiveRef = useRef(false)
  const renderOnceRef = useRef<() => void>(() => undefined)
  const startLoopRef = useRef<() => void>(() => undefined)
  const stopLoopRef = useRef<() => void>(() => undefined)
  const totalDuration = useMemo(() => Math.max(effectiveSongDuration(song), sync?.duration ?? 0), [song, sync?.duration])
  const songDurationRef = useRef(totalDuration)
  songDurationRef.current = totalDuration
  const [exporting, setExporting] = useState(false)
  const [exportProgress, setExportProgress] = useState(0)
  const [exportMessage, setExportMessage] = useState('')
  const [exportSettings, setExportSettings] = useState<ExportSettings>(() => ({ ...DEFAULT_EXPORT_SETTINGS, startSeconds: 0, endSeconds: Math.min(totalDuration, 30) }))
  const [bgImageUrl, setBgImageUrl] = useState('')
  const [bgVideoUrl, setBgVideoUrl] = useState('')
  const [midiEnabled, setMidiEnabled] = useState(false)
  const [midiName, setMidiName] = useState('')
  const [exportAbort, setExportAbort] = useState<AbortController | null>(null)
  const canUseOriginal = canUseOriginalAudio(sourceKind, sourceUrl)
  const effectiveAudioSource = normalizeAudioSource(audioSource, sourceKind, sourceUrl)
  const setPlayingState = (value: boolean) => { playingRef.current = value; setPlaying(value) }

  const update = (mutator: (draft: VisualSettings) => void) => {
    const next = cloneSettings(settings)
    mutator(next)
    onSettingsChange(next)
  }

  useEffect(() => {
    const engine = new PlaybackEngine()
    engine.setPianoQuality(pianoQualityRef.current)
    engineRef.current = engine
    return () => { cancelAnimationFrame(rafRef.current); engine.dispose(); webMidiRef.current.dispose(); engineRef.current = null }
  }, [])
  useEffect(() => {
    engineRef.current?.setPianoQuality(pianoQuality)
  }, [pianoQuality])

  useEffect(() => {
    const engine = engineRef.current
    if (!engine) return
    const useOriginal = normalizeAudioSource(audioSourceRef.current, sourceKind, sourceUrl) === 'original'
    engine.setSong(song)
    engine.setMedia(mediaRef.current, sourceUrl, settingsRef.current.audio.offsetSeconds, useOriginal, clipStart, clipEnd)
    engine.setDuration(totalDuration)
    webMidiRef.current.setSong(song)
    appliedAudioSourceRef.current = audioSourceRef.current
    stopLoopRef.current()
    setPlayingState(false)
    syncTimeDom(0)
    dirtyCanvasRef.current = true
    renderOnceRef.current()
    setExportSettings((e) => ({ ...e, startSeconds: 0, endSeconds: Math.min(totalDuration, 30) }))
  }, [song, sourceUrl, sourceKind, clipStart, clipEnd])

  useEffect(() => {
    engineRef.current?.setDuration(totalDuration)
    syncTimeDom(engineRef.current?.getTime() ?? 0)
  }, [totalDuration])

  useEffect(() => {
    engineRef.current?.setMediaOffset(settings.audio.offsetSeconds)
  }, [settings.audio.offsetSeconds])

  useEffect(() => {
    const engine = engineRef.current
    if (!engine || appliedAudioSourceRef.current === audioSource) return
    appliedAudioSourceRef.current = audioSource
    const wasPlaying = engine.isPlaying()
    const position = engine.getTime()
    const useOriginal = normalizeAudioSource(audioSource, sourceKind, sourceUrl) === 'original'
    engine.setMedia(mediaRef.current, sourceUrl, settingsRef.current.audio.offsetSeconds, useOriginal, clipStart, clipEnd)
    engine.setDuration(totalDuration)
    engine.seek(position)
    if (wasPlaying) { engine.play(); startLoopRef.current() }
    setPlayingState(wasPlaying)
    syncTimeDom(position)
    dirtyCanvasRef.current = true
    renderOnceRef.current()
    webMidiRef.current.reset(song, position)
  }, [audioSource, sourceKind, sourceUrl, song, clipStart, clipEnd])

  useEffect(() => {
    if (!bgImageUrl) return
    const img = new Image()
    img.onload = () => { if (bgImageRef.current) { bgImageRef.current.src = bgImageUrl; dirtyCanvasRef.current = true } }
    img.src = bgImageUrl
  }, [bgImageUrl])

  const syncTimeDom = (t: number) => {
    const dur = songDurationRef.current
    const clamped = Math.max(0, Math.min(dur || 0, t))
    if (timeLabelRef.current) timeLabelRef.current.textContent = formatTime(clamped)
    const range = timeRangeRef.current
    if (range) {
      range.max = String(Math.max(0.01, dur || 0))
      range.value = String(clamped)
      range.setAttribute('aria-valuetext', formatTime(clamped))
      const progress = dur > 0 ? Math.max(0, Math.min(100, (clamped / dur) * 100)) : 0
      range.style.setProperty('--range-progress', `${progress.toFixed(2)}%`)
    }
  }

  useEffect(() => {
    dirtyCanvasRef.current = true
    renderOnceRef.current()
  }, [settings, song, bgImageUrl, bgVideoUrl, sourceKind, sourceUrl])

  useEffect(() => () => {
    if (bgImageUrlRef.current) URL.revokeObjectURL(bgImageUrlRef.current)
    if (bgVideoUrlRef.current) URL.revokeObjectURL(bgVideoUrlRef.current)
  }, [])

  useEffect(() => {
    const onFs = () => setIsFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen()
      } else {
        const target = (stageRef.current?.closest('.piano-app') as HTMLElement | null) ?? stageRef.current
        await target?.requestFullscreen?.()
      }
    } catch { /* user rejected */ }
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const inInput = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
      if (event.key === 'Escape') {
        if (inspectorOpen) { setInspectorOpen(false); return }
        if (hiddenUi) { setHiddenUi(false); return }
        return
      }
      if (inInput) return
      if (event.code === 'Space') { event.preventDefault(); togglePlay() }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); seek((engineRef.current?.getTime() ?? 0) - 5) }
      else if (event.key === 'ArrowRight') { event.preventDefault(); seek((engineRef.current?.getTime() ?? 0) + 5) }
      else if (event.key === 'Home') { event.preventDefault(); seek(0) }
      else if (event.key === 'h' || event.key === 'H') { event.preventDefault(); setInspectorOpen(false); setHiddenUi(!hiddenUi) }
      else if (event.key === 'f' || event.key === 'F') { event.preventDefault(); void toggleFullscreen() }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [inspectorOpen, hiddenUi, song])

  useEffect(() => {
    const canvas = canvasRef.current
    const host = stageRef.current
    if (!canvas || !host) return
    const resize = () => {
      const rect = host.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const maxPixels = 3_600_000
      const rawDpr = Math.min(2, window.devicePixelRatio || 1)
      const area = Math.max(1, rect.width * rect.height)
      const dpr = Math.max(1, Math.min(rawDpr, Math.sqrt(maxPixels / area)))
      const pixelWidth = Math.max(320, Math.round(rect.width * dpr))
      const pixelHeight = Math.max(200, Math.round(rect.height * dpr))
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth
        canvas.height = pixelHeight
      }
      canvas.style.width = `${rect.width}px`
      canvas.style.height = `${rect.height}px`
      ctxRef.current = canvas.getContext('2d')
      stageSizeRef.current = { width: rect.width, height: rect.height, dpr }
      dirtyCanvasRef.current = true
      renderOnceRef.current()
      scoreRef.current?.resize()
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(host)
    return () => { observer.disconnect(); ctxRef.current = null }
  }, [])

  useEffect(() => {
    const renderFrame = (now: number, forceCanvas = false) => {
      const engine = engineRef.current
      if (!engine) return false
      const t = engine.tick()
      const playingNow = engine.isPlaying()
      if (playingRef.current && !playingNow) {
        setPlayingState(false)
        dirtyCanvasRef.current = true
        lastScoreSyncRef.current = 0
        syncTimeDom(t)
      }
      const { width: w, height: h, dpr } = stageSizeRef.current
      const ctx = ctxRef.current
      const s = settingsRef.current
      if (ctx && w > 0 && h > 0 && (forceCanvas || playingNow || dirtyCanvasRef.current)) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        const assets: StageAssets = {
          backgroundImage: bgImageRef.current?.src ? bgImageRef.current : null,
          backgroundVideo: bgVideoRef.current?.src ? bgVideoRef.current : (sourceKind === 'video' ? mediaRef.current as HTMLVideoElement : null),
        }
        rendererRef.current.drawWaterfall(ctx, w, h, song, t, s, assets, { live: true })
        dirtyCanvasRef.current = false
      }
      if (forceCanvas || playingNow || now - lastScoreSyncRef.current >= 16) {
        scoreRef.current?.setTime(t)
        lastScoreSyncRef.current = now
      }
      webMidiRef.current.tick(song, t, playingNow)
      const bgVideo = bgVideoRef.current
      if (bgVideo && bgVideo.src) {
        if (forceCanvas || now - lastBgVideoSyncRef.current >= 50) {
          lastBgVideoSyncRef.current = now
          const target = Math.max(0, t + s.background.video.offsetSeconds)
          if (s.background.video.loop && bgVideo.duration > 0) bgVideo.currentTime = target % bgVideo.duration
          else if (Math.abs(bgVideo.currentTime - target) > 0.12) bgVideo.currentTime = Math.min(target, bgVideo.duration || target)
        }
        if (playingNow) {
          if (bgVideo.paused) void bgVideo.play().catch(() => undefined)
        } else if (!bgVideo.paused) {
          bgVideo.pause()
        }
      }
      if (forceCanvas || now - lastClockSyncRef.current >= 50) {
        lastClockSyncRef.current = now
        syncTimeDom(t)
      }
      return playingNow
    }

    const stopLoop = () => {
      loopActiveRef.current = false
      if (rafRef.current) { cancelAnimationFrame(rafRef.current); rafRef.current = 0 }
    }

    const tick = (now: number) => {
      rafRef.current = 0
      const keepGoing = renderFrame(now, false)
      if (keepGoing && loopActiveRef.current) {
        rafRef.current = requestAnimationFrame(tick)
      } else {
        loopActiveRef.current = false
      }
    }

    const startLoop = () => {
      loopActiveRef.current = true
      if (!rafRef.current) rafRef.current = requestAnimationFrame(tick)
    }

    renderOnceRef.current = () => { renderFrame(performance.now(), true) }
    startLoopRef.current = startLoop
    stopLoopRef.current = stopLoop

    // Render initial static frame cleanly; stay idle when paused
    renderFrame(performance.now(), true)
    if (engineRef.current?.isPlaying()) startLoop()

    return () => { stopLoop() }
  }, [song, sourceKind])

  const togglePlay = () => {
    const engine = engineRef.current
    if (!engine) return
    if (engine.isPlaying()) {
      engine.pause()
      stopLoopRef.current()
      const position = engine.getTime()
      setPlayingState(false)
      dirtyCanvasRef.current = true
      lastScoreSyncRef.current = 0
      lastClockSyncRef.current = 0
      syncTimeDom(position)
      renderOnceRef.current()
      webMidiRef.current.reset(song, position)
    } else {
      dirtyCanvasRef.current = true
      engine.play()
      setPlayingState(true)
      startLoopRef.current()
    }
  }
  const stop = () => {
    stopLoopRef.current()
    engineRef.current?.stop()
    setPlayingState(false)
    dirtyCanvasRef.current = true
    lastScoreSyncRef.current = 0
    lastClockSyncRef.current = 0
    syncTimeDom(0)
    scoreRef.current?.setTime(0)
    renderOnceRef.current()
    webMidiRef.current.reset(song, 0)
  }
  const seek = (value: number) => {
    const clamped = Math.max(0, Math.min(totalDuration, value))
    engineRef.current?.seek(clamped)
    dirtyCanvasRef.current = true
    lastScoreSyncRef.current = 0
    lastClockSyncRef.current = 0
    syncTimeDom(clamped)
    scoreRef.current?.setTime(clamped)
    renderOnceRef.current()
    webMidiRef.current.reset(song, clamped)
  }

  const toggleMidi = async () => {
    if (midiEnabled) { webMidiRef.current.disable(); setMidiEnabled(false); setMidiName(''); return }
    try {
      await webMidiRef.current.enable()
      setMidiEnabled(true)
      setMidiName(webMidiRef.current.outputName)
    } catch (error) {
      notifications.show({ color: 'red', title: 'Web MIDI 不可用', message: error instanceof Error ? error.message : String(error) })
    }
  }

  const chooseBackgroundImage = (file?: File) => {
    if (!file) return
    if (bgImageUrlRef.current) URL.revokeObjectURL(bgImageUrlRef.current)
    const url = URL.createObjectURL(file)
    bgImageUrlRef.current = url
    setBgImageUrl(url)
    update((d) => { d.background.type = 'image'; d.background.imageName = file.name })
  }
  const chooseBackgroundVideo = (file?: File) => {
    if (!file) return
    if (bgVideoUrlRef.current) URL.revokeObjectURL(bgVideoUrlRef.current)
    const url = URL.createObjectURL(file)
    bgVideoUrlRef.current = url
    setBgVideoUrl(url)
    update((d) => { d.background.type = 'video'; d.background.video.name = file.name })
  }

  const resetSection = (section: InspectorSection) => {
    if (section === 'export') {
      setExportSettings({ ...DEFAULT_EXPORT_SETTINGS, startSeconds: 0, endSeconds: Math.min(totalDuration, 30) })
      return
    }
    const next = cloneSettings(settings)
    if (section === 'notes') {
      next.lookAheadSeconds = DEFAULT_VISUAL_SETTINGS.lookAheadSeconds
      next.colorMode = DEFAULT_VISUAL_SETTINGS.colorMode
      next.channelColors = cloneSettings(DEFAULT_VISUAL_SETTINGS.channelColors)
      next.trackColors = cloneSettings(DEFAULT_VISUAL_SETTINGS.trackColors)
      next.note = cloneSettings(DEFAULT_VISUAL_SETTINGS.note)
    } else if (section === 'keyboard') {
      next.firstPitch = DEFAULT_VISUAL_SETTINGS.firstPitch
      next.lastPitch = DEFAULT_VISUAL_SETTINGS.lastPitch
      next.keyboard = cloneSettings(DEFAULT_VISUAL_SETTINGS.keyboard)
      next.keyboardLights = cloneSettings(DEFAULT_VISUAL_SETTINGS.keyboardLights)
    } else if (section === 'contact') {
      next.contactLine = cloneSettings(DEFAULT_VISUAL_SETTINGS.contactLine)
    } else if (section === 'glow') {
      next.glow = cloneSettings(DEFAULT_VISUAL_SETTINGS.glow)
      next.particles = cloneSettings(DEFAULT_VISUAL_SETTINGS.particles)
    } else if (section === 'background') {
      next.background = cloneSettings(DEFAULT_VISUAL_SETTINGS.background)
      if (bgImageUrlRef.current) URL.revokeObjectURL(bgImageUrlRef.current)
      if (bgVideoUrlRef.current) URL.revokeObjectURL(bgVideoUrlRef.current)
      bgImageUrlRef.current = ''
      bgVideoUrlRef.current = ''
      setBgImageUrl('')
      setBgVideoUrl('')
    } else if (section === 'score') {
      next.score = cloneSettings(DEFAULT_VISUAL_SETTINGS.score)
      next.scoreMeasureOffset = DEFAULT_VISUAL_SETTINGS.scoreMeasureOffset
    } else if (section === 'audio') {
      next.audio = cloneSettings(DEFAULT_VISUAL_SETTINGS.audio)
      onAudioSourceChange('synth')
      onPianoQualityChange('fast')
    }
    onSettingsChange(next)
  }

  const resetButton = (section: InspectorSection, label: string) => (
    <div className="inspector-reset-row">
      <Button size="xs" variant="subtle" color="dark" leftSection={<IconRotateClockwise size={13} />} onClick={() => resetSection(section)} aria-label={`恢复${label}默认设置`}>恢复默认</Button>
    </div>
  )

  const runExport = async () => {
    if (exporting) return
    const total = exportFrameCount(exportSettings)
    if (!total) { notifications.show({ color: 'red', title: '导出区间无效', message: '结束时间需要大于开始时间。' }); return }
    setExporting(true); setExportProgress(0); setExportMessage('检查 WebCodecs 编码器')
    const controller = new AbortController(); setExportAbort(controller)
    try {
      const supported = await encoderSupport(exportSettings.encoder, exportSettings.width, exportSettings.height, exportSettings.fps)
      if (!supported) throw new Error(`当前设备/浏览器不支持 ${exportSettings.encoder.toUpperCase()} ${exportSettings.width}×${exportSettings.height}@${exportSettings.fps} 编码。`)
      let audioBuffer: AudioBuffer | null = null
      if (sourceFile && !(sourceFile instanceof File && sourceFile.type.startsWith('video/'))) {
        const decoded = await decodeAudioBufferForExport(sourceFile instanceof File ? sourceFile : new File([sourceFile], sourceName))
        if (decoded) {
          const origin = Number.isFinite(clipStart) ? Math.max(0, clipStart) : 0
          const clipLimit = clipEnd !== null && Number.isFinite(clipEnd) ? clipEnd : origin + totalDuration
          const from = Math.min(clipLimit, Math.max(origin, origin + exportSettings.startSeconds))
          const to = Math.min(clipLimit, Math.max(from, origin + exportSettings.endSeconds))
          audioBuffer = sliceAudioBuffer(decoded, from, to)
        }
      }
      const assets: StageAssets = {
        backgroundImage: bgImageRef.current?.src ? bgImageRef.current : null,
        backgroundVideo: bgVideoRef.current?.src ? bgVideoRef.current : null,
      }
      const scoreExportSource = settings.score.enabled && sync ? scoreRef.current?.getExportSource() : null
      const scoreOverlay = scoreExportSource && sync ? { sync, ...scoreExportSource } : null
      const blob = await exportWaterfallVideo({
        song, settings, assets, scoreOverlay, exportSettings, audioBuffer, signal: controller.signal,
        onProgress: (p) => { setExportProgress(p.frame / p.totalFrames); setExportMessage(p.message) },
      })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url; a.download = `${title || 'piano-bell'}.${exportSettings.encoder === 'vp9' || exportSettings.encoder === 'av1' ? 'webm' : 'mp4'}`
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000)
      notifications.show({ color: 'teal', title: '视频已导出', message: `${exportSettings.width}×${exportSettings.height} · ${exportSettings.fps} FPS` })
    } catch (error) {
      notifications.show({ color: 'red', title: '视频导出失败', message: error instanceof Error ? error.message : String(error) })
    } finally { setExporting(false); setExportAbort(null); setExportProgress(0) }
  }

  const channelColorEntries = useMemo(() => Array.from({ length: 16 }, (_, i) => [i, settings.channelColors[i] ?? TRIFLE_CHANNEL_COLORS[i]] as const), [settings.channelColors])
  const hasScoreSync = !!musicxml && !!sync
  const tempoBpm = Math.round(song.tempos?.[0]?.bpm ?? 120)
  const focusTransportControls = () => transportDockRef.current?.querySelector<HTMLButtonElement>('.waterfall-transport button')?.focus()

  return (
    <div className={`waterfall-layout ${hiddenUi ? 'ui-hidden' : ''}`}>
      <div className="waterfall-main">
        <div ref={stageRef} className="waterfall-stage">
          <canvas ref={canvasRef} className="waterfall-canvas" aria-label="钢琴瀑布流" />
          {sourceKind === 'video' && sourceUrl && <video ref={mediaRef as any} src={sourceUrl} preload="auto" playsInline className="media-proxy" />}
          {sourceKind === 'audio' && sourceUrl && <audio ref={mediaRef as any} src={sourceUrl} preload="auto" className="media-proxy" />}
          {(bgImageUrl || bgVideoUrl) && <div className="bg-assets-proxy" aria-hidden>{bgImageUrl && <img ref={bgImageRef} src={bgImageUrl} alt="" />}{bgVideoUrl && <video ref={bgVideoRef} src={bgVideoUrl} muted loop playsInline onLoadedData={() => { dirtyCanvasRef.current = true }} />}</div>}
          {settings.score.enabled && musicxml && (
            <div
              className={`waterfall-score ${settings.score.removeBackground ? 'transparent' : ''}`}
              style={{
                left: `${((1 - settings.score.width) / 2) * 100}%`,
                width: `${settings.score.width * 100}%`,
                top: `max(${hiddenUi || isFullscreen ? '14px' : '106px'}, ${settings.score.y * 100}%)`,
                opacity: Math.max(0.15, Math.min(1, settings.score.brightness)),
                ['--score-main-color' as any]: cssColor(settings.score.mainColor),
                ['--score-cursor-color' as any]: cssColor(settings.score.cursorColor),
              }}
            >
              <ScoreView
                ref={scoreRef}
                mode="strip"
                musicxml={musicxml}
                sync={sync}
                scoreSettings={settings.score}
                measureOffset={settings.scoreMeasureOffset}
              />
            </div>
          )}
          {hiddenUi && (
            <div className="show-ui-fab-wrap">
              <Tooltip label="显示界面 (H / Esc)">
                <ActionIcon className="show-ui-fab" variant="filled" color="dark" size="lg" radius="md" aria-label="显示界面" onClick={() => setHiddenUi(false)}>
                  <IconEye size={18} />
                </ActionIcon>
              </Tooltip>
            </div>
          )}
          {!hiddenUi && (
            <div className={`stage-top-actions ${isFullscreen ? 'is-fullscreen' : ''}`}>
              <Badge variant="light" color="teal" size="sm">{playing ? '播放中' : '已就绪'} · {sourceKind === 'midi' ? '内置钢琴' : sourceName}</Badge>
              <Group gap={4}>
                {!inspectorOpen && <Tooltip label="画面设置"><ActionIcon variant="subtle" color="gray" aria-label="打开画面设置" onClick={() => setInspectorOpen(true)}><IconAdjustmentsHorizontal size={17} /></ActionIcon></Tooltip>}
                <Tooltip label="隐藏界面 (H)"><ActionIcon variant="subtle" color="gray" aria-label="隐藏界面" onClick={() => { setInspectorOpen(false); setHiddenUi(true) }}><IconEyeOff size={17} /></ActionIcon></Tooltip>
                <Tooltip label={isFullscreen ? '退出全屏 (F)' : '全屏 (F)'}><ActionIcon variant="subtle" color="gray" aria-label={isFullscreen ? '退出全屏' : '全屏'} onClick={() => void toggleFullscreen()}>{isFullscreen ? <IconMinimize size={17} /> : <IconMaximize size={17} />}</ActionIcon></Tooltip>
              </Group>
            </div>
          )}
          {!hiddenUi && (
            <div
              ref={transportDockRef}
              className={`waterfall-transport-dock ${dockPinned ? 'is-pinned' : ''} ${scrubbing ? 'is-active' : ''}`}
              data-testid="waterfall-transport-dock"
            >
              <div className="waterfall-transport" role="region" aria-label="播放控制">
                <Group gap={6} wrap="nowrap" className="waterfall-transport-actions">
                  <ActionIcon size="lg" radius="xl" color="felt" variant="filled" onClick={togglePlay} aria-label={playing ? '暂停' : '播放'}>{playing ? <IconPlayerPause size={20} /> : <IconPlayerPlay size={20} />}</ActionIcon>
                  <ActionIcon size="lg" radius="xl" color="gray" variant="subtle" className="transport-secondary" onClick={stop} aria-label="停止"><IconPlayerStop size={18} /></ActionIcon>
                  <ActionIcon size="lg" radius="xl" color="gray" variant="subtle" className="transport-secondary" onClick={() => seek(0)} aria-label="回到开头"><IconRotateClockwise size={17} /></ActionIcon>
                </Group>
                <span ref={timeLabelRef} className="mono time-label time-current">{formatTime(0)}</span>
                <input
                  ref={timeRangeRef}
                  className="time-range waterfall-time-range"
                  type="range"
                  min={0}
                  max={Math.max(0.01, totalDuration)}
                  step={0.01}
                  defaultValue={0}
                  onPointerDown={() => setScrubbing(true)}
                  onPointerUp={() => setScrubbing(false)}
                  onPointerCancel={() => setScrubbing(false)}
                  onChange={(e) => seek(Number(e.currentTarget.value))}
                  aria-label="播放时间"
                />
                <span className="mono time-label time-duration">{formatTime(totalDuration)}</span>
                <Badge variant="outline" color="gray" size="sm" className="waterfall-transport-bpm">{tempoBpm} BPM</Badge>
                <Tooltip label={dockPinned ? '取消固定控制栏' : '固定控制栏'}>
                  <ActionIcon size="md" radius="xl" variant="subtle" color={dockPinned ? 'teal' : 'gray'} className="transport-secondary" aria-label={dockPinned ? '取消固定控制栏' : '固定控制栏'} onClick={() => setDockPinned((v) => !v)}>
                    {dockPinned ? <IconPinFilled size={15} /> : <IconPin size={15} />}
                  </ActionIcon>
                </Tooltip>
              </div>
              <button type="button" className="waterfall-transport-handle" aria-label="展开播放控制" onClick={() => { setDockPinned((v) => !v); focusTransportControls() }}>
                <IconChevronUp size={13} stroke={2.2} />
              </button>
            </div>
          )}
          {!hiddenUi && (
            <aside className={`waterfall-inspector ${inspectorOpen ? 'is-open' : ''}`} aria-label="画面设置" aria-hidden={!inspectorOpen} inert={!inspectorOpen}>
              <div className="inspector-title-row">
                <div className="inspector-title-head">
                  <div><h2>画面设置</h2></div>
                  <ActionIcon variant="subtle" color="dark" aria-label="关闭画面设置" onClick={() => setInspectorOpen(false)}><IconX size={18} /></ActionIcon>
                </div>
                <SegmentedControl size="xs" value={settings.colorMode} onChange={(v) => update((d) => { d.colorMode = v as any })} data={[{ label: '按通道', value: 'channel' }, { label: '按轨道', value: 'track' }]} />
              </div>
              <Accordion multiple defaultValue={['notes', 'keyboard', 'export']} variant="separated" chevronPosition="left" className="inspector-accordion">
            <Accordion.Item value="notes">
              <Accordion.Control>音符与配色</Accordion.Control>
              <Accordion.Panel>
                {resetButton('notes', '音符与配色')}
                <Stack gap="sm">
                  <SliderSetting label="同屏音符时长" value={settings.lookAheadSeconds} min={1} max={12} step={0.1} unit="s" onChange={(v) => update((d) => { d.lookAheadSeconds = v })} />
                  <SegmentedControl fullWidth size="xs" value={settings.note.shape} onChange={(v) => update((d) => { d.note.shape = v as any })} data={[{ label: '矩形', value: 'rectangle' }, { label: '圆角', value: 'rounded' }]} />
                  <SliderSetting label="圆角" value={settings.note.cornerRadius} min={0} max={32} step={1} onChange={(v) => update((d) => { d.note.cornerRadius = v })} />
                  <SliderSetting label="透明度" value={settings.note.opacity} min={0} max={1} step={0.01} onChange={(v) => update((d) => { d.note.opacity = v })} />
                  <SliderSetting label="亮度" value={settings.note.brightness} min={0} max={4} step={0.05} onChange={(v) => update((d) => { d.note.brightness = v })} />
                  <SwitchSetting label="启用音符发光" checked={settings.note.emissionEnabled} onChange={(v) => update((d) => { d.note.emissionEnabled = v })} />
                  <SliderSetting label="音符发光强度" value={settings.note.emission} min={0} max={8} step={0.1} onChange={(v) => update((d) => { d.note.emission = v })} />
                  <div className="channel-color-grid">{channelColorEntries.map(([i, color]) => <label key={i} title={`通道 ${i + 1}`}><span>{i + 1}</span><input type="color" value={toHexInput(color)} onChange={(e) => update((d) => { d.channelColors[i] = fromHexInput(e.currentTarget.value) })} /></label>)}</div>
                </Stack>
              </Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="keyboard">
              <Accordion.Control>键盘与灯光</Accordion.Control>
              <Accordion.Panel>
                {resetButton('keyboard', '键盘与灯光')}
                <Stack gap="sm">
                  <Group grow gap="xs"><NumberInput size="xs" label="最低音" min={0} max={Math.max(0, settings.lastPitch - 1)} value={settings.firstPitch} onChange={(v) => update((d) => { const n = Number(v); if (Number.isFinite(n)) d.firstPitch = Math.max(0, Math.min(d.lastPitch - 1, Math.round(n))) })} /><NumberInput size="xs" label="最高音" min={Math.min(127, settings.firstPitch + 1)} max={127} value={settings.lastPitch} onChange={(v) => update((d) => { const n = Number(v); if (Number.isFinite(n)) d.lastPitch = Math.min(127, Math.max(d.firstPitch + 1, Math.round(n))) })} /></Group>
                  <SliderSetting label="键盘纵向位置" value={settings.keyboard.y} min={0.4} max={0.98} step={0.005} onChange={(v) => update((d) => { d.keyboard.y = v })} />
                  <SliderSetting label="键盘高度" value={settings.keyboard.height} min={0.06} max={0.35} step={0.005} onChange={(v) => update((d) => { d.keyboard.height = v })} />
                  <Group grow><ColorInput size="xs" label="白键" value={toHexInput(settings.keyboard.whiteColor)} onChange={(v) => update((d) => { d.keyboard.whiteColor = fromHexInput(v) })} /><ColorInput size="xs" label="黑键" value={toHexInput(settings.keyboard.blackColor)} onChange={(v) => update((d) => { d.keyboard.blackColor = fromHexInput(v) })} /></Group>
                  <SwitchSetting label="启用琴键灯光" checked={settings.keyboardLights.keyboardEnabled} onChange={(v) => update((d) => { d.keyboardLights.keyboardEnabled = v })} />
                  <SwitchSetting label="起音闪烁" checked={settings.keyboardLights.hitEnabled} onChange={(v) => update((d) => { d.keyboardLights.hitEnabled = v })} />
                  <SliderSetting label="起音衰减" value={settings.keyboardLights.hitDecay} min={0.05} max={2} step={0.01} unit="s" onChange={(v) => update((d) => { d.keyboardLights.hitDecay = v })} />
                  <SliderSetting label="松键衰减" value={settings.keyboardLights.releaseDecay} min={0.05} max={2} step={0.01} unit="s" onChange={(v) => update((d) => { d.keyboardLights.releaseDecay = v })} />
                  <SwitchSetting label="近键增亮" checked={settings.keyboardLights.nearEnabled} onChange={(v) => update((d) => { d.keyboardLights.nearEnabled = v })} />
                  <SliderSetting label="近键强度" value={settings.keyboardLights.nearStrength} min={0} max={4} step={0.05} onChange={(v) => update((d) => { d.keyboardLights.nearStrength = v })} />
                  <SliderSetting label="近键距离" value={settings.keyboardLights.nearDistance} min={10} max={400} step={5} onChange={(v) => update((d) => { d.keyboardLights.nearDistance = v })} />
                  <SwitchSetting label="激活音符增亮" checked={settings.keyboardLights.activeNoteEnabled} onChange={(v) => update((d) => { d.keyboardLights.activeNoteEnabled = v })} />
                  <SliderSetting label="激活增亮强度" value={settings.keyboardLights.activeNoteStrength} min={0} max={4} step={0.05} onChange={(v) => update((d) => { d.keyboardLights.activeNoteStrength = v })} />
                  <SliderSetting label="范围光强度" value={settings.keyboardLights.keyLightStrength} min={0} max={3} step={0.05} onChange={(v) => update((d) => { d.keyboardLights.keyLightStrength = v })} />
                  <SliderSetting label="范围光半径" value={settings.keyboardLights.keyLightRadius} min={0.5} max={8} step={0.1} onChange={(v) => update((d) => { d.keyboardLights.keyLightRadius = v })} />
                  <SliderSetting label="键盘自发光" value={settings.keyboardLights.keyboardEmission} min={0} max={8} step={0.1} onChange={(v) => update((d) => { d.keyboardLights.keyboardEmission = v })} />
                  <SliderSetting label="起音发光" value={settings.keyboardLights.hitEmission} min={0} max={8} step={0.1} onChange={(v) => update((d) => { d.keyboardLights.hitEmission = v })} />
                </Stack>
              </Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="contact">
              <Accordion.Control>接触线与光带</Accordion.Control>
              <Accordion.Panel>
                {resetButton('contact', '接触线与光带')}
                <Stack gap="sm">
                  <SwitchSetting label="显示接触线" checked={settings.contactLine.lineEnabled} onChange={(v) => update((d) => { d.contactLine.lineEnabled = v })} />
                  <SwitchSetting label="显示光带" checked={settings.contactLine.haloEnabled} onChange={(v) => update((d) => { d.contactLine.haloEnabled = v })} />
                  <SwitchSetting label="跟随音符着色" checked={settings.contactLine.tintWithNotes} onChange={(v) => update((d) => { d.contactLine.tintWithNotes = v })} />
                  <SwitchSetting label="光带随接触线变色" checked={settings.contactLine.haloFollowsLine} onChange={(v) => update((d) => { d.contactLine.haloFollowsLine = v })} />
                  <Group grow><ColorInput size="xs" label="接触线颜色" value={toHexInput(settings.contactLine.lineColor)} onChange={(v) => update((d) => { d.contactLine.lineColor = fromHexInput(v) })} /><ColorInput size="xs" label="光带颜色" value={toHexInput(settings.contactLine.haloColor)} onChange={(v) => update((d) => { d.contactLine.haloColor = fromHexInput(v) })} /></Group>
                  <SliderSetting label="光带亮度" value={settings.contactLine.haloEmission} min={0} max={3} step={0.05} onChange={(v) => update((d) => { d.contactLine.haloEmission = v })} />
                  <SliderSetting label="线亮度" value={settings.contactLine.lineEmission} min={0} max={3} step={0.05} onChange={(v) => update((d) => { d.contactLine.lineEmission = v })} />
                  <SliderSetting label="触键增亮" value={settings.contactLine.lineContactBoost} min={0} max={4.8} step={0.05} onChange={(v) => update((d) => { d.contactLine.lineContactBoost = v })} />
                  <SliderSetting label="光带宽度" value={settings.contactLine.lineWidth} min={4} max={40} step={1} onChange={(v) => update((d) => { d.contactLine.lineWidth = v })} />
                  <SliderSetting label="波浪幅度" value={settings.contactLine.lineWave} min={0} max={6} step={0.1} onChange={(v) => update((d) => { d.contactLine.lineWave = v })} />
                  <SliderSetting label="线核心宽度" value={settings.contactLine.lineCoreWidth} min={0.5} max={10} step={0.1} onChange={(v) => update((d) => { d.contactLine.lineCoreWidth = v })} />
                </Stack>
              </Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="glow">
              <Accordion.Control>HDR 发光与粒子</Accordion.Control>
              <Accordion.Panel>
                {resetButton('glow', 'HDR 发光与粒子')}
                <Stack gap="sm">
                  <SwitchSetting label="启用 HDR Glow" checked={settings.glow.enabled} onChange={(v) => update((d) => { d.glow.enabled = v })} />
                  <SliderSetting label="Glow 强度" value={settings.glow.intensity} min={0} max={3} step={0.05} onChange={(v) => update((d) => { d.glow.intensity = v })} />
                  <SwitchSetting label="启用粒子 / 流线" checked={settings.particles.enabled} onChange={(v) => update((d) => { d.particles.enabled = v })} />
                  <SliderSetting label="每秒粒子数" value={settings.particles.amount} min={8} max={128} step={1} onChange={(v) => update((d) => { d.particles.amount = v })} />
                  <SliderSetting label="粒子寿命" value={settings.particles.lifetime} min={0.2} max={4} step={0.05} unit="s" onChange={(v) => update((d) => { d.particles.lifetime = v })} />
                  <SliderSetting label="粒子速度" value={settings.particles.speed} min={30} max={400} step={5} onChange={(v) => update((d) => { d.particles.speed = v })} />
                  <SliderSetting label="粒子尺寸" value={settings.particles.size} min={1} max={12} step={0.1} onChange={(v) => update((d) => { d.particles.size = v })} />
                  <SliderSetting label="粒子发光" value={settings.particles.emission} min={0} max={4} step={0.05} onChange={(v) => update((d) => { d.particles.emission = v })} />
                  <SliderSetting label="湍流强度" value={settings.particles.turbulence} min={0} max={2} step={0.05} onChange={(v) => update((d) => { d.particles.turbulence = v })} />
                  <SwitchSetting label="粒子光束" checked={settings.particles.beam} onChange={(v) => update((d) => { d.particles.beam = v })} />
                  <SwitchSetting label="流线曲线" checked={settings.particles.curves} onChange={(v) => update((d) => { d.particles.curves = v })} />
                  <SliderSetting label="粒子柔光" value={settings.particles.glow} min={0} max={3} step={0.05} onChange={(v) => update((d) => { d.particles.glow = v })} />
                  <SliderSetting label="柔光范围" value={settings.particles.glowRadius} min={1} max={5} step={0.1} onChange={(v) => update((d) => { d.particles.glowRadius = v })} />
                  <SliderSetting label="整体弯曲" value={settings.particles.flowStrength} min={0} max={3} step={0.05} onChange={(v) => update((d) => { d.particles.flowStrength = v })} />
                  <SliderSetting label="聚团程度" value={settings.particles.densityVariation} min={0} max={1} step={0.02} onChange={(v) => update((d) => { d.particles.densityVariation = v })} />
                  <SliderSetting label="流线长度" value={settings.particles.curveLength} min={0.2} max={1.2} step={0.02} onChange={(v) => update((d) => { d.particles.curveLength = v })} />
                  <SliderSetting label="流线亮度" value={settings.particles.curveStrength} min={0} max={2} step={0.05} onChange={(v) => update((d) => { d.particles.curveStrength = v })} />
                  <SliderSetting label="流线粗细" value={settings.particles.curveWidth} min={1} max={14} step={0.5} onChange={(v) => update((d) => { d.particles.curveWidth = v })} />
                  <SliderSetting label="左右扩散" value={settings.particles.lateralSpread} min={0} max={3} step={0.05} onChange={(v) => update((d) => { d.particles.lateralSpread = v })} />
                  <SliderSetting label="流线扰动" value={settings.particles.curveDeformation} min={0} max={1.5} step={0.05} onChange={(v) => update((d) => { d.particles.curveDeformation = v })} />
                  <SliderSetting label="流线出现概率" value={settings.particles.curveChance} min={0} max={1} step={0.02} onChange={(v) => update((d) => { d.particles.curveChance = v })} />
                  <SliderSetting label="流线发光" value={settings.particles.curveEmission} min={0} max={4} step={0.05} onChange={(v) => update((d) => { d.particles.curveEmission = v })} />
                  <SliderSetting label="流线柔光" value={settings.particles.curveGlow} min={0} max={3} step={0.05} onChange={(v) => update((d) => { d.particles.curveGlow = v })} />
                </Stack>
              </Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="background">
              <Accordion.Control>背景：纯色 / 渐变 / 图片 / 视频</Accordion.Control>
              <Accordion.Panel>
                {resetButton('background', '背景与素材')}
                <Stack gap="sm">
                  <SegmentedControl fullWidth size="xs" value={settings.background.type} onChange={(v) => update((d) => { d.background.type = v as any })} data={[{ label: '纯色', value: 'solid' }, { label: '渐变', value: 'gradient' }, { label: '图片', value: 'image' }, { label: '视频', value: 'video' }]} />
                  {settings.background.type === 'gradient' && <SegmentedControl fullWidth size="xs" value={settings.background.gradient} onChange={(v) => update((d) => { d.background.gradient = v as any })} data={[{ label: '纵向', value: 'vertical' }, { label: '横向', value: 'horizontal' }]} />}
                  <Group grow><ColorInput size="xs" label="主色" value={toHexInput(settings.background.color)} onChange={(v) => update((d) => { d.background.color = fromHexInput(v) })} />{settings.background.type === 'gradient' && <ColorInput size="xs" label="终点色" value={toHexInput(settings.background.endColor)} onChange={(v) => update((d) => { d.background.endColor = fromHexInput(v) })} />}</Group>
                  <SliderSetting label="背景不透明度" value={settings.background.opacity} min={0} max={1} step={0.01} onChange={(v) => update((d) => { d.background.opacity = v })} />
                  <SliderSetting label="背景亮度" value={settings.background.brightness} min={0} max={2} step={0.02} onChange={(v) => update((d) => { d.background.brightness = v })} />
                  <SliderSetting label="背景模糊" value={settings.background.blur} min={0} max={40} step={0.5} onChange={(v) => update((d) => { d.background.blur = v })} />
                  <SegmentedControl fullWidth size="xs" value={settings.background.fit} onChange={(v) => update((d) => { d.background.fit = v as any })} data={[{ label: 'Contain', value: 'contain' }, { label: 'Cover', value: 'cover' }]} />
                  <Group grow>
                    <Button component="label" size="xs" variant="default" leftSection={<IconPhoto size={14} />}>背景图片<input hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => chooseBackgroundImage(e.currentTarget.files?.[0])} /></Button>
                    <Button component="label" size="xs" variant="default" leftSection={<IconVideo size={14} />}>背景视频<input hidden type="file" accept="video/mp4,video/mov,video/webm,video/mkv" onChange={(e) => chooseBackgroundVideo(e.currentTarget.files?.[0])} /></Button>
                  </Group>
                  <Text size="xs" c="dimmed">{settings.background.imageName || settings.background.video.name || '未选择外部背景素材'}</Text>
                  <SwitchSetting label="背景视频循环" checked={settings.background.video.loop} onChange={(v) => update((d) => { d.background.video.loop = v })} />
                  <SliderSetting label="背景视频偏移" value={settings.background.video.offsetSeconds} min={-10} max={10} step={0.05} unit="s" onChange={(v) => update((d) => { d.background.video.offsetSeconds = v })} />
                </Stack>
              </Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="score">
              <Accordion.Control disabled={!hasScoreSync}>曲谱同步{!hasScoreSync ? '（需 DuET）' : ''}</Accordion.Control>
              <Accordion.Panel>
                {resetButton('score', '曲谱同步')}
                <Stack gap="sm">
                  <SwitchSetting label="显示曲谱" checked={settings.score.enabled} onChange={(v) => update((d) => { d.score.enabled = v })} />
                  <SliderSetting label="曲谱宽度" value={settings.score.width} min={0.3} max={1} step={0.01} onChange={(v) => update((d) => { d.score.width = v })} />
                  <SliderSetting label="垂直位置" value={settings.score.y} min={0} max={0.55} step={0.005} onChange={(v) => update((d) => { d.score.y = v })} />
                  <SwitchSetting label="移除曲谱背景" checked={settings.score.removeBackground} onChange={(v) => update((d) => { d.score.removeBackground = v })} />
                  <Group grow><ColorInput size="xs" label="曲谱主色" value={toHexInput(settings.score.mainColor)} onChange={(v) => update((d) => { d.score.mainColor = fromHexInput(v) })} /><ColorInput size="xs" label="光标颜色" value={toHexInput(settings.score.cursorColor)} onChange={(v) => update((d) => { d.score.cursorColor = fromHexInput(v) })} /></Group>
                  <SliderSetting label="曲谱亮度" value={settings.score.brightness} min={0} max={5} step={0.05} onChange={(v) => update((d) => { d.score.brightness = v })} />
                  <SliderSetting label="光标亮度" value={settings.score.cursorBrightness} min={0} max={5} step={0.05} onChange={(v) => update((d) => { d.score.cursorBrightness = v })} />
                  <NumberInput size="xs" label="小节对齐偏移" min={-999} max={999} value={settings.scoreMeasureOffset} onChange={(v) => update((d) => { d.scoreMeasureOffset = Number(v) })} />
                </Stack>
              </Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="audio">
              <Accordion.Control>音频同步与 MIDI 输出</Accordion.Control>
              <Accordion.Panel>
                {resetButton('audio', '音频同步与 MIDI 输出')}
                <Stack gap="sm">
                  <div className="inspector-field-block">
                    <div className="inspector-slider-head"><span>音源</span><span className="mono">{effectiveAudioSource === 'original' ? '原音频' : 'MIDI 合成'}</span></div>
                    <SegmentedControl
                      fullWidth size="xs" color="felt" aria-label="播放音源"
                      value={effectiveAudioSource}
                      onChange={(value) => onAudioSourceChange(value as AudioSourceMode)}
                      data={[
                        { label: 'MIDI 合成', value: 'synth' },
                        { label: '原音频', value: 'original', disabled: !canUseOriginal },
                      ]}
                    />
                    {!canUseOriginal && <Text size="xs" c="dimmed">纯 MIDI 项目没有原音频，仅可使用 MIDI 合成。</Text>}
                  </div>
                  {effectiveAudioSource === 'synth' && (
                    <div className="inspector-field-block">
                      <div className="inspector-slider-head"><span>钢琴音质</span><span className="mono">{pianoQuality === 'high' ? '16 层' : '8 层'}</span></div>
                      <SegmentedControl
                        fullWidth size="xs" color="felt" aria-label="钢琴音质"
                        value={pianoQuality}
                        onChange={(value) => onPianoQualityChange(value as PianoQuality)}
                        data={[
                          { label: '快速 · 8 层', value: 'fast' },
                          { label: '高质量 · 16 层', value: 'high' },
                        ]}
                      />
                      <PianoSampleStatusLine compact />
                    </div>
                  )}
                  {effectiveAudioSource === 'original' && (
                    <SliderSetting label="音频偏移" value={settings.audio.offsetSeconds} min={-10} max={10} step={0.01} unit="s" onChange={(v) => update((d) => { d.audio.offsetSeconds = v })} />
                  )}
                  <Text size="xs" c="dimmed">源音频/视频：{sourceName || '无（MIDI 合成使用 Salamander Grand Piano V3）'}</Text>
                  <Button size="xs" variant={midiEnabled ? 'filled' : 'default'} color={midiEnabled ? 'felt' : undefined} onClick={toggleMidi}>{midiEnabled ? `关闭 Web MIDI · ${midiName}` : '启用 Web MIDI 输出'}</Button>
                  <Button size="xs" variant="default" leftSection={<IconDeviceFloppy size={14} />} onClick={onSaveMidi}>{midiExportLabel}</Button>
                </Stack>
              </Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="export">
              <Accordion.Control>视频导出（逐帧 WebCodecs）</Accordion.Control>
              <Accordion.Panel>
                {resetButton('export', '视频导出')}
                <Stack gap="sm">
                  <Group grow>
                    <Select size="xs" label="分辨率" value={`${exportSettings.width}x${exportSettings.height}`} onChange={(v) => { if (!v) return; const [w, h] = v.split('x').map(Number); setExportSettings((e) => ({ ...e, width: w, height: h })) }} data={[{ label: '1080p', value: '1920x1080' }, { label: '1440p', value: '2560x1440' }, { label: '4K', value: '3840x2160' }]} />
                    <Select size="xs" label="帧率" value={String(exportSettings.fps)} onChange={(v) => setExportSettings((e) => ({ ...e, fps: Number(v) || 30 }))} data={[{ label: '24 FPS', value: '24' }, { label: '30 FPS', value: '30' }, { label: '60 FPS', value: '60' }]} />
                  </Group>
                  <Group grow>
                    <Select size="xs" label="编码" value={exportSettings.encoder} onChange={(v) => setExportSettings((e) => ({ ...e, encoder: (v as any) || 'h264' }))} data={[{ label: 'H.264 / MP4', value: 'h264' }, { label: 'H.265 / MP4（设备支持）', value: 'h265' }, { label: 'VP9 / WebM', value: 'vp9' }, { label: 'AV1 / WebM', value: 'av1' }]} />
                    <Select size="xs" label="预设" value={exportSettings.preset} onChange={(v) => setExportSettings((e) => ({ ...e, preset: (v as any) || 'fast' }))} data={['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'].map((x) => ({ label: x, value: x }))} />
                  </Group>
                  <Group grow><NumberInput size="xs" label="CRF" min={0} max={51} value={exportSettings.crf} onChange={(v) => setExportSettings((e) => ({ ...e, crf: Number(v) }))} /><Select size="xs" label="音频码率" value={String(exportSettings.audioBitrateKbps)} onChange={(v) => setExportSettings((e) => ({ ...e, audioBitrateKbps: Number(v) as any }))} data={[128, 192, 256, 320].map((x) => ({ label: `${x} kbps`, value: String(x) }))} /></Group>
                  <Group grow><NumberInput size="xs" label="开始秒" min={0} max={totalDuration} value={exportSettings.startSeconds} onChange={(v) => setExportSettings((e) => ({ ...e, startSeconds: Number(v) || 0 }))} /><NumberInput size="xs" label="结束秒" min={0} max={totalDuration} value={exportSettings.endSeconds} onChange={(v) => setExportSettings((e) => ({ ...e, endSeconds: Number(v) || 0 }))} /></Group>
                  {exporting && <div><Progress value={exportProgress * 100} color="felt" size="sm" /><Text size="xs" mt={4}>{exportMessage}</Text></div>}
                  <Button color="felt" size="sm" leftSection={<IconDownload size={15} />} loading={exporting} onClick={runExport}>导出 {exportFrameCount(exportSettings)} 帧</Button>
                  {exporting && <Button size="xs" variant="subtle" color="gray" onClick={() => exportAbort?.abort()}>取消导出</Button>}
                </Stack>
              </Accordion.Panel>
            </Accordion.Item>
              </Accordion>
            </aside>
          )}
        </div>
      </div>
    </div>
  )
}
