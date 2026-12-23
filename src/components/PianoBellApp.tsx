import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useStore } from '@tanstack/react-store'
import { strFromU8 } from 'fflate'
import {
  Alert, Badge, Button, Code, Divider, Drawer, Group, Modal, Paper, Progress,
  Stack, Text, TextInput,
} from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconAlertCircle, IconHelpCircle, IconSettings } from '@tabler/icons-react'
import type { AppMode, AudioSourceMode, CleanupOptions, EngravingConfig, ParsedMidi, PianoQuality, ProjectRecord } from '../lib/types'
import { DEFAULT_ENGRAVING_CONFIG, defaultCleanupOptions, normalizeCleanupOptions } from '../lib/types'
import { buildProjectRecord, normalizeAudioSource, normalizePianoQuality, patchStudio, setProgress, studioStore } from '../lib/store'
import {
  checkWebGpuSupport, computePcmPeaks, isMidiFile, isVideoFile, sliceMonoAudio, type MonoAudio,
} from '../lib/media'
import {
  audioPrepLabel, audioPrepOverallProgress, cancelAudioPrepTask, ensureAudioPrepTask, markAudioPrepSubmitted,
  type AudioPrepHandle,
} from '../lib/audioPrep'
import { parseDuetScoreMidiForPlayback, parseMidiFile, writeCleanedDuetScoreMidi, writeMidi } from '../lib/midi'
import { resolvePlaybackMidi } from '../lib/cleanup'
import { performanceFromTranskun, reengraveWithConfig, runDuetPipeline } from '../lib/pipeline'
import type { PipelineStepId } from '../lib/pipelineSteps'
import {
  buildProjectBundleWithSource, deleteProject, deleteProjectMedia, downloadBlob, parseProjectBundle,
  downloadText, duetFromProjectRecord, duetToProjectRecord, listProjects, loadProjectMedia, newProjectId,
  safeDownloadBase, saveProject, saveProjectMedia,
} from '../lib/projectStore'
import { cancelAllWorkers, clearWorkerCaches, preloadEngraving, transcribePcm } from '../lib/workers'
import { createDemoPerformance } from '../lib/demo'
import { getDefaultModelSources, getModelSources, setModelSources, type ModelSources } from '../lib/modelSource'
import { cloneSettings, DEFAULT_VISUAL_SETTINGS, normalizeVisualSettings, type VisualSettings } from '../lib/visualizer/settings'
import { pianoSampleBank } from '../lib/visualizer/pianoSamples'
import { InputStage, ReviewStage, ScoreStage, TranscribeStage } from './Stages'
import { InfoTip } from './InfoTip'
import { MediaClipModal, type MediaClipSelection } from './MediaClipModal'
import { MidiPreviewModal, type MidiModalSelection } from './MidiPreviewModal'
import { WaterfallStage } from './WaterfallStage'

function projectNameFromFile(name: string): string {
  return name.replace(/\.[^.]+$/, '').trim() || name
}

interface PendingMedia {
  file: File
  url: string
  kind: 'audio' | 'video'
}

interface ProcessMediaOptions {
  start: number
  end: number | null
  skipDuet: boolean
  engravingConfig: EngravingConfig
  parsed?: ParsedMidi | null
  pianoQuality?: PianoQuality
}

async function waitForAudioPrep(handle: AudioPrepHandle, projectId: string): Promise<MonoAudio> {
  let lastRaw = -1
  let lastStep = ''
  const update = () => {
    if (studioStore.state.projectId !== projectId || !studioStore.state.busy) return
    const snapshot = handle.getSnapshot()
    if (snapshot.status !== 'running') return
    if (snapshot.rawProgress === lastRaw && snapshot.step === lastStep) return
    lastRaw = snapshot.rawProgress
    lastStep = snapshot.step
    setProgress('decode', audioPrepOverallProgress(snapshot), audioPrepLabel(snapshot), snapshot.step)
  }
  const unsubscribe = handle.subscribe(update)
  update()
  try {
    return await handle.promise
  } finally {
    unsubscribe()
  }
}

function GlobalBusyBanner({ onCancel }: { onCancel: () => void }) {
  const busy = useStore(studioStore, (s) => s.busy)
  const progress = useStore(studioStore, (s) => s.progress)
  if (!busy) return null
  return (
    <div className="global-busy">
      <Group gap="xs" justify="space-between" wrap="nowrap" mb={6}>
        <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
          <span className="busy-dot" />
          <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{progress.message || '端侧推理中'}</strong>
        </Group>
        <Group gap={6} wrap="nowrap">
          <span className="mono">{Math.round(progress.progress * 100)}%</span>
          <Button size="compact-xs" variant="subtle" color="gray" onClick={onCancel}>取消</Button>
        </Group>
      </Group>
      <Progress value={progress.progress * 100} color="felt" size="xs" />
    </div>
  )
}

