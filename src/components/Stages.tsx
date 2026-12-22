import { useEffect, useRef, useState } from 'react'
import {
  ActionIcon, Alert, Badge, Button, Collapse, ColorInput, Group, NumberInput, Paper, Progress, ScrollArea,
  SegmentedControl, Slider, Stack, Switch, Text, ThemeIcon, Tooltip,
} from '@mantine/core'
import {
  IconAlertCircle, IconArrowRight, IconCheck, IconChevronDown, IconDeviceFloppy, IconDownload, IconFileMusic,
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
import { ScoreView, type ScoreViewHandle } from './ScoreView'
import { PlaybackEngine } from '../lib/visualizer/playback'
import { fromHexInput, toHexInput, type ScoreSettings } from '../lib/visualizer/settings'

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return '0:00'
  const m = Math.floor(seconds / 60), s = Math.floor(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

export function InputStage({ dragging, onDragState, onFile, recent, onOpenProject, onDeleteProject, onDemo, onImportProject }: {
  dragging: boolean
  onDragState: (dragging: boolean) => void
  onFile: (file: File) => void
  recent: ProjectRecord[]
  onOpenProject: (project: ProjectRecord) => void
  onDeleteProject: (id: string) => void
  onDemo: () => void
  onImportProject: (file: File) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const projectInputRef = useRef<HTMLInputElement>(null)
  return (
    <div className="stage-scroll">
      <div className="stage-container input-stage">
        <section className="input-hero">
          <div className="hero-copy">
            <span className="eyebrow">Piano Bell</span>
            <div className="hero-title-row">
              <h1>把一段演奏，铺成能看、能听、能改的谱。</h1>
              <InfoTip label="了解 Piano Bell 的端侧流程" width={400}>
                <Stack gap={6}>
                  <Text size="xs">音频、视频或 MIDI 只在当前浏览器处理。Transkun 转写、DuET 规范化、五线谱排版、Trifle 瀑布流与视频导出，一条工作台完成。</Text>
                  <Text size="xs">不上传文件 · 不使用 Workers AI · 模型按需从 hf-mirror / Hugging Face 下载。</Text>
                </Stack>
              </InfoTip>
            </div>
            <Group mt="lg">
              <Button size="md" color="felt" leftSection={<IconFileUpload size={18} />} onClick={() => inputRef.current?.click()}>选择音频 / 视频 / MIDI</Button>
              <Button size="md" variant="light" color="dark" leftSection={<IconSparkles size={17} />} onClick={onDemo}>载入示例演奏</Button>
              <Button size="md" variant="subtle" color="gray" leftSection={<IconDeviceFloppy size={16} />} onClick={() => projectInputRef.current?.click()}>导入项目包</Button>
            </Group>
            <input ref={projectInputRef} hidden type="file" accept=".zip,.pianobell.zip,application/zip" onChange={(e) => { const f = e.currentTarget.files?.[0]; if (f) onImportProject(f); e.currentTarget.value = '' }} />
            <input ref={inputRef} hidden type="file" accept=".wav,.mp3,.flac,.ogg,.m4a,.aac,.mp4,.mov,.m4v,.webm,.mkv,.mid,.midi,audio/*,video/*" onChange={(e) => { const f = e.currentTarget.files?.[0]; if (f) onFile(f); e.currentTarget.value = '' }} />
          </div>
          <div className={`drop-panel ${dragging ? 'is-dragging' : ''}`} onDragOver={(e) => { e.preventDefault(); onDragState(true) }} onDragLeave={() => onDragState(false)} onDrop={(e) => { e.preventDefault(); onDragState(false); const f = e.dataTransfer.files?.[0]; if (f) onFile(f) }} onClick={() => inputRef.current?.click()} role="button" tabIndex={0} onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) inputRef.current?.click() }}>
            <div className="drop-roll" aria-hidden><span /><span /><span /><span /><span /><span /><span /><span /><span /><span /></div>
            <div className="drop-copy">
              <ThemeIcon size={44} radius="xl" color="felt" variant="light"><IconFileMusic size={24} /></ThemeIcon>
              <strong>拖入音频、视频或 MIDI</strong>
              <span>WAV / MP3 / FLAC / M4A / MP4 / MOV / WebM / MID</span>
            </div>
          </div>
        </section>

        <section className="library-section">
          <div className="section-heading"><div><h2>最近项目</h2></div><Badge variant="light" color="gray">{recent.length} 个</Badge></div>
          {recent.length === 0 ? (
            <div className="library-empty"><IconHistory size={22} /><div><strong>还没有本机项目</strong></div></div>
          ) : (
            <div className="project-list">
              {recent.slice(0, 8).map((p) => (
                <div className="project-row" key={p.id}>
                  <button className="project-open" onClick={() => onOpenProject(p)}>
                    <ThemeIcon variant="light" color={p.sourceKind === 'midi' ? 'brass' : 'teal'} radius="lg"><IconFileMusic size={18} /></ThemeIcon>
                    <span className="project-meta"><strong>{p.name}</strong><small>{p.sourceKind.toUpperCase()} · {formatDuration(p.duration)} · {new Date(p.updatedAt).toLocaleString('zh-CN')}</small></span>
                    <Badge variant="dot" color={p.duet ? 'teal' : 'gray'}>{p.duet ? '乐谱已生成' : '仅演奏'}</Badge>
                  </button>
                  <Tooltip label="删除本机项目"><ActionIcon variant="subtle" color="gray" onClick={() => onDeleteProject(p.id)}><IconTrash size={16} /></ActionIcon></Tooltip>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

export function TranscribeStage({ busy, progress, waveform, performance, hasTranskun, hasDuet, skipDuet, onRetryDuet, error }: {
  busy: boolean
  progress: { stage: string; progress: number; message: string; step?: string }
  waveform: number[]
  performance: ParsedMidi | null
  hasTranskun: boolean
  hasDuet: boolean
  skipDuet: boolean
  onRetryDuet: () => void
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
      <section className="stage-header"><div><h1>{busy ? '正在把声音变成可编辑的音符' : hasTranskun ? '演奏已进入工作台' : '准备处理输入'}</h1></div>{busy && <Badge color="felt" variant="light" size="lg">端侧运行中</Badge>}</section>
      {error && <Alert color="red" icon={<IconAlertCircle size={18} />} title="处理失败"><Text size="sm">{error}</Text></Alert>}
      <div className="transcribe-grid">
        <Paper className="wave-panel" radius="md" p="lg">
          <Group justify="space-between"><div><h3>{performance?.name || '等待音频'}</h3></div><Badge leftSection={<IconWaveSine size={13} />} variant="light" color="teal">{performance ? `${performance.notes.length} 个音符` : '尚无音符'}</Badge></Group>
          <div className="waveform-bars" aria-label="音频波形">{waveform.length ? waveform.map((v, i) => <span key={i} style={{ height: `${Math.max(4, v * 100)}%` }} />) : Array.from({ length: 96 }, (_, i) => <span key={i} style={{ height: `${20 + Math.sin(i * 0.52) * 12 + ((i * 17) % 19)}%` }} />)}</div>
          <div className="wave-axis"><span>00:00</span><span>{formatDuration(performance?.duration ?? 0)}</span></div>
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
          {!busy && performance && !error && <Button mt="md" color="felt" rightSection={<IconArrowRight size={16} />} onClick={onRetryDuet} leftSection={<IconRefresh size={15} />}>{hasDuet ? '重新运行 DuET 全流程' : skipDuet ? '改用 DuET 生成乐谱' : '使用 DuET 继续生成乐谱'}</Button>}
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
      canvas.width = Math.max(300, Math.round(rect.width * dpr)); canvas.height = Math.round(height * dpr)
      canvas.style.width = `${rect.width}px`; canvas.style.height = `${height}px`
      const ctx = canvas.getContext('2d'); if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const w = rect.width, h = height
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
  return <span>{field.label}<OptionScopeTag scope={field.scope} /></span>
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

export function ReviewStage({ raw, playback, cleaned, cleanup, engraving, duet, skipDuet, busy, onCleanupChange, onEngravingChange, onRunDuet, onReengrave, onOpenScore }: {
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
  onRunDuet: () => void
  onReengrave: () => void
  onOpenScore: () => void
}) {
  const [advancedOpen, setAdvancedOpen] = useState(false)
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
  const handSplit = cleanup.splitHands
    ? cleaned?.handSplit ?? {
        left: playback?.notes.filter((note) => note.channel === 2).length ?? 0,
        right: playback?.notes.filter((note) => note.channel === 0).length ?? 0,
      }
    : null
  return (
    <div className="stage-scroll"><div className="stage-container review-stage">
      <section className="stage-header"><div><h1>整理与校对</h1></div><Group>{duet ? <Badge color="teal" variant="light" size="lg">乐谱已生成</Badge> : <Button color="felt" loading={busy} onClick={onRunDuet} leftSection={<IconSparkles size={16} />}>运行 DuET FP32</Button>}</Group></section>
      <div className="review-grid">
        <div className="review-main">
          <Paper className="roll-paper" radius="md" p="md">
            <Group justify="space-between" mb="sm"><div><h3>原始 MIDI <span className="muted">/</span> 当前播放版本</h3></div><Group gap={8}><Badge color="teal" variant="light">细线：原始</Badge>{cleanup.enabled && <Badge color="brass" variant="light">实线：清理后</Badge>}</Group></Group>
            <PianoRollPreview raw={raw} preview={playback} showGhost={cleanup.enabled} height={320} />
            <Group justify="space-between" mt="sm"><Text size="xs" c="dimmed">DuET 输入：{raw?.notes.length ?? 0} 个音符</Text><Text size="xs" c={cleanup.enabled ? 'brass.8' : 'dimmed'}>瀑布流 / MIDI 保存：{playback?.notes.length ?? 0} 个音符</Text></Group>
          </Paper>

          <Paper className="cleanup-paper" radius="md" p="lg">
            <div className="toggle-panel-head">
              <div>
                <div className="title-with-help">
                  <h3>左右手分手（MIDI 通道） <Badge size="xs" variant="light" color="teal" ml={6}>默认开启</Badge></h3>
                </div>
                <Text size="xs" c="dimmed" mt={4}>左手 → 通道 3 · 右手 → 通道 1 · DuET 仍读取原始 MIDI</Text>
              </div>
              <Switch size="lg" color="felt" checked={cleanup.splitHands} onChange={(e) => setCleanup({ splitHands: e.currentTarget.checked })} aria-label="左右手分手" />
            </div>
            {cleanup.splitHands && handSplit && (
              <div className="hand-split-counts" aria-label="左右手音符数">
                <span>左手 <strong className="mono">{handSplit.left}</strong> 音</span>
                <span>右手 <strong className="mono">{handSplit.right}</strong> 音</span>
              </div>
            )}
            <div className="cleanup-options">
              <div className="toggle-panel-head">
                <div>
                  <div className="title-with-help">
                    <h3>轻量演奏清理 <Badge size="xs" variant="light" color="gray" ml={6}>可选 · 默认关闭</Badge> <Badge size="xs" variant="light" color="brass">piano-midi-cleanup 策略</Badge></h3><OptionScopeTag scope="cleanup" />
                    <InfoTip label="查看轻量演奏清理说明" width={400}><Stack gap={8}><Text size="xs">只用于瀑布流与“保存 MIDI”。高音幻觉规则不移植，半音双音删除默认关闭，所有删除/截断都给出计数。</Text><Text size="xs">这些阈值主要来自 Pianotrans / Transkun 的真实曲目调参；可演奏性减音共用下方起音窗口、最多手指与硬跨度。关闭轻量清理仍会保留左右手分手，DuET 始终读取原始 MIDI。</Text></Stack></InfoTip>
                  </div>
                </div>
                <Switch size="lg" color="felt" checked={cleanup.enabled} onChange={(e) => setCleanup({ enabled: e.currentTarget.checked })} aria-label="启用轻量演奏清理" />
              </div>
              {cleanup.enabled && (
                <div className="cleanup-detail">
                  <div className="option-grid">
                    <NumberInput size="xs" label="极短音阈值 (ms)" min={0} max={500} value={cleanup.minDurationMs} onChange={(v) => setCleanup({ minDurationMs: Number(v) || 0 })} />
                    <NumberInput size="xs" label="最低力度" min={0} max={127} value={cleanup.minVelocity} onChange={(v) => setCleanup({ minVelocity: Number(v) || 0 })} />
                    <NumberInput size="xs" label="轻音力度上限" min={0} max={127} value={cleanup.softVelocity} onChange={(v) => setCleanup({ softVelocity: Number(v) || 0 })} />
                    <NumberInput size="xs" label="轻而短阈值 (ms)" min={0} max={2000} value={cleanup.softShortMs} onChange={(v) => setCleanup({ softShortMs: Number(v) || 0 })} />
                  </div>
                  <Group mt="md" gap="lg"><Switch size="xs" color="felt" label="删除半音双音中较弱的一颗" checked={cleanup.removeSemitonePairs} onChange={(e) => setCleanup({ removeSemitonePairs: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="可演奏性减音" checked={cleanup.playableReduction} onChange={(e) => setCleanup({ playableReduction: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="截断同音重叠" checked={cleanup.trimOverlaps} onChange={(e) => setCleanup({ trimOverlaps: e.currentTarget.checked })} /></Group>
                  {cleaned && <div className="cleanup-report"><Badge variant="light" color="brass">共移除 {cleaned.report.inputNotes - cleaned.report.outputNotes} 个音符</Badge><span>过短 {cleaned.report.removedTooShort}</span><span>过轻 {cleaned.report.removedTooQuiet}</span><span>轻而短 {cleaned.report.removedSoftShort}</span><span>半音双音 {cleaned.report.removedSemitonePairs}</span><span>可演奏性 {cleaned.report.removedUnplayable}</span><span>截断 {cleaned.report.trimmedOverlaps}</span></div>}
                </div>
              )}
            </div>
            {(cleanup.splitHands || cleanup.enabled) && (
              <div className="algorithm-panel" aria-label="算法参数">
                <div className="algorithm-panel-head">
                  <div className="algorithm-title">
                    <h4>共用选项</h4>
                    <Badge size="xs" variant="light" color="gray">piano-midi-cleanup</Badge>
                  </div>
                  <Button size="xs" variant="light" color="dark" leftSection={<IconRefresh size={13} />} onClick={resetHandSplit} aria-label="恢复默认算法参数">恢复默认</Button>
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
            )}
          </Paper>

          {!skipDuet && (
            <Paper className="engrave-paper" radius="md" p="lg">
              <Group justify="space-between"><div><h3>DuET 可读化</h3></div><Button color="dark" variant="light" loading={busy} disabled={!duet} onClick={onReengrave} leftSection={<IconRefresh size={15} />}>重新排版</Button></Group>
              <div className="engraving-switches"><Switch size="xs" color="felt" label="自动调号拟合" checked={engraving.auto_keys} onChange={(e) => setEngraving({ auto_keys: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="调外音拼写" checked={engraving.auto_spelling} onChange={(e) => setEngraving({ auto_spelling: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="快音与装饰音" checked={engraving.auto_runs} onChange={(e) => setEngraving({ auto_runs: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="同奏和弦合并" checked={engraving.auto_chords} onChange={(e) => setEngraving({ auto_chords: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="滑音线" checked={engraving.auto_gliss} onChange={(e) => setEngraving({ auto_gliss: e.currentTarget.checked })} /></div>
            </Paper>
          )}
        </div>
        <aside className="review-aside">
          <Paper radius="md" p="lg" className="review-side-card">
            <h3>人工复核项</h3>
            {!duet && <div className="empty-note"><IconSparkles size={22} /><span>尚未运行 DuET</span></div>}
            {duet && duet.review.length === 0 && <div className="empty-note"><IconCheck size={22} /><span>本次没有产生 review 项。</span></div>}
            {duet && duet.review.length > 0 && <ScrollArea.Autosize mah={430} type="auto" mt="md"><Stack gap="xs">{(duet.review as any[]).map((item, i) => <div className="review-item" key={item.id ?? i}><Group gap={5}><Badge size="xs" variant="light" color="brass">{String(item.kind ?? item.type ?? item.category ?? 'review')}</Badge>{item.bars && <Badge size="xs" variant="outline" color="gray">小节 {String(item.bars)}</Badge>}{item.priority && <Badge size="xs" variant="dot" color="gray">{String(item.priority)}</Badge>}</Group><strong>{String(item.question ?? item.title ?? item.message ?? item.reason ?? `第 ${i + 1} 项`)}</strong>{item.evidence && <small>{String(item.evidence)}{Array.isArray(item.options) ? ` · ${item.options.length} 个可选处理` : ''}</small>}</div>)}</Stack></ScrollArea.Autosize>}
          </Paper>
          <Paper radius="md" p="lg" className="review-side-card">
            <h3>结构化结果</h3>
            <div className="stat-list"><div><span>输入音符</span><strong className="mono">{raw?.notes.length ?? 0}</strong></div><div><span>预测记录</span><strong className="mono">{duet?.records.length ?? 0}</strong></div><div><span>拍点帧</span><strong className="mono">{duet?.frames.length ?? 0}</strong></div><div><span>review 项</span><strong className="mono">{duet?.review.length ?? 0}</strong></div></div>
            {duet && <Button fullWidth mt="lg" color="felt" rightSection={<IconArrowRight size={16} />} onClick={onOpenScore}>打开乐谱与瀑布流</Button>}
          </Paper>
        </aside>
      </div>
    </div></div>
  )
}
export function ScoreStage({ duet, song, sourceUrl, sourceKind, audioSource, onAudioSourceChange, pianoQuality, onPianoQualityChange, clipStart = 0, clipEnd = null, projectName, scoreSettings, onScoreSettingsChange, onExportMusicXML, onExportScoreMidi, onExportReview, onExportProject, onOpenPerform, onSaveProject }: {
  duet: DuetArtifacts | null
  song: ParsedMidi | null
  sourceUrl: string | null
  sourceKind: 'audio' | 'video' | 'midi' | null
  audioSource: AudioSourceMode
  onAudioSourceChange: (next: AudioSourceMode) => void
  pianoQuality: PianoQuality
  onPianoQualityChange: (quality: PianoQuality) => void
  clipStart?: number
  clipEnd?: number | null
  projectName: string
  scoreSettings: ScoreSettings
  onScoreSettingsChange: (next: ScoreSettings) => void
  onExportMusicXML: () => void
  onExportScoreMidi: () => void
  onExportReview: () => void
  onExportProject: () => void
  onOpenPerform: () => void
  onSaveProject: () => void
}) {
  const scoreRef = useRef<ScoreViewHandle>(null)
  const engineRef = useRef<PlaybackEngine | null>(null)
  const mediaRef = useRef<HTMLMediaElement>(null)
  const rafRef = useRef(0)
  const playingRef = useRef(false)
  const audioSourceRef = useRef(audioSource)
  audioSourceRef.current = audioSource
  const pianoQualityRef = useRef(pianoQuality)
  pianoQualityRef.current = pianoQuality
  const appliedAudioSourceRef = useRef<AudioSourceMode>(audioSource)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const canUseOriginal = canUseOriginalAudio(sourceKind, sourceUrl)
  const effectiveAudioSource = normalizeAudioSource(audioSource, sourceKind, sourceUrl)
  const setScore = (patch: Partial<ScoreSettings>) => onScoreSettingsChange({ ...scoreSettings, ...patch })
  const setPlayingState = (value: boolean) => { playingRef.current = value; setPlaying(value) }

  useEffect(() => {
    const engine = new PlaybackEngine()
    engine.setPianoQuality(pianoQualityRef.current)
    engineRef.current = engine
    return () => { cancelAnimationFrame(rafRef.current); engine.dispose(); engineRef.current = null }
  }, [])
  useEffect(() => {
    engineRef.current?.setPianoQuality(pianoQuality)
  }, [pianoQuality])
  useEffect(() => {
    const engine = engineRef.current; if (!engine) return
    if (song) {
      engine.setSong(song)
      engine.setMedia(mediaRef.current, sourceUrl, 0, normalizeAudioSource(audioSourceRef.current, sourceKind, sourceUrl) === 'original', clipStart, clipEnd)
      engine.setDuration(Math.max(song.duration, duet?.sync.duration ?? 0))
    }
    appliedAudioSourceRef.current = audioSourceRef.current
    setPlayingState(false)
    setTime(0)
  }, [song, sourceUrl, sourceKind, duet?.sync.duration, clipStart, clipEnd])
  useEffect(() => {
    const engine = engineRef.current
    if (!engine || !song || appliedAudioSourceRef.current === audioSource) return
    appliedAudioSourceRef.current = audioSource
    const wasPlaying = engine.isPlaying()
    const position = engine.getTime()
    engine.setMedia(mediaRef.current, sourceUrl, 0, normalizeAudioSource(audioSource, sourceKind, sourceUrl) === 'original', clipStart, clipEnd)
    engine.setDuration(Math.max(song.duration, duet?.sync.duration ?? 0))
    engine.seek(position)
    if (wasPlaying) engine.play()
    setPlayingState(wasPlaying)
    setTime(position)
  }, [audioSource, song, sourceKind, sourceUrl, clipStart, clipEnd, duet?.sync.duration])
  useEffect(() => {
    const loop = () => {
      const engine = engineRef.current
      if (engine) {
        const t = engine.tick()
        if (playingRef.current && !engine.isPlaying()) setPlayingState(false)
        scoreRef.current?.setTime(t)
        setTime((prev) => Math.abs(prev - t) > 0.06 ? t : prev)
      }
      rafRef.current = requestAnimationFrame(loop)
    }
    rafRef.current = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(rafRef.current)
  }, [])
  const toggle = () => {
    const e = engineRef.current; if (!e) return
    if (e.isPlaying()) { e.pause(); setPlayingState(false) }
    else { e.play(); setPlayingState(true) }
  }
  const stop = () => { engineRef.current?.stop(); setPlayingState(false); setTime(0); scoreRef.current?.setTime(0) }
  const seek = (v: number) => { engineRef.current?.seek(v); setTime(v); scoreRef.current?.setTime(v) }

  if (!duet) {
    return <div className="stage-scroll"><div className="stage-container"><div className="library-empty"><IconFileMusic size={24} /><div><strong>还没有生成乐谱</strong><span>回到“整理”运行 DuET，或先导入一个 MIDI / 音频文件。</span></div></div></div></div>
  }
  return (
    <div className="stage-scroll"><div className="stage-container score-stage">
      <section className="stage-header"><div><h1>{projectName || '未命名乐谱'}</h1></div><Group><Button variant="light" color="dark" onClick={() => window.print()} leftSection={<IconDeviceFloppy size={15} />}>打印 / 另存 PDF</Button><Button color="felt" rightSection={<IconArrowRight size={16} />} onClick={onOpenPerform}>进入演奏瀑布流</Button></Group></section>
      {sourceUrl && sourceKind === 'audio' && <audio ref={mediaRef as any} src={sourceUrl} preload="auto" className="media-proxy" />}
      {sourceUrl && sourceKind === 'video' && <video ref={mediaRef as any} src={sourceUrl} preload="auto" playsInline className="media-proxy" />}
      <div className="score-workbench">
        <Paper className="score-sheet" radius="md" p="lg">
          <div className="score-sheet-meta"><Badge variant="light" color="brass">{duet.records.length} 个音符记录</Badge><Badge variant="light" color="teal">{duet.frames.length} 个拍点帧</Badge><Badge variant="light" color="gray">{duet.review.length} 个 review 项</Badge></div>
          <ScoreView ref={scoreRef} musicxml={duet.musicxml} sync={duet.sync} scoreSettings={scoreSettings} />
          <div className="score-transport"><Group gap={6}><ActionIcon size="lg" radius="xl" color="felt" onClick={toggle} aria-label={playing ? '暂停乐谱播放' : '播放乐谱'}>{playing ? <IconPlayerPause size={20} /> : <IconPlayerPlay size={20} />}</ActionIcon><ActionIcon size="lg" radius="xl" variant="light" color="dark" onClick={stop} aria-label="停止乐谱播放"><IconPlayerStop size={18} /></ActionIcon></Group><span className="mono">{formatDuration(time)}</span><input className="time-range dark" type="range" min={0} max={Math.max(0.01, Math.max(song?.duration ?? 0, duet.sync.duration))} step={0.01} value={time} onChange={(e) => seek(Number(e.currentTarget.value))} aria-label="乐谱播放时间" /><span className="mono">{formatDuration(Math.max(song?.duration ?? 0, duet.sync.duration))}</span></div>
        </Paper>
        <aside className="score-aside">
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
                  <div className="inspector-slider-head"><span>钢琴音质</span><span className="mono">{pianoQuality === 'high' ? '8 层' : '4 层'}</span></div>
                  <SegmentedControl
                    fullWidth size="xs" color="felt" aria-label="钢琴音质"
                    value={pianoQuality}
                    onChange={(value) => onPianoQualityChange(value as PianoQuality)}
                    data={[
                      { label: '快速 · 4 层', value: 'fast' },
                      { label: '高质量 · 8 层', value: 'high' },
                    ]}
                  />
                  <PianoSampleStatusLine />
                </>
              )}
            </Stack>
          </Paper>
          <Paper radius="md" p="lg" className="review-side-card">
            <h3>文件与项目</h3>
            <Stack gap="xs" mt="md">
              <Button variant="light" color="dark" onClick={onExportMusicXML} leftSection={<IconDownload size={15} />}>下载 MusicXML</Button>
              <Button variant="light" color="dark" onClick={onExportScoreMidi} leftSection={<IconFileMusic size={15} />}>下载试听 / 乐谱 MIDI</Button>
              <Button variant="light" color="dark" onClick={onExportReview} leftSection={<IconInfoCircle size={15} />}>下载 review.json</Button>
              <Button variant="light" color="dark" onClick={onExportProject} leftSection={<IconDeviceFloppy size={15} />}>导出项目包（含源文件）</Button>
              <Button variant="subtle" color="gray" onClick={onSaveProject} leftSection={<IconDeviceFloppy size={15} />}>保存到本机项目库</Button>
            </Stack>
          </Paper>
          <Paper radius="md" p="lg" className="review-side-card">
            <h3>光标与版式</h3>
            <Stack gap="sm" mt="md">
              <SegmentedControl fullWidth size="xs" value={scoreSettings.displayEffect} onChange={(v) => setScore({ displayEffect: v as any })} data={[{ label: '光标线', value: 'cursorLine' }, { label: '打字机', value: 'typewriter' }]} />
              <div className="inspector-slider"><div className="inspector-slider-head"><span>曲谱宽度</span><span className="mono">{Math.round(scoreSettings.width * 100)}%</span></div><Slider size="xs" color="felt" min={0.3} max={1} step={0.01} value={scoreSettings.width} onChange={(v) => setScore({ width: v })} /></div>
              <div className="inspector-slider"><div className="inspector-slider-head"><span>垂直位置</span><span className="mono">{Math.round(scoreSettings.y * 100)}%</span></div><Slider size="xs" color="felt" min={0} max={0.55} step={0.005} value={scoreSettings.y} onChange={(v) => setScore({ y: v })} /></div>
              <Switch size="xs" color="felt" label="移除曲谱背景" checked={scoreSettings.removeBackground} onChange={(e) => setScore({ removeBackground: e.currentTarget.checked })} />
              <Group grow><ColorInput size="xs" label="主色" value={toHexInput(scoreSettings.mainColor)} onChange={(v) => setScore({ mainColor: fromHexInput(v) })} /><ColorInput size="xs" label="光标" value={toHexInput(scoreSettings.cursorColor)} onChange={(v) => setScore({ cursorColor: fromHexInput(v) })} /></Group>
              <div className="inspector-slider"><div className="inspector-slider-head"><span>曲谱亮度</span><span className="mono">{scoreSettings.brightness.toFixed(2)}</span></div><Slider size="xs" color="felt" min={0} max={5} step={0.05} value={scoreSettings.brightness} onChange={(v) => setScore({ brightness: v })} /></div>
            </Stack>
          </Paper>
        </aside>
      </div>
    </div></div>
  )
}
