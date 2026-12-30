import { useMediaQuery } from '@mantine/hooks'
import { VideoFollower } from '../lib/visualizer/videoTimeline'
import { PlaybackTools, SeekBar, usePlaybackRate, usePreviewVolume } from './PlaybackRate'
import { LiquidGlassBar } from './LiquidGlassBar'
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActionIcon, Badge, Button, ColorInput, Group, NumberInput, Progress, SegmentedControl,
  RangeSlider, Select, Slider, Stack, Switch, Text, TextInput, Tooltip,
} from '@mantine/core'
import { notifications } from '@mantine/notifications'
import {
  IconPlayerPause, IconPlayerPlay, IconPlayerStop, IconRotateClockwise, IconMaximize, IconMinimize,
  IconDeviceMobileRotated, IconEyeOff, IconEye, IconDownload, IconPhoto, IconVideo, IconDeviceFloppy, IconAdjustmentsHorizontal, IconX, IconChevronUp, IconPin, IconPinFilled,
} from '@tabler/icons-react'
import type { AudioSourceMode, ParsedMidi, PianoQuality, SyncMap } from '../lib/types'
import { canUseOriginalAudio, normalizeAudioSource } from '../lib/store'
import {
  cloneSettings, cssColor, DEFAULT_EXPORT_SETTINGS, DEFAULT_VISUAL_SETTINGS, fromHexInput, toHexInput,
  type ExportSettings, type VisualSettings,
} from '../lib/visualizer/settings'
import { TrifleRenderer, type StageAssets } from '../lib/visualizer/renderer'
import { PlaybackEngine } from '../lib/visualizer/playback'
import { effectiveSongDuration } from '../lib/visualizer/pianoTimeline'
import { measureIndexAtBeat, performanceTimeToScoreBeat, resolveScoreBars, scoreBeatToPerformanceTime } from '../lib/scoreSync'
import { WebMidiOut } from '../lib/visualizer/webMidi'
import { buildMetronomeBeats, type HandPlayMode } from '../lib/visualizer/practiceTools'
import { buildWaitGroups, isWaitGroupSatisfied, WebMidiIn, type MidiInputDevice, type WaitModeGroup } from '../lib/visualizer/webMidiIn'
import { encoderSupport, videoCapability, type VideoOptions, exportFrameCount, exportWaterfallVideo, VIDEO_LABELS, VIDEO_PRESETS } from '../lib/visualizer/export'
import { LOSSLESS_KBPS } from '../lib/visualizer/exportAudio'
import { PianoSampleStatusLine } from './PianoSampleStatusLine'
import type { ScoreViewHandle } from './ScoreView'
import { preloadScoreView } from '../lib/stagePreload'
const ScoreView = lazy(() => preloadScoreView().then((m) => ({ default: m.ScoreView })))

// Keep local selections across stage changes without persisting blob URLs.
const PITCH_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B']
function formatPitchLabel(pitch: number): string {
  const octave = Math.floor(pitch / 12) - 1
  return `${PITCH_NAMES[((pitch % 12) + 12) % 12]}${octave}`
}
// One-octave computer keyboard fallback (C4..C5) for Wait Mode without a USB-MIDI keyboard
const COMPUTER_KEY_TO_PITCH: Record<string, number> = {
  KeyA: 60, KeyW: 61, KeyS: 62, KeyE: 63, KeyD: 64, KeyF: 65, KeyT: 66,
  KeyG: 67, KeyY: 68, KeyH: 69, KeyU: 70, KeyJ: 71, KeyK: 72,
}

const externalVideos = new WeakMap<Blob | ParsedMidi, File>()
function prefersSource(settings: VisualSettings) {
  const video = settings.background.video
  return video.source === 'input' || (!video.source && !video.name)
}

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
  chordsPending?: boolean
  canSplitHandSolo?: boolean
  musicxml?: string
  sync?: SyncMap
  settings: VisualSettings
  onSettingsChange: (settings: VisualSettings) => void
  onSaveMidi?: () => void
  midiExportLabel?: string
  uiHidden?: boolean
  onUiHiddenChange?: (hidden: boolean) => void
  overlayOpen?: boolean
  onExportingChange?: (exporting: boolean) => void
  onBack?: () => void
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

const codecs = Object.keys(VIDEO_LABELS) as ExportSettings['encoder'][]

type InspectorSection = 'background' | 'score' | 'audio' | 'export'

// Keep the expensive first-frame check off the playback and editing paths.
function EncoderHint({ options, playing }: { options: VideoOptions; playing: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [status, setStatus] = useState<'waiting' | 'checking' | 'ready' | 'unsupported' | 'failed'>('waiting')
  useEffect(() => {
    let inView = false
    const syncVisibility = () => setVisible(inView && !document.hidden)
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting
      syncVisibility()
    })
    observer.observe(ref.current!)
    document.addEventListener('visibilitychange', syncVisibility)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', syncVisibility)
    }
  }, [])
  const { encoder, width, height, fps, preset } = options
  useEffect(() => {
    if (!visible || playing) {
      setStatus(old => old === 'checking' ? 'waiting' : old)
      return
    }
    let cancelled = false
    let timer = window.setTimeout(async () => {
      const config = { encoder, width, height, fps, preset }
      if (document.hidden) return
      const possible = await videoCapability(config).catch(() => true)
      if (cancelled) return
      if (!possible) return setStatus('unsupported')
      timer = window.setTimeout(async () => {
        if (document.hidden) return
        setStatus('checking')
        const ok = await encoderSupport(config)
        if (!cancelled) setStatus(ok ? 'ready' : 'failed')
      }, 1000)
    }, 200)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [visible, playing, encoder, width, height, fps, preset])
  const messages = {
    waiting: playing ? '暂停播放后自动检测' : '等待自动检测，可直接点击导出',
    checking: '正在验证编码…',
    ready: '当前视频设置已验证',
    unsupported: '当前设置不支持，请更换编码或降低分辨率',
    failed: '试编失败，可更换编码或点击导出重试',
  }
  return <Text ref={ref} size="xs" role="status"
    c={status === 'ready' ? 'teal' : status === 'failed' || status === 'unsupported' ? 'red' : 'dimmed'}>
    {messages[status]}
  </Text>
}