export function PianoBellApp({ routeMode }: { routeMode?: AppMode }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const state = useStore(studioStore, (s) => s)
  const [dragging, setDragging] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [stageUiHidden, setStageUiHidden] = useState(false)
  const [modelSources, setSources] = useState<ModelSources>(() => getDefaultModelSources())
  const [pendingMedia, setPendingMedia] = useState<PendingMedia | null>(null)
  const pendingMediaRef = useRef<PendingMedia | null>(null)
  const [pendingMidi, setPendingMidi] = useState<File | null>(null)
  const pendingMidiRef = useRef<File | null>(null)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const savedMediaIdRef = useRef<string | null>(null)
  const runTokenRef = useRef(0)
  const recentQuery = useQuery({ queryKey: ['recent-projects'], queryFn: listProjects, staleTime: 0 })

  useEffect(() => { setSources(getModelSources()) }, [])
  useEffect(() => {
    let alive = true
    checkWebGpuSupport().then((gpu) => {
      if (alive) patchStudio({ gpu: { checked: true, supported: gpu.supported, label: gpu.adapterInfo } })
    })
    return () => { alive = false }
  }, [])
  useEffect(() => { patchStudio({ recentProjects: recentQuery.data ?? [] }) }, [recentQuery.data])
  useEffect(() => {
    if (routeMode && studioStore.state.projectId && routeMode !== studioStore.state.mode) {
      patchStudio({ mode: routeMode })
    } else if (routeMode && routeMode !== 'input' && !studioStore.state.projectId) {
      void navigate({ to: '/', replace: true })
    }
  }, [routeMode, navigate])
  useEffect(() => {
    if (state.mode !== 'perform' && stageUiHidden) setStageUiHidden(false)
  }, [state.mode, stageUiHidden])
  useEffect(() => () => {
    const pendingUrl = pendingMediaRef.current?.url
    if (pendingUrl) URL.revokeObjectURL(pendingUrl)
  }, [])

  const invalidateRecent = async () => { await queryClient.invalidateQueries({ queryKey: ['recent-projects'] }) }

  const saveNow = async (silent = true, forceMedia = false): Promise<void> => {
    const current = studioStore.state
    if (!current.projectId) return
    try {
      const record = buildProjectRecord(current)
      if (current.duetArtifacts) record.duet = duetToProjectRecord(current.duetArtifacts)
      if (current.duetArtifacts) record.stage = current.mode === 'input' || current.mode === 'transcribe' ? 'review' : current.mode
      await saveProject(record)
      if (current.sourceBlob && (forceMedia || savedMediaIdRef.current !== current.projectId)) {
        await saveProjectMedia(current.projectId, current.sourceBlob)
        savedMediaIdRef.current = current.projectId
      }
      await invalidateRecent()
      if (!silent) notifications.show({ color: 'teal', title: '已保存到本机', message: '项目库中已更新。' })
    } catch (error) {
      if (!silent) notifications.show({ color: 'red', title: '保存失败', message: error instanceof Error ? error.message : String(error) })
    }
  }
  const handleCancelTask = () => {
    runTokenRef.current += 1
    cancelAllWorkers()
    patchStudio({ busy: false, error: null, progress: { stage: '', progress: 0, message: '任务已取消' } })
    notifications.show({ color: 'gray', title: '已取消当前任务', message: '已中止正在进行的端侧推理。' })
  }
  const scheduleSave = () => {
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => { void saveNow(true) }, 450)
  }

  const navigateMode = (mode: AppMode) => {
    patchStudio({ mode })
    if (studioStore.state.projectId) void navigate({ to: '/studio', search: { mode } as any })
  }

  const updatePlaybackFromCleanup = (
    options: CleanupOptions,
    performance: ParsedMidi | null,
    duet: typeof studioStore.state.duetArtifacts = null,
    skipDuet = false,
  ) => resolvePlaybackMidi(performance, duet, options, skipDuet)

  const runDuet = async (performance?: ParsedMidi, baseProgress = 0) => {
    const current = studioStore.state
    const perf = performance ?? current.performanceMidi
    const title = current.projectName || projectNameFromFile(current.sourceName)
    const token = ++runTokenRef.current
    const activeProjectId = current.projectId
    if (!perf) return
    patchStudio({ busy: true, error: null, skipDuet: false })
    setProgress('duet', baseProgress, '启动 DuET FP32 / WASM SIMD', baseProgress >= 0.5 ? 'hygiene' : undefined)
    try {
      const artifacts = await runDuetPipeline(perf, title, studioStore.state.engravingConfig, (p) => {
        if (runTokenRef.current !== token || studioStore.state.projectId !== activeProjectId) return
        const local = Math.max(0, Math.min(1, Number(p.progress ?? 0)))
        const step = typeof p.step === 'string' ? p.step as PipelineStepId : undefined
        setProgress(String(p.stage ?? 'duet'), baseProgress + local * (1 - baseProgress), String(p.message ?? 'DuET 推理中'), step)
      })
      if (runTokenRef.current !== token || studioStore.state.projectId !== activeProjectId) return
      const nextCleanup = normalizeCleanupOptions(studioStore.state.cleanupOptions, { skipDuet: false })
      const { playback, cleaned } = updatePlaybackFromCleanup(nextCleanup, perf, artifacts, false)
      patchStudio({ duetArtifacts: artifacts, cleanupOptions: nextCleanup, playbackMidi: playback, cleanedResult: cleaned, busy: false, error: null, mode: 'score', skipDuet: false })
      await saveNow(true)
      notifications.show({ color: 'teal', title: 'DuET 完成', message: 'MusicXML、score.midi、review 与同步映射已生成。' })
    } catch (error) {
      if (runTokenRef.current !== token || studioStore.state.projectId !== activeProjectId) return
      const message = error instanceof Error ? error.message : String(error)
      patchStudio({ busy: false, error: message, mode: 'review' })
      notifications.show({ color: 'red', title: 'DuET 推理失败', message })
    }
  }

  const importProjectBundle = async (file: File) => {
    try {
      const { manifest, files } = parseProjectBundle(new Uint8Array(await file.arrayBuffer()))
      const saved = manifest.project as ProjectRecord
      if (!saved || !saved.performanceMidi) throw new Error('项目包缺少 performanceMidi 数据。')
      const oldUrl = studioStore.state.sourceUrl
      if (oldUrl) URL.revokeObjectURL(oldUrl)
      const musicxml = files['score.musicxml'] ? strFromU8(files['score.musicxml']) : saved.duet?.musicxml
      const duet = saved.duet && musicxml ? duetFromProjectRecord({ ...saved.duet, musicxml }) : null
      if (duet && files['score.mid'] && files['score.mid'].byteLength > 0) {
        duet.scoreMidi = files['score.mid']
      }
      const sourceKey = Object.keys(files).find((k) => k.startsWith('source.'))
      const ext = sourceKey?.split('.').pop()?.toLowerCase() ?? ''
      const mime = ext === 'mp4' || ext === 'm4v' || ext === 'mov' ? 'video/mp4' : ext === 'webm' ? 'video/webm' : ext === 'mid' || ext === 'midi' ? 'audio/midi' : ext === 'mp3' ? 'audio/mpeg' : ext === 'wav' ? 'audio/wav' : ext === 'flac' ? 'audio/flac' : 'application/octet-stream'
      const blob = sourceKey ? new Blob([files[sourceKey] as BlobPart], { type: mime }) : null
      const url = blob ? URL.createObjectURL(blob) : null
      const id = newProjectId()
      const audioSource = normalizeAudioSource(saved.audioSource, saved.sourceKind, url)
      const pianoQuality = normalizePianoQuality(saved.pianoQuality)
      const skipDuet = !duet && !!saved.skipDuet
      const cleanup = normalizeCleanupOptions(saved.cleanupOptions, { skipDuet })
      const { playback, cleaned } = updatePlaybackFromCleanup(cleanup, saved.performanceMidi, duet, skipDuet)
      const visual = normalizeVisualSettings(saved.visualSettings)
      visual.audio.enabled = audioSource === 'original'
      const clipStart = typeof saved.clipStart === 'number' && Number.isFinite(saved.clipStart) ? Math.max(0, saved.clipStart) : 0
      const clipEnd = typeof saved.clipEnd === 'number' && Number.isFinite(saved.clipEnd) ? saved.clipEnd : null
      const restoredMode: AppMode = duet
        ? (saved.stage === 'perform' ? 'perform' : 'score')
        : (saved.stage === 'perform' && saved.performanceMidi ? 'perform' : 'review')
      patchStudio({
        projectId: id, projectName: `${saved.name || '导入项目'}`, sourceFile: null, sourceBlob: blob, sourceUrl: url,
        sourceKind: saved.sourceKind, audioSource, pianoQuality, sourceName: sourceKey ?? saved.sourceName, clipStart, clipEnd, skipDuet, performanceMidi: saved.performanceMidi,
        transkunResult: saved.transkunResult ?? null, cleanedResult: cleaned, playbackMidi: playback, duetArtifacts: duet,
        cleanupOptions: cleanup, engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG, ...(saved.duet?.engravingConfig ?? {}) },
        visualSettings: visual, waveform: [], error: null, busy: false, mode: restoredMode,
        progress: { stage: '', progress: 0, message: '' },
      })
      savedMediaIdRef.current = null
      await saveNow(true, true)
      notifications.show({ color: 'teal', title: '项目包已导入', message: '已恢复到当前浏览器项目库。' })
    } catch (error) {
      notifications.show({ color: 'red', title: '项目包导入失败', message: error instanceof Error ? error.message : String(error) })
    }
  }

  const processSourceFile = async (file: File, kind: 'audio' | 'video' | 'midi', url: string, options: ProcessMediaOptions) => {
    const oldUrl = studioStore.state.sourceUrl
    if (oldUrl) URL.revokeObjectURL(oldUrl)
    runTokenRef.current += 1
    savedMediaIdRef.current = null
    const id = newProjectId()
    const name = projectNameFromFile(file.name)
    const skipDuet = options.skipDuet
    const initialClipStart = kind === 'midi' ? 0 : Math.max(0, options.start)
    const initialClipEnd = kind === 'midi' ? null : options.end
    const cleanupOptions = defaultCleanupOptions(skipDuet)
    let audioPrep: AudioPrepHandle | null = null
    if (kind !== 'midi') {
      audioPrep = ensureAudioPrepTask(file)
      markAudioPrepSubmitted(audioPrep.key)
    }
    const initialPrep = audioPrep?.getSnapshot() ?? null
    const initialProgress = kind === 'midi'
      ? { stage: 'input', progress: 0.01, message: '读取文件' }
      : initialPrep?.status === 'ready'
        ? { stage: 'transcribe', progress: 0.18, message: 'Transkun 模型与分段转写', step: 'transkun-model' }
        : initialPrep
          ? { stage: 'decode', progress: audioPrepOverallProgress(initialPrep), message: audioPrepLabel(initialPrep), step: initialPrep.step }
          : { stage: 'input', progress: 0.01, message: '读取文件', step: 'container' }
    patchStudio({
      projectId: id, projectName: name, sourceFile: file, sourceBlob: file, sourceUrl: url, sourceKind: kind, audioSource: 'synth',
      pianoQuality: options.pianoQuality ?? 'fast', sourceName: file.name, clipStart: initialClipStart, clipEnd: initialClipEnd, skipDuet,
      waveform: [], performanceMidi: null, transkunResult: null, cleanedResult: null,
      playbackMidi: null, duetArtifacts: null, cleanupOptions, engravingConfig: { ...options.engravingConfig },
      visualSettings: cloneSettings(DEFAULT_VISUAL_SETTINGS), error: null, busy: true, mode: kind === 'midi' ? 'review' : 'transcribe',
      progress: initialProgress,
    })
    try {
      if (kind === 'midi') {
        setProgress('midi', 0.15, '解析 Standard MIDI File')
        const parsed = options.parsed ?? parseMidiFile(await file.arrayBuffer(), file.name)
        const { playback, cleaned } = updatePlaybackFromCleanup(cleanupOptions, parsed)
        const peaks = new Array(160).fill(0)
        for (const note of parsed.notes) {
          const idx = Math.min(peaks.length - 1, Math.max(0, Math.floor((note.start / Math.max(0.1, parsed.duration)) * peaks.length)))
          peaks[idx] = Math.min(1, peaks[idx] + note.velocity / 160)
        }
        if (skipDuet) {
          patchStudio({
            performanceMidi: parsed, playbackMidi: playback, waveform: peaks, cleanedResult: cleaned,
            busy: false, error: null, mode: 'perform', skipDuet: true,
            progress: { stage: 'done', progress: 1, message: `已跳过 DuET · ${parsed.notes.length} 个音符`, step: 'complete' },
          })
          await saveNow(true)
          notifications.show({ color: 'teal', title: '演奏 MIDI 已就绪', message: '已跳过 DuET，直接进入瀑布流。' })
          return
        }
        patchStudio({ performanceMidi: parsed, playbackMidi: playback, waveform: peaks, cleanedResult: cleaned, engravingConfig: { ...options.engravingConfig }, progress: { stage: 'midi', progress: 0.4, message: `已解析 ${parsed.notes.length} 个音符` } })
        await saveNow(true)
        await runDuet(parsed, 0.4)
        return
      }

      if (!audioPrep) throw new Error('缺少音频预处理任务。')
      const fullAudio = await waitForAudioPrep(audioPrep, id)
      if (studioStore.state.projectId !== id) return
      const clipEnd = initialClipEnd === null ? fullAudio.duration : Math.min(initialClipEnd, fullAudio.duration)
      const clipStart = Math.min(initialClipStart, Math.max(0, clipEnd - 0.01))
      const mono = sliceMonoAudio(fullAudio, clipStart, clipEnd)
      if (!mono.pcm.length || mono.duration <= 0.01) throw new Error('所选片段没有可用的音频内容。')
      const peaks = computePcmPeaks(mono.pcm, 180)
      patchStudio({ waveform: peaks, clipStart, clipEnd })
      setProgress('transcribe', 0.18, 'Transkun 模型与分段转写', 'transkun-model')
      preloadEngraving()
      const result = await transcribePcm(mono.pcm, (p) => {
        const local = Number.isFinite(p.progress) ? Number(p.progress) : 0
        const step: PipelineStepId = p.stage === 'models' ? 'transkun-model' : p.stage === 'done' ? 'hygiene' : 'transkun-infer'
        setProgress(p.stage, 0.18 + local * 0.3, p.message ?? `${p.stage}`, step)
      }, mono.channelPcm)
      const perf = performanceFromTranskun(result, file.name)
      const { playback, cleaned } = updatePlaybackFromCleanup(cleanupOptions, perf, null, skipDuet)
      if (skipDuet) {
        patchStudio({
          transkunResult: result, performanceMidi: perf, playbackMidi: playback, cleanedResult: cleaned,
          busy: false, error: null, mode: 'perform', skipDuet: true,
          progress: { stage: 'done', progress: 1, message: `已跳过 DuET · ${perf.notes.length} 个音符`, step: 'complete' },
        })
        await saveNow(true)
        notifications.show({ color: 'teal', title: '演奏 MIDI 已就绪', message: '已跳过 DuET，直接进入瀑布流。' })
        return
      }
      patchStudio({ transkunResult: result, performanceMidi: perf, playbackMidi: playback, cleanedResult: cleaned, progress: { stage: 'duet', progress: 0.5, message: `Transkun 完成 · ${perf.notes.length} 个音符`, step: 'hygiene' } })
      await saveNow(true)
      await runDuet(perf, 0.5)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      patchStudio({ busy: false, error: message, mode: kind === 'midi' ? 'review' : 'transcribe' })
      notifications.show({ color: 'red', title: '处理失败', message })
    }
  }

  const openMediaPreview = (file: File, kind: 'audio' | 'video') => {
    const previous = pendingMediaRef.current
    if (previous) URL.revokeObjectURL(previous.url)
    const pending: PendingMedia = { file, kind, url: URL.createObjectURL(file) }
    pendingMediaRef.current = pending
    setPendingMedia(pending)
  }

  const cancelMediaPreview = () => {
    const pending = pendingMediaRef.current
    if (pending) {
      cancelAudioPrepTask(pending.file)
      URL.revokeObjectURL(pending.url)
    }
    pendingMediaRef.current = null
    setPendingMedia(null)
  }

  const dismissMediaPreview = () => {
    const pending = pendingMediaRef.current
    if (pending) URL.revokeObjectURL(pending.url)
    pendingMediaRef.current = null
    setPendingMedia(null)
  }

  const confirmMediaPreview = (selection: MediaClipSelection) => {
    const pending = pendingMediaRef.current
    if (!pending) return
    pendingMediaRef.current = null
    setPendingMedia(null)
    markAudioPrepSubmitted(selection.prepKey)
    void processSourceFile(pending.file, pending.kind, pending.url, {
      start: selection.start,
      end: selection.end,
      skipDuet: selection.skipDuet,
      engravingConfig: selection.engravingConfig,
    })
  }

  const openMidiPreview = (file: File) => {
    pendingMidiRef.current = file
    setPendingMidi(file)
  }

  const cancelMidiPreview = () => {
    pendingMidiRef.current = null
    setPendingMidi(null)
  }

  const confirmMidiPreview = (selection: MidiModalSelection) => {
    const file = pendingMidiRef.current
    if (!file) return
    pendingMidiRef.current = null
    setPendingMidi(null)
    void processSourceFile(file, 'midi', URL.createObjectURL(file), {
      start: 0,
      end: null,
      skipDuet: selection.skipDuet,
      engravingConfig: selection.engravingConfig,
      parsed: selection.parsed,
      pianoQuality: selection.pianoQuality,
    })
  }

  const handleFile = (file: File) => {
    if (/\.zip$/i.test(file.name)) { void importProjectBundle(file); return }
    const kind = isMidiFile(file) || /\.(mid|midi)$/i.test(file.name) ? 'midi' : isVideoFile(file) ? 'video' : 'audio'
    if (kind === 'midi') { openMidiPreview(file); return }
    openMediaPreview(file, kind)
  }

  const handleCleanupChange = (next: CleanupOptions) => {
    const current = studioStore.state
    const normalized = normalizeCleanupOptions(next, { skipDuet: current.skipDuet })
    const { playback, cleaned } = updatePlaybackFromCleanup(normalized, current.performanceMidi, current.duetArtifacts, current.skipDuet)
    patchStudio({ cleanupOptions: normalized, cleanedResult: cleaned, playbackMidi: playback })
    scheduleSave()
  }

  const handleEngravingChange = (next: EngravingConfig) => {
    patchStudio({ engravingConfig: next })
    scheduleSave()
  }

  const handleReengrave = async () => {
    const current = studioStore.state
    if (!current.performanceMidi || !current.duetArtifacts) return
    patchStudio({ busy: true, error: null })
    setProgress('engrave', 0.05, '重新运行 DuET 可读化')
    try {
      const artifacts = await reengraveWithConfig(
        current.performanceMidi, current.duetArtifacts.records, current.duetArtifacts.frames,
        current.projectName || current.sourceName, current.engravingConfig,
        (p) => setProgress(String(p.stage ?? 'engrave'), Math.max(0.05, Number(p.progress ?? 0)), String(p.message ?? '重排中')),
      )
      const { playback, cleaned } = updatePlaybackFromCleanup(current.cleanupOptions, current.performanceMidi, artifacts, current.skipDuet)
      patchStudio({ duetArtifacts: artifacts, playbackMidi: playback, cleanedResult: cleaned, busy: false })
      await saveNow(true)
      notifications.show({ color: 'teal', title: '乐谱已重排', message: '未重新运行 DuET 神经网络。' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      patchStudio({ busy: false, error: message })
      notifications.show({ color: 'red', title: '重新排版失败', message })
    }
  }

  const handleVisualSettings = (next: VisualSettings) => { patchStudio({ visualSettings: next }); scheduleSave() }
  const handleScoreSettingsChange = (next: VisualSettings['score']) => handleVisualSettings({ ...state.visualSettings, score: next })
  const handleAudioSourceChange = (next: AudioSourceMode) => {
    const current = studioStore.state
    const audioSource = normalizeAudioSource(next, current.sourceKind, current.sourceUrl)
    patchStudio({
      audioSource,
      visualSettings: { ...current.visualSettings, audio: { ...current.visualSettings.audio, enabled: audioSource === 'original' } },
    })
    scheduleSave()
  }
  const handlePianoQualityChange = (next: PianoQuality) => {
    patchStudio({ pianoQuality: normalizePianoQuality(next) })
    scheduleSave()
  }

  const handleDemo = async () => {
    const oldUrl = studioStore.state.sourceUrl
    if (oldUrl) URL.revokeObjectURL(oldUrl)
    const perf = createDemoPerformance()
    const id = newProjectId()
    const cleanupOptions = normalizeCleanupOptions()
    const { playback, cleaned } = updatePlaybackFromCleanup(cleanupOptions, perf)
    patchStudio({
      projectId: id, projectName: 'Piano Bell 示例演奏', sourceFile: null, sourceBlob: null, sourceUrl: null, sourceKind: 'midi', audioSource: 'synth', pianoQuality: 'fast',
      sourceName: 'piano-bell-demo.mid', clipStart: 0, clipEnd: null, skipDuet: false, performanceMidi: perf, playbackMidi: playback, transkunResult: null, cleanedResult: cleaned,
      duetArtifacts: null, cleanupOptions, engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG },
      visualSettings: cloneSettings(DEFAULT_VISUAL_SETTINGS), waveform: Array.from({ length: 160 }, (_, i) => 0.25 + (Math.sin(i * 0.33) + 1) * 0.18),
      error: null, busy: true, mode: 'review', progress: { stage: 'duet', progress: 0.05, message: '准备示例演奏' },
    })
    await saveNow(true)
    await runDuet(perf, 0.05)
  }
  const openProject = async (record: ProjectRecord) => {
    const oldUrl = studioStore.state.sourceUrl
    if (oldUrl) URL.revokeObjectURL(oldUrl)
    runTokenRef.current += 1
    const blob = await loadProjectMedia(record.id).catch(() => null)
    savedMediaIdRef.current = blob ? record.id : null
    const url = blob ? URL.createObjectURL(blob) : null
    const audioSource = normalizeAudioSource(record.audioSource, record.sourceKind, url)
    const pianoQuality = normalizePianoQuality(record.pianoQuality)
    const perf = record.performanceMidi ?? null
    const duet = record.duet ? duetFromProjectRecord(record.duet) : null
    const skipDuet = !duet && !!record.skipDuet
    const cleanup = normalizeCleanupOptions(record.cleanupOptions, { skipDuet })
    const { playback, cleaned } = updatePlaybackFromCleanup(cleanup, perf, duet, skipDuet)
    const visual = normalizeVisualSettings(record.visualSettings)
    visual.audio.enabled = audioSource === 'original'
    const clipStart = typeof record.clipStart === 'number' && Number.isFinite(record.clipStart) ? Math.max(0, record.clipStart) : 0
    const clipEnd = typeof record.clipEnd === 'number' && Number.isFinite(record.clipEnd) ? record.clipEnd : null
    const restoredMode: AppMode = duet
      ? (record.stage === 'perform' ? 'perform' : 'score')
      : (record.stage === 'perform' && perf ? 'perform' : 'review')
    patchStudio({
      projectId: record.id, projectName: record.name, sourceFile: null, sourceBlob: blob, sourceUrl: url,
      sourceKind: record.sourceKind, audioSource, pianoQuality, sourceName: record.sourceName, clipStart, clipEnd, skipDuet, performanceMidi: perf,
      transkunResult: record.transkunResult ?? null, cleanedResult: cleaned, playbackMidi: playback,
      duetArtifacts: duet, cleanupOptions: cleanup,
      engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG, ...(record.duet?.engravingConfig ?? {}) },
      visualSettings: visual, waveform: [], error: null, busy: false,
      mode: restoredMode,
      progress: { stage: '', progress: 0, message: '' },
    })
  }

  const removeProject = async (id: string) => {
    try {
      await deleteProject(id); await deleteProjectMedia(id)
      if (studioStore.state.projectId === id) {
        const old = studioStore.state.sourceUrl
        if (old) URL.revokeObjectURL(old)
        resetToNew()
      }
      await invalidateRecent()
      notifications.show({ color: 'teal', title: '已删除本机项目', message: '仅删除当前浏览器中的记录。' })
    } catch (error) {
      notifications.show({ color: 'red', title: '删除失败', message: error instanceof Error ? error.message : String(error) })
    }
  }

  const resetToNew = () => {
    runTokenRef.current += 1
    savedMediaIdRef.current = null
    const old = studioStore.state.sourceUrl
    if (old) URL.revokeObjectURL(old)
    setStageUiHidden(false)
    patchStudio({
      projectId: null, projectName: '', sourceFile: null, sourceBlob: null, sourceUrl: null, sourceKind: null, audioSource: 'synth', pianoQuality: 'fast',
      sourceName: '', clipStart: 0, clipEnd: null, skipDuet: false, waveform: [], performanceMidi: null, transkunResult: null, cleanedResult: null, playbackMidi: null,
      duetArtifacts: null, cleanupOptions: normalizeCleanupOptions(), engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG },
      visualSettings: cloneSettings(DEFAULT_VISUAL_SETTINGS), error: null, busy: false, mode: 'input',
      progress: { stage: '', progress: 0, message: '' },
    })
  }

  const exportMusicXML = () => {
    if (!state.duetArtifacts) return
    downloadText(state.duetArtifacts.musicxml, `${safeDownloadBase(state.projectName)}.musicxml`, 'application/vnd.recordare.musicxml+xml')
  }
  const activeMidiExportLabel = (() => {
    const canUseDuet = !state.skipDuet && state.cleanupOptions.useDuetMidi && !!state.duetArtifacts?.scoreMidi?.byteLength
    if (canUseDuet) return state.cleanupOptions.cleanDuetMidi ? '导出清理后的 DuET MIDI' : '导出 DuET 乐谱 MIDI'
    if (state.cleanupOptions.enabled) return state.cleanupOptions.splitHands ? '导出清理并分手的演奏 MIDI' : '导出清理后的演奏 MIDI'
    if (state.cleanupOptions.splitHands) return '导出分手演奏 MIDI'
    return '导出原始演奏 MIDI'
  })()
  const exportReview = () => {
    if (!state.duetArtifacts) return
    downloadText(JSON.stringify(state.duetArtifacts.review, null, 2), `${safeDownloadBase(state.projectName)}.review.json`, 'application/json')
  }
  const exportProject = async () => {
    if (!state.projectId) return
    try {
      const current = studioStore.state
      const project = buildProjectRecord(current)
      if (current.duetArtifacts) project.duet = duetToProjectRecord(current.duetArtifacts)
      const bytes = await buildProjectBundleWithSource({
        project, performance: current.performanceMidi ?? undefined, duet: current.duetArtifacts ?? undefined,
        cleaned: current.cleanedResult ?? undefined, sourceBlob: current.sourceBlob,
      })
      downloadBlob(new Blob([bytes as BlobPart], { type: 'application/zip' }), `${safeDownloadBase(current.projectName)}.pianobell.zip`)
    } catch (error) {
      notifications.show({ color: 'red', title: '项目包导出失败', message: error instanceof Error ? error.message : String(error) })
    }
  }
  const exportActiveMidi = () => {
    const current = studioStore.state
    const base = safeDownloadBase(current.projectName)
    const canUseDuet = !current.skipDuet && current.cleanupOptions.useDuetMidi && !!current.duetArtifacts?.scoreMidi?.byteLength
    if (canUseDuet && current.duetArtifacts) {
      if (current.cleanupOptions.cleanDuetMidi && current.playbackMidi) {
        const duetPlayback = parseDuetScoreMidiForPlayback(current.duetArtifacts.scoreMidi, 'score.midi')
        const bytes = writeCleanedDuetScoreMidi(duetPlayback, current.playbackMidi.notes)
        downloadBlob(new Blob([bytes as BlobPart], { type: 'audio/midi' }), `${base}_score_cleaned.midi`)
        notifications.show({ color: 'teal', title: '已导出清理后的 DuET MIDI', message: '保留 DuET 双轨 Beat-Mapped 速度轨、staff_0/staff_1 分手与 CC64 踏板。' })
        return
      }
      downloadBlob(new Blob([current.duetArtifacts.scoreMidi as BlobPart], { type: 'audio/midi' }), `${base}_score.midi`)
      notifications.show({ color: 'teal', title: '已导出 DuET 乐谱 MIDI', message: 'Format 1 双轨 Beat-Mapped score.midi（staff_0 右手 / staff_1 左手 + 踏板）。' })
      return
    }
    const song = current.playbackMidi ?? current.performanceMidi
    if (!song) return
    const splitHands = current.cleanupOptions.splitHands === true
    const cleanedOn = current.cleanupOptions.enabled === true
    if (!cleanedOn && !splitHands && current.performanceMidi) {
      const perf = current.performanceMidi
      const bytes = writeMidi(perf.notes, {
        pedal: perf.pedal,
        ppq: perf.ppq || 480,
        tempoMicroseconds: perf.tempos[0]?.microsecondsPerBeat ?? 500000,
        tempos: perf.tempos,
        timeSignatures: perf.timeSignatures,
        pedalChannels: [0],
      })
      downloadBlob(new Blob([bytes as BlobPart], { type: 'audio/midi' }), `${base}_performance.mid`)
      notifications.show({ color: 'teal', title: '已导出原始演奏 MIDI', message: '完整保留原始演奏微时值、力度与踏板。' })
      return
    }
    const noteChannels = song.notes.map((n) => n.channel)
    const pedalChannels = [...new Set([...(splitHands ? [0, 2] : []), ...noteChannels])]
    const bytes = writeMidi(song.notes, {
      pedal: song.pedal,
      ppq: song.ppq || 960,
      tempoMicroseconds: song.tempos[0]?.microsecondsPerBeat ?? 500000,
      tempos: song.tempos,
      timeSignatures: song.timeSignatures,
      pedalChannels: pedalChannels.length ? pedalChannels : [0],
    })
    const suffix = cleanedOn ? (splitHands ? '_cleaned_hands' : '_cleaned') : '_hands'
    downloadBlob(new Blob([bytes as BlobPart], { type: 'audio/midi' }), `${base}${suffix}.mid`)
    const message = cleanedOn
      ? `已按整理页设置导出清理后版本${splitHands ? '，并写入左右手 MIDI 通道' : ''}。`
      : '已按整理页设置导出左右手分手演奏 MIDI（左手通道 3 / 右手通道 1）。'
    notifications.show({ color: 'teal', title: 'MIDI 已导出', message })
  }

  const applyModelSources = () => {
    const currentSources = getModelSources()
    const cleaned: ModelSources = {
      transkunBase: modelSources.transkunBase.trim() || getDefaultModelSources().transkunBase,
      duetBase: modelSources.duetBase.trim() || getDefaultModelSources().duetBase,
      pianoBase: modelSources.pianoBase.trim() || getDefaultModelSources().pianoBase,
    }
    const pianoChanged = cleaned.pianoBase !== currentSources.pianoBase
    setModelSources(cleaned); setSources(cleaned); clearWorkerCaches()
    if (pianoChanged) void pianoSampleBank.clear(true)
    notifications.show({
      color: 'teal',
      title: '模型源已保存',
      message: pianoChanged ? '已清空 Worker 缓存与采样钢琴缓存，下一次任务使用新地址。' : '已清空当前 Worker 会话缓存，下一次任务使用新地址。',
    })
  }

  const canReview = !!state.performanceMidi
  const canScore = !!state.duetArtifacts
  const canPerform = !!state.playbackMidi
  const tabs: Array<{ mode: AppMode; label: string; disabled: boolean }> = [
    { mode: 'input', label: '输入', disabled: false },
    { mode: 'transcribe', label: '转写', disabled: !state.sourceKind || state.sourceKind === 'midi' },
    { mode: 'review', label: '整理', disabled: !canReview },
    { mode: 'score', label: '乐谱', disabled: !canScore },
    { mode: 'perform', label: '演奏', disabled: !canPerform },
  ]
  const mode = state.mode === 'score' && !canScore ? (canReview ? 'review' : 'input')
    : state.mode === 'perform' && !canPerform ? (canReview ? 'review' : 'input')
      : state.mode === 'review' && !canReview ? 'input' : state.mode

  return (
    <div className={`piano-app mode-${mode} ${stageUiHidden && mode === 'perform' ? 'stage-ui-hidden' : ''}`} onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}>
      <nav className="floating-mode-nav" aria-label="工作阶段">
        <div className="floating-mode-tabs">
          {tabs.map((tab) => (
            <button
              type="button"
              key={tab.mode}
              className={mode === tab.mode ? 'active' : ''}
              aria-current={mode === tab.mode ? 'page' : undefined}
              disabled={tab.disabled || (state.busy && mode !== tab.mode)}
              title={tab.disabled ? (tab.mode === 'score' && state.skipDuet ? '已跳过 DuET，无乐谱' : '当前阶段不可用') : undefined}
              onClick={() => navigateMode(tab.mode)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </nav>
      <div className="floating-utility-dock" role="group" aria-label="全局工具">
        <button type="button" className="floating-nav-tool" title="模型源设置" onClick={() => setSettingsOpen(true)}>
          <IconSettings size={15} stroke={1.9} /><span>模型源设置</span>
        </button>
        <button type="button" className="floating-nav-tool" title="使用说明" onClick={() => setHelpOpen(true)}>
          <IconHelpCircle size={15} stroke={1.9} /><span>使用说明</span>
        </button>
      </div>
      <div className="app-body">
        <main className="app-main">
          {state.error && mode !== 'transcribe' && <Alert className="global-alert" color="red" icon={<IconAlertCircle size={18} />} title="当前任务没有完成" withCloseButton onClose={() => patchStudio({ error: null })}><Text size="sm">{state.error}</Text></Alert>}
          {mode === 'input' && <InputStage dragging={dragging} onDragState={setDragging} onFile={handleFile} recent={state.recentProjects} onOpenProject={openProject} onDeleteProject={removeProject} onDemo={handleDemo} onImportProject={importProjectBundle} />}
          {mode === 'transcribe' && <TranscribeStage busy={state.busy} progress={state.progress} waveform={state.waveform} performance={state.performanceMidi} hasTranskun={!!state.transkunResult || !!state.performanceMidi} hasDuet={!!state.duetArtifacts} skipDuet={state.skipDuet} onRetryDuet={() => runDuet(undefined, state.sourceKind === 'midi' ? 0.4 : 0.5)} onCancel={handleCancelTask} error={state.error} />}
          {mode === 'review' && <ReviewStage raw={state.performanceMidi} playback={state.playbackMidi} cleaned={state.cleanedResult} cleanup={state.cleanupOptions} engraving={state.engravingConfig} duet={state.duetArtifacts} skipDuet={state.skipDuet} busy={state.busy} onCleanupChange={handleCleanupChange} onEngravingChange={handleEngravingChange} onRunDuet={() => runDuet(undefined, 0.1)} onReengrave={handleReengrave} onOpenScore={() => navigateMode('score')} />}
          {mode === 'score' && <ScoreStage duet={state.duetArtifacts} song={state.playbackMidi} sourceUrl={state.sourceUrl} sourceKind={state.sourceKind} audioSource={state.audioSource} onAudioSourceChange={handleAudioSourceChange} pianoQuality={state.pianoQuality} onPianoQualityChange={handlePianoQualityChange} clipStart={state.clipStart} clipEnd={state.clipEnd} scoreSettings={state.visualSettings.score} onScoreSettingsChange={handleScoreSettingsChange} onExportMusicXML={exportMusicXML} onExportScoreMidi={exportActiveMidi} midiExportLabel={activeMidiExportLabel} onExportReview={exportReview} onExportProject={exportProject} onOpenPerform={() => navigateMode('perform')} onSaveProject={() => saveNow(false)} />}
          {mode === 'perform' && state.playbackMidi && <WaterfallStage song={state.playbackMidi} sourceUrl={state.sourceUrl} sourceKind={state.sourceKind} audioSource={state.audioSource} onAudioSourceChange={handleAudioSourceChange} pianoQuality={state.pianoQuality} onPianoQualityChange={handlePianoQualityChange} sourceFile={state.sourceBlob} sourceName={state.sourceName} title={state.projectName} clipStart={state.clipStart} clipEnd={state.clipEnd} musicxml={state.duetArtifacts?.musicxml} sync={state.duetArtifacts?.sync} settings={state.visualSettings} onSettingsChange={handleVisualSettings} onSaveMidi={exportActiveMidi} midiExportLabel={activeMidiExportLabel} uiHidden={stageUiHidden} onUiHiddenChange={setStageUiHidden} />}
          {mode !== 'transcribe' && <GlobalBusyBanner onCancel={handleCancelTask} />}
        </main>
      </div>
      <MediaClipModal
        opened={!!pendingMedia}
        file={pendingMedia?.file ?? null}
        url={pendingMedia?.url ?? null}
        kind={pendingMedia?.kind ?? 'audio'}
        onCancel={cancelMediaPreview}
        onDismiss={dismissMediaPreview}
        onConfirm={confirmMediaPreview}
      />
      <MidiPreviewModal
        opened={!!pendingMidi}
        file={pendingMidi}
        pianoQuality={state.pianoQuality}
        onPianoQualityChange={handlePianoQualityChange}
        onCancel={cancelMidiPreview}
        onConfirm={confirmMidiPreview}
      />
      <Drawer opened={settingsOpen} onClose={() => setSettingsOpen(false)} position="right" size="md" title="模型、设备与本地数据" overlayProps={{ backgroundOpacity: 0.35, blur: 2 }}>
        <Stack gap="lg">
          <Paper radius="md" p="md" className="drawer-card">
            <Group justify="space-between" mb="sm">
              <div className="panel-title-row"><strong>当前设备</strong><InfoTip label="查看设备要求">完整体验要求桌面 Chrome / Edge 与 WebGPU。Transkun 与 DuET 均默认使用 WASM SIMD FP32 以保证与官方原版结果一致。</InfoTip></div>
              <Badge color={state.gpu.supported ? 'teal' : 'felt'} variant="light">{state.gpu.supported ? '可用' : '不可用'}</Badge>
            </Group>
            <Text size="sm" c="dimmed">{state.gpu.label}</Text>
          </Paper>
          <Divider label="模型源（端侧直连）" labelPosition="left" />
          <div className="field-stack">
            <div className="field-label-row">
              <label htmlFor="model-source-transkun">Transkun 模型目录 URL</label>
              <InfoTip label="查看 Transkun 模型源说明" width={380}>开发/本地预览默认使用 /local-models/transkun/（gitignored，不进入构建）；生产环境默认优先 hf-mirror。目录内包含 transkun.onnx、transkun-heads.onnx、params.json 与 .f32/.i32 前端缓冲。hf-mirror 请求失败时，Transkun Worker 会自动切换到 huggingface.co 官方地址。</InfoTip>
            </div>
            <TextInput id="model-source-transkun" aria-label="Transkun 模型目录 URL" value={modelSources.transkunBase} onChange={(e) => setSources((s) => ({ ...s, transkunBase: e.currentTarget.value }))} />
          </div>
          <div className="field-stack">
            <div className="field-label-row">
              <label htmlFor="model-source-duet">DuET ONNX FP32 模型包 URL</label>
              <InfoTip label="查看 DuET 模型包说明" width={400}>开发/本地预览默认使用 /local-models/duet-onnx-v1/；生产环境从 hf-mirror 下载由原版 epoch83 权重导出的 FP32 ONNX 包（ioprlef/Piano-Bell-DuET-ONNX，约 436 MB），失败时回退 Hugging Face 官方地址。模型不托管在 Cloudflare 或 GitHub；下载完成后才会初始化。可改为任何镜像目录。</InfoTip>
            </div>
            <TextInput id="model-source-duet" aria-label="DuET ONNX FP32 模型包 URL" value={modelSources.duetBase} onChange={(e) => setSources((s) => ({ ...s, duetBase: e.currentTarget.value }))} />
          </div>
          <div className="field-stack">
            <div className="field-label-row">
              <label htmlFor="model-source-piano">Salamander 钢琴采样包 URL</label>
              <InfoTip label="查看 Salamander 采样包说明" width={430}>开发/本地预览默认使用 /local-models/piano/（gitignored，不进入构建）；生产环境优先从 hf-mirror 下载 ioprlef/Piano-Bell-Salamander-Piano，失败回退 Hugging Face。采样为 Salamander Grand Piano V3（Yamaha C5，Alexander Holm，CC BY 3.0），含快速 8 层（v1/v3/v5/v7/v9/v11/v13/v16，32 kHz）与高质量 16 层（v1–v16，44.1 kHz）、30 个根音、离键、踏板与 harmS 共鸣。可用 node scripts/models/prepare_salamander_piano.mjs 生成本地包。</InfoTip>
            </div>
            <TextInput id="model-source-piano" aria-label="Salamander 钢琴采样包 URL" value={modelSources.pianoBase} onChange={(e) => setSources((s) => ({ ...s, pianoBase: e.currentTarget.value }))} />
          </div>
          <Group grow><Button color="felt" onClick={applyModelSources}>保存并清空缓存</Button><Button variant="default" onClick={() => { setSources(getDefaultModelSources()); }}>恢复默认</Button></Group>
          <Divider label={<span className="divider-with-help">模型说明<InfoTip label="查看模型与第三方许可" width={430}>Transkun：MIT，模型与论文来自 Yujia Yan 等；DuET：代码 MIT，Wayne42/DuET epoch83 权重 CC BY-NC 4.0；Salamander Grand Piano V3 采样：Alexander Holm，CC BY 3.0；piano-midi-cleanup 策略：AGPL-3.0-only；Trifle 视觉与交互参考：AGPL-3.0。本项目为非商业开源项目。</InfoTip></span>} labelPosition="left" />
        </Stack>
      </Drawer>

      <Modal opened={helpOpen} onClose={() => setHelpOpen(false)} size="lg" title="Piano Bell 使用说明" centered>
        <Stack gap={0} className="help-copy">
          <div className="help-topic"><h3>输入 → 转写 → 整理 → 乐谱 → 演奏</h3><InfoTip label="查看工作流程说明" width={380}>音频/视频先由 MediaBunny + WebCodecs 在端侧提取 44.1 kHz 立体声 PCM，再由 Transkun 2.0.1 转成原始演奏 MIDI。MIDI 输入直接进入这条流水线。</InfoTip></div>
          <div className="help-topic"><h3>清理边界</h3><InfoTip label="查看清理边界说明" width={400}>DuET 永远读取 Transkun / 导入的原始 MIDI。有 DuET 结果时默认开启“使用由 DuET 输出的 MIDI”（staff_0 右手 / staff_1 左手），可叠加开启清理；跳过 DuET 时默认开启“左右手分手”（左手通道 3 / 右手通道 1），“轻量演奏清理”默认关闭。导出的 MIDI 会与当前整理页选择保持一致。</InfoTip></div>
          <div className="help-topic"><h3>原始 FP32 精度</h3><InfoTip label="查看 DuET FP32 说明" width={400}>DuET 的编码器与单步预测器由官方 epoch83 权重导出为 ONNX，保持 FP32；编码器处理 8 秒历史 + 32 秒窗口，预测器逐音约束预测，再把原始记录交给 Pyodide 中运行的 DuET 1.3.2 原版 Python 可读化引擎。</InfoTip></div>
          <div className="help-topic"><h3>钢琴音源与踏板</h3><InfoTip label="查看钢琴音源说明" width={420}>MIDI 合成默认使用 Salamander Grand Piano V3（Yamaha C5，Alexander Holm，CC BY 3.0），可在「快速 · 8 层」与「高质量 · 16 层」间切换（按项目保存），支持 CC64 延音踏板、离键、踏板与 harmS 共鸣；首次按需加载并显示进度，之后复用 Cache Storage，失败时自动回退内置合成。乐谱与瀑布流可切换「MIDI 合成 / 原音频」，纯 MIDI 项目没有原音频。</InfoTip></div>
          <div className="help-topic"><h3>舞台、效果与导出</h3><InfoTip label="查看舞台与导出说明" width={400}>舞台按 Trifle 的参数体系提供音符、键盘、接触线、发光、粒子、背景、曲谱同步、音频偏移、Web MIDI 与逐帧视频导出。视频导出使用同一个渲染器与 WebCodecs；H.265/4K/60 实际可用性由设备编码器决定，不支持时会明确报错。</InfoTip></div>
          <div className="help-topic"><h3>首次加载速度</h3><InfoTip label="查看首次加载说明" width={380}>Transkun 约 57 MB，DuET FP32 包约 436 MB，Salamander 钢琴采样包约 77 MB（含快速 8 层与高质量 16 层；按当前 MIDI 用到的力度层/根音按需加载）；下载后浏览器会复用 Worker / Cache Storage 缓存。Transkun 与 DuET 均默认使用高精度 WASM SIMD FP32（保证与官方原版结果一致）。</InfoTip></div>
          <Divider my="md" />
          <Text size="xs" c="dimmed">Piano Bell 是本地优先实验性工作台。请自行确认输入音频、视频和乐谱的版权；模型许可证与第三方声明见仓库 <Code>THIRD_PARTY_NOTICES.md</Code>。</Text>
        </Stack>
      </Modal>
    </div>
  )
}
