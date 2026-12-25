import bubblegum from '../assets/bubblegum.png'
import { PlaybackRate, usePlaybackRate } from './PlaybackRate'
import { notifications } from '@mantine/notifications'
import { useEffect, useRef, useState } from 'react'
import {
  ActionIcon, Alert, Badge, Button, Collapse, Group, NumberInput, Paper, Popover, Progress, ScrollArea,
  SegmentedControl, Slider, Stack, Switch, Text, ThemeIcon, Tooltip,
} from '@mantine/core'
import {
  IconAlertCircle, IconArrowRight, IconCrown, IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight,
  IconDeviceFloppy, IconDownload, IconFileMusic, IconFileTypePdf,
  IconFileUpload, IconHistory, IconInfoCircle, IconPlayerPause,
  IconPlayerPlay, IconPlayerStop, IconRefresh, IconSparkles, IconTrash, IconWaveSine,
} from '@tabler/icons-react'
import { DEFAULT_HAND_SPLIT_OPTIONS, normalizeHandSplitOptions } from '../lib/types'
import type { AudioSourceMode, CleanedResult, CleanupOptions, DuetArtifacts, EngravingConfig, HandSplitOptions, ParsedMidi, PianoQuality, ProjectRecord } from '../lib/types'
import { canUseOriginalAudio, normalizeAudioSource } from '../lib/store'
import { AUDIO_PIPELINE_STEPS, resolvePipelineStepState } from '../lib/pipelineSteps'
import { InfoTip } from './InfoTip'
import { OfflineDinoGame } from './OfflineDinoGame'
import { PianoSampleStatusLine } from './PianoSampleStatusLine'
import { ScoreView, type ScorePageInfo, type ScoreViewHandle } from './ScoreView'
import { exportScoreToPdf } from '../lib/scorePdf'
import { findPageForMeasure } from '../lib/scorePdfLayout'
import { resolveScoreBars, scoreBeatToPerformanceTime } from '../lib/scoreSync'
import { PlaybackEngine } from '../lib/visualizer/playback'
import { effectiveSongDuration } from '../lib/visualizer/pianoTimeline'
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
  recent: ProjectRecord[]
  onOpenProject: (project: ProjectRecord) => void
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
                    <button className="project-open" onClick={() => onOpenProject(p)}>
                      <ThemeIcon variant="light" color={p.sourceKind === 'midi' ? 'brass' : 'teal'} radius="lg"><IconFileMusic size={18} /></ThemeIcon>
                      <span className="project-meta"><strong>{p.name}</strong><small>{p.sourceKind.toUpperCase()} · {formatDuration(p.duration)} · {new Date(p.updatedAt).toLocaleString('zh-CN')}</small></span>
                      <Badge variant="dot" color={p.duet ? 'teal' : 'gray'}>{p.duet ? '乐谱已生成' : '仅演奏'}</Badge>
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

