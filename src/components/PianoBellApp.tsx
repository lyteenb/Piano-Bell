import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useStore } from '@tanstack/react-store'
import { strFromU8 } from 'fflate'
import {
  Accordion, Alert, Button, Code, Divider, Group, Modal, Progress,
  Stack, Text,
} from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconAlertCircle, IconHelpCircle, IconSettings } from '@tabler/icons-react'
import type { AppMode, AudioSourceMode, CleanupOptions, EngravingConfig, ParsedMidi, PianoQuality, ProjectRecord } from '../lib/types'
import { DEFAULT_ENGRAVING_CONFIG, defaultCleanupOptions, normalizeCleanupOptions } from '../lib/types'
import { buildProjectRecord, normalizeAudioSource, normalizePianoQuality, patchStudio, setProgress, studioStore } from '../lib/store'
import {
  computePcmPeaks, isMidiFile, isVideoFile, sliceMonoAudio, type MonoAudio,
} from '../lib/media'
import {
  audioPrepLabel, audioPrepOverallProgress, cancelAudioPrepTask, ensureAudioPrepTask, markAudioPrepSubmitted,
  type AudioPrepHandle,
} from '../lib/audioPrep'
import { runMidiTask, cachedPreview, rememberPreview, previewMidi } from '../lib/midiTasks'
import { alignForExport } from '../lib/midiOperations'
import { resolvePreview, type PreviewInput } from '../lib/cleanup'
import { useChords } from '../lib/useChords'
import { injectChordSymbolsIntoMusicXml } from '../lib/pmc/musicXmlChords'
import { performanceFromTranskun, reengraveWithConfig, runDuetPipeline } from '../lib/pipeline'
import type { PipelineStepId } from '../lib/pipelineSteps'
import {
  type BundleInput, deleteProject, MAX_BUNDLE_SOURCE_BYTES, downloadBlob, parseProjectBundle,
  downloadText, duetFromProjectRecord, duetToProjectRecord, listProjects, loadProjectMedia, newProjectId,
  safeDownloadBase, saveProject, savePreferences, loadProject, MAX_BUNDLE_BYTES,
} from '../lib/projectStore'
import { cancelAllWorkers, preloadEngraving, transcribePcm } from '../lib/workers'
import { checkBrowserSupport } from '../lib/browserSupport'
import { useModelLibrary } from '../lib/modelLibrary'
import { ModelSettings } from './ModelSettings'
import { LiquidGlassBar } from './LiquidGlassBar'
import { cloneSettings, DEFAULT_VISUAL_SETTINGS, normalizeVisualSettings, type VisualSettings } from '../lib/visualizer/settings'
import { InputStage, ScoreStage, TranscribeStage } from './Stages'
import { MediaClipModal, type MediaClipSelection } from './MediaClipModal'
import { MidiPreviewModal, type MidiModalSelection } from './MidiPreviewModal'
import { preloadForFile, preloadModeChunk, preloadReviewStage, preloadWaterfallStage } from '../lib/stagePreload'
const ReviewStage = lazy(() => preloadReviewStage().then((m) => ({ default: m.ReviewStage })))
const WaterfallStage = lazy(() => preloadWaterfallStage().then((m) => ({ default: m.WaterfallStage })))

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

function notifyPerformanceReady() {
  // The stage itself confirms the transition on small touch screens.
  if (!window.matchMedia('(pointer: coarse)').matches) {
    notifications.show({ color: 'teal', title: '演奏 MIDI 已就绪', message: '已跳过 DuET，直接进入瀑布流。' })
  }
}

