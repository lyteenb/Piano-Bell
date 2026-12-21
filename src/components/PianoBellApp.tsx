import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { useStore } from '@tanstack/react-store'
import { strFromU8 } from 'fflate'
import {
  ActionIcon, Alert, Badge, Button, Code, Divider, Drawer, Group, Modal, Paper, Progress,
  Stack, Text, TextInput, ThemeIcon, Tooltip,
} from '@mantine/core'
import { notifications } from '@mantine/notifications'
import {
  IconAlertCircle, IconChevronRight, IconCloudOff, IconCpu, IconDeviceFloppy,
  IconFileMusic, IconHelpCircle, IconHome, IconInfoCircle, IconPlayerPlay, IconSettings,
  IconSparkles, IconUpload, IconWaveSine,
} from '@tabler/icons-react'
import type { AppMode, CleanupOptions, EngravingConfig, ParsedMidi, ProjectRecord } from '../lib/types'
import { DEFAULT_CLEANUP_OPTIONS, DEFAULT_ENGRAVING_CONFIG } from '../lib/types'
import { buildProjectRecord, patchStudio, setProgress, studioStore } from '../lib/store'
import {
  checkWebGpuSupport, extractMonoAudio, isMidiFile, isVideoFile,
} from '../lib/media'
import { parseMidiFile, writeMidi } from '../lib/midi'
import { cleanPerformanceMidi } from '../lib/cleanup'
import { performanceFromTranskun, reengraveWithConfig, runDuetPipeline } from '../lib/pipeline'
import {
  buildProjectBundleWithSource, deleteProject, deleteProjectMedia, downloadBlob, parseProjectBundle,
  downloadText, duetFromProjectRecord, duetToProjectRecord, listProjects, loadProjectMedia, newProjectId,
  safeDownloadBase, saveProject, saveProjectMedia,
} from '../lib/projectStore'
import { clearWorkerCaches, transcribePcm } from '../lib/workers'
import { createDemoPerformance } from '../lib/demo'
import { getDefaultModelSources, getModelSources, setModelSources, type ModelSources } from '../lib/modelSource'
import { cloneSettings, DEFAULT_VISUAL_SETTINGS, type VisualSettings } from '../lib/visualizer/settings'
import { InputStage, ReviewStage, ScoreStage, TranscribeStage } from './Stages'
import { WaterfallStage } from './WaterfallStage'