export function TranscribeStage({ duetReady, busy, progress, waveform, performance, hasTranskun, hasDuet, skipDuet, onRetryDuet, onCancel, onBackToInput, onNext, error }: {
  busy: boolean
  progress: { stage: string; progress: number; message: string; step?: string }
  waveform: number[]
  performance: ParsedMidi | null
  hasTranskun: boolean
  hasDuet: boolean
  skipDuet: boolean
  duetReady: boolean
  onRetryDuet: () => void
  onCancel?: () => void
  onBackToInput?: () => void
  onNext?: () => void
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
              {!error && (hasDuet || skippedComplete) && onNext && (
                <Button color="felt" rightSection={<IconArrowRight size={16} />} onClick={onNext}>
                  {hasDuet ? '前往整理与乐谱' : '进入演奏瀑布流'}
                </Button>
              )}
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
export function PianoRollPreview({ raw, preview, showGhost, height = 300 }: { raw: ParsedMidi | null; preview: ParsedMidi | null; showGhost: boolean; height?: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const host = canvas.parentElement
    if (!host) return
    const draw = () => {
      const rect = host.getBoundingClientRect()
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const previewHeight = Math.min(height, Math.max(156, Math.round(rect.width * 0.68)))
      canvas.width = Math.max(1, Math.round(rect.width * dpr)); canvas.height = Math.round(previewHeight * dpr)
      canvas.style.width = `${rect.width}px`; canvas.style.height = `${previewHeight}px`
      const ctx = canvas.getContext('2d'); if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const w = rect.width, h = previewHeight
      ctx.fillStyle = '#0e1920'; ctx.fillRect(0, 0, w, h)
      const song = preview ?? raw
      const dur = Math.max(1, song?.duration ?? 1)
      const minP = 21, maxP = 108
      ctx.strokeStyle = 'rgba(255,255,255,0.055)'; ctx.lineWidth = 1
      for (let p = 24; p <= 108; p += 12) { const y = h - ((p - minP) / (maxP - minP)) * (h - 16) - 8; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke() }
      for (let i = 0; i <= 8; i++) { const x = (i / 8) * w; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke() }
      const drawNotes = (notes: ParsedMidi['notes'], ghost: boolean) => {
        for (const n of notes) {
          const x = (n.start / dur) * w, nw = Math.max(2, ((n.end - n.start) / dur) * w)
          const y = h - ((n.pitch - minP) / (maxP - minP)) * (h - 16) - 8
          ctx.globalAlpha = ghost ? 0.22 : 0.92
          ctx.fillStyle = ghost ? '#9fb4bf' : (n.channel ? '#ffc76b' : '#69d2ff')
          ctx.fillRect(x, y - 2.6, nw, 5.2)
        }
      }
      if (raw) drawNotes(raw.notes, showGhost && !!preview && preview.notes !== raw.notes)
      if (preview && (!showGhost || preview.notes !== raw?.notes)) drawNotes(preview.notes, false)
      ctx.globalAlpha = 1
      ctx.fillStyle = 'rgba(255,255,255,0.42)'; ctx.font = '11px "IBM Plex Mono", monospace'
      for (let t = 0; t < dur; t += Math.max(5, Math.round(dur / 8 / 5) * 5)) ctx.fillText(formatDuration(t), (t / dur) * w + 4, h - 4)
    }
    draw()
    const ro = new ResizeObserver(draw); ro.observe(host); return () => ro.disconnect()
  }, [raw, preview, showGhost, height])
  return <div className="pianoroll-host"><canvas ref={canvasRef} aria-label="钢琴卷帘对比" /></div>
}

type HandSplitScope = 'shared' | 'split'

type HandSplitField = {
  key: keyof HandSplitOptions
  label: string
  min?: number | ((handSplit: HandSplitOptions) => number)
  max?: number | ((handSplit: HandSplitOptions) => number)
  step?: number
  scope: HandSplitScope
}

const OPTION_SCOPE_LABELS: Record<HandSplitScope | 'cleanup', string> = {
  shared: '共用',
  split: '仅分手',
  cleanup: '仅清理',
}

function OptionScopeTag({ scope }: { scope: HandSplitScope | 'cleanup' }) {
  return <small className={`algorithm-scope scope-${scope}`}>{OPTION_SCOPE_LABELS[scope]}</small>
}

function HandSplitFieldLabel({ field }: { field: HandSplitField }) {
  return <span title={field.label}>{field.label}<OptionScopeTag scope={field.scope} /></span>
}

// Always-visible core constraints: shared by cleanup where applicable, plus the split comfort span.
const PRIMARY_HAND_SPLIT_FIELDS: HandSplitField[] = [
  { key: 'maxFingers', label: '最多手指', min: 1, max: 10, step: 1, scope: 'shared' },
  { key: 'comfortSpan', label: '舒适跨度', min: 0, max: (h) => h.hardSpan, step: 1, scope: 'split' },
  { key: 'hardSpan', label: '硬跨度', min: (h) => h.comfortSpan, max: 48, step: 1, scope: 'shared' },
]

const HAND_SPLIT_GROUPS: Array<{ title: string; fields: HandSplitField[] }> = [
  {
    title: '分组与搜索',
    fields: [
      { key: 'groupStartWindowSeconds', label: '起音分组 (s)', min: 0, max: 5, step: 0.01, scope: 'shared' },
      { key: 'beamWidth', label: 'Beam 宽度', min: 1, max: 256, step: 1, scope: 'split' },
      { key: 'extraFingerCost', label: '超指成本', min: 0, max: 200, step: 1, scope: 'split' },
    ],
  },
  {
    title: '跨度与音区',
    fields: [
      { key: 'spanCostPerSemitone', label: '跨度成本 / 半音', min: 0, max: 200, step: 0.5, scope: 'split' },
      { key: 'hardSpanCostPerSemitone', label: '硬跨度成本 / 半音', min: 0, max: 500, step: 1, scope: 'split' },
      { key: 'leftComfortMax', label: '左手音区上限', min: 0, max: 127, step: 1, scope: 'split' },
      { key: 'rightComfortMin', label: '右手音区下限', min: 0, max: 127, step: 1, scope: 'split' },
      { key: 'registerCostPerSemitone', label: '音区成本 / 半音', min: 0, max: 100, step: 1, scope: 'split' },
    ],
  },
  {
    title: '移动与快速跑动',
    fields: [
      { key: 'moveCostWeight', label: '移动成本权重', min: 0, max: 1, step: 0.01, scope: 'split' },
      { key: 'minMoveSeconds', label: '最小移动时间 (s)', min: 0, max: 1, step: 0.01, scope: 'split' },
      { key: 'fastRunSeconds', label: '快速跑动窗口 (s)', min: 0, max: 2, step: 0.01, scope: 'split' },
      { key: 'fastRunMinNotes', label: '快速跑动最少音', min: 1, max: 32, step: 1, scope: 'split' },
      { key: 'fastRunExtraNoteCost', label: '跑动复音成本', min: 0, max: 200, step: 1, scope: 'split' },
    ],
  },
  {
    title: 'Blob Viterbi',
    fields: [
      { key: 'blobLowestLine', label: '分界最低音', min: 0, max: (h) => h.blobHighestLine, step: 1, scope: 'split' },
      { key: 'blobHighestLine', label: '分界最高音', min: (h) => h.blobLowestLine, max: 127, step: 1, scope: 'split' },
      { key: 'blobContextBeats', label: '上下文拍数', min: 0, max: 8, step: 1, scope: 'split' },
      { key: 'blobMaxGap', label: '最大间隔', min: 0, max: 48, step: 1, scope: 'split' },
      { key: 'blobLineMoveCost', label: '分界移动成本', min: 0, max: 20, step: 0.1, scope: 'split' },
      { key: 'blobSideCost', label: '越界成本', min: 0, max: 200, step: 1, scope: 'split' },
      { key: 'blobClearGap', label: '清晰度间隔', min: 0, max: 48, step: 1, scope: 'split' },
    ],
  },
]

const ADVANCED_HAND_SPLIT_COUNT = HAND_SPLIT_GROUPS.reduce((total, group) => total + group.fields.length, 0)

function numericInputValue(value: number | string, fallback: number): number {
  if (value === '') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

export function ReviewStage({ duetReady, raw, playback, cleaned, cleanup, engraving, duet, skipDuet, busy, onCleanupChange, onEngravingChange, onRunDuet, onReengrave, onOpenScore }: {
  raw: ParsedMidi | null
  playback: ParsedMidi | null
  cleaned: CleanedResult | null
  cleanup: CleanupOptions
  engraving: EngravingConfig
  duet: DuetArtifacts | null
  skipDuet: boolean
  busy: boolean
  onCleanupChange: (next: CleanupOptions) => void
  onEngravingChange: (next: EngravingConfig) => void
  duetReady: boolean
  onRunDuet: () => void
  onReengrave: () => void
  onOpenScore: () => void
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const standaloneDraftRef = useRef({ enabled: cleanup.enabled, splitHands: cleanup.splitHands })
  const appliedEngravingRef = useRef<string>(JSON.stringify(engraving))
  useEffect(() => {
    appliedEngravingRef.current = JSON.stringify(duet?.engravingConfig ?? engraving)
  }, [duet])
  const engraveDirty = !!duet && JSON.stringify(engraving) !== appliedEngravingRef.current
  const reviewKindLabels: Record<string, string> = {
    displaced: '时值偏移',
    DISPLACED: '时值偏移',
    chord: '和弦对齐',
    CHORD: '和弦对齐',
    voice: '声部归属',
    VOICE: '声部归属',
    pitch: '音高拼写',
    PITCH: '音高拼写',
    rhythm: '节奏量化',
    RHYTHM: '节奏量化',
  }
  const reviewPriorityLabels: Record<string, string> = {
    high: '高', HIGH: '高', medium: '中', MEDIUM: '中', low: '低', LOW: '低',
  }
  const setCleanup = (patch: Partial<CleanupOptions>) => onCleanupChange({ ...cleanup, ...patch })
  const updateHandSplit = (key: keyof HandSplitOptions, value: number) => {
    setCleanup({ handSplit: normalizeHandSplitOptions({ ...cleanup.handSplit, [key]: value }, cleanup.handSplit) })
  }
  const resetHandSplit = () => setCleanup({ handSplit: normalizeHandSplitOptions(DEFAULT_HAND_SPLIT_OPTIONS) })
  const setEngraving = (patch: Partial<EngravingConfig>) => onEngravingChange({ ...engraving, ...patch })
  const renderHandSplitField = (field: HandSplitField) => {
    const min = typeof field.min === 'function' ? field.min(cleanup.handSplit) : field.min
    const max = typeof field.max === 'function' ? field.max(cleanup.handSplit) : field.max
    return (
      <NumberInput
        key={field.key}
        size="xs"
        label={<HandSplitFieldLabel field={field} />}
        min={min}
        max={max}
        step={field.step}
        value={cleanup.handSplit[field.key]}
        onChange={(value) => updateHandSplit(field.key, numericInputValue(value, cleanup.handSplit[field.key]))}
      />
    )
  }
  const duetModeActive = !skipDuet && cleanup.useDuetMidi
  const anyCleanupRulesActive = duetModeActive ? cleanup.cleanDuetMidi : cleanup.enabled
  const showSharedParams = duetModeActive ? cleanup.cleanDuetMidi : (cleanup.splitHands || cleanup.enabled)
  const handCounts = {
    left: playback?.notes.filter((note) => note.channel === 2 || (note.staff !== undefined && note.staff >= 1)).length ?? 0,
    right: playback?.notes.filter((note) => !(note.channel === 2 || (note.staff !== undefined && note.staff >= 1))).length ?? 0,
  }
  const activeHandSplit = (duetModeActive && duet) || cleanup.splitHands
    ? cleaned?.handSplit ?? handCounts
    : null
  const activeModeLabel = duetModeActive
    ? (cleanup.cleanDuetMidi ? 'DuET score.midi（已轻量清理）' : 'DuET score.midi（双轨 Beat-Mapped）')
    : (cleanup.enabled
        ? (cleanup.splitHands ? '独立清理 + 分手 MIDI' : '独立清理 MIDI')
        : (cleanup.splitHands ? '分手演奏 MIDI' : '原始演奏 MIDI'))

  const renderCleanupDetailControls = () => (
    <div className="cleanup-detail">
      <div className="option-grid">
        <NumberInput size="xs" label="极短音阈值 (ms)" min={0} max={500} value={cleanup.minDurationMs} onChange={(v) => setCleanup({ minDurationMs: Number(v) || 0 })} />
        <NumberInput size="xs" label="最低力度" min={0} max={127} value={cleanup.minVelocity} onChange={(v) => setCleanup({ minVelocity: Number(v) || 0 })} />
        <NumberInput size="xs" label="轻音力度上限" min={0} max={127} value={cleanup.softVelocity} onChange={(v) => setCleanup({ softVelocity: Number(v) || 0 })} />
        <NumberInput size="xs" label="轻而短阈值 (ms)" min={0} max={2000} value={cleanup.softShortMs} onChange={(v) => setCleanup({ softShortMs: Number(v) || 0 })} />
      </div>
      <Group mt="md" gap="lg">
        <Switch size="xs" color="felt" label="删除半音双音中较弱的一颗" checked={cleanup.removeSemitonePairs} onChange={(e) => setCleanup({ removeSemitonePairs: e.currentTarget.checked })} />
        <Switch size="xs" color="felt" label="可演奏性减音" checked={cleanup.playableReduction} onChange={(e) => setCleanup({ playableReduction: e.currentTarget.checked })} />
        <Switch size="xs" color="felt" label="截断同音重叠" checked={cleanup.trimOverlaps} onChange={(e) => setCleanup({ trimOverlaps: e.currentTarget.checked })} />
      </Group>
      {cleaned && (
        <div className="cleanup-report">
          <Badge variant="light" color="brass">共移除 {cleaned.report.inputNotes - cleaned.report.outputNotes} 个音符</Badge>
          <span>过短 {cleaned.report.removedTooShort}</span>
          <span>过轻 {cleaned.report.removedTooQuiet}</span>
          <span>轻而短 {cleaned.report.removedSoftShort}</span>
          <span>半音双音 {cleaned.report.removedSemitonePairs}</span>
          <span>可演奏性 {cleaned.report.removedUnplayable}</span>
          <span>截断 {cleaned.report.trimmedOverlaps}</span>
        </div>
      )}
    </div>
  )

  const renderAlgorithmPanel = () => (
    <div className="algorithm-panel" aria-label="算法参数">
      <div className="algorithm-panel-head">
        <div className="algorithm-title">
          <h4>共用选项</h4>
          <Badge size="xs" variant="light" color="gray">piano-midi-cleanup</Badge>
        </div>
        <Button size="xs" variant="default" leftSection={<IconRefresh size={13} />} onClick={resetHandSplit} aria-label="恢复默认算法参数">恢复默认</Button>
      </div>
      <div className="algorithm-grid primary-grid">
        {PRIMARY_HAND_SPLIT_FIELDS.map(renderHandSplitField)}
      </div>
      <div className="advanced-panel">
        <button type="button" className="advanced-toggle" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen((open) => !open)}>
          <IconChevronDown size={15} className={advancedOpen ? 'is-open' : ''} />
          <span>高级参数</span>
          <Badge size="xs" variant="light" color="gray">{ADVANCED_HAND_SPLIT_COUNT} 项</Badge>
        </button>
        <Collapse expanded={advancedOpen} keepMounted={false}>
          <div className="advanced-body">
            {HAND_SPLIT_GROUPS.map((group) => (
              <div className="algorithm-group" key={group.title}>
                <span className="algorithm-group-title">{group.title}</span>
                <div className="algorithm-grid">
                  {group.fields.map(renderHandSplitField)}
                </div>
              </div>
            ))}
          </div>
        </Collapse>
      </div>
    </div>
  )

  return (
    <div className="stage-scroll"><div className="stage-container review-stage">
      <div className="review-grid">
        <div className="review-main">
          <Paper className="roll-paper" radius="md" p="md">
            <Group justify="space-between" mb="sm" gap="xs" wrap="wrap">
              <div><h3>原始 MIDI <span className="muted">/</span> 当前播放与导出版本</h3></div>
              <Group gap={6} wrap="wrap">
                <Badge color="cyan" variant="light"><span className="midi-legend-dot right" />右手</Badge>
                <Badge color="yellow" variant="light"><span className="midi-legend-dot left" />左手</Badge>
                {anyCleanupRulesActive && <Badge color="gray" variant="light"><span className="midi-legend-dot raw" />细线：原始</Badge>}
                <Badge color={duetModeActive ? 'teal' : anyCleanupRulesActive ? 'brass' : 'gray'} variant="light">{activeModeLabel}</Badge>
              </Group>
            </Group>
            <PianoRollPreview raw={raw} preview={playback} showGhost={anyCleanupRulesActive} height={320} />
            <Group justify="space-between" mt="sm" gap="xs" wrap="wrap">
              <Text size="xs" c="dimmed">DuET 输入：{raw?.notes.length ?? 0} 个音符</Text>
              <Text size="xs" c={anyCleanupRulesActive ? 'brass.8' : 'dimmed'}>乐谱 / 瀑布流 / 导出 MIDI：{playback?.notes.length ?? 0} 个音符</Text>
            </Group>
          </Paper>

          <Paper className="cleanup-paper midi-source-card" radius="md" p="lg">
            <Stack gap="sm">
              <Group justify="space-between" align="center" wrap="wrap" gap="xs">
                <h3 style={{ margin: 0 }}>播放与导出 MIDI 来源</h3>
                {skipDuet && <Badge size="sm" variant="light" color="gray">已跳过 DuET · 使用原始演奏 MIDI</Badge>}
              </Group>
              {!skipDuet && (
                <SegmentedControl
                  fullWidth
                  size="sm"
                  color="felt"
                  aria-label="MIDI 来源"
                  value={duetModeActive ? 'duet' : 'standalone'}
                  onChange={(value) => {
                    if (value === 'duet') {
                      standaloneDraftRef.current = { enabled: cleanup.enabled, splitHands: cleanup.splitHands }
                      setCleanup({ useDuetMidi: true, enabled: false, splitHands: false })
                    } else {
                      setCleanup({
                        useDuetMidi: false,
                        cleanDuetMidi: false,
                        enabled: standaloneDraftRef.current.enabled,
                        splitHands: standaloneDraftRef.current.splitHands,
                      })
                    }
                  }}
                  data={[
                    { label: 'DuET 乐谱 MIDI (score.midi)', value: 'duet' },
                    { label: '原始演奏 MIDI', value: 'standalone' },
                  ]}
                />
              )}
            </Stack>

            {duetModeActive ? (
              <div className="midi-source-body">
                <Text size="xs" c="dimmed">DuET 双轨 Beat-Mapped Sheet MIDI（staff_0 右手 / staff_1 左手）：保留原起音、原力度与踏板，仅规整音符长短。导出 MIDI 同步为此版本。</Text>
                <div className="duet-midi-notice">
                  <IconInfoCircle size={14} />
                  <span>提示：如需左右手建议开启，跟弹或者演示使用的话可以关闭。</span>
                </div>
                {activeHandSplit && (
                  <div className="hand-split-counts" aria-label="DuET 左右手音符数">
                    <span>staff_1 左手 <strong className="mono">{activeHandSplit.left}</strong> 音</span>
                    <span>staff_0 右手 <strong className="mono">{activeHandSplit.right}</strong> 音</span>
                    {!duet && <span className="muted">（运行 DuET 后生效）</span>}
                  </div>
                )}
                <div className="cleanup-options">
                  <div className="toggle-panel-head">
                    <div>
                      <div className="title-with-help">
                        <h3>同时开启 piano-midi-cleanup 处理 DuET MIDI</h3>
                        <InfoTip label="查看清理说明" width={360}>对 DuET 输出的 Beat-Mapped MIDI 执行轻量清理；左右手分手仍由 DuET 原生控制。</InfoTip>
                      </div>
                      <Text size="xs" c="dimmed" mt={4}>左右手分手由 DuET 原生分配 staff_0 / staff_1，此处无需重复开启分手。</Text>
                    </div>
                    <Switch
                      size="md"
                      color="felt"
                      checked={cleanup.cleanDuetMidi}
                      onChange={(e) => setCleanup({ cleanDuetMidi: e.currentTarget.checked })}
                      aria-label="同时用 piano-midi-cleanup 处理 DuET MIDI"
                    />
                  </div>
                  {cleanup.cleanDuetMidi && renderCleanupDetailControls()}
                  {showSharedParams && renderAlgorithmPanel()}
                </div>
              </div>
            ) : (
              <div className="midi-source-body">
                <Text size="xs" c="dimmed">左手 → 通道 3 · 右手 → 通道 1 · 导出 MIDI 将严格跟随此处开启的选项。</Text>
                <div className="cleanup-options">
                  <div className="toggle-panel-head">
                    <div>
                      <div className="title-with-help">
                        <h3>左右手分手（MIDI 通道）</h3>
                      </div>
                      <Text size="xs" c="dimmed" mt={4}>使用 piano-midi-cleanup v1.5.19 算法划分左右手通道</Text>
                    </div>
                    <Switch
                      size="md"
                      color="felt"
                      checked={cleanup.splitHands}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked
                        standaloneDraftRef.current.splitHands = checked
                        setCleanup({ splitHands: checked })
                      }}
                      aria-label="左右手分手"
                    />
                  </div>
                  {cleanup.splitHands && activeHandSplit && (
                    <div className="hand-split-counts" aria-label="左右手音符数">
                      <span>左手 <strong className="mono">{activeHandSplit.left}</strong> 音</span>
                      <span>右手 <strong className="mono">{activeHandSplit.right}</strong> 音</span>
                    </div>
                  )}
                </div>

                <div className="cleanup-options">
                  <div className="toggle-panel-head">
                    <div>
                      <div className="title-with-help">
                        <h3>轻量演奏清理</h3>
                        <OptionScopeTag scope="cleanup" />
                        <InfoTip label="查看轻量演奏清理说明" width={380}><Stack gap={8}><Text size="xs">只用于瀑布流与“导出 MIDI”。高音幻觉规则不移植，半音双音删除默认关闭，所有删除/截断都给出计数。</Text><Text size="xs">这些阈值主要来自 Pianotrans / Transkun 的真实曲目调参；可演奏性减音共用下方起音窗口、最多手指与硬跨度。DuET 始终读取原始 MIDI。</Text></Stack></InfoTip>
                      </div>
                      <Text size="xs" c="dimmed" mt={4}>过滤极短噪声与过弱误触，不影响 DuET 制谱输入。</Text>
                    </div>
                    <Switch
                      size="md"
                      color="felt"
                      checked={cleanup.enabled}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked
                        standaloneDraftRef.current.enabled = checked
                        setCleanup({ enabled: checked })
                      }}
                      aria-label="启用轻量演奏清理"
                    />
                  </div>
                  {cleanup.enabled && renderCleanupDetailControls()}
                </div>
                {(cleanup.splitHands || cleanup.enabled) && renderAlgorithmPanel()}
              </div>
            )}
          </Paper>

          {!skipDuet && (
            <Paper className="engrave-paper" radius="md" p="lg">
              <Group justify="space-between" wrap="wrap" gap="xs">
                <Group gap="xs" align="center">
                  <h3 style={{ margin: 0 }}>DuET 可读化</h3>
                  {engraveDirty && <span className="engrave-dirty-note">· 有未应用的修改</span>}
                </Group>
                <Button variant={engraveDirty ? 'filled' : 'default'} color={engraveDirty ? 'felt' : undefined} loading={busy} disabled={!duet} onClick={onReengrave} leftSection={<IconRefresh size={15} />}>重新排版</Button>
              </Group>
              <div className="engraving-switches"><Switch size="xs" color="felt" label="自动调号拟合" checked={engraving.auto_keys} onChange={(e) => setEngraving({ auto_keys: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="调外音拼写" checked={engraving.auto_spelling} onChange={(e) => setEngraving({ auto_spelling: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="快音与装饰音" checked={engraving.auto_runs} onChange={(e) => setEngraving({ auto_runs: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="同奏和弦合并" checked={engraving.auto_chords} onChange={(e) => setEngraving({ auto_chords: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="滑音线" checked={engraving.auto_gliss} onChange={(e) => setEngraving({ auto_gliss: e.currentTarget.checked })} /></div>
            </Paper>
          )}
        </div>
        <aside className="review-aside">
          <Paper radius="md" p="lg" className="review-side-card">
            <h3>人工复核项</h3>
            {!duet && <div className="empty-note"><IconSparkles size={22} /><span>尚未运行 DuET</span></div>}
            {duet && duet.review.length === 0 && <div className="empty-note"><IconCheck size={22} /><span>本次没有产生 review 项。</span></div>}
            {duet && duet.review.length > 0 && <ScrollArea.Autosize mah={430} type="auto" mt="md"><Stack gap="xs">{(duet.review as any[]).map((item, i) => {
              const rawKind = String(item.kind ?? item.type ?? item.category ?? 'review')
              const rawPriority = item.priority ? String(item.priority) : ''
              return <div className="review-item" key={item.id ?? i}><Group gap={5} wrap="wrap"><Badge size="xs" variant="light" color="brass">{reviewKindLabels[rawKind] ?? rawKind}</Badge>{item.bars && <Badge size="xs" variant="outline" color="gray">小节 {String(item.bars)}</Badge>}{rawPriority && <Badge size="xs" variant="dot" color="gray">优先级：{reviewPriorityLabels[rawPriority] ?? rawPriority}</Badge>}</Group><strong>{String(item.question ?? item.title ?? item.message ?? item.reason ?? `第 ${i + 1} 项`)}</strong>{item.evidence && <small>{String(item.evidence)}{Array.isArray(item.options) ? ` · ${item.options.length} 个可选处理` : ''}</small>}</div>
            })}</Stack></ScrollArea.Autosize>}
          </Paper>
          <Paper radius="md" p="lg" className="review-side-card">
            <Group justify="space-between" className="panel-title-row">
              <h3>结构化结果</h3>
              {duet ? <Badge color="teal" variant="light" size="sm">乐谱已生成</Badge> : <Button size="xs" color="felt" loading={busy} disabled={!duetReady} title={duetReady ? undefined : '请先下载 DuET'} onClick={onRunDuet} leftSection={<IconSparkles size={14} />}>运行 DuET FP32</Button>}
            </Group>
            <div className="stat-list"><div><span>输入音符</span><strong className="mono">{raw?.notes.length ?? 0}</strong></div><div><span>预测记录</span><strong className="mono">{duet?.records.length ?? 0}</strong></div><div><span>拍点帧</span><strong className="mono">{duet?.frames.length ?? 0}</strong></div><div><span>review 项</span><strong className="mono">{duet?.review.length ?? 0}</strong></div></div>
            {raw && <Button fullWidth mt="lg" color="felt" rightSection={<IconArrowRight size={16} />} disabled={busy} onClick={onOpenScore}>{duet ? '打开乐谱与瀑布流' : '前往导出与瀑布流'}</Button>}
          </Paper>
        </aside>
      </div>
    </div></div>
  )
}
export function ScoreStage({ duet, duetReady, onPrepareScore, song, sourceUrl, sourceKind, audioSource, onAudioSourceChange, pianoQuality, onPianoQualityChange, clipStart = 0, clipEnd = null, scoreSettings, onScoreSettingsChange, onExportMusicXML, onExportScoreMidi, midiExportLabel = '导出当前 MIDI', onExportReview, onExportProject, onOpenPerform, onSaveProject, overlayOpen = false }: {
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
  onExportMusicXML: () => void
  onExportScoreMidi: () => void
  midiExportLabel?: string
  onExportReview: () => void
  onExportProject: () => void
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
  const [playbackRate, setPlaybackRate] = usePlaybackRate(song)
  const [preparingPdf, setPreparingPdf] = useState(false)
  const [pdfStatus, setPdfStatus] = useState('')
  const [pageInfo, setPageInfo] = useState<ScorePageInfo>({ totalMeasures: 1, totalPages: 1, fromMeasure: 1, toMeasure: 1, pages: [{ fromMeasure: 1, toMeasure: 1 }] })

  const zoom = Math.max(0.55, Math.min(1.6, scoreSettings.zoom ?? 0.9))
  const [draftZoom, setDraftZoom] = useState<number | null>(null)
  const displayZoom = draftZoom ?? zoom
  const seekResumeRef = useRef(false)
  useEffect(() => { setDraftZoom(null) }, [zoom])
  const showMeasureNumbers = scoreSettings.showMeasureNumbers !== false
  const autoPageTurn = scoreSettings.autoPageTurn !== false

  const bars = duet ? resolveScoreBars(duet.sync, duet.musicxml) : []
  const displayBpm = (() => {
    if (duet?.musicxml) {
      const m = duet.musicxml.match(/<sound[^>]*tempo="([0-9.]+)"/) ?? duet.musicxml.match(/<per-minute>\s*([0-9.]+)\s*<\/per-minute>/)
      const v = m ? Number(m[1]) : NaN
      if (Number.isFinite(v) && v > 0) return Math.round(v)
    }
    return Math.round(duet?.sync.bpm || song?.tempos?.[0]?.bpm || 120)
  })()
  useEffect(() => {
    setJumpInput(bars[0]?.number ?? 1)
  }, [duet?.musicxml])
  const totalDuration = Math.max(effectiveSongDuration(song), duet?.sync.duration ?? 0, (clipEnd ?? 0) - clipStart)
  const canUseOriginal = canUseOriginalAudio(sourceKind, sourceUrl)
  const effectiveAudioSource = normalizeAudioSource(audioSource, sourceKind, sourceUrl)
  const setScore = (patch: Partial<ScoreSettings>) => onScoreSettingsChange({ ...scoreSettings, ...patch })
  const setPlayingState = (value: boolean) => { playingRef.current = value; setPlaying(value) }

  const syncTimeDom = (t: number) => {
    if (timeLabelRef.current) timeLabelRef.current.textContent = formatDuration(t)
    const range = timeRangeRef.current
    if (range) {
      const clamped = Math.max(0, Math.min(Math.max(0.01, totalDuration), t))
      range.value = String(clamped)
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

  useEffect(() => {
    const engine = engineRef.current; if (!engine) return
    stopLoop()
    if (song) {
      engine.setSong(song)
      engine.setMedia(mediaRef.current, sourceUrl, 0, normalizeAudioSource(audioSourceRef.current, sourceKind, sourceUrl) === 'original', clipStart, clipEnd)
      engine.setDuration(Math.max(effectiveSongDuration(song), duet?.sync.duration ?? 0, (clipEnd ?? 0) - clipStart))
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
    engine.setMedia(mediaRef.current, sourceUrl, 0, normalizeAudioSource(audioSource, sourceKind, sourceUrl) === 'original', clipStart, clipEnd)
    engine.setDuration(Math.max(effectiveSongDuration(song), duet?.sync.duration ?? 0, (clipEnd ?? 0) - clipStart))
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
    if (!duet || overlayOpen) return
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
  }, [duet, pageInfo.totalPages, time, overlayOpen])

  const filePanel = (
    <Paper radius="md" p="lg" className="review-side-card">
      <h3>文件与导出</h3>
      <Stack gap="xs" mt="md">
        {duet && <Button variant="default" onClick={onExportMusicXML} leftSection={<IconDownload size={15} />}>下载 MusicXML</Button>}
        <Button variant="default" onClick={onExportScoreMidi} leftSection={<IconFileMusic size={15} />}>{midiExportLabel}</Button>
        {duet && <Button variant="default" onClick={onExportReview} leftSection={<IconInfoCircle size={15} />}>下载 review.json</Button>}
        <Button variant="default" onClick={onExportProject} leftSection={<IconDeviceFloppy size={15} />}>导出项目包（含源文件）</Button>
        <Button variant="subtle" color="gray" onClick={onSaveProject} leftSection={<IconDeviceFloppy size={15} />}>保存到本机项目库</Button>
      </Stack>
    </Paper>
  )

  if (!duet) {
    return <div className="stage-scroll">
      <Stack maw={560} mx="auto" mt="lg" gap="md">
        <Group gap="xs">
          <ThemeIcon color="felt" variant="light" size="lg"><IconFileMusic size={20} /></ThemeIcon>
          <div>
            <Text fw={700} size="lg">演奏 MIDI 已就绪</Text>
            <Text c="dimmed" size="sm">{formatDuration(totalDuration)} · {song?.notes.length ?? 0} 个音符</Text>
          </div>
        </Group>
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
      {sourceUrl && sourceKind === 'audio' && <audio ref={mediaRef as any} src={sourceUrl} preload="auto" className="media-proxy" />}
      {sourceUrl && sourceKind === 'video' && <video ref={mediaRef as any} src={sourceUrl} preload="auto" playsInline className="media-proxy" />}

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
            <ScoreView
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
            />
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
            <input
              ref={timeRangeRef}
              className="time-range score-time-range"
              type="range"
              min={0}
              max={Math.max(0.01, totalDuration)}
              step={0.01}
              defaultValue={0}
              onPointerDown={() => {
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
              onPointerUp={() => {
                if (seekResumeRef.current) {
                  seekResumeRef.current = false
                  engineRef.current?.play()
                  setPlayingState(true)
                  startLoop()
                }
              }}
              onPointerCancel={() => { seekResumeRef.current = false }}
              aria-label="乐谱播放时间"
            />
            <span className="mono time-label">{formatDuration(totalDuration)}</span>
            <PlaybackRate value={playbackRate} onChange={setPlaybackRate} label="倍速" />
          </div>
        </Paper>

        <aside className="score-aside">
          <div className="score-aside-actions">
            <Button
              size="lg"
              fullWidth
              color="felt"
              className="score-pdf-cta"
              loading={preparingPdf}
              leftSection={<IconFileTypePdf size={22} />}
              onClick={handleExportPdf}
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