export function PianoBellApp({ routeMode }: { routeMode?: AppMode }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const state = useStore(studioStore, (s) => s)
  const [dragging, setDragging] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [stageUiHidden, setStageUiHidden] = useState(false)
  const [stageExporting, setStageExporting] = useState(false)
  const library = useModelLibrary()
  const { data: support } = useQuery({ queryKey: ['browser-support'], queryFn: checkBrowserSupport, enabled: typeof window !== 'undefined', staleTime: 60_000 })
  const canInfer = support?.wasm !== false
  const transkunReady = canInfer && !!library.inventory.transkunBase?.ready && !(library.job?.pack === 'transkunBase' && library.job.deleting)
  const duetReady = canInfer && !!library.inventory.duetBase?.ready && !(library.job?.pack === 'duetBase' && library.job.deleting)
  const [pendingMedia, setPendingMedia] = useState<PendingMedia | null>(null)
  const pendingMediaRef = useRef<PendingMedia | null>(null)
  const [pendingMidi, setPendingMidi] = useState<File | null>(null)
  const pendingMidiRef = useRef<File | null>(null)
  const fullSavePending = useRef(false)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const savedMediaIdRef = useRef<string | null>(null)
  const runTokenRef = useRef(0)
  const recentQuery = useQuery({ queryKey: ['recent-projects'], queryFn: listProjects, staleTime: 0 })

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
    if (state.mode !== 'perform' && stageExporting) setStageExporting(false)
  }, [state.mode, stageUiHidden, stageExporting])
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' })
  }, [state.mode, state.projectId])
  useEffect(() => () => {
    const pendingUrl = pendingMediaRef.current?.url
    if (pendingUrl) URL.revokeObjectURL(pendingUrl)
  }, [])

  const invalidateRecent = async () => { await queryClient.invalidateQueries({ queryKey: ['recent-projects'] }) }

  const saveNow = async (silent = true, forceMedia = false, preferencesOnly = false): Promise<boolean> => {
    const current = studioStore.state
    if (!current.projectId) return false
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = null
    fullSavePending.current = false
    try {
      if (preferencesOnly && savedMediaIdRef.current === current.projectId) {
        await savePreferences(current.projectId, {
          visualSettings: current.visualSettings as unknown as Record<string, unknown>,
          audioSource: current.audioSource, pianoQuality: current.pianoQuality, stage: current.mode,
        })
        await invalidateRecent()
        return true
      }
      const record = buildProjectRecord(current)
      if (current.duetArtifacts) record.duet = duetToProjectRecord(current.duetArtifacts)
      if (current.duetArtifacts) record.stage = current.mode === 'input' || current.mode === 'transcribe' ? 'review' : current.mode
      const media = current.sourceBlob && (forceMedia || savedMediaIdRef.current !== current.projectId) ? current.sourceBlob : undefined
      await saveProject(record, media)
      if (media && studioStore.state.projectId === current.projectId) savedMediaIdRef.current = current.projectId
      await invalidateRecent()
      if (!silent) notifications.show({ color: 'teal', title: '已保存到本机', message: '项目库中已更新。' })
      return true
    } catch (error) {
      notifications.show({ id: 'project-save-error', color: 'red', title: '本机保存失败', message: '当前内容仍可使用，请导出项目包备份。' + (error instanceof Error ? error.message : String(error)) })
      return false
    }
  }
  const bundleCancel = useRef<(() => void) | null>(null)
  useEffect(() => () => bundleCancel.current?.(), [])
  function runBundle<T>(input: File | BundleInput): Promise<T> {
    if (studioStore.state.busy || bundleCancel.current) return Promise.reject(new Error('请等待当前任务完成。'))
    return new Promise<T>((resolve, reject) => {
      const worker = new Worker(new URL('../lib/bundle.worker.ts', import.meta.url), { type: 'module' })
      patchStudio({ busy: true })
      setProgress('bundle', 0.1, input instanceof File ? '读取项目包' : '整理项目文件')
      const finish = () => {
        bundleCancel.current = null
        worker.terminate()
        patchStudio({ busy: false })
      }
      bundleCancel.current = () => { finish(); reject(new DOMException('已取消', 'AbortError')) }
      worker.onmessage = ({ data }) => {
        if (data.progress) { setProgress('bundle', data.progress, data.message); return }
        finish()
        if (data.error) reject(new Error(data.error))
        else resolve(data.result)
      }
      worker.onerror = worker.onmessageerror = () => { finish(); reject(new Error('项目处理线程异常，请检查可用内存。')) }
      try { worker.postMessage(input) } catch (error) { finish(); reject(error) }
    })
  }
  const handleCancelTask = () => {
    if (bundleCancel.current) { bundleCancel.current(); return }
    runTokenRef.current += 1
    if (studioStore.state.sourceFile) cancelAudioPrepTask(studioStore.state.sourceFile)
    previewAbort.current?.abort()
    cancelAllWorkers()
    patchStudio({ busy: false, error: null, progress: { stage: '', progress: 0, message: '任务已取消' } })
    notifications.show({ color: 'gray', title: '已取消当前任务', message: '已中止正在进行的端侧推理。' })
  }
  const scheduleSave = (preferencesOnly = false) => {
    fullSavePending.current ||= !preferencesOnly
    if (saveTimer.current) clearTimeout(saveTimer.current)
    const projectId = studioStore.state.projectId
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null
      if (studioStore.state.projectId === projectId) void saveNow(true, false, !fullSavePending.current)
    }, 450)
  }

  useEffect(() => {
    const flush = () => {
      if (!saveTimer.current) return
      clearTimeout(saveTimer.current)
      saveTimer.current = null
      void saveNow(true, false, !fullSavePending.current)
    }
    const onVisibility = () => { if (document.hidden) flush() }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  const navigateMode = (mode: AppMode) => {
    patchStudio({ mode })
    if (studioStore.state.projectId) void navigate({ to: '/studio', search: { mode } as any })
  }

  const previewAbort = useRef<AbortController | null>(null)
  useEffect(() => () => { previewAbort.current?.abort() }, [])
  const updatePlaybackFromCleanup = (options: CleanupOptions, performance: ParsedMidi | null,
    duet: PreviewInput['duet'] = null, skipDuet = false) => {
    previewAbort.current?.abort()
    const controller = new AbortController()
    previewAbort.current = controller
    return previewMidi({ kind: 'preview', options,
      source: { performance, duet: duet ? { scoreMidi: duet.scoreMidi } : null, skipDuet },
    }, controller.signal)
  }

  const runDuet = async (performance?: ParsedMidi, baseProgress = 0) => {
    preloadModeChunk('score', true)
    const current = studioStore.state
    if (!duetReady) { setSettingsOpen(true); return }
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
      const { playback, cleaned } = await updatePlaybackFromCleanup(nextCleanup, perf, artifacts, false)
      if (token !== runTokenRef.current) return
      patchStudio({ duetArtifacts: artifacts, cleanupOptions: nextCleanup, playbackMidi: playback, cleanedResult: cleaned, busy: false, error: null, mode: 'score', skipDuet: false })
      await saveNow(true)
      if (runTokenRef.current !== token) return
      notifications.show({ color: 'teal', title: 'DuET 完成', message: 'MusicXML、score.midi、review 与同步映射已生成。' })
    } catch (error) {
      if (runTokenRef.current !== token || studioStore.state.projectId !== activeProjectId) return
      const message = error instanceof Error ? error.message : String(error)
      patchStudio({ busy: false, error: message, mode: 'review' })
      notifications.show({ color: 'red', title: 'DuET 推理失败', message })
    }
  }

  const importProjectBundle = async (file: File) => {
    const token = ++runTokenRef.current
    let pendingUrl: string | null = null
    try {
      if (file.size > MAX_BUNDLE_BYTES) throw new Error('项目包过大，无法在浏览器中解压。')
      const { manifest, files } = await runBundle<ReturnType<typeof parseProjectBundle>>(file)
      const storage = await navigator.storage?.estimate?.().catch(() => undefined)
      const required = Object.values(files).reduce((sum, bytes) => sum + bytes.byteLength, 0)
      if (storage?.quota && storage.quota - (storage.usage ?? 0) < required) throw new Error('本机可用存储不足，请清理空间后重新导入。')
      if (token !== runTokenRef.current) return
      const saved = manifest.project as ProjectRecord
      if (!saved || !saved.performanceMidi) throw new Error('项目包缺少 performanceMidi 数据。')
      const oldUrl = studioStore.state.sourceUrl
      const musicxml = files['score.musicxml'] ? strFromU8(files['score.musicxml']) : saved.duet?.musicxml
      const duet = saved.duet && musicxml ? duetFromProjectRecord({ ...saved.duet, musicxml }) : null
      if (duet && files['score.mid'] && files['score.mid'].byteLength > 0) {
        duet.scoreMidi = files['score.mid']
      }
      const sourceKey = Object.keys(files).find((k) => k.startsWith('source.'))
      const ext = sourceKey?.split('.').pop()?.toLowerCase() ?? ''
      const mimeTypes: Record<string, string> = {
        mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: saved.sourceKind === 'audio' ? 'audio/webm' : 'video/webm',
        mkv: 'video/x-matroska', mid: 'audio/midi', midi: 'audio/midi', mp3: 'audio/mpeg', wav: 'audio/wav',
        flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg',
      }
      const mime = mimeTypes[ext] || 'application/octet-stream'
      const blob = sourceKey ? new Blob([files[sourceKey] as BlobPart], { type: mime }) : null
      const url = pendingUrl = blob ? URL.createObjectURL(blob) : null
      const id = newProjectId()
      const audioSource = normalizeAudioSource(saved.audioSource, saved.sourceKind, url)
      const pianoQuality = normalizePianoQuality(saved.pianoQuality)
      const skipDuet = !duet && !!saved.skipDuet
      const cleanup = normalizeCleanupOptions(saved.cleanupOptions, { skipDuet })
      const { playback, cleaned } = await updatePlaybackFromCleanup(cleanup, saved.performanceMidi, duet, skipDuet)
      if (token !== runTokenRef.current) throw new DOMException('已取消', 'AbortError')
      const visual = normalizeVisualSettings(saved.visualSettings)
      visual.audio.enabled = audioSource === 'original'
      const clipStart = typeof saved.clipStart === 'number' && Number.isFinite(saved.clipStart) ? Math.max(0, saved.clipStart) : 0
      const clipEnd = typeof saved.clipEnd === 'number' && Number.isFinite(saved.clipEnd) ? saved.clipEnd : null
      const restoredMode: AppMode = saved.stage === 'score' ? 'score' : duet
        ? (saved.stage === 'perform' ? 'perform' : 'score')
        : (saved.stage === 'perform' && saved.performanceMidi ? 'perform' : 'review')
      patchStudio({
        projectId: id, projectName: `${saved.name || '导入项目'}`, sourceFile: null, sourceBlob: blob, sourceUrl: url,
        sourceKind: saved.sourceKind, audioSource, pianoQuality, sourceName: saved.sourceName || sourceKey || 'source', clipStart, clipEnd, skipDuet, performanceMidi: saved.performanceMidi,
        transkunResult: saved.transkunResult ?? null, cleanedResult: cleaned, playbackMidi: playback, duetArtifacts: duet,
        cleanupOptions: cleanup, engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG, ...(saved.duet?.engravingConfig ?? {}) },
        visualSettings: visual, waveform: [], error: null, busy: false, mode: restoredMode,
        progress: { stage: '', progress: 0, message: '' },
      })
      savedMediaIdRef.current = null
      pendingUrl = null
      if (oldUrl) URL.revokeObjectURL(oldUrl)
      if (!await saveNow(true, true) || token !== runTokenRef.current) return
      notifications.show({ color: 'teal', title: '项目包已导入', message: '已恢复到当前浏览器项目库。' })
    } catch (error) {
      if (pendingUrl) URL.revokeObjectURL(pendingUrl)
      if (error instanceof DOMException && error.name === 'AbortError') return
      notifications.show({ color: 'red', title: '项目包导入失败', message: error instanceof Error ? error.message : String(error) })
    }
  }

  const processSourceFile = async (file: File, kind: 'audio' | 'video' | 'midi', url: string, options: ProcessMediaOptions) => {
    if (kind !== 'midi' && !transkunReady) { URL.revokeObjectURL(url); setSettingsOpen(true); return }
    const oldUrl = studioStore.state.sourceUrl
    if (oldUrl) URL.revokeObjectURL(oldUrl)
    const token = ++runTokenRef.current
    savedMediaIdRef.current = null
    const id = newProjectId()
    const name = projectNameFromFile(file.name)
    const skipDuet = options.skipDuet || !duetReady
    if (!skipDuet) preloadModeChunk('score', true)
    const initialClipStart = kind === 'midi' ? 0 : Math.max(0, options.start)
    const initialClipEnd = kind === 'midi' ? null : options.end
    const cleanupOptions = defaultCleanupOptions(skipDuet)
    let audioPrep: AudioPrepHandle | null = null
    if (kind !== 'midi') {
      audioPrep = ensureAudioPrepTask(file)
      markAudioPrepSubmitted(audioPrep.key)
    }
    const visualSettings = cloneSettings(DEFAULT_VISUAL_SETTINGS)
    if (kind === 'video') {
      visualSettings.background.type = 'video'
      visualSettings.background.video.source = 'input'
      visualSettings.audio.enabled = true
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
      projectId: id, projectName: name, sourceFile: file, sourceBlob: file, sourceUrl: url, sourceKind: kind, audioSource: kind === 'video' ? 'original' : 'synth',
      pianoQuality: options.pianoQuality ?? 'fast', sourceName: file.name, clipStart: initialClipStart, clipEnd: initialClipEnd, skipDuet,
      waveform: [], performanceMidi: null, transkunResult: null, cleanedResult: null,
      playbackMidi: null, duetArtifacts: null, cleanupOptions, engravingConfig: { ...options.engravingConfig },
      visualSettings, error: null, busy: true, mode: kind === 'midi' ? 'review' : 'transcribe',
      progress: initialProgress,
    })
    try {
      if (kind === 'midi') {
        setProgress('midi', 0.15, '解析 Standard MIDI File')
        const parsed = options.parsed ?? await runMidiTask({ kind: 'parse', file })
        if (runTokenRef.current !== token) return
        const { playback, cleaned } = await updatePlaybackFromCleanup(cleanupOptions, parsed)
        if (token !== runTokenRef.current) return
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
          if (runTokenRef.current === token) notifyPerformanceReady()
          return
        }
        patchStudio({ performanceMidi: parsed, playbackMidi: playback, waveform: peaks, cleanedResult: cleaned, engravingConfig: { ...options.engravingConfig }, progress: { stage: 'midi', progress: 0.4, message: `已解析 ${parsed.notes.length} 个音符` } })
        await saveNow(true)
        if (runTokenRef.current === token) await runDuet(parsed, 0.4)
        return
      }

      if (!audioPrep) throw new Error('缺少音频预处理任务。')
      const fullAudio = await waitForAudioPrep(audioPrep, id)
      if (runTokenRef.current !== token || studioStore.state.projectId !== id) return
      const clipEnd = initialClipEnd === null ? fullAudio.duration : Math.min(initialClipEnd, fullAudio.duration)
      const clipStart = Math.min(initialClipStart, Math.max(0, clipEnd - 0.01))
      const mono = sliceMonoAudio(fullAudio, clipStart, clipEnd)
      if (!mono.pcm.length || mono.duration <= 0.01) throw new Error('所选片段没有可用的音频内容。')
      const peaks = computePcmPeaks(mono.pcm, 180)
      patchStudio({ waveform: peaks, clipStart, clipEnd })
      setProgress('transcribe', 0.18, 'Transkun 模型与分段转写', 'transkun-model')
      if (!skipDuet) preloadEngraving()
      const result = await transcribePcm(mono.pcm, (p) => {
        if (runTokenRef.current !== token) return
        const local = Number.isFinite(p.progress) ? Number(p.progress) : 0
        const step: PipelineStepId = p.stage === 'models' ? 'transkun-model' : p.stage === 'done' ? 'hygiene' : 'transkun-infer'
        setProgress(p.stage, 0.18 + local * 0.3, p.message ?? `${p.stage}`, step)
      }, mono.channelPcm)
      if (runTokenRef.current !== token) return
      const perf = performanceFromTranskun(result, file.name)
      const { playback, cleaned } = await updatePlaybackFromCleanup(cleanupOptions, perf, null, skipDuet)
      if (token !== runTokenRef.current) return
      if (skipDuet) {
        patchStudio({
          transkunResult: result, performanceMidi: perf, playbackMidi: playback, cleanedResult: cleaned,
          busy: false, error: null, mode: 'perform', skipDuet: true,
          progress: { stage: 'done', progress: 1, message: `已跳过 DuET · ${perf.notes.length} 个音符`, step: 'complete' },
        })
        await saveNow(true)
        if (runTokenRef.current === token) notifyPerformanceReady()
        return
      }
      patchStudio({ transkunResult: result, performanceMidi: perf, playbackMidi: playback, cleanedResult: cleaned, progress: { stage: 'duet', progress: 0.5, message: `Transkun 完成 · ${perf.notes.length} 个音符`, step: 'hygiene' } })
      await saveNow(true)
      if (runTokenRef.current === token) await runDuet(perf, 0.5)
    } catch (error) {
      if (runTokenRef.current !== token) return
      const message = error instanceof Error ? error.message : String(error)
      patchStudio({ busy: false, error: message, mode: kind === 'midi' ? 'review' : 'transcribe' })
      notifications.show({ color: 'red', title: '处理失败', message })
    }
  }

  const openMediaPreview = (file: File, kind: 'audio' | 'video') => {
    runTokenRef.current += 1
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
    cancelMediaPreview()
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
    runTokenRef.current += 1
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
    if (studioStore.state.busy) return
    if (saveTimer.current) void saveNow(true)
    if (/\.zip$/i.test(file.name)) { void importProjectBundle(file); return }
    const kind = isMidiFile(file) || /\.(mid|midi)$/i.test(file.name) ? 'midi' : isVideoFile(file) ? 'video' : 'audio'
    if (kind === 'midi') { preloadForFile(); openMidiPreview(file); return }
    if (!transkunReady) { setSettingsOpen(true); return }
    preloadForFile()
    openMediaPreview(file, kind)
  }

  const [cleanupDraft, setCleanupDraft] = useState<CleanupOptions | null>(null)
  const cleanupJob = useRef<{ worker: Worker; raw: ParsedMidi; score?: Uint8Array; skip: boolean; pending: boolean } | null>(null)
  const stopCleanup = () => {
    cleanupJob.current?.worker.terminate()
    cleanupJob.current = null
  }
  useEffect(() => {
    setCleanupDraft(null)
    return stopCleanup
  }, [state.projectId, state.mode, state.performanceMidi, state.duetArtifacts])

  const handleCleanupChange = (next: CleanupOptions) => {
    const current = studioStore.state
    const normalized = normalizeCleanupOptions(next, { skipDuet: current.skipDuet })
    const raw = current.performanceMidi
    const score = current.duetArtifacts?.scoreMidi
    const skip = current.skipDuet
    const task = { kind: 'preview' as const, options: normalized,
      source: { performance: raw, duet: score ? { scoreMidi: score } : null, skipDuet: skip } }
    const apply = ({ playback, cleaned }: Pick<ReturnType<typeof resolvePreview>, 'playback' | 'cleaned'>) => {
      rememberPreview(task, { playback, cleaned })
      setCleanupDraft(null)
      patchStudio({ cleanupOptions: normalized, cleanedResult: cleaned, playbackMidi: playback })
      scheduleSave()
    }
    const cached = cachedPreview(task)
    if (cached) {
      if (cleanupJob.current?.pending) stopCleanup()
      return apply(cached)
    }
    const fallback = () => apply(resolvePreview(normalized, raw, current.duetArtifacts, skip))
    if (!raw || (raw.notes.length < 1000 && !score) || typeof Worker === 'undefined') return fallback()
    try {
      let job = cleanupJob.current
      const reuse = job && !job.pending && job.raw === raw && job.score === score && job.skip === skip
      if (!reuse || !job) {
        stopCleanup()
        const worker = new Worker(new URL('../lib/cleanup.worker.ts', import.meta.url), { type: 'module' })
        cleanupJob.current = job = { worker, raw, score, skip, pending: false }
      }
      setCleanupDraft(normalized)
      job.pending = true
      job.worker.onmessage = ({ data }) => {
        if (cleanupJob.current !== job) return
        job.pending = false
        apply(data)
      }
      job.worker.onmessageerror = job.worker.onerror = () => {
        if (cleanupJob.current !== job) return
        stopCleanup()
        fallback()
      }
      job.worker.postMessage({ options: normalized, source: reuse ? undefined :
        { performance: raw, duet: score ? { scoreMidi: score } : null, skipDuet: skip } })
    } catch {
      stopCleanup()
      fallback()
    }
  }

  const handleEngravingChange = (next: EngravingConfig) => {
    patchStudio({ engravingConfig: next })
    scheduleSave()
  }

  const handleReengrave = async () => {
    const current = studioStore.state
    if (!current.performanceMidi || !current.duetArtifacts) return
    const token = ++runTokenRef.current
    patchStudio({ busy: true, error: null })
    setProgress('engrave', 0.05, '重新运行 DuET 可读化')
    try {
      const artifacts = await reengraveWithConfig(
        current.performanceMidi, current.duetArtifacts.records, current.duetArtifacts.frames,
        current.projectName || current.sourceName, current.engravingConfig,
        (p) => token === runTokenRef.current && setProgress(String(p.stage ?? 'engrave'), Math.max(0.05, Number(p.progress ?? 0)), String(p.message ?? '重排中')),
      )
      if (token !== runTokenRef.current) return
      const { playback, cleaned } = await updatePlaybackFromCleanup(current.cleanupOptions, current.performanceMidi, artifacts, current.skipDuet)
      if (token !== runTokenRef.current) return
      patchStudio({ duetArtifacts: artifacts, playbackMidi: playback, cleanedResult: cleaned, busy: false })
      await saveNow(true)
      if (runTokenRef.current !== token) return
      notifications.show({ color: 'teal', title: '乐谱已重排', message: '未重新运行 DuET 神经网络。' })
    } catch (error) {
      if (token !== runTokenRef.current) return
      const message = error instanceof Error ? error.message : String(error)
      patchStudio({ busy: false, error: message })
      notifications.show({ color: 'red', title: '重新排版失败', message })
    }
  }

  const handleVisualSettings = (next: VisualSettings) => { patchStudio({ visualSettings: next }); scheduleSave(true) }
  const handleScoreSettingsChange = (next: VisualSettings['score']) => handleVisualSettings({ ...state.visualSettings, score: next })
  const handleAudioSourceChange = (next: AudioSourceMode) => {
    const current = studioStore.state
    const audioSource = normalizeAudioSource(next, current.sourceKind, current.sourceUrl)
    patchStudio({
      audioSource,
      visualSettings: { ...current.visualSettings, audio: { ...current.visualSettings.audio, enabled: audioSource === 'original' } },
    })
    scheduleSave(true)
  }
  const handlePianoQualityChange = (next: PianoQuality) => {
    patchStudio({ pianoQuality: normalizePianoQuality(next) })
    scheduleSave(true)
  }

  const openProject = async ({ id }: Pick<ProjectRecord, 'id'>) => {
    if (studioStore.state.busy) return
    if (saveTimer.current && !await saveNow(true)) return
    const token = ++runTokenRef.current
    let blob: Blob | null
    let record: ProjectRecord | null
    try {
      ;[record, blob] = await Promise.all([loadProject(id), loadProjectMedia(id)])
      if (!record) throw new Error('项目已删除')
    } catch {
      if (token === runTokenRef.current) notifications.show({ color: 'red', title: '打开项目失败', message: '无法读取本机源文件，请重试。' })
      return
    }
    if (token !== runTokenRef.current) return
    const perf = record.performanceMidi ?? null
    const duet = record.duet ? duetFromProjectRecord(record.duet) : null
    const skipDuet = !duet && !!record.skipDuet
    const cleanup = normalizeCleanupOptions(record.cleanupOptions, { skipDuet })
    let result
    try {
      result = await updatePlaybackFromCleanup(cleanup, perf, duet, skipDuet)
    } catch (error) {
      if (token === runTokenRef.current) notifications.show({ color: 'red', title: '打开项目失败', message: String(error) })
      return
    }
    if (token !== runTokenRef.current) return
    const { playback, cleaned } = result
    const oldUrl = studioStore.state.sourceUrl
    if (oldUrl) URL.revokeObjectURL(oldUrl)
    savedMediaIdRef.current = blob ? record.id : null
    const url = blob ? URL.createObjectURL(blob) : null
    const audioSource = normalizeAudioSource(record.audioSource, record.sourceKind, url)
    const pianoQuality = normalizePianoQuality(record.pianoQuality)
    const visual = normalizeVisualSettings(record.visualSettings)
    visual.audio.enabled = audioSource === 'original'
    const clipStart = typeof record.clipStart === 'number' && Number.isFinite(record.clipStart) ? Math.max(0, record.clipStart) : 0
    const clipEnd = typeof record.clipEnd === 'number' && Number.isFinite(record.clipEnd) ? record.clipEnd : null
    const restoredMode: AppMode = record.stage === 'score' && perf ? 'score' : duet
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
      if (studioStore.state.projectId === id && saveTimer.current) {
        clearTimeout(saveTimer.current)
        saveTimer.current = null
        fullSavePending.current = false
      }
      await deleteProject(id)
      if (studioStore.state.projectId === id) {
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

  const shift = state.playbackMidi?.playbackShift ?? 0
  const playbackSync = useMemo(() => {
    const sync = state.duetArtifacts?.sync
    if (!shift || !sync) return sync
    return { ...sync, duration: Math.max(0, sync.duration + shift),
      points: sync.points.map(p => ({ ...p, performanceTime: p.performanceTime + shift })) }
  }, [state.duetArtifacts?.sync, shift])
  const chords = useChords(state.visualSettings.score.showChordSymbols && state.duetArtifacts?.musicxml &&
    (state.mode === 'score' || state.mode === 'perform') ? state.playbackMidi ?? state.performanceMidi : null)
  useEffect(() => {
    if (chords.failed) notifications.show({ color: 'orange', message: '和弦分析失败，本次乐谱将不含和弦标记。' })
  }, [chords.failed])
  const displayMusicXml = useMemo(() => {
    const rawXml = state.duetArtifacts?.musicxml
    if (!rawXml) return ''
    if (!state.visualSettings.score.showChordSymbols) return rawXml
    const chordSource = state.playbackMidi ?? state.performanceMidi
    return injectChordSymbolsIntoMusicXml(rawXml, chordSource, playbackSync, chords.segments)
  }, [
    state.duetArtifacts?.musicxml,
    playbackSync,
    state.visualSettings.score.showChordSymbols, chords.segments,
    state.playbackMidi,
    state.performanceMidi,
  ])

  const effectiveDuet = useMemo(
    () => (state.duetArtifacts ? { ...state.duetArtifacts, sync: playbackSync!, musicxml: displayMusicXml || state.duetArtifacts.musicxml } : null),
    [state.duetArtifacts, displayMusicXml, playbackSync],
  )

  const exportMusicXML = () => {
    if (!state.duetArtifacts) return
    const xml = displayMusicXml || state.duetArtifacts.musicxml
    downloadText(xml, `${safeDownloadBase(state.projectName)}.musicxml`, 'application/vnd.recordare.musicxml+xml')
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
      project.createdAt = current.recentProjects.find(p => p.id === current.projectId)?.createdAt ?? project.createdAt
      if (current.sourceBlob && current.sourceBlob.size > MAX_BUNDLE_SOURCE_BYTES) {
        if (!window.confirm('源文件超过 300 MB，项目包仅包含曲谱、MIDI 和项目设置。请另行保留源文件。继续导出吗？')) return
      } else if (!current.sourceBlob && current.sourceKind !== 'midi') {
        notifications.show({ color: 'yellow', title: '原文件不可用', message: '导出的项目包将不含原音视频。' })
      }
      const bytes = await runBundle<Uint8Array>({
        project, processed: current.playbackMidi ?? undefined, performance: current.performanceMidi ?? undefined, duet: current.duetArtifacts ?? undefined,
        cleaned: current.cleanedResult ?? undefined, sourceBlob: current.sourceBlob,
      })
      downloadBlob(new Blob([bytes as BlobPart], { type: 'application/zip' }), `${safeDownloadBase(current.projectName)}.pianobell.zip`)
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
      notifications.show({ color: 'red', title: '项目包导出失败', message: error instanceof Error ? error.message : String(error) })
    }
  }
  const midiExporting = useRef(false)
  const exportActiveMidi = async () => {
    if (midiExporting.current) return
    const current = studioStore.state
    const song = current.playbackMidi ?? current.performanceMidi
    if (!song) return
    const options = current.cleanupOptions
    const score = !current.skipDuet && options.useDuetMidi && current.duetArtifacts?.scoreMidi.byteLength
      ? current.duetArtifacts.scoreMidi : undefined
    midiExporting.current = true
    try {
      const align = !score && current.performanceMidi && alignForExport(options) ? options : undefined
      const bytes = score && !options.cleanDuetMidi ? score : await runMidiTask({
        kind: 'encode', score, align, song: align ? current.performanceMidi! : song,
      })
      if (studioStore.state.projectId !== current.projectId) return
      const suffix = score ? (options.cleanDuetMidi ? '_score_cleaned.midi' : '_score.midi')
        : options.enabled ? (options.splitHands ? '_cleaned_hands.mid' : '_cleaned.mid')
        : options.splitHands ? '_hands.mid' : '_performance.mid'
      downloadBlob(new Blob([bytes as BlobPart], { type: 'audio/midi' }), safeDownloadBase(current.projectName) + suffix)
      notifications.show({ color: 'teal', title: 'MIDI 已导出', message: score
        ? '保留 DuET 速度、拍号、分手与踏板。' : options.splitHands ? '已按整理页的分手与清理选项导出。' : '已按整理页选择的版本导出。' })
    } catch (error) {
      notifications.show({ color: 'red', title: 'MIDI 导出失败', message: String(error) })
    } finally { midiExporting.current = false }
  }

  const overlayOpen = settingsOpen || helpOpen || !!pendingMedia || !!pendingMidi
  const canReview = !!state.performanceMidi
  const canScore = !!state.duetArtifacts || canReview
  const canPerform = !!state.playbackMidi
  const tabs: Array<{ mode: AppMode; label: string; disabled: boolean }> = [
    { mode: 'input', label: '输入', disabled: false },
    { mode: 'transcribe', label: '转写', disabled: !transkunReady || !state.sourceKind || state.sourceKind === 'midi' },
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
        <LiquidGlassBar tone={mode === 'perform' ? 'dark' : 'light'} className="lg-mode-nav" fullWidth>
          <div className="floating-mode-tabs">
            {tabs.map((tab) => (
              <button
                type="button"
                key={tab.mode}
                className={mode === tab.mode ? 'active' : ''}
                aria-current={mode === tab.mode ? 'page' : undefined}
                disabled={tab.disabled || ((state.busy || !!cleanupDraft || stageExporting) && mode !== tab.mode)}
                title={stageExporting && mode !== tab.mode ? '视频导出进行中，请先等待或取消导出' : tab.disabled ? '当前阶段不可用' : undefined}
                onMouseEnter={() => { if (!tab.disabled) preloadModeChunk(tab.mode, !!state.duetArtifacts) }}
                onFocus={() => { if (!tab.disabled) preloadModeChunk(tab.mode, !!state.duetArtifacts) }}
                onPointerDown={() => { if (!tab.disabled) preloadModeChunk(tab.mode, !!state.duetArtifacts) }}
                onClick={() => navigateMode(tab.mode)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </LiquidGlassBar>
      </nav>
      <div className="floating-utility-dock" role="group" aria-label="全局工具">
        <LiquidGlassBar tone={mode === 'perform' ? 'dark' : 'light'} className="lg-utility-dock">
          <div className="floating-utility-items">
            <button type="button" className="floating-nav-tool" aria-label="模型源设置" title="模型源设置" onClick={() => setSettingsOpen(true)}>
              <IconSettings size={15} stroke={1.9} /><span>模型源设置</span>
            </button>
            <button type="button" className="floating-nav-tool" aria-label="使用说明" title="使用说明" onClick={() => setHelpOpen(true)}>
              <IconHelpCircle size={15} stroke={1.9} /><span>使用说明</span>
            </button>
          </div>
        </LiquidGlassBar>
      </div>
      <div className="app-body">
        <main className="app-main">
          {state.error && mode !== 'transcribe' && <Alert className="global-alert" color="red" icon={<IconAlertCircle size={18} />} title="当前任务没有完成" withCloseButton onClose={() => patchStudio({ error: null })}><Text size="sm">{state.error}</Text></Alert>}
          {mode === 'input' && <InputStage canInfer={canInfer} transkunReady={transkunReady} duetReady={duetReady} onModels={() => setSettingsOpen(true)} dragging={dragging} onDragState={setDragging} onFile={handleFile} recent={state.recentProjects} onOpenProject={openProject} onDeleteProject={removeProject} onImportProject={importProjectBundle} />}
          {mode === 'transcribe' && <TranscribeStage duetReady={duetReady} busy={state.busy} progress={state.progress} waveform={state.waveform} performance={state.performanceMidi} hasTranskun={!!state.transkunResult || !!state.performanceMidi} hasDuet={!!state.duetArtifacts} skipDuet={state.skipDuet} onRetryDuet={() => runDuet(undefined, state.sourceKind === 'midi' ? 0.4 : 0.5)} onContinueReview={() => navigateMode('review')} onContinuePerform={() => navigateMode('perform')} onCancel={handleCancelTask} onBackToInput={() => navigateMode('input')} error={state.error} />}
          {mode === 'review' && cleanupDraft && <div className="global-busy" role="status">
            <Group justify="space-between"><span>正在更新整理结果…</span>
              <Button size="compact-xs" variant="subtle" onClick={() => { stopCleanup(); setCleanupDraft(null) }}>取消更改</Button>
            </Group>
          </div>}
          {mode === 'review' && <Suspense fallback={<div className="stage-loading">正在加载整理工作台…</div>}><ReviewStage duetReady={duetReady} pianoQuality={state.pianoQuality} raw={state.performanceMidi} playback={state.playbackMidi} cleaned={state.cleanedResult} cleanup={cleanupDraft ?? state.cleanupOptions} engraving={state.engravingConfig} duet={state.duetArtifacts} skipDuet={state.skipDuet} busy={state.busy || !!cleanupDraft} onCleanupChange={handleCleanupChange} onEngravingChange={handleEngravingChange} onRunDuet={() => runDuet(undefined, 0.1)} onReengrave={handleReengrave} onOpenScore={() => navigateMode('score')} /></Suspense>}
      {mode === 'score' && <ScoreStage chordsPending={chords.pending} canSplitHandSolo={!state.skipDuet && !!state.duetArtifacts && state.cleanupOptions.useDuetMidi} duet={effectiveDuet} song={state.playbackMidi ?? state.performanceMidi} duetReady={duetReady} onPrepareScore={() => duetReady ? navigateMode('review') : setSettingsOpen(true)} sourceUrl={state.sourceUrl} sourceKind={state.sourceKind} audioSource={state.audioSource} onAudioSourceChange={handleAudioSourceChange} pianoQuality={state.pianoQuality} onPianoQualityChange={handlePianoQualityChange} clipStart={state.clipStart} clipEnd={state.clipEnd} scoreSettings={state.visualSettings.score} onScoreSettingsChange={handleScoreSettingsChange} onExportMusicXML={exportMusicXML} onExportScoreMidi={exportActiveMidi} midiExportLabel={activeMidiExportLabel} onExportReview={exportReview} onExportProject={exportProject} includesSource={!!state.sourceBlob && state.sourceBlob.size <= MAX_BUNDLE_SOURCE_BYTES} onOpenPerform={() => navigateMode('perform')} onSaveProject={() => saveNow(false)} overlayOpen={overlayOpen} />}
          {mode === 'perform' && state.playbackMidi && <Suspense fallback={<div className="stage-loading is-dark">正在加载演奏瀑布流…</div>}><WaterfallStage chordsPending={chords.pending} canSplitHandSolo={!state.skipDuet && !!state.duetArtifacts && state.cleanupOptions.useDuetMidi} song={state.playbackMidi} sourceUrl={state.sourceUrl} sourceKind={state.sourceKind} audioSource={state.audioSource} onAudioSourceChange={handleAudioSourceChange} pianoQuality={state.pianoQuality} onPianoQualityChange={handlePianoQualityChange} sourceFile={state.sourceBlob} sourceName={state.sourceName} title={state.projectName} clipStart={state.clipStart} clipEnd={state.clipEnd} musicxml={displayMusicXml || undefined} sync={playbackSync} settings={state.visualSettings} onSettingsChange={handleVisualSettings} onSaveMidi={exportActiveMidi} midiExportLabel={activeMidiExportLabel} uiHidden={stageUiHidden} onUiHiddenChange={setStageUiHidden} overlayOpen={overlayOpen} onExportingChange={setStageExporting} onBack={() => navigateMode(state.duetArtifacts ? 'score' : 'review')} /></Suspense>}
          {mode !== 'transcribe' && <GlobalBusyBanner onCancel={handleCancelTask} />}
        </main>
      </div>
      <MediaClipModal
        duetReady={duetReady}
        opened={!!pendingMedia}
        file={pendingMedia?.file ?? null}
        url={pendingMedia?.url ?? null}
        kind={pendingMedia?.kind ?? 'audio'}
        onCancel={cancelMediaPreview}
        onDismiss={dismissMediaPreview}
        onConfirm={confirmMediaPreview}
      />
      <MidiPreviewModal
        duetReady={duetReady}
        opened={!!pendingMidi}
        file={pendingMidi}
        pianoQuality={state.pianoQuality}
        onPianoQualityChange={handlePianoQualityChange}
        onCancel={cancelMidiPreview}
        onConfirm={confirmMidiPreview}
      />
      <ModelSettings opened={settingsOpen} setOpened={setSettingsOpen} support={support} busy={state.busy} library={library} />
      <Modal opened={helpOpen} onClose={() => setHelpOpen(false)} size="lg" title="Piano Bell 使用说明" centered>
        <Stack gap="sm" className="help-copy">
          <Accordion variant="separated" defaultValue="flow">
            <Accordion.Item value="flow">
              <Accordion.Control>输入 → 转写 → 整理 → 乐谱 → 演奏</Accordion.Control>
              <Accordion.Panel><Text size="sm" c="dimmed">音频/视频先由 MediaBunny + WebCodecs 在端侧提取 44.1 kHz 立体声 PCM，再由 Transkun 2.0.1 转成原始演奏 MIDI。已有 MIDI 文件可直接导入跳过转写。</Text></Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="cleanup">
              <Accordion.Control>清理边界与左右手</Accordion.Control>
              <Accordion.Panel><Text size="sm" c="dimmed">DuET 永远读取 Transkun 或导入的原始 MIDI。有 DuET 结果时默认使用 DuET 输出的 MIDI（staff_0 右手 / staff_1 左手），可叠加开启清理；跳过 DuET 时默认开启左右手分手（左手通道 3 / 右手通道 1），轻量清理默认关闭。导出的 MIDI 始终与整理页当前选择保持一致。</Text></Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="precision">
              <Accordion.Control>原始 FP32 精度</Accordion.Control>
              <Accordion.Panel><Text size="sm" c="dimmed">DuET 的编码器与单步预测器由官方 epoch83 权重导出为 ONNX 并保持 FP32；编码器处理 8 秒历史 + 32 秒窗口，预测器逐音约束预测，再把原始记录交给 Pyodide 中运行的 DuET 1.3.2 原版 Python 可读化引擎。</Text></Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="piano">
              <Accordion.Control>钢琴音源与踏板</Accordion.Control>
              <Accordion.Panel><Text size="sm" c="dimmed">MIDI 合成默认使用 Salamander Grand Piano V3（Yamaha C5，Alexander Holm，CC BY 3.0），可在「快速 · 8 层」与「高质量 · 16 层」间切换（按项目保存），支持 CC64 延音踏板、离键、踏板与 harmS 共鸣；按需加载并复用 Cache Storage，失败时回退内置音色。乐谱与瀑布流可切换「MIDI 合成 / 原音频」。</Text></Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="stage">
              <Accordion.Control>舞台、效果与导出</Accordion.Control>
              <Accordion.Panel><Text size="sm" c="dimmed">舞台提供音符瀑布流、琴键、水滴涟漪、背景图片/视频、曲谱同步、音频偏移与逐帧视频导出。视频导出使用同一渲染器与 WebCodecs，实际 H.265/4K/60 可用性取决于设备硬件编码器。</Text></Accordion.Panel>
            </Accordion.Item>
            <Accordion.Item value="speed">
              <Accordion.Control>首次加载与缓存</Accordion.Control>
              <Accordion.Panel><Text size="sm" c="dimmed">Transkun 约 57 MB，DuET FP32 包约 437 MB，Salamander 采样包约 77 MB（按当前 MIDI 用到的力度层/根音按需加载）。下载后浏览器会复用缓存，清除站点数据会一并移除模型与本地项目。</Text></Accordion.Panel>
            </Accordion.Item>
          </Accordion>
          <Divider />
          <Text size="xs" c="dimmed">Piano Bell 是本地优先实验性工作台。请自行确认输入音频、视频和乐谱的版权；模型许可证与第三方声明见仓库 <Code>THIRD_PARTY_NOTICES.md</Code>。</Text>
        </Stack>
      </Modal>
    </div>
  )
}
