import bubblegum from '../assets/bubblegum.png'
import { PlaybackTools, SeekBar, usePlaybackRate, usePreviewVolume } from './PlaybackRate'
import { notifications } from '@mantine/notifications'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  ActionIcon, Alert, Badge, Button, Group, NumberInput, Paper, Popover, Progress,
  SegmentedControl, Slider, Stack, Switch, Text, ThemeIcon, Tooltip,
} from '@mantine/core'
import {
  IconAlertCircle, IconArrowRight, IconCrown, IconCheck, IconChevronLeft, IconChevronRight,
  IconDeviceFloppy, IconDownload, IconFileMusic, IconFileTypePdf,
  IconFileUpload, IconHistory, IconInfoCircle, IconPlayerPause,
  IconPlayerPlay, IconPlayerStop, IconRefresh, IconTrash, IconWaveSine,
} from '@tabler/icons-react'
import type { AudioSourceMode, DuetArtifacts, ParsedMidi, PianoQuality, ProjectSummary } from '../lib/types'
import { canUseOriginalAudio, normalizeAudioSource } from '../lib/store'
import { AUDIO_PIPELINE_STEPS, resolvePipelineStepState } from '../lib/pipelineSteps'
import { InfoTip } from './InfoTip'
import { OfflineDinoGame } from './OfflineDinoGame'
import { PianoSampleStatusLine } from './PianoSampleStatusLine'
import type { ScorePageInfo, ScoreViewHandle } from './ScoreView'
import { allowPrefetch, preloadAudioExporter, preloadPdfExporter, ScoreView, preloadProject } from '../lib/stagePreload'
import { findPageForMeasure } from '../lib/scorePdfLayout'
import { resolveScoreBars, scoreBeatToPerformanceTime } from '../lib/scoreSync'
import { PlaybackEngine } from '../lib/visualizer/playback'
import { effectiveSongDuration } from '../lib/visualizer/pianoTimeline'
import { buildMetronomeBeats, type HandPlayMode } from '../lib/visualizer/practiceTools'
import { getPianoAudioCacheVersion, hasCachedPianoAudio, subscribePianoAudioCache } from '../lib/visualizer/pianoAudioCache'
import { downloadBlob, safeDownloadBase } from '../lib/projectStore'
import type { ScoreSettings } from '../lib/visualizer/settings'

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return '0:00'
  const m = Math.floor(seconds / 60), s = Math.floor(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

export function InputStage({ canInfer, transkunReady, duetReady, onModels, dragging, onDragState, onFile, recent, onOpenProject, onDeleteProject, onImportProject }: {
  canInfer: boolean
  transkunReady: boolean
  duetReady: boolean
  onModels: () => void
  dragging: boolean
  onDragState: (dragging: boolean) => void
  onFile: (file: File) => void
  recent: ProjectSummary[]
  onOpenProject: (project: ProjectSummary) => void
  onDeleteProject: (id: string) => void
  onImportProject: (file: File) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const midiInputRef = useRef<HTMLInputElement>(null)
  const mediaRef = useRef<HTMLInputElement>(null)
  const projectInputRef = useRef<HTMLInputElement>(null)
  const [showAllProjects, setShowAllProjects] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const visibleProjects = showAllProjects ? recent : recent.slice(0, 8)
  return (
    <div className="stage-scroll">
      <div className="stage-container input-stage">
        <section className="input-hero">
          <div className="hero-copy">
            <div className="hero-eyebrow-row">
              <Popover position="bottom-start" shadow="md" radius="lg" withArrow transitionProps={{ duration: 0 }}>
                <Popover.Target>
                  <button type="button" className="eyebrow candy-name">
                    Princess Bubblegum <IconCrown size={16} aria-hidden />
                  </button>
                </Popover.Target>
                <Popover.Dropdown className="candy-card">
                  <img src={bubblegum} alt="Adventure Time · 泡泡糖公主挥手" width={148} height={196} />
                  <strong>Greetings from Ooo!</strong>
                  <small>Adventure Time · Princess Bubblegum</small>
                </Popover.Dropdown>
              </Popover>
              <InfoTip label="了解 Piano Bell 的端侧流程" width={360}>
                <Stack gap={6}>
                  <Text size="xs">音频、视频或 MIDI 只在当前浏览器处理。Transkun 转写、DuET 规范化、五线谱排版、瀑布流与视频导出，一条工作台完成。</Text>
                  <Text size="xs">不上传文件 · 模型按需从镜像 / Hugging Face 下载。</Text>
                </Stack>
              </InfoTip>
            </div>
            <div className="hero-title-row">
              <h1>把一段演奏，<br />铺成能看、能听、能改的谱。</h1>
            </div>
            <Group className="import-actions" mt="lg">
              <Button
                size="md"
                color={transkunReady ? 'felt' : 'gray'}
                variant={transkunReady ? 'filled' : 'default'}
                leftSection={<IconFileUpload size={18} />}
                onClick={() => transkunReady ? mediaRef.current?.click() : onModels()}
                title={transkunReady ? undefined : '需先下载 Transkun 模型，点击打开模型设置'}
              >
                选择音频 / 视频
              </Button>
              <Button
                size="md"
                color="felt"
                variant={transkunReady ? 'light' : 'filled'}
                leftSection={<IconFileMusic size={18} />}
                onClick={() => midiInputRef.current?.click()}
              >
                导入 MIDI
              </Button>
              <Button size="md" variant="default" leftSection={<IconDeviceFloppy size={16} />} onClick={() => projectInputRef.current?.click()}>导入项目包</Button>
            </Group>
            {(!transkunReady || !duetReady) && <Group gap={8} mt="sm" wrap="wrap" align="center">
              <Text size="xs" c="dimmed">{!canInfer ? '浏览器缺少 WASM SIMD，无法转写和制谱。' : [!transkunReady && '音视频转写需 Transkun', !duetReady && '生成乐谱需 DuET'].filter(Boolean).join(' · ') + '，'}MIDI 可直接跟弹。</Text>
              <Button size="compact-sm" variant="subtle" color="felt" onClick={onModels}>管理模型</Button>
            </Group>}
            <input ref={mediaRef} hidden type="file" disabled={!transkunReady} accept=".wav,.mp3,.flac,.ogg,.m4a,.aac,.mp4,.mov,.m4v,.webm,.mkv,audio/*,video/*" onChange={e => { const file = e.currentTarget.files?.[0]; if (file) onFile(file); e.currentTarget.value = '' }} />
            <input ref={midiInputRef} hidden type="file" accept=".mid,.midi,audio/midi" onChange={(e) => { const f = e.currentTarget.files?.[0]; if (f) onFile(f); e.currentTarget.value = '' }} />
            <input ref={projectInputRef} hidden type="file" accept=".zip,.pianobell.zip,application/zip" onChange={(e) => { const f = e.currentTarget.files?.[0]; if (f) onImportProject(f); e.currentTarget.value = '' }} />
            <input ref={inputRef} hidden type="file" accept={transkunReady ? '.mid,.midi,audio/*,video/*,.mkv,.zip,.pianobell.zip' : '.mid,.midi,audio/midi,.zip,.pianobell.zip'} onChange={(e) => { const f = e.currentTarget.files?.[0]; if (f) onFile(f); e.currentTarget.value = '' }} />
          </div>
          <div className={`drop-panel ${dragging ? 'is-dragging' : ''} drop-touch-hide`} onDragOver={(e) => { e.preventDefault(); onDragState(true) }} onDragLeave={() => onDragState(false)} onDrop={(e) => { e.preventDefault(); onDragState(false); const f = e.dataTransfer.files?.[0]; if (f) onFile(f) }} onClick={() => inputRef.current?.click()} role="button" tabIndex={0} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); inputRef.current?.click() } }}>
            <div className="drop-roll" aria-hidden><span /><span /><span /><span /><span /><span /><span /><span /><span /><span /></div>
            <div className="drop-copy">
              <ThemeIcon size={44} radius="xl" color="felt" variant="light"><IconFileMusic size={24} /></ThemeIcon>
              <strong className="drop-desktop">{transkunReady ? '拖入音频、视频、MIDI 或项目包' : '拖入 MIDI 或项目包'}</strong>
              <strong className="drop-touch">{transkunReady ? '轻触选择文件' : '轻触选择 MIDI 或项目包'}</strong>
              <span>{transkunReady ? 'WAV / MP3 / FLAC / M4A / MP4 / MOV / WebM / MID / .PIANOBELL.ZIP' : 'MID / MIDI / .PIANOBELL.ZIP'}</span>
            </div>
          </div>
        </section>

        <section className="library-section">
          <div className="section-heading"><div><h2>最近项目</h2></div><Badge variant="light" color="gray">{recent.length} 个</Badge></div>
          {recent.length === 0 ? (
            <div className="library-empty"><IconHistory size={22} /><div><strong>还没有本机项目</strong></div></div>
          ) : (
            <>
              <div className="project-list">
                {visibleProjects.map((p) => (
                  <div className="project-row" key={p.id}>
                    <button className="project-open" onMouseEnter={() => preloadProject(p)}
                      onFocus={() => preloadProject(p)} onPointerDown={() => preloadProject(p)} onClick={() => onOpenProject(p)}>
                      <ThemeIcon variant="light" color={p.sourceKind === 'midi' ? 'brass' : 'teal'} radius="lg"><IconFileMusic size={18} /></ThemeIcon>
                      <span className="project-meta"><strong>{p.name}</strong><small>{p.sourceKind.toUpperCase()} · {formatDuration(p.duration)} · {new Date(p.updatedAt).toLocaleString('zh-CN')}</small></span>
                      <Badge variant="dot" color={p.hasDuet ? 'teal' : 'gray'}>{p.hasDuet ? '乐谱已生成' : '仅演奏'}</Badge>
                    </button>
                    {confirmDeleteId === p.id ? (
                      <div className="project-delete-confirm">
                        <Button size="compact-sm" color="red" variant="filled" onClick={() => { setConfirmDeleteId(null); onDeleteProject(p.id) }}>确认删除</Button>
                        <Button size="compact-sm" variant="default" onClick={() => setConfirmDeleteId(null)}>取消</Button>
                      </div>
                    ) : (
                      <Tooltip label="删除本机项目">
                        <ActionIcon className="project-delete-btn" variant="subtle" color="gray" size="md" aria-label={`删除项目 ${p.name}`} onClick={() => setConfirmDeleteId(p.id)}>
                          <IconTrash size={16} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </div>
                ))}
              </div>
              {recent.length > 8 && (
                <Group justify="center" mt="sm">
                  <Button size="xs" variant="default" onClick={() => setShowAllProjects((v) => !v)}>
                    {showAllProjects ? '收起' : `展开全部（${recent.length} 个）`}
                  </Button>
                </Group>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  )
}

export function TranscribeStage({ duetReady, busy, progress, waveform, performance, hasTranskun, hasDuet, skipDuet, onRetryDuet, onContinueReview, onContinuePerform, onCancel, onBackToInput, error }: {
  busy: boolean
  progress: { stage: string; progress: number; message: string; step?: string }
  waveform: number[]
  performance: ParsedMidi | null
  hasTranskun: boolean
  hasDuet: boolean
  skipDuet: boolean
  duetReady: boolean
  onRetryDuet: () => void
  onContinueReview: () => void
  onContinuePerform: () => void
  onCancel?: () => void
  onBackToInput?: () => void
  error: string | null
}) {
  const skippedComplete = !busy && skipDuet && hasTranskun && !hasDuet
  const stepStates = resolvePipelineStepState(progress.step, busy, hasTranskun, hasDuet, progress.progress, skipDuet)
  const pipelineSteps = AUDIO_PIPELINE_STEPS.map((step, index) => ({ ...step, state: stepStates[index] }))
  const displayProgress = hasDuet || skippedComplete ? 1 : busy ? progress.progress : hasTranskun ? 0.5 : progress.progress
  const pipelineStatus = busy
    ? (progress.message || '处理中')
    : hasDuet
      ? 'DuET 完成'
      : skippedComplete
        ? '已跳过 DuET · 演奏 MIDI 已就绪'
        : hasTranskun
          ? (error ? 'DuET 待重试' : '等待运行 DuET')
          : error ? '处理中断' : '等待输入'
  const progressColor = hasDuet || skippedComplete ? 'teal' : busy ? 'felt' : hasTranskun ? 'brass' : 'gray'
  const nextAction = !busy && !error
    ? hasDuet
      ? { label: '前往整理与乐谱', onClick: onContinueReview }
      : skippedComplete
        ? { label: '进入演奏瀑布流', onClick: onContinuePerform }
        : null
    : null
  return (
    <div className="stage-scroll"><div className="stage-container transcribe-stage">
      {error && <Alert color="red" icon={<IconAlertCircle size={18} />} title="处理失败"><Text size="sm">{error}</Text></Alert>}
      <div className="transcribe-grid">
        <Paper className="wave-panel" radius="md" p="lg">
          <Group justify="space-between" wrap="nowrap" gap="xs">
            <div style={{ minWidth: 0, flex: 1 }}>
              <h3 style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginBottom: 0 }} title={performance?.name || '等待音频'}>{performance?.name || '等待音频'}</h3>
            </div>
            <Badge style={{ flexShrink: 0 }} leftSection={<IconWaveSine size={13} />} variant="light" color="teal">{performance ? `${performance.notes.length} 个音符` : '尚无音符'}</Badge>
          </Group>
          <div className="waveform-bars" aria-label="音频波形">{waveform.length ? waveform.map((v, i) => <span key={i} style={{ height: `${Math.max(4, v * 100)}%` }} />) : Array.from({ length: 96 }, (_, i) => <span key={i} style={{ height: `${20 + Math.sin(i * 0.52) * 12 + ((i * 17) % 19)}%` }} />)}</div>
          <div className="wave-axis"><span>0:00</span><span>{formatDuration(performance?.duration ?? 0)}</span></div>
          <OfflineDinoGame />
        </Paper>
        <Paper className="pipeline-panel" radius="md" p="lg">
          <Group justify="space-between" align="center" wrap="wrap" gap="xs">
            <div className="panel-title-row">
              <h3>处理流水线</h3>
              <InfoTip label="查看处理流水线说明" width={400}>
                <Stack gap={7}>
                  {pipelineSteps.map((step) => (
                    <div key={step.id}><Text size="xs" fw={600} c="dark">{step.title}</Text><Text size="xs" c="dimmed">{step.detail}</Text></div>
                  ))}
                </Stack>
              </InfoTip>
            </div>
            {nextAction && (
              <Button size="xs" color="felt" rightSection={<IconArrowRight size={14} />} onClick={nextAction.onClick}>
                {nextAction.label}
              </Button>
            )}
          </Group>
          <Stack gap={6} mt="md">
            {pipelineSteps.map((step, i) => (
              <div className={`pipe-step ${step.state}`} key={step.id} aria-current={step.state === 'active' ? 'step' : undefined}>
                <span className="pipe-dot">{step.state === 'done' ? <IconCheck size={13} /> : step.state === 'skipped' ? '–' : String(i + 1).padStart(2, '0')}</span>
                <div><strong>{step.title}</strong></div>
                {step.state === 'active' && <span className="pipe-step-status">进行中</span>}
                {step.state === 'skipped' && <span className="pipe-step-status skipped">已跳过</span>}
              </div>
            ))}
          </Stack>
          <div className="pipeline-progress"><Group justify="space-between" mb={6}><Text size="xs">{pipelineStatus}</Text><Text size="xs" className="mono">{Math.round(displayProgress * 100)}%</Text></Group><Progress value={displayProgress * 100} color={progressColor} size="md" radius="xl" /></div>
          {busy && onCancel && <Button mt="sm" size="xs" variant="light" color="gray" onClick={onCancel}>取消当前任务</Button>}
          {!busy && (
            <Group gap="sm" mt="md" wrap="wrap" align="center">
              {error && !performance && onBackToInput && (
                <Button variant="default" onClick={onBackToInput}>返回输入重新选择</Button>
              )}
              {performance && (
                <Button color={error ? 'felt' : 'gray'} variant={error ? 'filled' : 'default'} rightSection={<IconArrowRight size={16} />} disabled={!duetReady} title={duetReady ? undefined : '请先下载 DuET'} onClick={onRetryDuet} leftSection={<IconRefresh size={15} />}>
                  {error ? '重试 DuET' : hasDuet ? '重新运行 DuET 全流程' : skipDuet ? '改用 DuET 生成乐谱' : '使用 DuET 继续生成乐谱'}
                </Button>
              )}
            </Group>
          )}
        </Paper>
      </div>
    </div></div>
  )
}

export function ScoreStage({ chordsPending, canSplitHandSolo = false, duet, duetReady, onPrepareScore, song, sourceUrl, sourceKind, audioSource, onAudioSourceChange, pianoQuality, onPianoQualityChange, clipStart = 0, clipEnd = null, scoreSettings, onScoreSettingsChange, onExportMusicXML, onExportScoreMidi, midiExportLabel = '导出当前 MIDI', onExportReview, onExportProject, includesSource, onOpenPerform, onSaveProject, overlayOpen = false }: {
  duet: DuetArtifacts | null
  duetReady: boolean
  onPrepareScore: () => void
  song: ParsedMidi | null
  sourceUrl: string | null
  sourceKind: 'audio' | 'video' | 'midi' | null
  audioSource: AudioSourceMode
  onAudioSourceChange: (next: AudioSourceMode) => void
  pianoQuality: PianoQuality
  onPianoQualityChange: (quality: PianoQuality) => void
  clipStart?: number
  clipEnd?: number | null
  scoreSettings: ScoreSettings
  onScoreSettingsChange: (next: ScoreSettings) => void
  chordsPending?: boolean
  canSplitHandSolo?: boolean
  onExportMusicXML: () => void
  onExportScoreMidi: () => void
  midiExportLabel?: string
  onExportReview: () => void
  onExportProject: () => void
  includesSource: boolean
  onOpenPerform: () => void
  onSaveProject: () => void
  overlayOpen?: boolean
}) {
  const scoreRef = useRef<ScoreViewHandle>(null)
  const engineRef = useRef<PlaybackEngine | null>(null)
  const mediaRef = useRef<HTMLMediaElement>(null)
  const rafRef = useRef(0)
  const playingRef = useRef(false)
  const timeLabelRef = useRef<HTMLSpanElement>(null)
  const timeRangeRef = useRef<HTMLInputElement>(null)
  const audioSourceRef = useRef(audioSource)
  audioSourceRef.current = audioSource
  const pianoQualityRef = useRef(pianoQuality)
  pianoQualityRef.current = pianoQuality
  const appliedAudioSourceRef = useRef<AudioSourceMode>(audioSource)
  const lastUiTimeRef = useRef(0)

  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [page, setPage] = useState(1)
  const [activeMeasure, setActiveMeasure] = useState(1)
  const [jumpInput, setJumpInput] = useState<string | number>(1)
  const [volume, setVolume] = usePreviewVolume()
  const [playbackRate, setPlaybackRate] = usePlaybackRate(song)
  const [preparingPdf, setPreparingPdf] = useState(false)
  const [wavExporting, setWavExporting] = useState(false)
  const [wavProgress, setWavProgress] = useState(0)
  const [wavProgressText, setWavProgressText] = useState('')
  const wavCacheVer = useSyncExternalStore(subscribePianoAudioCache, getPianoAudioCacheVersion, getPianoAudioCacheVersion)
  const wavCached = useMemo(() => { void wavCacheVer; return hasCachedPianoAudio(song, pianoQuality) }, [song, pianoQuality, wavCacheVer])
  const wavAbortRef = useRef<AbortController | null>(null)
  const [handMode, setHandMode] = useState<HandPlayMode>('both')
  const [metronomeOn, setMetronomeOn] = useState(false)
  const [loopEnabled, setLoopEnabled] = useState(false)
  const [loopStartBar, setLoopStartBar] = useState<number>(1)
  const [loopEndBar, setLoopEndBar] = useState<number>(4)
  useEffect(() => () => { wavAbortRef.current?.abort() }, [])
  const [pdfStatus, setPdfStatus] = useState('')
  const [pageInfo, setPageInfo] = useState<ScorePageInfo>({ totalMeasures: 1, totalPages: 1, fromMeasure: 1, toMeasure: 1, pages: [{ fromMeasure: 1, toMeasure: 1 }] })

  const zoom = Math.max(0.55, Math.min(1.6, scoreSettings.zoom ?? 0.9))
  const [draftZoom, setDraftZoom] = useState<number | null>(null)
  const displayZoom = draftZoom ?? zoom
  const seekResumeRef = useRef(false)
  useEffect(() => { setDraftZoom(null) }, [zoom])
  const showMeasureNumbers = scoreSettings.showMeasureNumbers !== false
  const showChordSymbols = scoreSettings.showChordSymbols === true
  const autoPageTurn = scoreSettings.autoPageTurn !== false

  const bars = useMemo(() => duet ? resolveScoreBars(duet.sync, duet.musicxml) : [], [duet])
  const displayBpm = useMemo(() => {
    if (duet?.musicxml) {
      const m = duet.musicxml.match(/<sound[^>]*tempo="([0-9.]+)"/) ?? duet.musicxml.match(/<per-minute>\s*([0-9.]+)\s*<\/per-minute>/)
      const v = m ? Number(m[1]) : NaN
      if (Number.isFinite(v) && v > 0) return Math.round(v)
    }
    return Math.round(duet?.sync.bpm || song?.tempos?.[0]?.bpm || 120)
  }, [duet, song])
  useEffect(() => {
    setJumpInput(bars[0]?.number ?? 1)
  }, [duet?.musicxml])
  const totalDuration = Math.max(effectiveSongDuration(song), duet?.sync.duration ?? 0, (clipEnd ?? 0) - clipStart + (song?.playbackShift ?? 0))
  const canUseOriginal = canUseOriginalAudio(sourceKind, sourceUrl)
  const effectiveAudioSource = normalizeAudioSource(audioSource, sourceKind, sourceUrl)
  const setScore = (patch: Partial<ScoreSettings>) => onScoreSettingsChange({ ...scoreSettings, ...patch })
  const setPlayingState = (value: boolean) => { playingRef.current = value; setPlaying(value) }
  const metronomeBeats = useMemo(() => buildMetronomeBeats(song, duet?.sync, bars, 0), [song, duet?.sync, bars])
  useEffect(() => {
    if (!canSplitHandSolo && handMode !== 'both') setHandMode('both')
  }, [canSplitHandSolo, handMode])
  useEffect(() => {
    engineRef.current?.setHandMode(canSplitHandSolo ? handMode : 'both')
  }, [canSplitHandSolo, handMode, song])
  useEffect(() => {
    engineRef.current?.setMetronome(metronomeOn, metronomeBeats)
  }, [metronomeOn, metronomeBeats])
  useEffect(() => {
    const engine = engineRef.current
    if (!engine) return
    if (!loopEnabled || !duet || !bars.length) {
      engine.setLoopRange(null, null)
      return
    }
    const minBar = bars[0].number
    const maxBar = bars[bars.length - 1].number
    const a = Math.max(minBar, Math.min(maxBar, Math.round(loopStartBar)))
    const b = Math.max(a, Math.min(maxBar, Math.round(loopEndBar)))
    const barA = bars.find((x) => x.number >= a) ?? bars[0]
    const barB = bars.find((x) => x.number >= b) ?? bars[bars.length - 1]
    const startSec = scoreBeatToPerformanceTime(duet.sync, barA.startBeat, 0, bars)
    const endSec = scoreBeatToPerformanceTime(duet.sync, barB.startBeat + barB.lengthBeats, 0, bars)
    if (Number.isFinite(startSec) && Number.isFinite(endSec) && endSec > startSec + 0.1) {
      engine.setLoopRange(startSec, endSec)
    } else {
      engine.setLoopRange(null, null)
    }
  }, [loopEnabled, loopStartBar, loopEndBar, duet, bars])

  const [streamWav, setStreamWav] = useState(false)
  const wavPicker = typeof window !== 'undefined' && (window as Window & {
    showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>
  }).showSaveFilePicker
  const handleExportPianoWav = async () => {
    if (!song || wavExporting) return
    const ac = new AbortController()
    wavAbortRef.current = ac
    setWavExporting(true)
    setWavProgress(0.03)
    setWavProgressText('正在准备钢琴采样…')
    try {
      const name = safeDownloadBase(song.name || 'piano') + (pianoQuality === 'high' ? '_16L.wav' : '_8L.wav')
      const fileHandle = streamWav && wavPicker ? await wavPicker.call(window, { suggestedName: name }) : undefined
      ac.signal.throwIfAborted()
      const { exportPianoWav } = await preloadAudioExporter()
      const { blob, fromCache, retained, sampled } = await exportPianoWav(song, pianoQuality, {
        fileHandle,
        signal: ac.signal,
        onProgress: (p, msg) => {
          setWavProgress(p)
          setWavProgressText(msg)
        },
      })
      if (!fileHandle) downloadBlob(blob, name)
      notifications.show({
        color: 'teal',
        title: fromCache ? '已从缓存直接导出 WAV' : retained ? '钢琴音频已导出并缓存' : '钢琴音频已导出',
        message: fromCache
          ? '已复用本次会话的合成缓存，无需重新合成。'
          : !sampled ? '采样不可用，本次使用内置合成器，不会复用于之后的导出。'
          : retained ? '已保存 48 kHz 立体声 WAV，可在本次会话中复用。' : '已分段合成。为节省内存，本次未缓存整曲。',
      })
    } catch (err) {
      if (!ac.signal.aborted && !(err instanceof DOMException && err.name === 'AbortError')) {
        notifications.show({ color: 'red', title: '导出音频失败', message: err instanceof Error ? err.message : String(err) })
      }
    } finally {
      wavAbortRef.current = null
      setWavExporting(false)
      setWavProgress(0)
      setWavProgressText('')
    }
  }

  const syncTimeDom = (t: number) => {
    if (timeLabelRef.current) timeLabelRef.current.textContent = formatDuration(t)
    const range = timeRangeRef.current
    if (range) {
      const clamped = Math.max(0, Math.min(Math.max(0.01, totalDuration), t))
      range.value = String(clamped)
      range.setAttribute("aria-valuetext", formatDuration(clamped))
      const pct = totalDuration > 0 ? Math.max(0, Math.min(100, (clamped / totalDuration) * 100)) : 0
      range.style.setProperty('--range-progress', `${pct.toFixed(2)}%`)
    }
  }

  const stopLoop = () => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = 0
    }
  }

  const startLoop = () => {
    if (rafRef.current) return
    const tick = (now: number) => {
      rafRef.current = 0
      const engine = engineRef.current
      if (!engine) return
      const t = engine.tick()
      scoreRef.current?.setTime(t)
      syncTimeDom(t)
      if (now - lastUiTimeRef.current > 180) {
        lastUiTimeRef.current = now
        setTime(t)
      }
      if (!engine.isPlaying()) {
        setPlayingState(false)
        setTime(t)
        return
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
  }

  useEffect(() => {
    const engine = new PlaybackEngine()
    engine.onMediaError = message => notifications.show({ color: 'red', title: '播放失败', message })
    engine.setPianoQuality(pianoQualityRef.current)
    engineRef.current = engine
    return () => { stopLoop(); engine.dispose(); engineRef.current = null }
  }, [])

  useEffect(() => {
    engineRef.current?.setPianoQuality(pianoQuality)
  }, [pianoQuality])

  useEffect(() => {
    engineRef.current?.setPlaybackRate(playbackRate)
  }, [playbackRate])

  useEffect(() => { engineRef.current?.setVolume(volume) }, [volume])

  useEffect(() => {
    const engine = engineRef.current; if (!engine) return
    stopLoop()
    if (song) {
      engine.setSong(song)
      engine.setMedia(mediaRef.current, sourceUrl, song?.playbackShift ?? 0, normalizeAudioSource(audioSourceRef.current, sourceKind, sourceUrl) === 'original', clipStart, clipEnd)
      engine.setDuration(Math.max(effectiveSongDuration(song), duet?.sync.duration ?? 0, (clipEnd ?? 0) - clipStart + (song?.playbackShift ?? 0)))
    }
    appliedAudioSourceRef.current = audioSourceRef.current
    setPlayingState(false)
    setTime(0)
    setPage(1)
    syncTimeDom(0)
  }, [song, sourceUrl, sourceKind, duet?.sync.duration, clipStart, clipEnd])

  useEffect(() => {
    const engine = engineRef.current
    if (!engine || !song || appliedAudioSourceRef.current === audioSource) return
    appliedAudioSourceRef.current = audioSource
    const wasPlaying = engine.isPlaying()
    const position = engine.getTime()
    engine.setMedia(mediaRef.current, sourceUrl, song?.playbackShift ?? 0, normalizeAudioSource(audioSource, sourceKind, sourceUrl) === 'original', clipStart, clipEnd)
    engine.setDuration(Math.max(effectiveSongDuration(song), duet?.sync.duration ?? 0, (clipEnd ?? 0) - clipStart + (song?.playbackShift ?? 0)))
    engine.seek(position)
    if (wasPlaying) { engine.play(); startLoop() }
    setPlayingState(wasPlaying)
    setTime(position)
    syncTimeDom(position)
  }, [audioSource, song, sourceKind, sourceUrl, clipStart, clipEnd, duet?.sync.duration])

  // Clamp current page when continuous A4 page count changes
  useEffect(() => {
    setPage((prev) => Math.max(1, Math.min(Math.max(1, pageInfo.totalPages), prev)))
  }, [pageInfo.totalPages])

  // Cleanup print DOM after printing


  const toggle = () => {
    const e = engineRef.current; if (!e) return
    if (e.isPlaying()) {
      e.pause()
      stopLoop()
      const pos = e.getTime()
      setPlayingState(false)
      setTime(pos)
      syncTimeDom(pos)
    } else {
      e.play()
      setPlayingState(true)
      startLoop()
    }
  }

  const stop = () => {
    stopLoop()
    engineRef.current?.stop()
    setPlayingState(false)
    setTime(0)
    setPage(1)
    syncTimeDom(0)
    scoreRef.current?.setTime(0)
  }

  const seek = (v: number) => {
    const clamped = Math.max(0, Math.min(totalDuration, v))
    engineRef.current?.seek(clamped)
    setTime(clamped)
    syncTimeDom(clamped)
    scoreRef.current?.setTime(clamped)
  }

  const jumpToMeasure = (measureNum: number) => {
    if (!duet || !bars.length) return
    const targetBar = bars.find((b) => b.number === measureNum) ?? bars[Math.max(0, Math.min(bars.length - 1, measureNum - 1))]
    if (!targetBar) return
    const targetPage = findPageForMeasure(pageInfo.pages, targetBar.number)
    setPage(targetPage)
    seek(scoreBeatToPerformanceTime(duet.sync, targetBar.startBeat, 0, bars))
  }

  const handleExportPdf = async () => {
    if (!duet || preparingPdf) return
    setPreparingPdf(true)
    setPdfStatus('准备导出…')
    try {
      const title = duet.report && typeof (duet.report as any).summary?.title === 'string'
        ? String((duet.report as any).summary.title)
        : (song?.name || 'Piano-Score')
      const { exportScoreToPdf } = await preloadPdfExporter()
      const res = await exportScoreToPdf({
        musicxml: duet.musicxml,
        title,
        totalMeasures: pageInfo.totalMeasures,
        showMeasureNumbers,
        zoom,
        onProgress: (cur, total) => setPdfStatus(`正在生成 PDF（${cur}/${total} 页）…`),
      })
      notifications.show({ color: 'teal', title: 'PDF 已导出', message: `${res.filename} · 共 ${res.pageCount} 页` })
    } catch (error) {
      notifications.show({ color: 'red', title: 'PDF 导出失败', message: error instanceof Error ? error.message : String(error) })
    } finally {
      setPreparingPdf(false)
      setPdfStatus('')
    }
  }

  // Keyboard shortcuts on Score page
  useEffect(() => {
    if (!song || overlayOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return
      if (event.code === 'Space' && target?.closest('button, [role="button"], a')) return
      if (event.code === 'Space') { event.preventDefault(); toggle() }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); seek((engineRef.current?.getTime() ?? time) - 5) }
      else if (event.key === 'ArrowRight') { event.preventDefault(); seek((engineRef.current?.getTime() ?? time) + 5) }
      else if (event.key === 'PageUp' || event.key === '[') { event.preventDefault(); setPage((p) => Math.max(1, p - 1)) }
      else if (event.key === 'PageDown' || event.key === ']') { event.preventDefault(); setPage((p) => Math.min(pageInfo.totalPages, p + 1)) }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [duet, song, pageInfo.totalPages, time, overlayOpen])

  const filePanel = (
    <Paper radius="md" p="lg" className="review-side-card">
      <h3>文件与导出</h3>
      <Stack gap="xs" mt="md">
        {duet && <Button variant="default" disabled={chordsPending} onClick={onExportMusicXML} leftSection={<IconDownload size={15} />}>下载 MusicXML</Button>}
        <Button variant="default" onClick={onExportScoreMidi} leftSection={<IconFileMusic size={15} />}>{midiExportLabel}</Button>
        {song && (
          <div className="wav-export-block">
            <div className="wav-export-row">
              <Button
                className="wav-export-button" data-picker={wavPicker ? true : undefined}
                variant="default"
                disabled={wavExporting}
                onMouseEnter={() => allowPrefetch() && void preloadAudioExporter().catch(() => undefined)} onFocus={() => allowPrefetch() && void preloadAudioExporter().catch(() => undefined)} onClick={handleExportPianoWav}
                leftSection={<IconWaveSine size={15} />}
                styles={{ section: { flexShrink: 0 }, inner: { gap: 2 } }}
                rightSection={wavCached && !wavExporting ? <Badge size="xs" variant="light" color="teal" px={6} styles={{ root: { flexShrink: 0 }, label: { overflow: 'visible' } }}>已缓存</Badge> : undefined}
              >
                {wavExporting ? `合成中 ${Math.round(wavProgress * 100)}%` : `导出钢琴 WAV (${pianoQuality === 'high' ? '16层' : '8层'})`}
              </Button>
              {wavPicker && (
                <Popover width={288} position="bottom-end" withArrow shadow="md" trapFocus returnFocus withinPortal zIndex={400}>
                  <Popover.Target>
                    <ActionIcon className="info-tip-trigger" size={28} radius="xl" variant="subtle"
                      color={streamWav ? 'felt' : 'gray'} aria-label="WAV 保存方式" data-streaming={streamWav || undefined}>
                      <IconAlertCircle size={18} stroke={1.8} />
                    </ActionIcon>
                  </Popover.Target>
                  <Popover.Dropdown className="info-tip-panel">
                    <Switch size="sm" color="felt" label="直接写入文件" checked={streamWav} disabled={wavExporting}
                      onChange={e => setStreamWav(e.currentTarget.checked)} />
                    <Text size="xs" c="dimmed" mt="xs" lh={1.65}>
                      默认在合成完成后下载 WAV。开启后先选择保存位置，边合成边写入，长曲目更省内存。
                    </Text>
                  </Popover.Dropdown>
                </Popover>
              )}
            </div>
            {wavExporting && (
              <div className="wav-export-progress">
                <Group justify="space-between" gap={6} wrap="nowrap" mb={4}>
                  <Text size="xs" c="dimmed" truncate>{wavProgressText || '正在合成钢琴音频…'}</Text>
                  <Group gap={6} wrap="nowrap">
                    <Text size="xs" className="mono" fw={600}>{Math.round(wavProgress * 100)}%</Text>
                    <Button size="compact-xs" variant="subtle" color="red" onClick={() => wavAbortRef.current?.abort()}>取消</Button>
                  </Group>
                </Group>
                <Progress value={Math.max(4, Math.round(wavProgress * 100))} color="felt" size="sm" radius="xl" striped animated />
              </div>
            )}
          </div>
        )}
        {duet && <Button variant="default" onClick={onExportReview} leftSection={<IconInfoCircle size={15} />}>下载 review.json</Button>}
        <Button variant="default" onClick={onExportProject} leftSection={<IconDeviceFloppy size={15} />}>导出项目包{includesSource ? '（含源文件）' : '（不含源文件）'}</Button>
        <Text size="xs" c="dimmed">项目包保留原始 MIDI 和整理设置。处理版 MIDI 按当前来源与导出选项生成，重新打开时会按已保存的规则计算。</Text>
      <Button variant="subtle" color="gray" onClick={onSaveProject} leftSection={<IconDeviceFloppy size={15} />}>保存到本机项目库</Button>
      </Stack>
    </Paper>
  )

  const transport = (
    <div className="score-transport">
      <Group gap={6} wrap="nowrap">
        <ActionIcon size="lg" radius="xl" color="felt" onClick={toggle} aria-label={playing ? '暂停乐谱播放' : '播放乐谱'}>
          {playing ? <IconPlayerPause size={20} /> : <IconPlayerPlay size={20} />}
        </ActionIcon>
        <ActionIcon size="lg" radius="xl" variant="default" onClick={stop} aria-label="停止乐谱播放">
          <IconPlayerStop size={18} />
        </ActionIcon>
      </Group>
      <span ref={timeLabelRef} className="mono time-label">{formatDuration(time)}</span>
      <SeekBar
        ref={timeRangeRef}
        className="time-range score-time-range"
        type="range"
        min={0}
        max={Math.max(0.01, totalDuration)}
        step={0.01}
        defaultValue={0}
        onPointerDown={event => {
          event.currentTarget.setPointerCapture(event.pointerId)
          if (playingRef.current) {
            seekResumeRef.current = true
            engineRef.current?.pause()
            stopLoop()
            setPlayingState(false)
          } else {
            seekResumeRef.current = false
          }
        }}
        onChange={(e) => seek(Number(e.currentTarget.value))}
        onLostPointerCapture={() => {
          if (seekResumeRef.current) {
            seekResumeRef.current = false
            engineRef.current?.play()
            setPlayingState(true)
            startLoop()
          }
        }}
        aria-label="乐谱播放时间"
      />
      <span className="mono time-label">{formatDuration(totalDuration)}</span>
      <PlaybackTools value={playbackRate} onChange={setPlaybackRate} volume={volume} onVolume={setVolume} />
    </div>
  )

  const media = <>
      {sourceUrl && sourceKind === 'audio' && <audio ref={mediaRef as any} src={sourceUrl} preload="auto" className="media-proxy" />}
      {sourceUrl && sourceKind === 'video' && <video ref={mediaRef as any} src={sourceUrl} preload="auto" playsInline className="media-proxy" />}
  </>
  if (!duet) {
    return <div className="stage-scroll">
      {media}
      <Stack maw={560} mx="auto" mt="lg" gap="md">
        <Group gap="xs">
          <ThemeIcon color="felt" variant="light" size="lg"><IconFileMusic size={20} /></ThemeIcon>
          <div>
            <Text fw={700} size="lg">演奏 MIDI 已就绪</Text>
            <Text c="dimmed" size="sm">{formatDuration(totalDuration)} · {song?.notes.length ?? 0} 个音符</Text>
          </div>
        </Group>
        {song && <div className="score-preview">{transport}</div>}
        {filePanel}
        <Paper radius="md" p="lg" className="review-side-card">
          <Text fw={600}>需要五线谱？</Text>
          <Text size="sm" c="dimmed" mt={4}>在「整理」页运行 DuET 生成五线谱后，即可导出 PDF、MusicXML、乐谱 MIDI 和 review.json。</Text>
          <Group mt="md" gap="xs">
            <Button size="sm" variant="light" color="felt" onClick={onPrepareScore}>{duetReady ? '前往整理' : '打开模型设置'}</Button>
            <Button size="sm" variant="subtle" color="gray" onClick={onOpenPerform}>进入瀑布流</Button>
          </Group>
        </Paper>
      </Stack>
    </div>
  }

  const compactPages: Array<number | 'ellipsis'> = (() => {
    const total = pageInfo.totalPages
    if (total <= 9) return Array.from({ length: total }, (_, i) => i + 1)
    const set = new Set<number>([1, total, page - 1, page, page + 1])
    const sorted = Array.from(set).filter((n) => n >= 1 && n <= total).sort((a, b) => a - b)
    const out: Array<number | 'ellipsis'> = []
    for (let i = 0; i < sorted.length; i += 1) {
      if (i > 0 && sorted[i] - sorted[i - 1] > 1) out.push('ellipsis')
      out.push(sorted[i])
    }
    return out
  })()

  return (
    <div className="stage-scroll"><div className="stage-container score-stage">
      {media}

      <div className="score-workbench">
        <Paper className="score-sheet" radius="md" p="lg">
          <div className="score-sheet-head">
            <Group gap={8} wrap="nowrap">
              <ActionIcon
                variant="default" size="md" radius="md"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                aria-label="上一页"
              >
                <IconChevronLeft size={17} />
              </ActionIcon>
              <span className="score-page-indicator mono">第 {page} / {pageInfo.totalPages} 页</span>
              <ActionIcon
                variant="default" size="md" radius="md"
                disabled={page >= pageInfo.totalPages}
                onClick={() => setPage((p) => Math.min(pageInfo.totalPages, p + 1))}
                aria-label="下一页"
              >
                <IconChevronRight size={17} />
              </ActionIcon>
            </Group>
            <div className="score-sheet-meta">
              <Badge variant="light" color="teal" size="sm">小节 {pageInfo.fromMeasure}–{pageInfo.toMeasure} / {pageInfo.totalMeasures}</Badge>
              <Badge variant="light" color="gray" size="sm">♩={displayBpm}</Badge>
              {duet.review.length > 0 && <Badge variant="outline" color="brass" size="sm">{duet.review.length} 复核</Badge>}
            </div>
          </div>

          <div className="score-paper-frame">
            {chordsPending ? <div className="stage-loading">正在分析和弦…</div> : <ScoreView fallback={<div className="stage-loading">正在加载乐谱排版引擎…</div>}
              ref={scoreRef}
              mode="page"
              musicxml={duet.musicxml}
              sync={duet.sync}
              scoreSettings={scoreSettings}
              page={page}
              zoom={zoom}
              showMeasureNumbers={showMeasureNumbers}
              autoPageTurn={autoPageTurn}
              onPageInfo={setPageInfo}
              onAutoPageChange={setPage}
              onSeekTime={seek}
              onActiveMeasureChange={setActiveMeasure}
            />}
          </div>

          {pageInfo.totalPages > 1 && (
            <div className="score-pager-row" aria-label="页码导航">
              {compactPages.map((item, idx) => item === 'ellipsis' ? (
                <span key={`e-${idx}`} className="score-page-ellipsis" aria-hidden="true">…</span>
              ) : (
                <button
                  key={item}
                  type="button"
                  className={`score-page-pill ${item === page ? 'is-active' : ''}`}
                  aria-current={item === page ? 'page' : undefined}
                  onClick={() => setPage(item)}
                >
                  {item}
                </button>
              ))}
              {pageInfo.totalPages > 9 && (
                <NumberInput
                  size="xs" w={72} min={1} max={pageInfo.totalPages} value={page}
                  aria-label="跳转页码"
                  onChange={(v) => { const n = Number(v); if (v !== '' && Number.isFinite(n) && n >= 1) setPage(Math.min(pageInfo.totalPages, Math.round(n))) }}
                />
              )}
            </div>
          )}

          {transport}
        </Paper>

        <aside className="score-aside">
          <div className="score-aside-actions">
            <Button
              size="lg"
              fullWidth
              color="felt"
              className="score-pdf-cta"
              disabled={chordsPending} loading={preparingPdf}
              leftSection={<IconFileTypePdf size={22} />}
              onMouseEnter={() => allowPrefetch() && void preloadPdfExporter().catch(() => undefined)} onFocus={() => allowPrefetch() && void preloadPdfExporter().catch(() => undefined)} onClick={handleExportPdf}
            >
              {preparingPdf ? (pdfStatus || '正在生成 PDF…') : `导出 A4 乐谱 PDF（${pageInfo.totalPages} 页）`}
            </Button>
            <Button
              variant="default"
              fullWidth
              size="sm"
              rightSection={<IconArrowRight size={15} />}
              onClick={onOpenPerform}
            >
              进入演奏瀑布流
            </Button>
          </div>
          <Paper radius="md" p="lg" className="review-side-card">
            <h3>版式</h3>
            <Stack gap="sm" mt="md">
              <Text size="xs" c="dimmed">按 A4 连续排版并自动分页，与导出 PDF 一致。点击谱面任意位置可跳转；当前第 {activeMeasure} 小节 · {duet.records.length} 音符。</Text>
              <div className="inspector-slider">
                <div className="inspector-slider-head"><span>谱面缩放</span><span className="mono">{Math.round(displayZoom * 100)}%</span></div>
                <Slider size="xs" color="felt" min={0.6} max={1.4} step={0.05} value={displayZoom} onChange={setDraftZoom} onChangeEnd={(v) => { setDraftZoom(null); setScore({ zoom: v }) }} />
              </div>
              <div className="score-jump-row">
                <NumberInput
                  size="xs"
                  label="跳转小节"
                  style={{ flex: 1 }}
                  min={bars[0]?.number ?? 1}
                  max={bars[bars.length - 1]?.number ?? Math.max(1, pageInfo.totalMeasures)}
                  value={jumpInput}
                  onChange={setJumpInput}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && jumpInput !== '') {
                      const n = Number(jumpInput)
                      if (Number.isFinite(n)) jumpToMeasure(Math.round(n))
                    }
                  }}
                />
                <Button
                  size="xs"
                  variant="light"
                  color="felt"
                  disabled={jumpInput === ''}
                  onClick={() => {
                    if (jumpInput === '') return
                    const n = Number(jumpInput)
                    if (Number.isFinite(n)) jumpToMeasure(Math.round(n))
                  }}
                >
                  跳转
                </Button>
              </div>
              <Switch size="xs" color="felt" label="播放时自动翻页" checked={autoPageTurn} onChange={(e) => setScore({ autoPageTurn: e.currentTarget.checked })} />
              <Switch size="xs" color="felt" label="显示小节号" checked={showMeasureNumbers} onChange={(e) => setScore({ showMeasureNumbers: e.currentTarget.checked })} />
              <Switch size="xs" color="felt" label={chordsPending ? '正在分析和弦…' : '在乐谱中显示和弦标记'} description="和弦会同步写入 PDF 和 MusicXML，原始 MIDI 不变。"  checked={showChordSymbols} onChange={(e) => setScore({ showChordSymbols: e.currentTarget.checked })} />
            </Stack>
          </Paper>

          <Paper radius="md" p="lg" className="review-side-card">
            <h3>声音</h3>
            <Stack gap="sm" mt="md">
              <SegmentedControl
                fullWidth size="xs" color="felt" aria-label="播放音源"
                value={effectiveAudioSource}
                onChange={(value) => onAudioSourceChange(value as AudioSourceMode)}
                data={[
                  { label: 'MIDI 合成', value: 'synth' },
                  { label: '原音频', value: 'original', disabled: !canUseOriginal },
                ]}
              />
              {!canUseOriginal && <Text size="xs" c="dimmed">纯 MIDI 项目没有原始音频，仅可使用 MIDI 合成。</Text>}
              {canUseOriginal && effectiveAudioSource === 'original' && <Text size="xs" c="dimmed">正在播放项目导入的音频/视频原声。</Text>}
              {effectiveAudioSource === 'synth' && (
                <>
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
                  <PianoSampleStatusLine />
                  {canSplitHandSolo && (
                    <>
                      <div className="inspector-slider-head" style={{ marginTop: 4 }}><span>声部独奏</span><span className="mono">{handMode === 'both' ? '双手' : handMode === 'right' ? '仅右手' : '仅左手'}</span></div>
                      <SegmentedControl
                        fullWidth size="xs" color="felt" aria-label="声部独奏"
                        value={handMode}
                        onChange={(v) => setHandMode(v as HandPlayMode)}
                        data={[
                          { label: '双手', value: 'both' },
                          { label: '仅右手', value: 'right' },
                          { label: '仅左手', value: 'left' },
                        ]}
                      />
                    </>
                  )}
                </>
              )}
              <Switch size="xs" color="felt" label="节拍器（强拍重音）" checked={metronomeOn} onChange={(e) => setMetronomeOn(e.currentTarget.checked)} />
              {duet && bars.length > 1 && (
                <>
                  <Switch
                    size="xs"
                    color="felt"
                    label="A-B 小节区间循环"
                    checked={loopEnabled}
                    onChange={(e) => {
                      const on = e.currentTarget.checked
                      setLoopEnabled(on)
                      if (on) {
                        const start = Math.max(bars[0].number, activeMeasure)
                        const end = Math.min(bars[bars.length - 1].number, start + 3)
                        setLoopStartBar(start)
                        setLoopEndBar(end)
                      }
                    }}
                  />
                  {loopEnabled && (
                    <Group gap={6} grow>
                      <NumberInput
                        size="xs"
                        label="起始小节"
                        min={bars[0].number}
                        max={bars[bars.length - 1].number}
                        value={loopStartBar}
                        onChange={(v) => {
                          const n = Number(v)
                          if (Number.isFinite(n)) {
                            const nextA = Math.round(n)
                            setLoopStartBar(nextA)
                            if (nextA > loopEndBar) setLoopEndBar(nextA)
                          }
                        }}
                      />
                      <NumberInput
                        size="xs"
                        label="结束小节"
                        min={loopStartBar}
                        max={bars[bars.length - 1].number}
                        value={loopEndBar}
                        onChange={(v) => {
                          const n = Number(v)
                          if (Number.isFinite(n)) setLoopEndBar(Math.max(loopStartBar, Math.round(n)))
                        }}
                      />
                    </Group>
                  )}
                </>
              )}
            </Stack>
          </Paper>

          {filePanel}
        </aside>
      </div>


    </div></div>
  )
}