function computePeaks(pcm: Float32Array, buckets = 200): number[] {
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

function projectNameFromFile(name: string): string {
  return name.replace(/\.[^.]+$/, '').trim() || name
}

export function PianoBellApp({ routeMode }: { routeMode?: AppMode }) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const state = useStore(studioStore, (s) => s)
  const [dragging, setDragging] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  const [modelSources, setSources] = useState<ModelSources>(() => getDefaultModelSources())
  const [saving, setSaving] = useState(false)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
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
    if (routeMode && studioStore.state.projectId && routeMode !== studioStore.state.mode) patchStudio({ mode: routeMode })
  }, [routeMode])
  useEffect(() => () => {
    const url = studioStore.state.sourceUrl
    if (url) URL.revokeObjectURL(url)
    if (saveTimer.current) clearTimeout(saveTimer.current)
  }, [])

  const invalidateRecent = async () => { await queryClient.invalidateQueries({ queryKey: ['recent-projects'] }) }

  const saveNow = async (silent = true): Promise<void> => {
    const current = studioStore.state
    if (!current.projectId) return
    try {
      const record = buildProjectRecord(current)
      if (current.duetArtifacts) record.duet = duetToProjectRecord(current.duetArtifacts)
      if (current.duetArtifacts) record.stage = current.mode === 'input' || current.mode === 'transcribe' ? 'review' : current.mode
      await saveProject(record)
      if (current.sourceBlob) await saveProjectMedia(current.projectId, current.sourceBlob)
      await invalidateRecent()
      if (!silent) notifications.show({ color: 'teal', title: '已保存到本机', message: '项目库中已更新。' })
    } catch (error) {
      if (!silent) notifications.show({ color: 'red', title: '保存失败', message: error instanceof Error ? error.message : String(error) })
    }
  }
  const scheduleSave = () => {
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => { void saveNow(true) }, 450)
  }

  const navigateMode = (mode: AppMode) => {
    patchStudio({ mode })
    if (studioStore.state.projectId) void navigate({ to: '/studio', search: { mode } as any })
  }

  const updatePlaybackFromCleanup = (options: CleanupOptions, performance: ParsedMidi | null): { playback: ParsedMidi | null; cleaned: ReturnType<typeof cleanPerformanceMidi> | null } => {
    if (!performance) return { playback: null, cleaned: null }
    if (!options.enabled) return { playback: performance, cleaned: null }
    const cleaned = cleanPerformanceMidi(performance.notes, options)
    return {
      playback: { ...performance, notes: cleaned.notes, pedal: performance.pedal, duration: Math.max(performance.duration, ...cleaned.notes.map((n) => n.end)) },
      cleaned,
    }
  }

  const runDuet = async (performance?: ParsedMidi, baseProgress = 0) => {
    const current = studioStore.state
    const perf = performance ?? current.performanceMidi
    const title = current.projectName || projectNameFromFile(current.sourceName)
    if (!perf) return
    patchStudio({ busy: true, error: null })
    setProgress('duet', baseProgress, '启动 DuET FP32 / WebGPU')
    try {
      const artifacts = await runDuetPipeline(perf, title, studioStore.state.engravingConfig, (p) => {
        const local = Math.max(0, Math.min(1, Number(p.progress ?? 0)))
        setProgress(String(p.stage ?? 'duet'), baseProgress + local * (1 - baseProgress), String(p.message ?? 'DuET 推理中'))
      })
      patchStudio({ duetArtifacts: artifacts, busy: false, error: null, mode: 'score' })
      await saveNow(true)
      notifications.show({ color: 'teal', title: 'DuET 完成', message: 'MusicXML、review 与同步映射已生成。' })
    } catch (error) {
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
      const sourceKey = Object.keys(files).find((k) => k.startsWith('source.'))
      const ext = sourceKey?.split('.').pop()?.toLowerCase() ?? ''
      const mime = ext === 'mp4' || ext === 'm4v' || ext === 'mov' ? 'video/mp4' : ext === 'webm' ? 'video/webm' : ext === 'mid' || ext === 'midi' ? 'audio/midi' : ext === 'mp3' ? 'audio/mpeg' : ext === 'wav' ? 'audio/wav' : ext === 'flac' ? 'audio/flac' : 'application/octet-stream'
      const blob = sourceKey ? new Blob([files[sourceKey] as BlobPart], { type: mime }) : null
      const url = blob ? URL.createObjectURL(blob) : null
      const id = newProjectId()
      const cleanup = { ...DEFAULT_CLEANUP_OPTIONS, ...(saved.cleanupOptions ?? {}) }
      const { playback, cleaned } = updatePlaybackFromCleanup(cleanup, saved.performanceMidi)
      const visual = cloneSettings(DEFAULT_VISUAL_SETTINGS)
      const savedVisual = (saved.visualSettings ?? {}) as Partial<VisualSettings>
      for (const key of Object.keys(savedVisual) as Array<keyof VisualSettings>) {
        const value = savedVisual[key]
        if (value && typeof value === 'object' && !Array.isArray(value) && visual[key] && typeof visual[key] === 'object') (visual as any)[key] = { ...(visual as any)[key], ...(value as any) }
        else if (value !== undefined) (visual as any)[key] = value
      }
      patchStudio({
        projectId: id, projectName: `${saved.name || '导入项目'}`, sourceFile: null, sourceBlob: blob, sourceUrl: url,
        sourceKind: saved.sourceKind, sourceName: sourceKey ?? saved.sourceName, performanceMidi: saved.performanceMidi,
        transkunResult: saved.transkunResult ?? null, cleanedResult: cleaned, playbackMidi: playback, duetArtifacts: duet,
        cleanupOptions: cleanup, engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG, ...(saved.duet?.engravingConfig ?? {}) },
        visualSettings: visual, waveform: [], error: null, busy: false, mode: duet ? 'score' : 'review',
        progress: { stage: '', progress: 0, message: '' },
      })
      await saveNow(true)
      notifications.show({ color: 'teal', title: '项目包已导入', message: '已恢复到当前浏览器项目库。' })
    } catch (error) {
      notifications.show({ color: 'red', title: '项目包导入失败', message: error instanceof Error ? error.message : String(error) })
    }
  }

  const handleFile = async (file: File) => {
    if (/\.zip$/i.test(file.name)) { await importProjectBundle(file); return }
    const oldUrl = studioStore.state.sourceUrl
    if (oldUrl) URL.revokeObjectURL(oldUrl)
    const id = newProjectId()
    const kind = isMidiFile(file) || /\.(mid|midi)$/i.test(file.name) ? 'midi' : isVideoFile(file) ? 'video' : 'audio'
    const url = URL.createObjectURL(file)
    const name = projectNameFromFile(file.name)
    patchStudio({
      projectId: id, projectName: name, sourceFile: file, sourceBlob: file, sourceUrl: url, sourceKind: kind,
      sourceName: file.name, waveform: [], performanceMidi: null, transkunResult: null, cleanedResult: null,
      playbackMidi: null, duetArtifacts: null, cleanupOptions: { ...DEFAULT_CLEANUP_OPTIONS }, engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG },
      visualSettings: cloneSettings(DEFAULT_VISUAL_SETTINGS), error: null, busy: true, mode: kind === 'midi' ? 'review' : 'transcribe',
      progress: { stage: 'input', progress: 0.01, message: '读取文件' },
    })
    try {
      if (kind === 'midi') {
        setProgress('midi', 0.15, '解析 Standard MIDI File')
        const parsed = parseMidiFile(await file.arrayBuffer(), file.name)
        const peaks = new Array(160).fill(0)
        for (const note of parsed.notes) {
          const idx = Math.min(peaks.length - 1, Math.max(0, Math.floor((note.start / Math.max(0.1, parsed.duration)) * peaks.length)))
          peaks[idx] = Math.min(1, peaks[idx] + note.velocity / 160)
        }
        patchStudio({ performanceMidi: parsed, playbackMidi: parsed, waveform: peaks, progress: { stage: 'midi', progress: 0.4, message: `已解析 ${parsed.notes.length} 个音符` } })
        await saveNow(true)
        await runDuet(parsed, 0.4)
        return
      }
      const mono = await extractMonoAudio(file, 44100, (p, msg) => setProgress('decode', 0.02 + p * 0.16, msg))
      const peaks = computePeaks(mono.pcm, 180)
      patchStudio({ waveform: peaks })
      setProgress('transcribe', 0.18, 'Transkun 模型与分段转写')
      const result = await transcribePcm(mono.pcm, (p) => {
        const local = Number.isFinite(p.progress) ? Number(p.progress) : 0
        setProgress(p.stage, 0.18 + local * 0.3, p.message ?? `${p.stage}`)
      })
      const perf = performanceFromTranskun(result, file.name)
      patchStudio({ transkunResult: result, performanceMidi: perf, playbackMidi: perf, progress: { stage: 'duet', progress: 0.5, message: `Transkun 完成 · ${perf.notes.length} 个音符` } })
      await saveNow(true)
      await runDuet(perf, 0.5)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      patchStudio({ busy: false, error: message, mode: 'transcribe' })
      notifications.show({ color: 'red', title: '处理失败', message })
    }
  }

  const handleCleanupChange = (next: CleanupOptions) => {
    const raw = studioStore.state.performanceMidi
    const { playback, cleaned } = updatePlaybackFromCleanup(next, raw)
    patchStudio({ cleanupOptions: next, cleanedResult: cleaned, playbackMidi: playback })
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
      patchStudio({ duetArtifacts: artifacts, busy: false })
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

  const handleDemo = async () => {
    const oldUrl = studioStore.state.sourceUrl
    if (oldUrl) URL.revokeObjectURL(oldUrl)
    const perf = createDemoPerformance()
    const id = newProjectId()
    patchStudio({
      projectId: id, projectName: 'Piano Bell 示例演奏', sourceFile: null, sourceBlob: null, sourceUrl: null, sourceKind: 'midi',
      sourceName: 'piano-bell-demo.mid', performanceMidi: perf, playbackMidi: perf, transkunResult: null, cleanedResult: null,
      duetArtifacts: null, cleanupOptions: { ...DEFAULT_CLEANUP_OPTIONS }, engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG },
      visualSettings: cloneSettings(DEFAULT_VISUAL_SETTINGS), waveform: Array.from({ length: 160 }, (_, i) => 0.25 + (Math.sin(i * 0.33) + 1) * 0.18),
      error: null, busy: true, mode: 'review', progress: { stage: 'duet', progress: 0.05, message: '准备示例演奏' },
    })
    await saveNow(true)
    await runDuet(perf, 0.05)
  }
  const openProject = async (record: ProjectRecord) => {
    const oldUrl = studioStore.state.sourceUrl
    if (oldUrl) URL.revokeObjectURL(oldUrl)
    const blob = await loadProjectMedia(record.id).catch(() => null)
    const url = blob ? URL.createObjectURL(blob) : null
    const perf = record.performanceMidi ?? null
    const cleanup = { ...DEFAULT_CLEANUP_OPTIONS, ...(record.cleanupOptions ?? {}) }
    const { playback, cleaned } = updatePlaybackFromCleanup(cleanup, perf)
    const savedVisual = (record.visualSettings ?? {}) as Partial<VisualSettings>
    const visual = cloneSettings(DEFAULT_VISUAL_SETTINGS)
    for (const key of Object.keys(savedVisual) as Array<keyof VisualSettings>) {
      const value = savedVisual[key]
      if (value && typeof value === 'object' && !Array.isArray(value) && visual[key] && typeof visual[key] === 'object') {
        ;(visual as any)[key] = { ...(visual as any)[key], ...(value as any) }
      } else if (value !== undefined) {
        ;(visual as any)[key] = value
      }
    }
    const duet = record.duet ? duetFromProjectRecord(record.duet) : null
    patchStudio({
      projectId: record.id, projectName: record.name, sourceFile: null, sourceBlob: blob, sourceUrl: url,
      sourceKind: record.sourceKind, sourceName: record.sourceName, performanceMidi: perf,
      transkunResult: record.transkunResult ?? null, cleanedResult: cleaned, playbackMidi: playback,
      duetArtifacts: duet, cleanupOptions: cleanup,
      engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG, ...(record.duet?.engravingConfig ?? {}) },
      visualSettings: visual, waveform: [], error: null, busy: false,
      mode: record.duet ? (record.stage === 'perform' ? 'perform' : 'score') : 'review',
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
    const old = studioStore.state.sourceUrl
    if (old) URL.revokeObjectURL(old)
    patchStudio({
      projectId: null, projectName: '', sourceFile: null, sourceBlob: null, sourceUrl: null, sourceKind: null,
      sourceName: '', waveform: [], performanceMidi: null, transkunResult: null, cleanedResult: null, playbackMidi: null,
      duetArtifacts: null, cleanupOptions: { ...DEFAULT_CLEANUP_OPTIONS }, engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG },
      visualSettings: cloneSettings(DEFAULT_VISUAL_SETTINGS), error: null, busy: false, mode: 'input',
      progress: { stage: '', progress: 0, message: '' },
    })
  }

  const exportMusicXML = () => {
    if (!state.duetArtifacts) return
    downloadText(state.duetArtifacts.musicxml, `${safeDownloadBase(state.projectName)}.musicxml`, 'application/vnd.recordare.musicxml+xml')
  }
  const exportScoreMidi = () => {
    if (!state.duetArtifacts) return
    downloadBlob(new Blob([state.duetArtifacts.scoreMidi as BlobPart], { type: 'audio/midi' }), `${safeDownloadBase(state.projectName)}_score.mid`)
  }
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
  const saveCurrentMidi = () => {
    const song = studioStore.state.playbackMidi
    if (!song) return
    const bytes = writeMidi(song.notes, { pedal: song.pedal, ppq: 480, tempoMicroseconds: 500000 })
    const suffix = studioStore.state.cleanupOptions.enabled ? '_cleaned' : ''
    downloadBlob(new Blob([bytes as BlobPart], { type: 'audio/midi' }), `${safeDownloadBase(studioStore.state.projectName)}${suffix}.mid`)
    notifications.show({ color: 'teal', title: 'MIDI 已保存', message: studioStore.state.cleanupOptions.enabled ? '这是可选的清理后版本；DuET 未受它影响。' : '这是原始演奏 MIDI。' })
  }

  const applyModelSources = () => {
    const cleaned: ModelSources = {
      transkunBase: modelSources.transkunBase.trim() || getDefaultModelSources().transkunBase,
      duetBase: modelSources.duetBase.trim() || getDefaultModelSources().duetBase,
    }
    setModelSources(cleaned); setSources(cleaned); clearWorkerCaches()
    notifications.show({ color: 'teal', title: '模型源已保存', message: '已清空当前 Worker 会话缓存，下一次任务使用新地址。' })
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
    <div className={`piano-app mode-${mode}`} onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}>
      <header className="app-topbar">
        <button className="brand" onClick={() => navigate({ to: '/' })} aria-label="Piano Bell 首页"><span className="brand-mark"><IconWaveSine size={18} /></span><span><strong>Piano Bell</strong><small>端侧钢琴工作台</small></span></button>
        <button className="project-crumb" onClick={() => navigateMode('input')} title="回到输入">
          <span>{state.projectName || '新项目'}</span>{state.sourceKind && <Badge size="xs" variant="light" color="gray">{state.sourceKind.toUpperCase()}</Badge>}
        </button>
        <nav className="mode-nav" aria-label="工作阶段">
          {tabs.map((tab, i) => <button key={tab.mode} className={`${mode === tab.mode ? 'active' : ''}`} disabled={tab.disabled || (state.busy && mode !== tab.mode)} onClick={() => navigateMode(tab.mode)}><span>{String(i + 1).padStart(2, '0')}</span>{tab.label}</button>)}
        </nav>
        <div className="topbar-actions">
          <Tooltip label={state.gpu.label}><Badge className="gpu-badge" variant="light" color={state.gpu.supported ? 'teal' : state.gpu.checked ? 'felt' : 'gray'} leftSection={<IconCpu size={12} />}>{state.gpu.checked ? (state.gpu.supported ? 'WebGPU 就绪' : '无 WebGPU') : '检测中'}</Badge></Tooltip>
          {state.projectId && <Tooltip label="保存到本机项目库"><ActionIcon variant="subtle" color="dark" loading={saving} onClick={async () => { setSaving(true); await saveNow(false); setSaving(false) }}><IconDeviceFloppy size={18} /></ActionIcon></Tooltip>}
          <Tooltip label="模型与设备设置"><ActionIcon variant="subtle" color="dark" onClick={() => setSettingsOpen(true)}><IconSettings size={18} /></ActionIcon></Tooltip>
          <Tooltip label="使用说明与许可"><ActionIcon variant="subtle" color="dark" onClick={() => setHelpOpen(true)}><IconHelpCircle size={18} /></ActionIcon></Tooltip>
        </div>
      </header>

      <div className="app-body">
        <aside className="workflow-rail">
          <div className="rail-head"><span className="eyebrow">工作流程</span><strong>{state.projectName || '等待输入'}</strong></div>
          <div className="rail-steps">
            {tabs.map((tab, i) => <button key={tab.mode} className={`rail-step ${mode === tab.mode ? 'active' : ''} ${tab.disabled ? 'disabled' : ''}`} disabled={tab.disabled || (state.busy && mode !== tab.mode)} onClick={() => navigateMode(tab.mode)}>
              <span className="rail-step-icon">{i === 0 ? <IconUpload size={15} /> : i === 1 ? <IconWaveSine size={15} /> : i === 2 ? <IconSparkles size={15} /> : i === 3 ? <IconFileMusic size={15} /> : <IconPlayerPlay size={15} />}</span>
              <span><strong>{tab.label}</strong><small>{i === 0 ? '文件与项目库' : i === 1 ? 'Transkun → MIDI' : i === 2 ? '清理与 DuET' : i === 3 ? 'MusicXML / 导出' : 'Trifle 瀑布流'}</small></span>
              {mode === tab.mode && <IconChevronRight size={15} />}
            </button>)}
          </div>
          <div className="rail-note"><ThemeIcon size={28} radius="xl" variant="light" color="teal"><IconCloudOff size={15} /></ThemeIcon><div><strong>数据不出端</strong><span>音频、视频、MIDI 与项目文件不经过 Cloudflare；模型只从外部源按需下载。</span></div></div>
          {state.projectId && <Button mt="auto" variant="subtle" color="gray" size="xs" leftSection={<IconHome size={14} />} onClick={resetToNew}>新建项目</Button>}
        </aside>

        <main className="app-main">
          {state.error && mode !== 'transcribe' && <Alert className="global-alert" color="red" icon={<IconAlertCircle size={18} />} title="当前任务没有完成" withCloseButton onClose={() => patchStudio({ error: null })}><Text size="sm">{state.error}</Text></Alert>}
          {mode === 'input' && <InputStage gpu={state.gpu} dragging={dragging} onDragState={setDragging} onFile={handleFile} recent={state.recentProjects} onOpenProject={openProject} onDeleteProject={removeProject} onDemo={handleDemo} onOpenSettings={() => setSettingsOpen(true)} onImportProject={importProjectBundle} />}
          {mode === 'transcribe' && <TranscribeStage busy={state.busy} progress={state.progress} waveform={state.waveform} performance={state.performanceMidi} hasTranskun={!!state.transkunResult || !!state.performanceMidi} onRetryDuet={() => runDuet(undefined, state.sourceKind === 'midi' ? 0.4 : 0.5)} error={state.error} />}
          {mode === 'review' && <ReviewStage raw={state.performanceMidi} playback={state.playbackMidi} cleaned={state.cleanedResult} cleanup={state.cleanupOptions} engraving={state.engravingConfig} duet={state.duetArtifacts} busy={state.busy} onCleanupChange={handleCleanupChange} onEngravingChange={handleEngravingChange} onRunDuet={() => runDuet(undefined, 0.1)} onReengrave={handleReengrave} onOpenScore={() => navigateMode('score')} />}
          {mode === 'score' && <ScoreStage duet={state.duetArtifacts} song={state.playbackMidi} sourceUrl={state.sourceUrl} sourceKind={state.sourceKind} projectName={state.projectName} scoreSettings={state.visualSettings.score} onScoreSettingsChange={handleScoreSettingsChange} onExportMusicXML={exportMusicXML} onExportScoreMidi={exportScoreMidi} onExportReview={exportReview} onExportProject={exportProject} onOpenPerform={() => navigateMode('perform')} onSaveProject={() => saveNow(false)} />}
          {mode === 'perform' && state.playbackMidi && <WaterfallStage song={state.playbackMidi} sourceUrl={state.sourceUrl} sourceKind={state.sourceKind} sourceFile={state.sourceBlob} sourceName={state.sourceName} title={state.projectName} musicxml={state.duetArtifacts?.musicxml} sync={state.duetArtifacts?.sync} settings={state.visualSettings} onSettingsChange={handleVisualSettings} onSaveMidi={saveCurrentMidi} />}
          {state.busy && mode !== 'transcribe' && <div className="global-busy"><Group gap="xs"><span className="busy-dot" /><strong>{state.progress.message || '端侧推理中'}</strong><span className="mono">{Math.round(state.progress.progress * 100)}%</span></Group><Progress value={state.progress.progress * 100} color="felt" size="xs" /></div>}
        </main>
      </div>
      <Drawer opened={settingsOpen} onClose={() => setSettingsOpen(false)} position="right" size="md" title="模型、设备与本地数据" overlayProps={{ backgroundOpacity: 0.35, blur: 2 }}>
        <Stack gap="lg">
          <Paper radius="md" p="md" className="drawer-card">
            <Group justify="space-between" mb="sm"><div><span className="eyebrow">WebGPU</span><strong>当前设备</strong></div><Badge color={state.gpu.supported ? 'teal' : 'felt'} variant="light">{state.gpu.supported ? '可用' : '不可用'}</Badge></Group>
            <Text size="sm" c="dimmed">{state.gpu.label}</Text>
            <Text size="xs" c="dimmed" mt="xs">完整体验要求桌面 Chrome / Edge 与 WebGPU。Transkun 可在失败时回退 WASM；DuET FP32 需要 WebGPU 才能实用。</Text>
          </Paper>
          <Divider label="模型源（端侧直连）" labelPosition="left" />
          <TextInput label="Transkun 模型目录 URL" description="开发/本地预览默认使用 /local-models/transkun/（gitignored，不进入构建）；生产环境默认优先 hf-mirror。目录内包含 transkun.onnx、transkun-heads.onnx、params.json 与 .f32/.i32 前端缓冲。" value={modelSources.transkunBase} onChange={(e) => setSources((s) => ({ ...s, transkunBase: e.currentTarget.value }))} />
          <TextInput label="DuET ONNX FP32 模型包 URL" description="开发/本地预览默认使用 /local-models/duet-onnx-v1/；生产环境从 hf-mirror 下载由原版 epoch83 权重导出的 FP32 ONNX 包（ioprlef/Piano-Bell-DuET-ONNX），失败时回退 Hugging Face 官方地址。模型不托管在 Cloudflare 或 GitHub。可改为任何镜像目录。" value={modelSources.duetBase} onChange={(e) => setSources((s) => ({ ...s, duetBase: e.currentTarget.value }))} />
          <Group grow><Button color="felt" onClick={applyModelSources}>保存并清空 Worker 缓存</Button><Button variant="light" color="dark" onClick={() => { setSources(getDefaultModelSources()); }}>恢复默认</Button></Group>
          <Divider label="模型说明" labelPosition="left" />
          <Alert color="brass" variant="light" icon={<IconInfoCircle size={17} />}><Text size="xs">Transkun：MIT，模型与论文来自 Yujia Yan 等；DuET：代码 MIT，Wayne42/DuET epoch83 权重 CC BY-NC 4.0；piano-midi-cleanup 策略：AGPL-3.0-only；Trifle 视觉与交互参考：AGPL-3.0。本项目为非商业开源项目。</Text></Alert>
          <Text size="xs" c="dimmed">如果 hf-mirror 请求失败，Transkun Worker 会自动切换到 huggingface.co 官方地址。DuET ONNX 包（约 436 MB）由 hf-mirror / Hugging Face 提供，下载完成后才会初始化。</Text>
        </Stack>
      </Drawer>

      <Modal opened={helpOpen} onClose={() => setHelpOpen(false)} size="lg" title="Piano Bell 使用说明" centered>
        <Stack gap="md" className="help-copy">
          <div><span className="eyebrow">工作流</span><h3>输入 → 转写 → 整理 → 乐谱 → 演奏</h3><p>音频/视频先由 MediaBunny + WebCodecs 在端侧提取 44.1 kHz 单声道 PCM，再由 Transkun 2.0.1 转成原始演奏 MIDI。MIDI 输入直接进入这条流水线。</p></div>
          <Alert color="teal" variant="light" icon={<IconInfoCircle size={17} />}><Text size="sm"><strong>清理边界：</strong>DuET 永远读取 Transkun / 导入的原始 MIDI。piano-midi-cleanup 风格清理默认关闭，开启后只生成用于瀑布流和“保存当前演奏 MIDI”的第二份文件，不会改变 DuET 的输入或 MusicXML。</Text></Alert>
          <div><span className="eyebrow">DuET</span><h3>原始 FP32 精度</h3><p>编码器与单步解码器由官方 DuET epoch83 权重导出为 ONNX，保持 FP32；编码器处理 8 秒历史 + 32 秒窗口，解码器逐音约束预测，再把原始记录交给 Pyodide 中运行的 DuET 1.3.2 原版 Python 可读化引擎。</p></div>
          <div><span className="eyebrow">Trifle 舞台</span><h3>舞台、效果与导出</h3><p>舞台按 Trifle 的参数体系提供音符、键盘、接触线、发光、粒子、背景、曲谱同步、音频偏移、Web MIDI 与逐帧视频导出。视频导出使用同一个渲染器与 WebCodecs；H.265/4K/60 实际可用性由设备编码器决定，不支持时会明确报错。</p></div>
          <div><span className="eyebrow">常见问题</span><h3>为什么第一次很慢？</h3><p>Transkun 约 57 MB，DuET FP32 包约 436 MB；下载后浏览器会复用 Worker 会话缓存。DuET 的 8 层双流 Transformer 主要计算在 WebGPU 上，短曲子会明显快于整首流行曲。</p></div>
          <Divider />
          <Text size="xs" c="dimmed">Piano Bell 是本地优先实验性工作台。请自行确认输入音频、视频和乐谱的版权；模型许可证与第三方声明见仓库 <Code>THIRD_PARTY_NOTICES.md</Code>。</Text>
        </Stack>
      </Modal>
    </div>
  )
}