export function WaterfallStage({
  song, sourceUrl, sourceKind, audioSource, onAudioSourceChange, pianoQuality, onPianoQualityChange, sourceFile, sourceName, title, clipStart = 0, clipEnd = null, musicxml, sync,
  settings, onSettingsChange, onSaveMidi, midiExportLabel = '导出当前 MIDI', uiHidden: uiHiddenProp, onUiHiddenChange,
  chordsPending, canSplitHandSolo = false, overlayOpen = false, onExportingChange, onBack,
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
  const webMidiInRef = useRef(new WebMidiIn())
  const [handMode, setHandMode] = useState<HandPlayMode>('both')
  const [metronomeOn, setMetronomeOn] = useState(false)
  const [loopEnabled, setLoopEnabled] = useState(false)
  const [loopStartBar, setLoopStartBar] = useState(1)
  const [loopEndBar, setLoopEndBar] = useState(4)
  const [waitMode, setWaitMode] = useState(false)
  const [waitingPitches, setWaitingPitches] = useState<number[]>([])
  const [midiInEnabled, setMidiInEnabled] = useState(false)
  const [midiInDevices, setMidiInDevices] = useState<MidiInputDevice[]>([])
  const [midiInDeviceId, setMidiInDeviceId] = useState<string | null>(null)
  const waitModeRef = useRef(false)
  waitModeRef.current = waitMode
  const waitIdxRef = useRef(0)
  const waitingGroupRef = useRef<WaitModeGroup | null>(null)
  const waitHitRef = useRef<Set<number>>(new Set())
  const livePressedRef = useRef<Set<number>>(new Set())
  const rafRef = useRef(0)
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null)
  const previewBudget = useRef(3_600_000)
  const resizePreview = useRef<() => void>(() => {})
  const stageSizeRef = useRef({ width: 0, height: 0, dpr: 1 })
  const timeLabelRef = useRef<HTMLSpanElement>(null)
  const timeRangeRef = useRef<HTMLInputElement>(null)
  const transportDockRef = useRef<HTMLDivElement>(null)
  const dirtyCanvasRef = useRef(true)
  const lastScoreSyncRef = useRef(0)
  const lastClockSyncRef = useRef(0)
  const follower = useRef(new VideoFollower())
  const jumpVideo = useRef(true)
  const resumeAfterDrag = useRef(false)
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const playingRef = useRef(false)
  const audioSourceRef = useRef(audioSource)
  audioSourceRef.current = audioSource
  const pianoQualityRef = useRef(pianoQuality)
  pianoQualityRef.current = pianoQuality
  const appliedAudioSourceRef = useRef<AudioSourceMode>(audioSource)
  const portrait = useMediaQuery(
    '(orientation: portrait) and (any-pointer: coarse), (orientation: portrait) and (max-width: 600px)',
    false, { getInitialValueInEffect: false },
  )
  const isTouch = useMediaQuery('(hover: none), (pointer: coarse)', false, { getInitialValueInEffect: false })
  const finePointer = useMediaQuery('(pointer: fine)', true, { getInitialValueInEffect: false })
  const [playing, setPlaying] = useState(false)
  const [localHiddenUi, setLocalHiddenUi] = useState(false)
  const hiddenUi = uiHiddenProp !== undefined ? uiHiddenProp : localHiddenUi
  const setHiddenUi = (next: boolean) => {
    if (onUiHiddenChange) onUiHiddenChange(next)
    else setLocalHiddenUi(next)
  }
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [dockPinned, setDockPinned] = useState(false)
  const [volume, setVolume] = usePreviewVolume()
  const [playbackRate, setPlaybackRate] = usePlaybackRate(song)
  const [scrubbing, setScrubbing] = useState(false)
  const [inspector, setInspector] = useState<'settings' | 'export' | null>(null)
  const [inspectorTab, setInspectorTab] = useState<'visual' | 'score' | 'audio' | 'practice'>('visual')
  const inspectorOpen = inspector !== null
  const settingsOpen = inspector === 'settings'
  const exportOpen = inspector === 'export'
  const panelTitle = exportOpen ? '视频导出' : '画面设置'
  const bgImageUrlRef = useRef('')
  const assetKey = sourceFile ?? song
  const loopActiveRef = useRef(false)
  const renderOnceRef = useRef<() => void>(() => undefined)
  const startLoopRef = useRef<() => void>(() => undefined)
  const stopLoopRef = useRef<() => void>(() => undefined)
  const shift = song.playbackShift ?? 0
  const totalDuration = useMemo(() => Math.max(effectiveSongDuration(song), sync?.duration ?? 0, (clipEnd ?? 0) - clipStart + shift), [song, sync?.duration, clipStart, clipEnd])
  const bars = useMemo(() => (sync ? resolveScoreBars(sync, musicxml) : []), [sync, musicxml])
  const songDurationRef = useRef(totalDuration)
  songDurationRef.current = totalDuration
  const hiddenUiRef = useRef(hiddenUi)
  hiddenUiRef.current = hiddenUi
  const hudMetaRef = useRef({ title, sync, bars, hasScore: !!musicxml && !!sync })
  hudMetaRef.current = { title, sync, bars, hasScore: !!musicxml && !!sync }
  const metronomeBeats = useMemo(() => buildMetronomeBeats(song, sync, bars), [song, sync, bars])
  const effectiveHandMode: HandPlayMode = canSplitHandSolo ? handMode : 'both'
  const waitGroups = useMemo(() => waitMode ? buildWaitGroups(song, effectiveHandMode, 0.045) : [], [waitMode, song, effectiveHandMode])
  const waitGroupsRef = useRef<WaitModeGroup[]>(waitGroups)
  waitGroupsRef.current = waitGroups
  const syncWaitIndex = (time: number) => {
    const groups = waitGroupsRef.current
    let idx = 0
    while (idx < groups.length && groups[idx].time < time - 0.015) idx += 1
    waitIdxRef.current = idx
    waitHitRef.current.clear()
    waitingGroupRef.current = null
    setWaitingPitches([])
  }
  useEffect(() => {
    setLoopStartBar(1)
    setLoopEndBar(Math.max(1, Math.min(4, bars.length || 4)))
    syncWaitIndex(engineRef.current?.getTime() ?? 0)
  }, [song, bars.length])
  useEffect(() => {
    if (!canSplitHandSolo && handMode !== 'both') setHandMode('both')
  }, [canSplitHandSolo, handMode])
  useEffect(() => {
    syncWaitIndex(engineRef.current?.getTime() ?? 0)
  }, [effectiveHandMode])
  const loopRange = useMemo(() => {
    if (!loopEnabled || !sync || bars.length < 2) return null
    const startIdx = Math.max(0, Math.min(bars.length - 1, loopStartBar - 1))
    const endIdx = Math.max(startIdx, Math.min(bars.length - 1, loopEndBar - 1))
    const startSec = scoreBeatToPerformanceTime(sync, bars[startIdx].startBeat, settings.scoreMeasureOffset, bars)
    const endSec = scoreBeatToPerformanceTime(sync, bars[endIdx].startBeat + bars[endIdx].lengthBeats, settings.scoreMeasureOffset, bars)
    return endSec > startSec + 0.15 ? { start: startSec, end: endSec } : null
  }, [loopEnabled, loopStartBar, loopEndBar, sync, bars, settings.scoreMeasureOffset])
  const [directSave, setDirectSave] = useState(false)
  const picker = typeof window !== 'undefined' && (window as Window & {
    showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>
  }).showSaveFilePicker
  const [exporting, setExporting] = useState(false)
  useEffect(() => {
    onExportingChange?.(exporting)
  }, [exporting, onExportingChange])
  useEffect(() => () => { onExportingChange?.(false) }, [onExportingChange])
  const [exportProgress, setExportProgress] = useState(0)
  const [exportMessage, setExportMessage] = useState('')
  const [exportSettings, setExportSettings] = useState<ExportSettings>(() => ({ ...DEFAULT_EXPORT_SETTINGS, startSeconds: 0, endSeconds: totalDuration }))
  const [bgImageUrl, setBgImageUrl] = useState('')
  const [externalFile, setExternalFile] = useState(() => externalVideos.get(assetKey))
  const [bgVideoUrl, setBgVideoUrl] = useState('')
  const [candidate, setCandidate] = useState<{ file: File; url: string } | null>(null)
  const ownedVideos = useRef(new Set<string>())
  const hasSourceVideo = sourceKind === 'video' && !!sourceUrl
  const useSourceVideo = hasSourceVideo && prefersSource(settings)
  const showExternal = settings.background.type === 'video' && !useSourceVideo
  const videoError = (source: boolean) => notifications.show({
    id: source ? 'source-playback-error' : 'background-playback-error', color: 'red',
    title: source ? '源视频无法播放' : '背景视频无法播放',
    message: '请检查视频是否完整，或改用浏览器支持的 MP4 / WebM 文件。可切换到其他背景。',
  })
  const redrawMedia = () => {
    dirtyCanvasRef.current = true
    if (!playingRef.current) renderOnceRef.current()
  }
  const localVideo = (file: File) => {
    const url = URL.createObjectURL(file)
    ownedVideos.current.add(url)
    return url
  }
  useEffect(() => {
    const saved = externalVideos.get(assetKey)
    setExternalFile(saved)
    setBgVideoUrl(saved ? localVideo(saved) : '')
    setCandidate(null)
    return () => {
      for (const url of ownedVideos.current) URL.revokeObjectURL(url)
      ownedVideos.current.clear()
    }
  }, [assetKey])
  useEffect(() => {
    // The mount effect schedules a state update for a restored selection.
    if (!bgVideoUrl && externalFile && !candidate && externalVideos.get(assetKey) === externalFile) return
    for (const url of ownedVideos.current) {
      if (url === bgVideoUrl || url === candidate?.url) continue
      URL.revokeObjectURL(url)
      ownedVideos.current.delete(url)
    }
    if (!candidate) return
    const timer = setTimeout(() => { setCandidate(null); videoError(false) }, 20000)
    return () => clearTimeout(timer)
  }, [bgVideoUrl, candidate, externalFile, assetKey])
  useEffect(() => {
    jumpVideo.current = true
    follower.current.release()
  }, [settings.background.type, useSourceVideo, bgVideoUrl, sourceUrl])
  useEffect(() => { jumpVideo.current = true }, [settings.background.video.offsetSeconds, settings.background.video.loop, settings.audio.offsetSeconds])
  const [midiEnabled, setMidiEnabled] = useState(false)
  const [midiName, setMidiName] = useState('')
  const { width, height, fps, preset } = exportSettings
  const exportUnavailable = chordsPending && settings.score.enabled ? '正在分析和弦，请稍候' : typeof window === 'undefined' ? undefined
    : !window.isSecureContext ? '请通过 localhost 或 HTTPS 打开网页后导出。'
    : typeof VideoEncoder === 'undefined' ? '此浏览器没有可用的 WebCodecs 编码器。' : undefined
  const exportController = useRef<AbortController | null>(null)
  useEffect(() => () => exportController.current?.abort(), [song, sourceUrl])
  const lastFrame = Math.max(1, Math.ceil(totalDuration * fps - 1e-9))
  const rangeTime = (frame: number) => frame >= lastFrame ? totalDuration : frame / fps
  const trimRange: [number, number] = [
    Math.max(0, Math.min(lastFrame - 1, Math.round(exportSettings.startSeconds * fps))),
    Math.min(lastFrame, Math.ceil(exportSettings.endSeconds * fps - 1e-9)),
  ]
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
    engine.onMediaError = message => notifications.show({ color: 'red', title: '原声播放失败', message })
    engine.setPianoQuality(pianoQualityRef.current)
    engineRef.current = engine
    return () => { cancelAnimationFrame(rafRef.current); follower.current.release(); engine.dispose(); webMidiRef.current.dispose(); webMidiInRef.current.disable(); engineRef.current = null }
  }, [])
  useEffect(() => {
    engineRef.current?.setPianoQuality(pianoQuality)
  }, [pianoQuality])

  useEffect(() => {
    engineRef.current?.setPlaybackRate(playbackRate)
  }, [playbackRate])

  useEffect(() => { engineRef.current?.setVolume(volume) }, [volume])
  useEffect(() => { engineRef.current?.setHandMode(effectiveHandMode) }, [effectiveHandMode, song])
  useEffect(() => { engineRef.current?.setMetronome(metronomeOn, metronomeBeats) }, [metronomeOn, metronomeBeats])
  useEffect(() => { engineRef.current?.setLoopRange(loopRange?.start ?? null, loopRange?.end ?? null) }, [loopRange])
  useEffect(() => {
    if (!waitMode && waitingGroupRef.current) {
      waitingGroupRef.current = null
      waitHitRef.current.clear()
      setWaitingPitches([])
      dirtyCanvasRef.current = true
      renderOnceRef.current()
    } else if (waitMode) {
      syncWaitIndex(engineRef.current?.getTime() ?? 0)
    }
  }, [waitMode])

  useEffect(() => {
    const engine = engineRef.current
    if (!engine) return
    const useOriginal = normalizeAudioSource(audioSourceRef.current, sourceKind, sourceUrl) === 'original'
    engine.setSong(song)
    follower.current.release()
    jumpVideo.current = true
    engine.setMedia(mediaRef.current, sourceUrl, settingsRef.current.audio.offsetSeconds + shift, useOriginal, clipStart, clipEnd)
    engine.setDuration(totalDuration)
    webMidiRef.current.setSong(song)
    appliedAudioSourceRef.current = audioSourceRef.current
    stopLoopRef.current()
    setPlayingState(false)
    syncTimeDom(0)
    dirtyCanvasRef.current = true
    renderOnceRef.current()
    setExportSettings((e) => ({ ...e, startSeconds: 0, endSeconds: totalDuration }))
  }, [song, sourceUrl, sourceKind, clipStart, clipEnd])

  useEffect(() => {
    engineRef.current?.setDuration(totalDuration)
    setExportSettings(e => e.endSeconds > totalDuration || !e.endSeconds
      ? { ...e, startSeconds: 0, endSeconds: totalDuration } : e)
    syncTimeDom(engineRef.current?.getTime() ?? 0)
  }, [totalDuration])

  useEffect(() => {
    engineRef.current?.setMediaOffset(settings.audio.offsetSeconds + shift)
  }, [settings.audio.offsetSeconds, shift])

  useEffect(() => {
    const engine = engineRef.current
    if (!engine || appliedAudioSourceRef.current === audioSource) return
    appliedAudioSourceRef.current = audioSource
    const wasPlaying = engine.isPlaying()
    const position = engine.getTime()
    const useOriginal = normalizeAudioSource(audioSource, sourceKind, sourceUrl) === 'original'
    follower.current.release()
    jumpVideo.current = true
    engine.setMedia(mediaRef.current, sourceUrl, settingsRef.current.audio.offsetSeconds + shift, useOriginal, clipStart, clipEnd)
    engine.setDuration(totalDuration)
    engine.seek(position)
    if (wasPlaying) { engine.play(); startLoopRef.current() }
    setPlayingState(wasPlaying)
    syncTimeDom(position)
    dirtyCanvasRef.current = true
    renderOnceRef.current()
    webMidiRef.current.reset(song, position)
  }, [audioSource, sourceKind, sourceUrl, song, clipStart, clipEnd])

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
  }, [settings, song, bgImageUrl, bgVideoUrl, sourceKind, sourceUrl, hiddenUi])

  useEffect(() => () => {
    if (bgImageUrlRef.current) URL.revokeObjectURL(bgImageUrlRef.current)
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
    if (portrait || overlayOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const inInput = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
      if (event.key === 'Escape') {
        if (inspectorOpen) { setInspector(null); return }
        if (hiddenUi) { setHiddenUi(false); return }
        return
      }
      if (event.defaultPrevented || inInput || target?.closest('[role="slider"], [role="combobox"], [role="radiogroup"]')
        || (target?.tagName === 'BUTTON' && event.code === 'Space')) return
      if (waitModeRef.current && !event.ctrlKey && !event.metaKey && !event.altKey && event.code in COMPUTER_KEY_TO_PITCH) {
        event.preventDefault()
        if (!event.repeat) handleLiveNoteOn(COMPUTER_KEY_TO_PITCH[event.code], 95)
        return
      }
      if (event.code === 'Space') { event.preventDefault(); togglePlay() }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); seek((engineRef.current?.getTime() ?? 0) - 5) }
      else if (event.key === 'ArrowRight') { event.preventDefault(); seek((engineRef.current?.getTime() ?? 0) + 5) }
      else if (event.key === 'Home') { event.preventDefault(); seek(0) }
      else if (event.key === 'h' || event.key === 'H') { event.preventDefault(); setInspector(null); setHiddenUi(!hiddenUi) }
      else if (event.key === 'f' || event.key === 'F') { event.preventDefault(); void toggleFullscreen() }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (waitModeRef.current && event.code in COMPUTER_KEY_TO_PITCH) {
        handleLiveNoteOff(COMPUTER_KEY_TO_PITCH[event.code])
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    return () => { window.removeEventListener('keydown', onKeyDown); window.removeEventListener('keyup', onKeyUp) }
  }, [inspectorOpen, hiddenUi, song, portrait, overlayOpen, waitMode])

  useEffect(() => {
    const canvas = canvasRef.current
    const host = stageRef.current
    if (!canvas || !host) return
    const resize = () => {
      const rect = host.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const maxPixels = previewBudget.current
      const rawDpr = Math.min(2, window.devicePixelRatio || 1)
      const area = Math.max(1, rect.width * rect.height)
      const dpr = Math.max(0.75, Math.min(rawDpr, Math.sqrt(maxPixels / area)))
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
    resizePreview.current = resize
    const observer = new ResizeObserver(resize)
    observer.observe(host)
    return () => { observer.disconnect(); ctxRef.current = null }
  }, [])

  useEffect(() => {
    let renderMs = 0, frames = 0
    const renderFrame = (now: number, forceCanvas = false) => {
      const engine = engineRef.current
      if (!engine) return false
      let t = engine.tick()
      let playingNow = engine.isPlaying()
      if (playingNow && waitModeRef.current) {
        const groups = waitGroupsRef.current
        while (waitIdxRef.current < groups.length && groups[waitIdxRef.current].time < t - 0.12) {
          waitIdxRef.current += 1
          waitHitRef.current.clear()
        }
        const nextGroup = groups[waitIdxRef.current]
        if (nextGroup && t >= nextGroup.time - 0.015) {
          if (isWaitGroupSatisfied(nextGroup.pitches, waitHitRef.current)) {
            waitIdxRef.current += 1
            waitHitRef.current.clear()
          } else {
            engine.pause()
            engine.seek(nextGroup.time)
            t = nextGroup.time
            playingNow = false
            waitingGroupRef.current = nextGroup
            setWaitingPitches(nextGroup.pitches)
            setPlayingState(false)
            dirtyCanvasRef.current = true
          }
        }
      }
      if (playingRef.current && !playingNow) {
        setPlayingState(false)
        dirtyCanvasRef.current = true
        lastScoreSyncRef.current = 0
        syncTimeDom(t)
      }
      const { width: w, height: h, dpr } = stageSizeRef.current
      const ctx = ctxRef.current
      const s = settingsRef.current
      const input = sourceKind === 'video' && prefersSource(s)
      const video = s.background.type !== 'video' ? null : input ? mediaRef.current as HTMLVideoElement | null : bgVideoRef.current
      if (video && !(input && audioSourceRef.current === 'original')) {
        follower.current.sync(video, t, playingNow, engine.getPlaybackRate(), s.background.video.offsetSeconds,
          s.background.video.loop, jumpVideo.current, () => videoError(input),
          input ? { start: clipStart, end: clipEnd, offset: s.audio.offsetSeconds + shift } : undefined)
        jumpVideo.current = !video.readyState
      }
      if (ctx && w > 0 && h > 0 && (forceCanvas || playingNow || dirtyCanvasRef.current)) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
        const assets: StageAssets = {
          backgroundImage: bgImageRef.current?.src ? bgImageRef.current : null,
          backgroundVideo: video,
        }
        const hm = hudMetaRef.current
        let currentBar: number | undefined
        let totalBars: number | undefined
        if (hm.sync && hm.bars.length > 0) {
          const beat = performanceTimeToScoreBeat(hm.sync, t, s.scoreMeasureOffset, hm.bars)
          const idx = measureIndexAtBeat(hm.bars, beat)
          currentBar = hm.bars[idx]?.number ?? (idx + 1)
          totalBars = hm.bars.length
        }
        const started = performance.now()
        const waitSet = waitingGroupRef.current ? new Set(waitingGroupRef.current.pitches) : undefined
        const liveHighlight = (livePressedRef.current.size > 0 || (waitSet && waitSet.size > 0))
          ? { pressed: livePressedRef.current, waiting: waitSet }
          : undefined
        rendererRef.current.drawWaterfall(ctx, w, h, song, t, s, assets, {
          live: true,
          liveHighlight,
          hud: {
            showTopHud: hiddenUiRef.current && !(s.score.enabled && hm.hasScore),
            title: hm.title,
            currentBar,
            totalBars,
            progress: songDurationRef.current > 0 ? Math.max(0, Math.min(1, t / songDurationRef.current)) : 0,
          },
        })
        dirtyCanvasRef.current = false
        if (!forceCanvas && playingNow) {
          renderMs += performance.now() - started
          if (++frames >= 90) {
            const avg = renderMs / frames
            const budget = previewBudget.current
            previewBudget.current = avg > 15 ? Math.max(900_000, budget * 0.75)
              : avg < 6 ? Math.min(3_600_000, budget * 1.15) : budget
            renderMs = frames = 0
            if (previewBudget.current !== budget) queueMicrotask(() => resizePreview.current())
          }
        }
      }
      if (forceCanvas || playingNow || now - lastScoreSyncRef.current >= 16) {
        scoreRef.current?.setTime(t)
        lastScoreSyncRef.current = now
      }
      webMidiRef.current.tick(song, t, playingNow)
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

    const visibility = () => {
      if (document.hidden) stopLoop()
      else {
        jumpVideo.current = true
        renderFrame(performance.now(), true)
        if (engineRef.current?.isPlaying()) startLoop()
      }
    }
    document.addEventListener('visibilitychange', visibility)
    return () => { document.removeEventListener('visibilitychange', visibility); stopLoop() }
  }, [song, sourceKind, clipStart, clipEnd])

  const togglePlay = () => {
    const engine = engineRef.current
    if (!engine || portrait || exportController.current) return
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
      if (waitingGroupRef.current) {
        waitIdxRef.current += 1
        waitHitRef.current.clear()
        waitingGroupRef.current = null
        setWaitingPitches([])
      }
      dirtyCanvasRef.current = true
      jumpVideo.current = true
      engine.play()
      setPlayingState(engine.isPlaying())
      startLoopRef.current()
    }
  }
  // Keep the same media and canvas mounted across rotations. Pause instead
  // of resetting, and never let a hidden transport resume during a gesture.
  useEffect(() => {
    if (!portrait) return
    resumeAfterDrag.current = false
    setScrubbing(false)
    setInspector(null)
    setHiddenUi(false)
    const engine = engineRef.current
    if (!engine) return
    engine.pause()
    stopLoopRef.current()
    setPlayingState(false)
    const time = engine.getTime()
    syncTimeDom(time)
    webMidiRef.current.reset(song, time)
    renderOnceRef.current()
  }, [portrait, song])

  const resumeFromWait = () => {
    waitIdxRef.current += 1
    waitHitRef.current.clear()
    waitingGroupRef.current = null
    setWaitingPitches([])
    const engine = engineRef.current
    if (!engine) return
    dirtyCanvasRef.current = true
    jumpVideo.current = true
    engine.play()
    setPlayingState(engine.isPlaying())
    startLoopRef.current()
  }
  const handleLiveNoteOn = (pitch: number, velocity: number) => {
    livePressedRef.current.add(pitch)
    engineRef.current?.triggerLiveNote(pitch, velocity)
    if (waitModeRef.current) {
      waitHitRef.current.add(pitch)
      const activeGroup = waitingGroupRef.current
      if (activeGroup && isWaitGroupSatisfied(activeGroup.pitches, waitHitRef.current)) {
        resumeFromWait()
        return
      }
    }
    dirtyCanvasRef.current = true
    if (!playingRef.current) renderOnceRef.current()
  }
  const handleLiveNoteOff = (pitch: number) => {
    livePressedRef.current.delete(pitch)
    dirtyCanvasRef.current = true
    if (!playingRef.current) renderOnceRef.current()
  }
  const toggleMidiIn = async () => {
    const midiIn = webMidiInRef.current
    if (midiInEnabled) {
      midiIn.disable()
      setMidiInEnabled(false)
      setMidiInDevices([])
      setMidiInDeviceId(null)
      livePressedRef.current.clear()
      dirtyCanvasRef.current = true
      if (!playingRef.current) renderOnceRef.current()
      return
    }
    try {
      midiIn.setCallbacks({
        onNoteOn: (pitch, velocity) => handleLiveNoteOn(pitch, velocity),
        onNoteOff: (pitch) => handleLiveNoteOff(pitch),
        onDevicesChange: (list, activeId) => {
          setMidiInDevices(list)
          setMidiInDeviceId(activeId || null)
        },
      })
      const devices = await midiIn.enable()
      setMidiInEnabled(true)
      setMidiInDevices(devices)
      setMidiInDeviceId(midiIn.activeDeviceId || null)
      notifications.show({
        color: 'teal',
        title: devices.length > 0 ? 'MIDI 键盘已连接' : '已开启 MIDI 输入监听',
        message: devices.length > 0
          ? `已接入 ${devices[0].name}，现在可以直接弹奏或在等待跟弹中使用。`
          : '暂未检测到外接 MIDI 键盘；接入后将自动识别，也可先用电脑键盘 A–K 测试跟弹。',
      })
    } catch (err) {
      notifications.show({ color: 'red', title: '无法启用 Web MIDI 输入', message: err instanceof Error ? err.message : String(err) })
    }
  }

  const stop = () => {
    stopLoopRef.current()
    jumpVideo.current = true
    engineRef.current?.stop()
    setPlayingState(false)
    dirtyCanvasRef.current = true
    lastScoreSyncRef.current = 0
    lastClockSyncRef.current = 0
    syncTimeDom(0)
    scoreRef.current?.setTime(0)
    renderOnceRef.current()
    webMidiRef.current.reset(song, 0)
    syncWaitIndex(0)
  }
  const seek = (value: number) => {
    const clamped = Math.max(0, Math.min(totalDuration, value))
    jumpVideo.current = true
    engineRef.current?.seek(clamped)
    dirtyCanvasRef.current = true
    lastScoreSyncRef.current = 0
    lastClockSyncRef.current = 0
    syncTimeDom(clamped)
    scoreRef.current?.setTime(clamped)
    renderOnceRef.current()
    webMidiRef.current.reset(song, clamped)
    syncWaitIndex(clamped)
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
    setCandidate(null)
    update((d) => { d.background.type = 'image'; d.background.imageName = file.name })
  }
  const selectVideo = (source: boolean, file = externalFile) => {
    setCandidate(null)
    if (source ? !hasSourceVideo : !file) return
    update(d => {
      d.background.type = 'video'
      d.background.video.source = source ? 'input' : 'file'
      d.background.video.name = source ? '' : file!.name
    })
  }
  const chooseBackgroundVideo = (file?: File) => {
    if (!file) return
    if (!file.size) { videoError(false); return }
    setCandidate({ file, url: localVideo(file) })
  }

  const resetSection = (section: InspectorSection) => {
    if (section === 'export') {
      setExportSettings({ ...DEFAULT_EXPORT_SETTINGS, startSeconds: 0, endSeconds: totalDuration })
      return
    }
    const next = cloneSettings(settings)
    if (section === 'background') {
      if (exportController.current) return
      next.introEnabled = DEFAULT_VISUAL_SETTINGS.introEnabled
      next.introSubtitle = ''
      next.introCredits = ''
      next.background = cloneSettings(DEFAULT_VISUAL_SETTINGS.background)
      if (bgImageUrlRef.current) URL.revokeObjectURL(bgImageUrlRef.current)
      bgImageUrlRef.current = ''
      externalVideos.delete(assetKey)
      setBgImageUrl('')
      setExternalFile(undefined)
      setCandidate(null)
      setBgVideoUrl('')
    } else if (section === 'score') {
      next.score = cloneSettings(DEFAULT_VISUAL_SETTINGS.score)
      next.scoreMeasureOffset = DEFAULT_VISUAL_SETTINGS.scoreMeasureOffset
    } else if (section === 'audio') {
      next.audio = cloneSettings(DEFAULT_VISUAL_SETTINGS.audio)
      onSettingsChange(next)
      onAudioSourceChange('synth')
      onPianoQualityChange('fast')
      return
    }
    onSettingsChange(next)
  }

  const resetButton = (section: InspectorSection, label: string) => (
    <div className="inspector-reset-row">
      <Button size="xs" variant="subtle" color="gray" leftSection={<IconRotateClockwise size={13} />} onClick={() => resetSection(section)} aria-label={`恢复${label}默认设置`}>恢复默认</Button>
    </div>
  )

  const runExport = async () => {
    if (candidate || exportController.current || exportUnavailable || !exportFrameCount(exportSettings)) return
    if (engineRef.current?.isPlaying()) togglePlay()
    const controller = new AbortController()
    exportController.current = controller
    setExporting(true)
    setExportProgress(0)
    setExportMessage('准备导出')
    try {
      const fileHandle = directSave && picker ? await picker.call(window, {
        suggestedName: (title || 'piano-bell').replace(/[\\/:*?"<>|]/g, '_') + '.mkv',
      }) : undefined
      controller.signal.throwIfAborted()
      const original = effectiveAudioSource === 'original'
      let file = sourceFile
      if (original && !file && sourceUrl) {
        const response = await fetch(sourceUrl, { signal: controller.signal })
        if (!response.ok) throw new Error('原音频读取失败。')
        file = await response.blob()
      }
      if (original && !file?.size) throw new Error('找不到原音频，请重新载入源文件。')
      const assets: StageAssets = {
        backgroundImage: bgImageRef.current,
        backgroundVideo: useSourceVideo ? mediaRef.current as HTMLVideoElement : bgVideoRef.current,
      }
      const score = settings.score.enabled && musicxml && sync ? scoreRef.current?.getExportSource() : null
      if (settings.score.enabled && musicxml && sync && !score) throw new Error('曲谱仍在排版，请稍后再导出。')
      const blob = await exportWaterfallVideo({
        fileHandle, song, settings, assets, exportSettings, title, totalDuration, sync, bars,
        scoreOverlay: score && sync ? { ...score, sync } : null,
        sourceClip: useSourceVideo ? { start: clipStart, end: clipEnd, offset: settings.audio.offsetSeconds + shift } : undefined,
        audio: original && file
          ? { kind: 'original', file, clipStart, clipEnd, offset: settings.audio.offsetSeconds + shift }
          : { kind: 'synth', quality: pianoQuality },
        signal: controller.signal,
        onProgress: (p) => { setExportProgress(p.frame / p.totalFrames); setExportMessage(p.message) },
      })
      controller.signal.throwIfAborted()
      if (!fileHandle) {
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `${title || 'piano-bell'}.mkv`
        document.body.appendChild(a)
        a.click()
        a.remove()
        setTimeout(() => URL.revokeObjectURL(url), 30000)
      }
      notifications.show({ color: 'teal', title: '视频已导出', message: `MKV · ${width}×${height} · ${fps} FPS` })
    } catch (error) {
      if (!controller.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) notifications.show({ color: 'red', title: '视频导出失败', message: error instanceof Error ? error.message : String(error) })
    } finally {
      exportController.current = null
      setExporting(false)
      setExportProgress(0)
    }
  }

  const hasScoreSync = !!musicxml && !!sync
  const scoreScale = Math.max(0.5, Math.min(1.8, settings.score.scale ?? 1))
  const tempoBpm = Math.round(song.tempos?.[0]?.bpm ?? 120)
  const focusTransportControls = () => transportDockRef.current?.querySelector<HTMLButtonElement>('.waterfall-transport button')?.focus()

  return (
    <div className={`waterfall-layout lazy-reveal ${hiddenUi ? 'ui-hidden' : ''}`}>
      {portrait && <div className="waterfall-rotate" role="status">
        <div>
          <IconDeviceMobileRotated size={48} stroke={1.5} aria-hidden />
          <h2>{finePointer && !isTouch ? '请加宽窗口' : '请切换至横屏'}</h2>
          <p>{finePointer && !isTouch ? '更宽的窗口可完整显示 88 键琴键与瀑布流。' : <>横屏可显示完整琴键和瀑布流。<br />若画面未旋转，请关闭竖屏锁定。</>}</p>
          <Group justify="center" gap="xs" mt="md">
            {onBack && <Button variant="default" size="sm" onClick={onBack}>返回上一页</Button>}
            {exporting && <Button variant="light" size="sm" color="red" onClick={() => exportController.current?.abort()}>取消导出（{Math.round(exportProgress * 100)}%）</Button>}
          </Group>
        </div>
      </div>}
      <div className="waterfall-main" hidden={portrait} inert={portrait}>
        <div ref={stageRef} className="waterfall-stage">
          <canvas ref={canvasRef} className="waterfall-canvas" aria-label="钢琴瀑布流" onClick={() => { if (hiddenUi) togglePlay() }} />
          {sourceKind === 'video' && sourceUrl && <video key={sourceUrl} ref={mediaRef as any} src={sourceUrl}
            preload="auto" playsInline className="media-proxy" onLoadedData={redrawMedia} onSeeked={redrawMedia}
            onError={() => videoError(true)} />}
          {sourceKind === 'audio' && sourceUrl && <audio key={sourceUrl} ref={mediaRef as any} src={sourceUrl} preload="auto" className="media-proxy" />}
          {(bgImageUrl || candidate || (showExternal && bgVideoUrl)) && <div className="bg-assets-proxy" aria-hidden>
            {bgImageUrl && <img ref={bgImageRef} src={bgImageUrl} alt="" onLoad={redrawMedia} />}
            {/* Keep the previous decoder live until the new file yields a frame.
                Stable keys let React promote the loaded node without fetching twice. */}
            {[showExternal && bgVideoUrl, candidate?.url].map(url => url && (
              <video key={url} ref={url === bgVideoUrl ? bgVideoRef : undefined} src={url}
                muted preload="auto" playsInline onSeeked={redrawMedia}
                onLoadedData={event => {
                  if (!candidate || candidate.url !== url) { redrawMedia(); return }
                  if (!event.currentTarget.videoWidth) { setCandidate(null); videoError(false); return }
                  externalVideos.set(assetKey, candidate.file)
                  setExternalFile(candidate.file)
                  setBgVideoUrl(candidate.url)
                  selectVideo(false, candidate.file)
                }}
                onError={() => {
                  if (candidate?.url === url) setCandidate(null)
                  videoError(false)
                }} />
            ))}
          </div>}
          {settings.score.enabled && musicxml && (
            <div
              className={`waterfall-score ${settings.score.removeBackground ? 'transparent' : ''}`}
              style={{
                left: `${((1 - settings.score.width) / 2) * 100}%`,
                width: `${settings.score.width * 100}%`,
                height: `clamp(${Math.round(110 * scoreScale)}px, ${(21 * scoreScale).toFixed(2)}vh, ${Math.round(210 * scoreScale)}px)`,
                maxHeight: `${Math.min(58, Math.round(34 * scoreScale))}%`,
                top: `max(${hiddenUi ? '14px' : 'var(--score-min-top, 68px)'}, ${settings.score.y * 100}%)`,
                opacity: Math.max(0.15, Math.min(1, settings.score.brightness)),
                ['--score-main-color' as any]: cssColor(settings.score.mainColor),
                ['--score-cursor-color' as any]: cssColor(settings.score.cursorColor),
              }}
            >
              <Suspense fallback={null}>
                <ScoreView
                  ref={scoreRef}
                  mode="strip"
                  musicxml={musicxml}
                  sync={sync}
                  scoreSettings={settings.score}
                  measureOffset={settings.scoreMeasureOffset}
                />
              </Suspense>
            </div>
          )}
          {hiddenUi && (
            <div className="show-ui-fab-wrap">
              <Tooltip label="显示界面 (H)" disabled={isTouch}>
                <ActionIcon className="show-ui-fab" variant="filled" color="dark" size="lg" radius="md" aria-label="显示界面" onClick={() => setHiddenUi(false)}>
                  <IconEye size={18} />
                </ActionIcon>
              </Tooltip>
            </div>
          )}
          {!hiddenUi && (
            <div className={`stage-top-actions ${isFullscreen ? 'is-fullscreen' : ''}`}>
              <LiquidGlassBar tone="dark" className="lg-stage-actions">
                <Group gap={4} wrap="nowrap" className="stage-top-actions-group">
                <Button size="compact-xs" radius="md" color={settings.practiceMode ? 'teal.7' : 'gray.7'} variant="filled"
                  aria-label="跟弹模式"
                  aria-pressed={!!settings.practiceMode} onClick={() => update(d => { d.practiceMode = !d.practiceMode })}>跟弹<span className="practice-state">模式 · {settings.practiceMode ? '开' : '关'}</span></Button>
                <Tooltip label={settingsOpen ? '关闭画面设置' : '瀑布流画面设置'} disabled={isTouch}>
                  <Button
                    size="compact-xs"
                    radius="md"
                    className="stage-settings-btn"
                    variant="subtle"
                    color={settingsOpen ? 'felt' : undefined}
                    leftSection={<IconAdjustmentsHorizontal size={15} />}
                    aria-label={settingsOpen ? '关闭画面设置' : '打开画面设置'}
                    aria-pressed={settingsOpen}
                    onClick={() => setInspector(settingsOpen ? null : 'settings')}
                  >
                    <span className="stage-btn-label">画面设置</span>
                  </Button>
                </Tooltip>
                <Tooltip label={exportOpen ? '关闭视频导出' : '导出视频 · MKV'} disabled={isTouch}>
                  <ActionIcon size="lg" radius="xl" variant="subtle" className="stage-export-btn"
                    aria-label={exportOpen ? '关闭视频导出' : '打开视频导出'} aria-pressed={exportOpen}
                    onClick={() => setInspector(exportOpen ? null : 'export')}>
                    <IconDownload size={18} stroke={1.9} />
                  </ActionIcon>
                </Tooltip>
                <Tooltip label="隐藏界面 (H)" disabled={isTouch}><ActionIcon variant="subtle" color="gray" aria-label="隐藏界面" onClick={() => { setInspector(null); setHiddenUi(true) }}><IconEyeOff size={17} /></ActionIcon></Tooltip>
                <Tooltip label={isFullscreen ? '退出全屏 (F)' : '全屏 (F)'} disabled={isTouch}><ActionIcon variant="subtle" color="gray" aria-label={isFullscreen ? '退出全屏' : '全屏'} onClick={() => void toggleFullscreen()}>{isFullscreen ? <IconMinimize size={17} /> : <IconMaximize size={17} />}</ActionIcon></Tooltip>
                </Group>
              </LiquidGlassBar>
            </div>
          )}
          {waitMode && waitingPitches.length > 0 && (
            <div className="wait-mode-hud" role="status" aria-live="polite">
              <span className="wait-mode-dot" aria-hidden="true" />
              <span className="wait-mode-label">等待跟弹 · 按下</span>
              <span className="wait-mode-notes mono">{waitingPitches.map(formatPitchLabel).join(' · ')}</span>
              <Button size="compact-xs" variant="light" color="yellow" onClick={resumeFromWait}>跳过本拍</Button>
              <Button size="compact-xs" variant="subtle" color="gray" onClick={() => setWaitMode(false)}>退出等待</Button>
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
                <SeekBar
                  ref={timeRangeRef}
                  className="time-range waterfall-time-range"
                  type="range"
                  min={0}
                  max={Math.max(0.01, totalDuration)}
                  step={0.01}
                  defaultValue={0}
                  onPointerDown={event => {
                    event.currentTarget.setPointerCapture(event.pointerId)
                    resumeAfterDrag.current = !!engineRef.current?.isPlaying()
                    if (resumeAfterDrag.current) togglePlay()
                    setScrubbing(true)
                  }}
                  onLostPointerCapture={() => {
                    setScrubbing(false)
                    if (resumeAfterDrag.current && !engineRef.current?.isPlaying()) togglePlay()
                    resumeAfterDrag.current = false
                  }}
                  onChange={(e) => seek(Number(e.currentTarget.value))}
                  aria-label="播放时间"
                />
                <span className="mono time-label time-duration">{formatTime(totalDuration)}</span>
                <PlaybackTools value={playbackRate} onChange={setPlaybackRate} volume={volume} onVolume={setVolume} dark />
                <Badge variant="outline" color="gray" size="sm" className="waterfall-transport-bpm">{tempoBpm} BPM</Badge>
                <Tooltip label={dockPinned ? '取消固定控制栏' : '固定控制栏'} disabled={isTouch}>
                  <ActionIcon size="md" radius="xl" variant="subtle" color={dockPinned ? 'teal' : 'gray'} className="transport-secondary" aria-label={dockPinned ? '取消固定控制栏' : '固定控制栏'} onClick={() => setDockPinned((v) => !v)}>
                    {dockPinned ? <IconPinFilled size={15} /> : <IconPin size={15} />}
                  </ActionIcon>
                </Tooltip>
              </div>
              <button type="button" className="waterfall-transport-handle" aria-label={dockPinned ? '收起播放控制' : '展开播放控制'} onClick={() => { const next = !dockPinned; setDockPinned(next); if (next) focusTransportControls() }}>
                <IconChevronUp size={13} stroke={2.2} />
              </button>
            </div>
          )}
          {!hiddenUi && (
            <aside className={`waterfall-inspector ${inspectorOpen ? 'is-open' : ''}`} aria-label={panelTitle} aria-hidden={!inspectorOpen} inert={!inspectorOpen}>
              <div className="inspector-title-row">
                <div className="inspector-title-head">
                  <div>
                    <h2>{exportOpen ? '视频导出 · MKV' : '画面设置'}</h2>
                    <span className="inspector-subtitle">{exportOpen ? '本地 WebCodecs 渲染导出' : '视觉、曲谱、声音与跟弹'}</span>
                  </div>
                  <ActionIcon variant="subtle" color="gray" size="md" aria-label={`关闭${panelTitle}`} onClick={() => setInspector(null)}><IconX size={18} /></ActionIcon>
                </div>
                {!exportOpen && (
                  <div className="inspector-tabs" role="tablist" aria-label="画面设置分类">
                    {([
                      ['visual', '画面'],
                      ['score', '曲谱'],
                      ['audio', '声音'],
                      ['practice', '跟弹'],
                    ] as const).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={inspectorTab === key}
                        className={`inspector-tab-btn ${inspectorTab === key ? 'is-active' : ''}`}
                        onClick={() => setInspectorTab(key)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="inspector-scroll-body" hidden={exportOpen}>
                {inspectorTab === 'visual' && (
                  <Stack gap="sm">
                    <div className="inspector-card">
                      <div className="inspector-card-head">
                        <span>瀑布流节奏</span>
                      </div>
                      <SliderSetting label="同屏音符时长" value={settings.lookAheadSeconds} min={1} max={12} step={0.1} unit="s" onChange={(v) => update((d) => { d.lookAheadSeconds = v })} />
                    </div>

                    <div className="inspector-card">
                      <div className="inspector-card-head">
                        <span>背景画面</span>
                        {resetButton('background', '背景与素材')}
                      </div>
                      <Stack gap="xs">
                        <SegmentedControl
                          fullWidth size="xs"
                          value={settings.background.type}
                          onChange={(v) => { setCandidate(null); update(d => { d.background.type = v as typeof d.background.type }) }}
                          data={[{ label: '纯色', value: 'solid' }, { label: '渐变', value: 'gradient' }, { label: '图片', value: 'image' }, { label: '视频', value: 'video' }]}
                        />
                        {settings.background.type === 'gradient' && (
                          <SegmentedControl fullWidth size="xs" value={settings.background.gradient} onChange={(v) => update((d) => { d.background.gradient = v as any })} data={[{ label: '纵向渐变', value: 'vertical' }, { label: '横向渐变', value: 'horizontal' }]} />
                        )}
                        {(settings.background.type === 'solid' || settings.background.type === 'gradient') && (
                          <Group grow gap="xs">
                            <ColorInput size="xs" label="主色" value={toHexInput(settings.background.color)} onChange={(v) => update((d) => { d.background.color = fromHexInput(v) })} />
                            {settings.background.type === 'gradient' && <ColorInput size="xs" label="终点色" value={toHexInput(settings.background.endColor)} onChange={(v) => update((d) => { d.background.endColor = fromHexInput(v) })} />}
                          </Group>
                        )}
                        {settings.background.type === 'image' && (
                          <Button component="label" size="xs" variant="default" fullWidth leftSection={<IconPhoto size={14} />}>选择背景图片<input hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={(e) => chooseBackgroundImage(e.currentTarget.files?.[0])} /></Button>
                        )}
                        {settings.background.type === 'video' && (
                          <Button component="label" size="xs" variant="default" fullWidth leftSection={<IconVideo size={14} />}>选择背景视频<input hidden type="file" accept="video/*,.mkv,.mov,.webm,.mp4,.m4v" disabled={exporting} onChange={(e) => { chooseBackgroundVideo(e.currentTarget.files?.[0]); e.currentTarget.value = '' }} /></Button>
                        )}
                        {candidate && <Text size="xs" c="dimmed" role="status">正在读取视频首帧…</Text>}
                        {hasSourceVideo && (
                          <Button size="xs" color="felt" variant={useSourceVideo && settings.background.type === 'video' ? 'light' : 'default'} aria-pressed={useSourceVideo && settings.background.type === 'video'} onClick={() => selectVideo(true)}>
                            使用上传的源视频
                          </Button>
                        )}
                        {externalFile && !showExternal && <Button size="xs" variant="default" onClick={() => selectVideo(false)}>切回外部视频</Button>}
                        {settings.background.type === 'image' && <Text size="xs" c="dimmed">{bgImageUrl ? settings.background.imageName : '请重新选择背景图片'}</Text>}
                        {settings.background.type === 'video' && (
                          <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
                            {useSourceVideo ? '源视频 · ' + sourceName + '（跟随剪辑区间和音频偏移）'
                              : externalFile ? '外部视频 · ' + externalFile.name + '（静音，仅本次会话有效）'
                                : '请选择背景视频' + (settings.background.video.name ? ' · ' + settings.background.video.name : '')}
                          </Text>
                        )}
                        <SliderSetting label="不透明度" value={settings.background.opacity} min={0} max={1} step={0.01} onChange={(v) => update((d) => { d.background.opacity = v })} />
                        <SliderSetting label="亮度" value={settings.background.brightness} min={0} max={2} step={0.02} onChange={(v) => update((d) => { d.background.brightness = v })} />
                        {(settings.background.type === 'image' || settings.background.type === 'video') && (
                          <>
                            <SliderSetting label="背景模糊" value={settings.background.blur} min={0} max={40} step={0.5} onChange={(v) => update((d) => { d.background.blur = v })} />
                            <SegmentedControl fullWidth size="xs" value={settings.background.fit} onChange={(v) => update((d) => { d.background.fit = v as any })} data={[{ label: '完整适应', value: 'contain' }, { label: '铺满裁剪', value: 'cover' }]} />
                          </>
                        )}
                        {showExternal && (
                          <>
                            <SwitchSetting label="背景视频循环" checked={settings.background.video.loop} onChange={(v) => update((d) => { d.background.video.loop = v })} />
                            <SliderSetting label="背景视频偏移" value={settings.background.video.offsetSeconds} min={-10} max={10} step={0.05} unit="s" onChange={(v) => update((d) => { d.background.video.offsetSeconds = v })} />
                          </>
                        )}
                      </Stack>
                    </div>

                    <div className="inspector-card">
                      <div className="inspector-card-head">
                        <span>氛围与片头</span>
                      </div>
                      <Stack gap="xs">
                        <SwitchSetting label={settings.practiceMode ? '微雨氛围（跟弹时暂停）' : '微雨氛围'} checked={settings.background.rainEnabled !== false} onChange={(v) => update((d) => { d.background.rainEnabled = v })} />
                        <SwitchSetting label="无曲谱片头（隐藏界面与导出）" checked={settings.introEnabled !== false} onChange={(v) => update((d) => { d.introEnabled = v })} />
                        {settings.introEnabled !== false && (
                          <>
                            <TextInput size="xs" label="副标题" maxLength={64} value={settings.introSubtitle ?? ''} onChange={(e) => { const value = e.currentTarget.value; update((d) => { d.introSubtitle = value }) }} />
                            <TextInput size="xs" label="片头署名" maxLength={100} value={settings.introCredits ?? ''} onChange={(e) => { const value = e.currentTarget.value; update((d) => { d.introCredits = value }) }} />
                          </>
                        )}
                      </Stack>
                    </div>
                  </Stack>
                )}

                {inspectorTab === 'score' && (
                  <Stack gap="sm">
                    {!hasScoreSync ? (
                      <div className="inspector-card inspector-empty-card">
                        <Text size="sm" fw={600} c="#eef5f7">尚未生成 DuET 曲谱</Text>
                        <Text size="xs" c="dimmed">当前项目跳过了 DuET 排版，因此无法叠加曲谱同步条。可在整理页运行 DuET 后回到此处开启。</Text>
                      </div>
                    ) : (
                      <>
                        <div className="inspector-card">
                          <div className="inspector-card-head">
                            <span>曲谱同步条</span>
                            {resetButton('score', '曲谱同步')}
                          </div>
                          <Stack gap="xs">
                            <SwitchSetting label="在瀑布流上方显示曲谱" checked={settings.score.enabled} onChange={(v) => update((d) => { d.score.enabled = v })} />
                            <SwitchSetting label="显示曲谱底板背景" checked={!settings.score.removeBackground} onChange={(v) => update((d) => { d.score.removeBackground = !v })} />
                          </Stack>
                        </div>

                        <div className="inspector-card">
                          <div className="inspector-card-head">
                            <span>尺寸与位置</span>
                          </div>
                          <Stack gap="xs">
                            <SliderSetting label="曲谱宽度" value={settings.score.width} min={0.3} max={1} step={0.01} onChange={(v) => update((d) => { d.score.width = v })} />
                            <SliderSetting label="曲谱大小" value={scoreScale} min={0.5} max={1.8} step={0.05} unit="×" onChange={(v) => update((d) => { d.score.scale = v })} />
                            <SliderSetting label="垂直位置" value={settings.score.y} min={0} max={0.55} step={0.005} onChange={(v) => update((d) => { d.score.y = v })} />
                          </Stack>
                        </div>

                        <div className="inspector-card">
                          <div className="inspector-card-head">
                            <span>配色与对齐</span>
                          </div>
                          <Stack gap="xs">
                            <Group grow gap="xs">
                              <ColorInput size="xs" label="曲谱主色" value={toHexInput(settings.score.mainColor)} onChange={(v) => update((d) => { d.score.mainColor = fromHexInput(v) })} />
                              <ColorInput size="xs" label="光标颜色" value={toHexInput(settings.score.cursorColor)} onChange={(v) => update((d) => { d.score.cursorColor = fromHexInput(v) })} />
                            </Group>
                            <SliderSetting label="曲谱亮度" value={Math.min(1, Math.max(0.15, settings.score.brightness))} min={0.15} max={1} step={0.05} onChange={(v) => update((d) => { d.score.brightness = v })} />
                            <SliderSetting label="光标亮度" value={Math.min(1, Math.max(0.15, settings.score.cursorBrightness))} min={0.15} max={1} step={0.05} onChange={(v) => update((d) => { d.score.cursorBrightness = v })} />
                            <NumberInput size="xs" label="小节对齐偏移" min={-999} max={999} value={settings.scoreMeasureOffset} onChange={(v) => { const n = Number(v); if (v !== '' && Number.isFinite(n)) update((d) => { d.scoreMeasureOffset = Math.round(n) }) }} />
                          </Stack>
                        </div>
                      </>
                    )}
                  </Stack>
                )}

                {inspectorTab === 'audio' && (
                  <Stack gap="sm">
                    <div className="inspector-card">
                      <div className="inspector-card-head">
                        <span>音源与采样</span>
                        {resetButton('audio', '音频同步与 MIDI 输出')}
                      </div>
                      <Stack gap="xs">
                        <div className="inspector-field-block">
                          <div className="inspector-slider-head"><span>播放音源</span><span className="mono">{effectiveAudioSource === 'original' ? '原音频' : 'MIDI 合成'}</span></div>
                          <SegmentedControl
                            fullWidth size="xs" color="felt" aria-label="播放音源"
                            value={effectiveAudioSource}
                            onChange={(value) => onAudioSourceChange(value as AudioSourceMode)}
                            data={[
                              { label: 'MIDI 合成', value: 'synth' },
                              { label: '原音频', value: 'original', disabled: !canUseOriginal },
                            ]}
                          />
                          {!canUseOriginal && <Text size="xs" c="dimmed">纯 MIDI 项目无原音频，仅可使用 MIDI 合成。</Text>}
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
                        {(effectiveAudioSource === 'original' || (useSourceVideo && settings.background.type === 'video')) && (
                          <SliderSetting label="音频偏移" value={settings.audio.offsetSeconds} min={-10} max={10} step={0.01} unit="s" onChange={(v) => update((d) => { d.audio.offsetSeconds = v })} />
                        )}
                        <Text size="xs" c="dimmed">源文件：{sourceName || '无（Salamander Grand Piano V3）'}</Text>
                      </Stack>
                    </div>

                    <div className="inspector-card">
                      <div className="inspector-card-head">
                        <span>MIDI 输出与保存</span>
                      </div>
                      <Stack gap="xs">
                        <Button size="xs" fullWidth variant={midiEnabled ? 'filled' : 'default'} color={midiEnabled ? 'felt' : undefined} onClick={toggleMidi}>
                          {midiEnabled ? `关闭 Web MIDI · ${midiName}` : '启用 Web MIDI 输出'}
                        </Button>
                        <Button size="xs" fullWidth variant="default" leftSection={<IconDeviceFloppy size={14} />} onClick={onSaveMidi}>
                          {midiExportLabel}
                        </Button>
                      </Stack>
                    </div>
                  </Stack>
                )}

                {inspectorTab === 'practice' && (
                  <Stack gap="sm">
                    <div className="inspector-card">
                      <div className="inspector-card-head">
                        <span>练习辅助</span>
                      </div>
                      <Stack gap="xs">
                        {canSplitHandSolo && (
                          <div className="inspector-field-block">
                            <div className="inspector-slider-head"><span>声部独奏</span><span className="mono">{handMode === 'both' ? '双手' : handMode === 'right' ? '仅右手' : '仅左手'}</span></div>
                            <SegmentedControl
                              fullWidth size="xs" color="felt" aria-label="声部独奏"
                              value={handMode}
                              onChange={(value) => setHandMode(value as HandPlayMode)}
                              data={[
                                { label: '双手', value: 'both' },
                                { label: '仅右手', value: 'right' },
                                { label: '仅左手', value: 'left' },
                              ]}
                            />
                            <Text size="xs" c="dimmed">仅播放所选声部，等待跟弹也同步只校验该声部。</Text>
                          </div>
                        )}
                        <SwitchSetting label="节拍器（强拍重音）" checked={metronomeOn} onChange={setMetronomeOn} />
                        {bars.length > 1 && (
                          <div className="inspector-field-block">
                            <SwitchSetting label="A-B 小节区间循环" checked={loopEnabled} onChange={setLoopEnabled} />
                            {loopEnabled && (
                              <Group grow gap="xs" mt={4}>
                                <NumberInput size="xs" label="起始小节" min={1} max={bars.length} value={loopStartBar} onChange={(v) => { const n = Math.max(1, Math.min(bars.length, Math.round(Number(v) || 1))); setLoopStartBar(n); if (n > loopEndBar) setLoopEndBar(n) }} />
                                <NumberInput size="xs" label="结束小节" min={loopStartBar} max={bars.length} value={loopEndBar} onChange={(v) => setLoopEndBar(Math.max(loopStartBar, Math.min(bars.length, Math.round(Number(v) || loopStartBar))))} />
                              </Group>
                            )}
                          </div>
                        )}
                      </Stack>
                    </div>

                    <div className="inspector-card">
                      <div className="inspector-card-head">
                        <span>等待跟弹与 MIDI 键盘</span>
                      </div>
                      <Stack gap="xs">
                        <SwitchSetting label="等待跟弹模式" checked={waitMode} onChange={setWaitMode} />
                        <Text size="xs" c="dimmed">到达目标音符时自动暂停并高亮琴键，弹对后继续；无外接键盘时可用电脑键盘 A W S E D F T G Y H U J K（C4–C5）测试。</Text>
                        <Button size="xs" fullWidth variant={midiInEnabled ? 'filled' : 'default'} color={midiInEnabled ? 'teal' : undefined} onClick={toggleMidiIn}>
                          {midiInEnabled ? `断开 MIDI 键盘${midiInDevices.length > 0 ? ` (${midiInDevices.length})` : ''}` : '连接 MIDI 键盘输入'}
                        </Button>
                        {midiInEnabled && midiInDevices.length > 0 && (
                          <Select
                            size="xs"
                            label="输入设备"
                            allowDeselect={false}
                            value={midiInDeviceId ?? midiInDevices[0].id}
                            data={midiInDevices.map((d) => ({ value: d.id, label: d.name }))}
                            onChange={(v) => { if (v) { webMidiInRef.current.selectDevice(v); setMidiInDeviceId(v) } }}
                          />
                        )}
                      </Stack>
                    </div>
                  </Stack>
                )}
              </div>
              {exportOpen && (
                <div className="inspector-scroll-body export-panel">
                  {!exporting && resetButton('export', '视频导出')}
                  <Stack gap="sm">
                    <Group grow>
                      <Select size="xs" allowDeselect={false} disabled={exporting} label="分辨率" value={`${exportSettings.width}x${exportSettings.height}`} onChange={(v) => { if (!v) return; const [w, h] = v.split('x').map(Number); setExportSettings((e) => ({ ...e, width: w, height: h })) }} data={[{ label: '1080p', value: '1920x1080' }, { label: '1440p', value: '2560x1440' }, { label: '4K', value: '3840x2160' }]} />
                      <Select size="xs" label="帧率" allowDeselect={false} disabled={exporting} value={String(fps)} onChange={(v) => {
                        const rate = Number(v) || 30
                        setExportSettings(e => ({ ...e, fps: rate, startSeconds: Math.floor(e.startSeconds * rate + 1e-9) / rate,
                          endSeconds: Math.min(totalDuration, Math.ceil(e.endSeconds * rate - 1e-9) / rate) }))
                      }} data={[{ label: '24 FPS', value: '24' }, { label: '30 FPS', value: '30' }, { label: '60 FPS', value: '60' }]} />
                    </Group>
                    <Select size="xs" label="视频编码 · MKV" allowDeselect={false}
                      disabled={exporting}
                      value={exportSettings.encoder}
                      error={exportUnavailable}
                      data={codecs.map(value => ({ value, label: VIDEO_LABELS[value] }))}
                      onChange={value => {
                        const encoder = codecs.find(x => x === value)
                        if (encoder) setExportSettings(old => ({ ...old, encoder }))
                      }} />
                    {!exporting && !exportUnavailable && (
                      <EncoderHint key={[exportSettings.encoder, width, height, fps, preset].join(':')}
                        options={exportSettings} playing={playing} />
                    )}
                    <div className="inspector-field-block">
                      <Text size="xs" fw={500}>画质预设</Text>
                      <SegmentedControl size="xs" color="felt" fullWidth disabled={exporting}
                        aria-label="画质预设" value={preset}
                        data={Object.entries(VIDEO_PRESETS).map(([value, label]) => ({ value, label }))}
                        onChange={value => setExportSettings(old => ({ ...old, preset: value as ExportSettings['preset'] }))} />
                    </div>
                    <Select size="xs" label="音频码率" allowDeselect={false}
                      disabled={exporting || effectiveAudioSource === 'original'}
                      data={effectiveAudioSource === 'original'
                        ? [{ value: 'source', label: '原音频 · 保留原码率' }]
                        : [{ value: '320', label: '有损 · Opus 320 kbps' }, { value: 'lossless', label: `无损 · PCM ${LOSSLESS_KBPS} kbps` }]}
                      value={effectiveAudioSource === 'original' ? 'source' : exportSettings.audioQuality}
                      onChange={value => {
                        if (value === '320' || value === 'lossless') setExportSettings(old => ({ ...old, audioQuality: value }))
                      }} />
                    <div className="inspector-export-range" onKeyDown={event => {
                      const target = event.target as HTMLElement
                      if (exporting || !target.matches('[role="slider"]') || (event.key !== 'Home' && event.key !== 'End')) return
                      event.preventDefault()
                      event.stopPropagation()
                      const start = target === event.currentTarget.querySelector('[role="slider"]')
                      const home = event.key === 'Home'
                      setExportSettings(old => start
                        ? { ...old, startSeconds: rangeTime(home ? 0 : trimRange[1] - 1) }
                        : { ...old, endSeconds: rangeTime(home ? trimRange[0] + 1 : lastFrame) })
                    }}>
                      <Group justify="space-between" mb={8}>
                        <Text size="xs" fw={500}>导出区间</Text>
                        <Button size="compact-xs" variant="subtle" color="felt" disabled={exporting}
                          onClick={() => setExportSettings(old => ({ ...old, startSeconds: 0, endSeconds: totalDuration }))}>全曲</Button>
                      </Group>
                      <RangeSlider color="felt" size="lg" radius="sm" min={0} max={lastFrame} step={1}
                        minRange={1} value={trimRange} disabled={exporting || totalDuration <= 0}
                        thumbFromLabel="导出起点" thumbToLabel="导出终点"
                        label={frame => formatTime(rangeTime(frame))}
                        styles={{ thumb: { width: 10, height: 22, borderRadius: 3 }, bar: { opacity: 0.8 } }}
                        onChange={([from, to]) => setExportSettings(old => ({ ...old, startSeconds: rangeTime(from), endSeconds: rangeTime(to) }))} />
                      <Group justify="space-between" mt={9} gap={3}>
                        <Text size="xs" className="mono">{formatTime(exportSettings.startSeconds)}</Text>
                        <Text size="xs" c="dimmed">{(exportSettings.endSeconds - exportSettings.startSeconds).toFixed(2)} 秒</Text>
                        <Text size="xs" className="mono">{formatTime(exportSettings.endSeconds)}</Text>
                      </Group>
                    </div>
                    {picker && <Switch size="xs" label="直接写入文件" description="先选择保存位置，边编码边写入，适合长视频。关闭时在内存中完成封装后下载。" checked={directSave} disabled={exporting} onChange={e => setDirectSave(e.currentTarget.checked)} />}
            <Text size="xs" c="dimmed">预计约 {Math.ceil((exportSettings.endSeconds - exportSettings.startSeconds) *
              (width * height * fps * ({ low: 0.045, medium: 0.08, high: 0.14, highest: 0.24 }[exportSettings.preset]) +
              (effectiveAudioSource === 'original' ? 256000 : exportSettings.audioQuality === 'lossless' ? 3072000 : 320000)) / 8e6)} MB，实际大小取决于画面和音轨。
              {!directSave && (exportSettings.endSeconds - exportSettings.startSeconds > 180 || width >= 3840) && ' 长视频或高分辨率可能耗尽内存，建议分段导出。'}</Text>
            {exporting && <div><Progress value={exportProgress * 100} color="felt" size="sm" /><Text size="xs" mt={4}>{exportMessage}</Text></div>}
                    <Button color="felt" size="sm" leftSection={<IconDownload size={15} />} loading={exporting} disabled={!!candidate || !!exportUnavailable || !exportFrameCount(exportSettings)} onClick={runExport}>导出 MKV · {exportFrameCount(exportSettings)} 帧</Button>
                    {exporting && <Button size="xs" variant="subtle" color="gray" onClick={() => exportController.current?.abort()}>取消导出</Button>}
                  </Stack>
                </div>
              )}
            </aside>
          )}
        </div>
      </div>
    </div>
  )
}
