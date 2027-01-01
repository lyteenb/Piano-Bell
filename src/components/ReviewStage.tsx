import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Badge,
  Button,
  Group,
  NumberInput,
  Paper,
  ScrollArea,
  SegmentedControl,
  Select,
  Stack,
  Switch,
  Text,
} from '@mantine/core'
import { notifications } from '@mantine/notifications'
import {
  IconAlertCircle,
  IconPlayerPlay,
  IconPlayerStop,
  IconWand,
  IconArrowRight,
  IconCheck,
  IconChevronDown,
  IconMusic,
  IconRefresh,
  IconSparkles,
} from '@tabler/icons-react'
import {
  DEFAULT_BPM_FIX_OPTIONS,
  DEFAULT_CLEANUP_OPTIONS,
  DEFAULT_GLISS_OPTIONS,
  DEFAULT_HAND_SPLIT_OPTIONS,
  DEFAULT_KEY_SIGNATURE_OPTIONS,
  DEFAULT_PLAYABLE_OPTIONS,
  DEFAULT_TRIM_OVERLAPS_OPTIONS,
  normalizeBpmFixOptions,
  normalizeGlissOptions,
  normalizeHandSplitOptions,
  normalizeKeySignatureOptions,
  normalizePlayableOptions,
  normalizeTrimOverlapsOptions,
} from '../lib/types'
import type {
  BpmFixOptions,
  CleanedResult,
  CleanupOptions,
  DuetArtifacts,
  EngravingConfig,
  GlissOptions,
  HandCount,
  HandName,
  HandSplitOptions,
  ParsedMidi,
  PianoQuality,
  PlayableReductionOptions,
  SupportedMeter,
  TrimOverlapsOptions,
} from '../lib/types'
import { useChords } from '../lib/useChords'
import { useQuality } from '../lib/useQuality'
import { resolveScoreBars, scoreBeatToPerformanceTime } from '../lib/scoreSync'
import { PlaybackEngine } from '../lib/visualizer/playback'
import { InfoTip } from './InfoTip'
import { PianoRollPreview, type PianoRollHighlight } from './PianoRollPreview'

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return '0:00'
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

function RuleNumber({ value, onChange, ...props }: React.ComponentProps<typeof NumberInput>) {
  const [draft, setDraft] = useState(value)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef(value)
  const commit = () => {
    if (!timer.current) return
    clearTimeout(timer.current)
    timer.current = null
    if (pending.current !== undefined && pending.current !== '') onChange?.(pending.current)
    else setDraft(value)
  }
  useEffect(() => {
    setDraft(value)
    return () => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = null
    }
  }, [value])
  return <NumberInput {...props} value={draft} onChange={next => {
    pending.current = next
    setDraft(next)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(commit, 200)
  }} onBlur={commit} onKeyDown={event => { if (event.key === 'Enter') commit() }} />
}

function numericInputValue(value: string | number | bigint, fallback: number): number {
  const num = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(num) ? num : fallback
}

type HandSplitField = {
  key: Exclude<keyof HandSplitOptions, 'hands'>
  label: string
  min?: number | ((handSplit: HandSplitOptions) => number)
  max?: number | ((handSplit: HandSplitOptions) => number)
  step?: number
}

const HAND_SPLIT_GROUPS: Array<{ title: string; fields: HandSplitField[] }> = [
  {
    title: '分组与搜索',
    fields: [
      { key: 'groupStartWindowSeconds', label: '起音分组 (s)', min: 0, max: 5, step: 0.01 },
      { key: 'beamWidth', label: 'Beam 宽度', min: 1, max: 256, step: 1 },
      { key: 'extraFingerCost', label: '超指成本', min: 0, max: 200, step: 1 },
    ],
  },
  {
    title: '跨度与音区',
    fields: [
      { key: 'spanCostPerSemitone', label: '超舒适跨度成本', min: 0, max: 100, step: 0.5 },
      { key: 'hardSpanCostPerSemitone', label: '超硬跨度成本', min: 0, max: 200, step: 1 },
      { key: 'leftComfortMax', label: '左手舒适上限', min: 21, max: 108, step: 1 },
      { key: 'rightComfortMin', label: '右手舒适下限', min: 21, max: 108, step: 1 },
      { key: 'registerCostPerSemitone', label: '跨区成本', min: 0, max: 100, step: 0.5 },
    ],
  },
  {
    title: '移动、连续性与快音',
    fields: [
      { key: 'moveCostWeight', label: '移动速度权重', min: 0, max: 50, step: 0.05 },
      { key: 'minMoveSeconds', label: '最小移动时间 (s)', min: 0.005, max: 5, step: 0.01 },
      { key: 'repeatNoteCost', label: '同音换手成本', min: 0, max: 100, step: 1 },
      { key: 'melodicContinuityCost', label: '旋律连续性成本', min: 0, max: 100, step: 0.5 },
      { key: 'fastRunSeconds', label: '快音间隔 (s)', min: 0.01, max: 5, step: 0.01 },
      { key: 'fastRunMinNotes', label: '快音最少音数', min: 1, max: 32, step: 1 },
      { key: 'fastRunExtraNoteCost', label: '快音多音成本', min: 0, max: 200, step: 1 },
    ],
  },
  {
    title: '声部分界与多手联弹',
    fields: [
      { key: 'blobLowestLine', label: '分界最低音高', min: 21, max: (h) => h.blobHighestLine, step: 1 },
      { key: 'blobHighestLine', label: '分界最高音高', min: (h) => h.blobLowestLine, max: 108, step: 1 },
      { key: 'blobContextBeats', label: '分界窗口 (拍)', min: 0, max: 32, step: 1 },
      { key: 'blobMaxGap', label: '最大空隙 (半音)', min: 1, max: 48, step: 1 },
      { key: 'blobLineMoveCost', label: '分界移动成本', min: 0, max: 50, step: 0.05 },
      { key: 'blobSideCost', label: '越界成本', min: 0, max: 100, step: 0.5 },
      { key: 'blobClearGap', label: '清晰空隙 (半音)', min: 1, max: 48, step: 1 },
      { key: 'materialGroupingBars', label: '多手乐句窗口 (小节)', min: 1, max: 16, step: 1 },
      { key: 'secondPlayerMinBars', label: '第二演奏者最少小节', min: 1, max: 16, step: 1 },
      { key: 'secondRightMinPitch', label: '3手高音区下限', min: 48, max: 96, step: 1 },
    ],
  },
]

const HAND_LABELS: Record<HandName, string> = {
  right: '右手',
  left: '左手',
  second_right: '二右手',
  second_left: '二左手',
}

const REVIEW_KIND_LABELS: Record<string, string> = {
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

const REVIEW_PRIORITY_LABELS: Record<string, string> = {
  high: '高',
  HIGH: '高',
  medium: '中',
  MEDIUM: '中',
  low: '低',
  LOW: '低',
}

const RISK_META = {
  high: { label: '高风险', color: 'red' },
  medium: { label: '中风险', color: 'orange' },
  low: { label: '低风险', color: 'gray' },
  none: { label: '正常', color: 'teal' },
} as const

export function ReviewStage({
  duetReady,
  pianoQuality = 'fast',
  raw,
  playback,
  cleaned,
  cleanup,
  engraving,
  duet,
  skipDuet,
  busy,
  onCleanupChange,
  onEngravingChange,
  onRunDuet,
  onReengrave,
  onOpenScore,
}: {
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
  pianoQuality?: PianoQuality
  onRunDuet: () => void
  onReengrave: () => void
  onOpenScore: () => void
}) {
  const [advancedVisited, setAdvancedVisited] = useState(false)
  const [advancedTab, setAdvancedTab] = useState<'split' | 'trim_gliss'>(
    !skipDuet && cleanup.useDuetMidi ? 'trim_gliss' : 'split',
  )
  const [sideTab, setSideTab] = useState<'review' | 'quality' | 'chords'>(duet ? 'review' : 'quality')
  const [expandedMeasure, setExpandedMeasure] = useState<number | null>(null)
  const [rollZoom, setRollZoom] = useState<number>(1)
  const [highlightRange, setHighlightRange] = useState<PianoRollHighlight | null>(null)
  const [auditionPlaying, setAuditionPlaying] = useState(false)
  const [auditionTime, setAuditionTime] = useState<number | null>(null)
  const auditionEngineRef = useRef<PlaybackEngine | null>(null)
  const auditionRafRef = useRef(0)
  const playheadRef = useRef<HTMLDivElement>(null)
  const auditionClock = useRef<HTMLSpanElement>(null)

  const stopAudition = () => {
    if (auditionRafRef.current) {
      cancelAnimationFrame(auditionRafRef.current)
      auditionRafRef.current = 0
    }
    auditionEngineRef.current?.pause()
    if (auditionEngineRef.current) setAuditionTime(auditionEngineRef.current.getTime())
    setAuditionPlaying(false)
  }

  useEffect(() => {
    stopAudition()
    setAuditionTime(null)
    if (auditionEngineRef.current) {
      auditionEngineRef.current.dispose()
      auditionEngineRef.current = null
    }
    return () => {
      if (auditionRafRef.current) cancelAnimationFrame(auditionRafRef.current)
      auditionEngineRef.current?.dispose()
      auditionEngineRef.current = null
    }
  }, [playback])

  useEffect(() => {
    auditionEngineRef.current?.setPianoQuality(pianoQuality)
  }, [pianoQuality])

  const startAuditionAt = (startSeconds: number, endSeconds?: number | null) => {
    const song = playback ?? raw
    if (!song || !song.notes.length) return
    let engine = auditionEngineRef.current
    if (!engine) {
      engine = new PlaybackEngine()
      engine.setPianoQuality(pianoQuality)
      engine.setSong(song)
      auditionEngineRef.current = engine
    }
    const clampedStart = Math.max(0, Math.min(Math.max(0, song.duration - 0.05), startSeconds))
    if (typeof endSeconds === 'number' && endSeconds > clampedStart + 0.15) {
      engine.setLoopRange(clampedStart, Math.min(song.duration + 0.5, endSeconds))
    } else {
      engine.setLoopRange(null, null)
    }
    engine.seek(clampedStart)
    engine.play()
    setAuditionPlaying(true)
    setAuditionTime(clampedStart)
    if (auditionRafRef.current) cancelAnimationFrame(auditionRafRef.current)
    const tick = () => {
      const eng = auditionEngineRef.current
      if (!eng || !eng.isPlaying()) {
        auditionRafRef.current = 0
        setAuditionPlaying(false)
        return
      }
      const position = eng.tick()
      if (playheadRef.current) playheadRef.current.style.left = Math.min(100, position * 100 / Math.max(1, song.duration)) + '%'
      const clock = auditionClock.current
      const label = formatDuration(position)
      if (clock && clock.textContent !== label) clock.textContent = label
      if (!eng.isPlaying()) setAuditionTime(position)
      auditionRafRef.current = requestAnimationFrame(tick)
    }
    auditionRafRef.current = requestAnimationFrame(tick)
  }

  const scoreBars = useMemo(() => (duet?.sync ? resolveScoreBars(duet.sync, duet.musicxml) : []), [duet?.sync, duet?.musicxml])

  const resolveMeasureRange = (measureNum: number, issues?: Array<{ timeSeconds: number | null }>): PianoRollHighlight | null => {
    const song = playback ?? raw
    if (!song) return null
    if (duet?.sync && scoreBars.length > 0) {
      const bar = scoreBars.find((b) => b.number === measureNum) ?? scoreBars[measureNum - 1]
      if (bar) {
        const start = Math.max(0, scoreBeatToPerformanceTime(duet.sync, bar.startBeat, 0, scoreBars))
        const end = Math.max(start + 0.4, scoreBeatToPerformanceTime(duet.sync, bar.startBeat + bar.lengthBeats, 0, scoreBars))
        return { start, end, label: `第 ${measureNum} 小节` }
      }
    }
    const firstSec = issues?.find((i) => typeof i.timeSeconds === 'number' && Number.isFinite(i.timeSeconds))?.timeSeconds
    const bpm = song.tempos[0]?.bpm || 120
    const barDur = (60 / bpm) * (qualityBundle?.report.beatsPerBar ?? 4)
    const start = typeof firstSec === 'number' ? Math.max(0, firstSec - 0.25) : Math.max(0, (measureNum - 1) * barDur)
    const end = Math.min(Math.max(song.duration, start + 0.5), start + Math.max(1.2, barDur))
    return { start, end, label: `第 ${measureNum} 小节` }
  }

  const focusRangeInRoll = (range: PianoRollHighlight | null, autoAudition = false) => {
    setHighlightRange(range)
    const dur = (playback ?? raw)?.duration ?? 0
    if (range && rollZoom === 1 && dur > 24) {
      setRollZoom(dur > 120 ? 4 : 2)
    }
    if (range && autoAudition) {
      startAuditionAt(Math.max(0, range.start - 0.1), range.end + 0.25)
    }
  }

  const enableCleanupForQuickFix = (patch: Partial<CleanupOptions>, summary: string) => {
    if (!skipDuet && cleanup.useDuetMidi) {
      onCleanupChange({ ...cleanup, cleanDuetMidi: true, ...patch })
    } else {
      onCleanupChange({ ...cleanup, enabled: true, ...patch })
    }
    notifications.show({ color: 'teal', title: '已应用建议清理规则', message: summary })
  }

  const quickFixesForIssues = (issues: Array<{ code: string }>) => {
    const codes = new Set(issues.map((i) => i.code))
    const actions: Array<{ id: string; label: string; active: boolean; apply: () => void }> = []
    if (codes.has('unplayable_onset_group') || codes.has('dense_chord') || codes.has('wide_hand_span') || codes.has('unusual_chord_spacing')) {
      actions.push({
        id: 'playable',
        label: '双手可弹精简',
        active: anyCleanupRulesActive && cleanup.playableReduction,
        apply: () => enableCleanupForQuickFix({ playableReduction: true }, '已开启「双手可弹精简」，卷帘与诊断将自动刷新。'),
      })
    }
    if (codes.has('sustained_overlap')) {
      actions.push({
        id: 'trim',
        label: '乐理级延音裁剪',
        active: anyCleanupRulesActive && cleanup.trimOverlaps,
        apply: () => enableCleanupForQuickFix({ trimOverlaps: true }, '已开启「乐理级延音裁剪」，已消除多余重叠拖尾。'),
      })
    }
    if (codes.has('semitone_dyad_candidate') || codes.has('single_note_semitone_shift')) {
      actions.push({
        id: 'semitone',
        label: '去除半音弱音',
        active: anyCleanupRulesActive && cleanup.removeSemitonePairs,
        apply: () => enableCleanupForQuickFix({ removeSemitonePairs: true }, '已开启「去除半音双音中的弱音」。'),
      })
    }
    if (codes.has('fast_short_burst_candidate')) {
      actions.push({
        id: 'gliss',
        label: '滑音保护',
        active: anyCleanupRulesActive && cleanup.gliss.enabled,
        apply: () => enableCleanupForQuickFix({ gliss: { ...cleanup.gliss, enabled: true } }, '已开启「滑音保护与补键」。'),
      })
    }
    return actions
  }
  const duetDraftRef = useRef(cleanup.cleanDuetMidi)
  const standaloneDraftRef = useRef({ enabled: cleanup.enabled, splitHands: cleanup.splitHands })
  const appliedEngravingRef = useRef<string>(JSON.stringify(engraving))

  useEffect(() => {
    appliedEngravingRef.current = JSON.stringify(duet?.engravingConfig ?? engraving)
  }, [duet])

  const engraveDirty = !!duet && JSON.stringify(engraving) !== appliedEngravingRef.current

  const setCleanup = (patch: Partial<CleanupOptions>) => onCleanupChange({ ...cleanup, ...patch })
  const updateHandSplit = <K extends keyof HandSplitOptions>(key: K, value: HandSplitOptions[K]) => {
    setCleanup({ handSplit: normalizeHandSplitOptions({ ...cleanup.handSplit, [key]: value }, cleanup.handSplit) })
  }
  const updatePlayable = (patch: Partial<PlayableReductionOptions>) => {
    setCleanup({ playable: normalizePlayableOptions({ ...cleanup.playable, ...patch }, cleanup.playable) })
  }
  const updateTrim = (patch: Partial<TrimOverlapsOptions>) => {
    setCleanup({ trim: normalizeTrimOverlapsOptions({ ...cleanup.trim, ...patch }, cleanup.trim) })
  }
  const updateGliss = (patch: Partial<GlissOptions>) => {
    setCleanup({ gliss: normalizeGlissOptions({ ...cleanup.gliss, ...patch }, cleanup.gliss) })
  }
  const updateBpmFix = (patch: Partial<BpmFixOptions>) => {
    setCleanup({ bpmFix: normalizeBpmFixOptions({ ...cleanup.bpmFix, ...patch }, cleanup.bpmFix) })
  }
  const updateKeySig = (patch: Partial<CleanupOptions['keySignature']>) => {
    setCleanup({ keySignature: normalizeKeySignatureOptions({ ...cleanup.keySignature, ...patch }, cleanup.keySignature) })
  }

  const resetAllCleanupParams = () => {
    setCleanup({
      minDurationMs: DEFAULT_CLEANUP_OPTIONS.minDurationMs,
      minVelocity: DEFAULT_CLEANUP_OPTIONS.minVelocity,
      softVelocity: DEFAULT_CLEANUP_OPTIONS.softVelocity,
      softShortBeats: DEFAULT_CLEANUP_OPTIONS.softShortBeats,
      softShortMs: DEFAULT_CLEANUP_OPTIONS.softShortMs,
      removeSemitonePairs: DEFAULT_CLEANUP_OPTIONS.removeSemitonePairs,
      semitoneWindowMs: DEFAULT_CLEANUP_OPTIONS.semitoneWindowMs,
      playableReduction: DEFAULT_CLEANUP_OPTIONS.playableReduction,
      playable: { ...DEFAULT_PLAYABLE_OPTIONS },
      trimOverlaps: DEFAULT_CLEANUP_OPTIONS.trimOverlaps,
      trim: { ...DEFAULT_TRIM_OVERLAPS_OPTIONS, fastFigureHands: [...DEFAULT_TRIM_OVERLAPS_OPTIONS.fastFigureHands] },
      gliss: { ...DEFAULT_GLISS_OPTIONS },
      bpmFix: { ...DEFAULT_BPM_FIX_OPTIONS },
      keySignature: { ...DEFAULT_KEY_SIGNATURE_OPTIONS },
      handSplit: { ...DEFAULT_HAND_SPLIT_OPTIONS, hands: cleanup.handSplit.hands },
    })
  }

  const resetHandSplit = () =>
    setCleanup({ handSplit: normalizeHandSplitOptions({ ...DEFAULT_HAND_SPLIT_OPTIONS, hands: cleanup.handSplit.hands }) })

  const resetTrimAndGliss = () =>
    setCleanup({
      trim: { ...DEFAULT_TRIM_OVERLAPS_OPTIONS, fastFigureHands: [...DEFAULT_TRIM_OVERLAPS_OPTIONS.fastFigureHands] },
      gliss: { ...DEFAULT_GLISS_OPTIONS, enabled: cleanup.gliss.enabled, fill: cleanup.gliss.fill },
    })

  const setEngraving = (patch: Partial<EngravingConfig>) => onEngravingChange({ ...engraving, ...patch })

  const duetModeActive = !skipDuet && cleanup.useDuetMidi
  const anyCleanupRulesActive = duetModeActive ? cleanup.cleanDuetMidi : cleanup.enabled
  const showAdvancedParams = anyCleanupRulesActive || (!duetModeActive && cleanup.splitHands)
  const activeHandsCount: HandCount = duetModeActive ? 2 : cleanup.splitHands ? cleanup.handSplit.hands : 2
  const playableOverridesSplit = anyCleanupRulesActive && cleanup.playableReduction && !duetModeActive && cleanup.splitHands && cleanup.handSplit.hands === 2
  const activeMidi = playback ?? raw

  const handCounts = useMemo(() => {
    const notes = activeMidi?.notes ?? []
    let left = 0
    let right = 0
    let secondRight = 0
    let secondLeft = 0
    for (const note of notes) {
      if (note.channel === 3) secondLeft += 1
      else if (note.channel === 1) secondRight += 1
      else if (note.channel === 2 || (note.staff !== undefined && note.staff >= 1)) left += 1
      else right += 1
    }
    return { left, right, secondRight, secondLeft }
  }, [activeMidi])

  const activeHandSplit = (duetModeActive && duet) || cleanup.splitHands
    ? {
        left: cleaned?.handSplit?.left ?? handCounts.left,
        right: cleaned?.handSplit?.right ?? handCounts.right,
        secondRight: cleaned?.handSplit?.secondRight ?? handCounts.secondRight,
        secondLeft: cleaned?.handSplit?.secondLeft ?? handCounts.secondLeft,
      }
    : null

  const activeModeLabel = duetModeActive
    ? cleanup.cleanDuetMidi
      ? 'DuET score.midi · 已整理'
      : 'DuET score.midi · 原生双轨'
    : cleanup.enabled
      ? cleanup.splitHands
        ? `整理 + ${cleanup.handSplit.hands}手分配`
        : '独立整理 MIDI'
      : cleanup.splitHands
        ? `${cleanup.handSplit.hands}手演奏 MIDI`
        : '原始演奏 MIDI'

  // Lazy diagnostics: only compute when the corresponding right-hand tab is active
  const { bundle: qualityBundle, failed: qualityFailed } = useQuality(
    sideTab === 'quality', activeMidi, cleanup.handSplit, duet?.musicxml, expandedMeasure,
  )

  const { segments: chordSegments, pending, failed } = useChords(sideTab === 'chords' ? activeMidi : null)

  const renderHandSplitField = (field: HandSplitField) => {
    const min = typeof field.min === 'function' ? field.min(cleanup.handSplit) : field.min
    const max = typeof field.max === 'function' ? field.max(cleanup.handSplit) : field.max
    return (
      <RuleNumber
        key={field.key}
        size="xs"
        label={field.label}
        min={min}
        max={max}
        step={field.step}
        value={cleanup.handSplit[field.key]}
        onChange={(value) => updateHandSplit(field.key, numericInputValue(value, cleanup.handSplit[field.key]))}
      />
    )
  }

  const toggleFastFigureHand = (hand: HandName) => {
    const current = new Set(cleanup.trim.fastFigureHands)
    if (current.has(hand)) current.delete(hand)
    else current.add(hand)
    updateTrim({ fastFigureHands: [...current] })
  }

  const visibleFastHands: HandName[] =
    activeHandsCount === 4
      ? ['right', 'left', 'second_right', 'second_left']
      : activeHandsCount === 3
        ? ['right', 'left', 'second_right']
        : ['right', 'left']

  const report = cleaned?.report
  const removedTotal = report ? Math.max(0, report.inputNotes - report.outputNotes) : 0
  const keySegments = report?.keySegments ?? []
  const glissRuns = report?.glissRuns ?? []
  const bpmSummary = report?.bpmFix

  return (
    <div className="stage-scroll lazy-reveal">
      <div className="stage-shell">
        <div className="review-grid">
          <div className="review-main">
            {/* Card 1: Piano Roll Preview */}
            <Paper className="roll-paper" radius="md" p="lg">
              <Group justify="space-between" mb="sm" gap="xs" wrap="wrap">
                <Group gap="xs" wrap="wrap">
                  <h3 style={{ margin: 0 }}>钢琴卷帘对比</h3>
                  <Badge color={duetModeActive ? 'teal' : anyCleanupRulesActive ? 'brass' : 'gray'} variant="light">
                    {activeModeLabel}
                  </Badge>
                </Group>
                <Group gap={6} wrap="wrap" className="roll-legend">
                  <Badge color="cyan" variant="light" size="sm">
                    <span className="midi-legend-dot right" />右手
                  </Badge>
                  <Badge color="yellow" variant="light" size="sm">
                    <span className="midi-legend-dot left" />左手
                  </Badge>
                  {(activeHandsCount >= 3 || (activeHandSplit?.secondRight ?? 0) > 0) && (
                    <Badge color="teal" variant="light" size="sm">
                      <span className="midi-legend-dot second-right" />二右手
                    </Badge>
                  )}
                  {(activeHandsCount === 4 || (activeHandSplit?.secondLeft ?? 0) > 0) && (
                    <Badge color="violet" variant="light" size="sm">
                      <span className="midi-legend-dot second-left" />二左手
                    </Badge>
                  )}
                  {anyCleanupRulesActive && (
                    <Badge color="gray" variant="light" size="sm">
                      <span className="midi-legend-dot raw" />原始对比
                    </Badge>
                  )}
                </Group>
              </Group>
              <Group justify="space-between" align="center" gap="xs" mb="xs" wrap="wrap" className="pianoroll-toolbar">
                <Group gap="xs" wrap="wrap">
                  <Button
                    size="compact-xs"
                    variant={auditionPlaying ? 'filled' : 'light'}
                    color={auditionPlaying ? 'red' : 'felt'}
                    leftSection={auditionPlaying ? <IconPlayerStop size={13} /> : <IconPlayerPlay size={13} />}
                    disabled={!(playback ?? raw)?.notes.length}
                    onClick={() => {
                      if (auditionPlaying) stopAudition()
                      else if (highlightRange) startAuditionAt(Math.max(0, highlightRange.start - 0.1), highlightRange.end + 0.25)
                      else startAuditionAt(auditionTime ?? 0, null)
                    }}
                  >
                    {auditionPlaying ? <>停止试听 · <span ref={auditionClock}>{formatDuration(auditionTime ?? 0)}</span></> : highlightRange ? `循环试听${highlightRange.label ?? '选中区段'}` : '快速试听'}
                  </Button>
                  {highlightRange && (
                    <Badge
                      size="sm"
                      variant="light"
                      color="yellow"
                      style={{ cursor: 'pointer' }}
                      onClick={() => { setHighlightRange(null); stopAudition() }}
                      title="点击清除小节高亮"
                    >
                      {highlightRange.label ?? '已选区段'} ×
                    </Badge>
                  )}
                  <Text size="xs" c="dimmed">点击卷帘任意位置即可跳转试听</Text>
                </Group>
                <SegmentedControl
                  size="xs"
                  aria-label="钢琴卷帘缩放"
                  value={String(rollZoom)}
                  onChange={(v) => setRollZoom(Number(v) || 1)}
                  data={[
                    { label: '1×', value: '1' },
                    { label: '2×', value: '2' },
                    { label: '4×', value: '4' },
                    { label: '8×', value: '8' },
                  ]}
                />
              </Group>
              <PianoRollPreview
                raw={raw}
                preview={playback}
                showGhost={anyCleanupRulesActive}
                height={300}
                zoom={rollZoom}
                highlightRange={highlightRange}
                playheadRef={playheadRef} playheadSeconds={auditionTime}
                onSeekAudition={(sec) => { setHighlightRange(null); startAuditionAt(sec, null) }}
              />
              <Group justify="space-between" mt="sm" gap="xs" wrap="wrap">
                <Text size="xs" c="dimmed">
                  DuET 原始输入：<strong className="mono">{raw?.notes.length ?? 0}</strong> 音
                </Text>
                <Group gap="xs" wrap="wrap">
                  {bpmSummary && (
                    <Badge size="xs" variant="outline" color="teal">
                      {bpmSummary.appliedBpm.toFixed(1)} BPM{bpmSummary.meter ? ` · ${bpmSummary.meter}` : ''}
                    </Badge>
                  )}
                  {keySegments.length > 0 && (
                    <Badge size="xs" variant="outline" color="brass">
                      调号：{keySegments.map((k) => k.key).join(' → ')}
                    </Badge>
                  )}
                  <Text size="xs" c={anyCleanupRulesActive ? 'brass.8' : 'dimmed'}>
                    当前播放 / 导出：<strong className="mono">{playback?.notes.length ?? 0}</strong> 音
                  </Text>
                </Group>
              </Group>
            </Paper>

            {/* Card 2: MIDI Source & piano-midi-cleanup Workbench */}
            <Paper className="cleanup-paper midi-source-card" radius="md" p="lg">
              <div className="review-source-head">
                <div>
                  <h3>MIDI 来源与后处理</h3>
                  <Text size="xs" c="dimmed">
                    {skipDuet
                      ? '跳过 DuET 模式：可直接启用多手分配与 piano-midi-cleanup 后处理。'
                      : '如需左右手建议开启 DuET 乐谱 MIDI，跟弹或者演示使用的话可以关闭。'}
                  </Text>
                </div>
                <Group gap="xs" wrap="wrap" align="center">
                  {showAdvancedParams && (
                    <Button
                      size="xs"
                      variant="default"
                      leftSection={<IconRefresh size={13} />}
                      onClick={resetAllCleanupParams}
                    >
                      全部恢复默认
                    </Button>
                  )}
                  {skipDuet ? (
                    <Badge variant="light" color="gray">原始演奏 MIDI</Badge>
                  ) : (
                    <SegmentedControl
                    className="review-source-select"
                    size="sm"
                    color="felt"
                    aria-label="MIDI 来源"
                    value={duetModeActive ? 'duet' : 'standalone'}
                    onChange={(value) => {
                      if (value === 'duet') {
                        standaloneDraftRef.current = { enabled: cleanup.enabled, splitHands: cleanup.splitHands }
                        setCleanup({ useDuetMidi: true, cleanDuetMidi: duetDraftRef.current, enabled: false, splitHands: false })
                      } else {
                        duetDraftRef.current = cleanup.cleanDuetMidi
                        setCleanup({
                          useDuetMidi: false,
                          cleanDuetMidi: false,
                          enabled: standaloneDraftRef.current.enabled,
                          splitHands: standaloneDraftRef.current.splitHands,
                        })
                      }
                    }}
                    data={[
                      { label: 'DuET 乐谱 MIDI', value: 'duet' },
                      { label: '原始演奏 MIDI', value: 'standalone' },
                    ]}
                  />
                  )}
                </Group>
              </div>

              {/* Primary 2-card row: Hand Split + Master Cleanup */}
              <div className="review-options">
                <section className={`review-option ${(!duetModeActive && cleanup.splitHands) || duetModeActive ? 'is-active' : ''}`}>
                  <div className="toggle-panel-head">
                    <div className="title-with-help">
                      <h3>手部分配</h3>
                      <InfoTip label="手部分配说明" width={310}>
                        支持原版 piano-midi-cleanup 的 2 手、3 手（高音独奏）与 4 手（四手联弹）Beam 搜索分轨（右 Ch1 · 左 Ch3 · 二右 Ch2 · 二左 Ch4）。此处手指与跨度仅影响分轨评分，不直接删音。
                      </InfoTip>
                    </div>
                    {duetModeActive ? (
                      <Badge color="teal" variant="light">{duet ? 'DuET 双轨' : '待制谱'}</Badge>
                    ) : (
                      <Switch
                        color="felt"
                        aria-label="启用手部分配"
                        checked={cleanup.splitHands}
                        onChange={(event) => {
                          standaloneDraftRef.current.splitHands = event.currentTarget.checked
                          setCleanup({ splitHands: event.currentTarget.checked })
                        }}
                      />
                    )}
                  </div>
                  {duetModeActive ? (
                    <p>沿用 DuET 乐谱双轨，保留原始起音、力度与踏板。</p>
                  ) : !cleanup.splitHands ? (
                    <p>保留原始单通道 MIDI，不重新分配左右手。</p>
                  ) : (
                    <div className="pmc-hand-controls">
                      <SegmentedControl
                        size="xs"
                        fullWidth
                        color="felt"
                        aria-label="手数选择"
                        value={String(cleanup.handSplit.hands)}
                        onChange={(v) => updateHandSplit('hands', Number(v) as HandCount)}
                        data={[
                          { label: '2 手', value: '2' },
                          { label: '3 手', value: '3' },
                          { label: '4 手', value: '4' },
                        ]}
                      />
                      <div className="pmc-mini-grid cols-3">
                        <RuleNumber
                          size="xs"
                          label="最多手指"
                          disabled={playableOverridesSplit}
                          min={1}
                          max={10}
                          step={1}
                          value={playableOverridesSplit ? cleanup.playable.maxNotesPerHand : cleanup.handSplit.maxFingers}
                          onChange={(v) => updateHandSplit('maxFingers', numericInputValue(v, cleanup.handSplit.maxFingers))}
                        />
                        <RuleNumber
                          size="xs"
                          label="舒适跨度"
                          min={0}
                          max={cleanup.handSplit.hardSpan}
                          step={1}
                          value={cleanup.handSplit.comfortSpan}
                          onChange={(v) => updateHandSplit('comfortSpan', numericInputValue(v, cleanup.handSplit.comfortSpan))}
                        />
                        <RuleNumber
                          size="xs"
                          label="硬跨度"
                          disabled={playableOverridesSplit}
                          min={cleanup.handSplit.comfortSpan}
                          max={48}
                          step={1}
                          value={playableOverridesSplit ? cleanup.playable.maxSpan : cleanup.handSplit.hardSpan}
                          onChange={(v) => updateHandSplit('hardSpan', numericInputValue(v, cleanup.handSplit.hardSpan))}
                        />
                      </div>
                      {playableOverridesSplit && (
                        <Text size="xs" c="dimmed">
                          2 手上限已由下方「双手可弹精简」接管（{cleanup.playable.maxNotesPerHand} 音 / {cleanup.playable.maxSpan} 半音）。
                        </Text>
                      )}
                    </div>
                  )}
                  {activeHandSplit && (
                    <div className="review-counts" aria-label="各手音符数">
                      <span><i className="midi-legend-dot left" />左 <b>{activeHandSplit.left}</b></span>
                      <span><i className="midi-legend-dot right" />右 <b>{activeHandSplit.right}</b></span>
                      {(activeHandsCount >= 3 || activeHandSplit.secondRight > 0) && (
                        <span><i className="midi-legend-dot second-right" />二右 <b>{activeHandSplit.secondRight}</b></span>
                      )}
                      {(activeHandsCount === 4 || activeHandSplit.secondLeft > 0) && (
                        <span><i className="midi-legend-dot second-left" />二左 <b>{activeHandSplit.secondLeft}</b></span>
                      )}
                    </div>
                  )}
                </section>

                <section className={`review-option ${anyCleanupRulesActive ? 'is-active' : ''}`}>
                  <div className="toggle-panel-head">
                    <div className="title-with-help">
                      <h3>piano-midi-cleanup</h3>
                      <InfoTip label="后处理流水线说明" width={330}>
                        按原版 8 阶段流水线执行：节拍与第一拍对齐 → 调号识别 → 滑音提取 → 杂音过滤 → 可弹精简 → 分手 → 踏板感知延音裁剪 → 滑音还原。DuET 制谱始终读取原始音频/MIDI。
                      </InfoTip>
                    </div>
                    <Switch
                      color="felt"
                      checked={anyCleanupRulesActive}
                      aria-label={duetModeActive ? '同时用 piano-midi-cleanup 处理 DuET MIDI' : '启用 piano-midi-cleanup 后处理'}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked
                        if (duetModeActive) setCleanup({ cleanDuetMidi: checked })
                        else {
                          standaloneDraftRef.current.enabled = checked
                          setCleanup({ enabled: checked })
                        }
                      }}
                    />
                  </div>
                  <p>
                    {duetModeActive
                      ? '在保留 DuET 乐谱分轨与拍点轨的前提下执行降噪、可弹精简、延音裁剪与滑音保护。'
                      : '启用完整 MIDI 后处理：降噪过滤、可弹精简、延音裁剪、滑音保护、节拍与调号。'}
                  </p>
                  {anyCleanupRulesActive && report && (
                    <div className="review-counts">
                      <span>移除 <b>{removedTotal}</b></span>
                      <span>延音裁剪 <b>{report.trimmedOverlaps}</b></span>
                      {glissRuns.length > 0 && <span>滑音 <b>{glissRuns.length}</b> 段</span>}
                      {keySegments.length > 0 && <span>调号 <b>{keySegments[0].key}</b></span>}
                    </div>
                  )}
                </section>
              </div>

              {/* Structured Feature Module Grid (shown when cleanup is active) */}
              {anyCleanupRulesActive && (
                <div className="pmc-module-grid">
                  {/* Module 1: Noise & Ghost Note Filtering */}
                  <section className="pmc-module-card">
                    <div className="pmc-module-head">
                      <div className="title-with-help">
                        <h4>基础降噪过滤</h4>
                        <InfoTip label="降噪规则说明" width={300}>
                          与原版 clean_midi 对齐：按极短时长、最低力度、轻而短（按拍长计算，默认 0.25 拍 = 十六分音符）与半音双音弱音过滤误触。
                        </InfoTip>
                      </div>
                      <Badge size="xs" variant="light" color="gray">始终生效</Badge>
                    </div>
                    <div className="pmc-mini-grid">
                      <RuleNumber
                        size="xs"
                        label="极短音 (ms)"
                        min={0}
                        max={500}
                        step={5}
                        value={cleanup.minDurationMs}
                        onChange={(v) => setCleanup({ minDurationMs: numericInputValue(v, cleanup.minDurationMs) })}
                      />
                      <RuleNumber
                        size="xs"
                        label="最低力度"
                        min={0}
                        max={127}
                        step={1}
                        value={cleanup.minVelocity}
                        onChange={(v) => setCleanup({ minVelocity: numericInputValue(v, cleanup.minVelocity) })}
                      />
                      <RuleNumber
                        size="xs"
                        label="轻音力度上限"
                        min={0}
                        max={127}
                        step={1}
                        value={cleanup.softVelocity}
                        onChange={(v) => setCleanup({ softVelocity: numericInputValue(v, cleanup.softVelocity) })}
                      />
                      <RuleNumber
                        size="xs"
                        label="轻而短 (拍)"
                        min={0}
                        max={4}
                        step={0.05}
                        decimalScale={2}
                        value={cleanup.softShortBeats}
                        onChange={(v) => setCleanup({ softShortBeats: numericInputValue(v, cleanup.softShortBeats) })}
                      />
                    </div>
                    <div className="pmc-sub-row">
                      <Switch
                        size="xs"
                        color="felt"
                        label="去除半音双音中的弱音"
                        checked={cleanup.removeSemitonePairs}
                        onChange={(e) => setCleanup({ removeSemitonePairs: e.currentTarget.checked })}
                      />
                      {cleanup.removeSemitonePairs && (
                        <RuleNumber
                          size="xs"
                          className="pmc-compact-input"
                          aria-label="半音窗口 (ms)"
                          suffix=" ms"
                          min={5}
                          max={200}
                          step={5}
                          value={cleanup.semitoneWindowMs}
                          onChange={(v) => setCleanup({ semitoneWindowMs: numericInputValue(v, cleanup.semitoneWindowMs) })}
                        />
                      )}
                    </div>
                  </section>

                  {/* Module 2: Playable Reduction */}
                  <section className={`pmc-module-card ${cleanup.playableReduction ? 'is-enabled' : ''}`}>
                    <div className="pmc-module-head">
                      <div className="title-with-help">
                        <h4>双手可弹精简</h4>
                        <InfoTip label="可弹精简说明" width={310}>
                          原版组合搜索算法：每组最多删除指定音数（优先删除重复八度/内声部、保护低音与最高旋律）；超限无解组原样保留；3 手模式自动只精简第一演奏者。
                        </InfoTip>
                      </div>
                      <Switch
                        size="xs"
                        color="felt"
                        aria-label="启用双手可弹精简"
                        checked={cleanup.playableReduction}
                        onChange={(e) => setCleanup({ playableReduction: e.currentTarget.checked })}
                      />
                    </div>
                    {!cleanup.playableReduction ? (
                      <p className="pmc-module-desc">自动精简超指或超跨度的和弦，并可选合并 0.3 拍内的快速琶音和弦。</p>
                    ) : (
                      <>
                        <div className="pmc-mini-grid cols-3">
                          <RuleNumber
                            size="xs"
                            label="精简上限 (音/手)"
                            min={1}
                            max={10}
                            step={1}
                            value={cleanup.playable.maxNotesPerHand}
                            onChange={(v) => updatePlayable({ maxNotesPerHand: numericInputValue(v, cleanup.playable.maxNotesPerHand) })}
                          />
                          <RuleNumber
                            size="xs"
                            label="精简跨度 (半音)"
                            min={5}
                            max={36}
                            step={1}
                            value={cleanup.playable.maxSpan}
                            onChange={(v) => updatePlayable({ maxSpan: numericInputValue(v, cleanup.playable.maxSpan) })}
                          />
                          <RuleNumber
                            size="xs"
                            label="单组最多删音"
                            min={1}
                            max={6}
                            step={1}
                            value={cleanup.playable.maxRemovalsPerGroup}
                            onChange={(v) => updatePlayable({ maxRemovalsPerGroup: numericInputValue(v, cleanup.playable.maxRemovalsPerGroup) })}
                          />
                        </div>
                        <div className="pmc-sub-row">
                          <Switch
                            size="xs"
                            color="felt"
                            label="合并快和弦（0.3 拍内）"
                            checked={cleanup.playable.mergeFastChords}
                            onChange={(e) => updatePlayable({ mergeFastChords: e.currentTarget.checked })}
                          />
                          {report && (report.removedUnplayable > 0 || (report.unsolvedPlayableGroups ?? 0) > 0) && (
                            <span className="pmc-stat-pill">
                              精简 {report.removedUnplayable} 音
                              {(report.unsolvedPlayableGroups ?? 0) > 0 ? ` · 未解 ${report.unsolvedPlayableGroups} 组` : ''}
                            </span>
                          )}
                        </div>
                        {playableOverridesSplit && (
                          <Text size="xs" c="dimmed">
                            已同步接管上方 2 手分配的最多手指与硬跨度上限。
                          </Text>
                        )}
                      </>
                    )}
                  </section>

                  {/* Module 3: Music-Theory Overlap Trimming */}
                  <section className={`pmc-module-card ${cleanup.trimOverlaps ? 'is-enabled' : ''}`}>
                    <div className="pmc-module-head">
                      <div className="title-with-help">
                        <h4>乐理级延音裁剪</h4>
                        <InfoTip label="延音裁剪说明" width={320}>
                          内置 CC64 踏板保护（PedalGuard）与琶音保护，仅在快音群、和声变化、和弦切换、外声部级进或超手跨度时截断多余重叠。
                        </InfoTip>
                      </div>
                      <Switch
                        size="xs"
                        color="felt"
                        aria-label="启用乐理级延音裁剪"
                        checked={cleanup.trimOverlaps}
                        onChange={(e) => setCleanup({ trimOverlaps: e.currentTarget.checked })}
                      />
                    </div>
                    {!cleanup.trimOverlaps ? (
                      <p className="pmc-module-desc">清除多余的音符拖尾与同音重叠，开启踏板保护可避免改变实际听感。</p>
                    ) : (
                      <>
                        <div className="pmc-sub-row">
                          <Switch
                            size="xs"
                            color="felt"
                            label="CC64 踏板保护（不破坏踏板延音）"
                            checked={cleanup.trim.protectPedal}
                            onChange={(e) => updateTrim({ protectPedal: e.currentTarget.checked })}
                          />
                        </div>
                        <div className="pmc-chip-row">
                          <span className="pmc-chip-label">快音裁剪声部：</span>
                          {visibleFastHands.map((hand) => {
                            const active = cleanup.trim.fastFigureHands.includes(hand)
                            return (
                              <button
                                key={hand}
                                type="button"
                                className={`pmc-chip ${active ? 'is-active' : ''}`}
                                onClick={() => toggleFastFigureHand(hand)}
                              >
                                {HAND_LABELS[hand]}
                              </button>
                            )
                          })}
                        </div>
                        {report?.trimDetail && (
                          <div className="pmc-micro-stats">
                            <span>快音 {report.trimDetail.fastFigure}</span>
                            <span>和声 {report.trimDetail.harmonyChange}</span>
                            <span>和弦 {report.trimDetail.chordChange}</span>
                            <span>同音 {report.trimDetail.samePitch}</span>
                            <span>踏板护音 {report.trimDetail.sustainKept}</span>
                          </div>
                        )}
                      </>
                    )}
                  </section>

                  {/* Module 4: Glissando Protection & Repair */}
                  <section className={`pmc-module-card ${cleanup.gliss.enabled ? 'is-enabled' : ''}`}>
                    <div className="pmc-module-head">
                      <div className="title-with-help">
                        <h4>滑音保护与补键</h4>
                        <InfoTip label="滑音处理说明" width={310}>
                          在降噪与分手前自动识别白键/黑键/半音快速滑音并抽离保护，分配独立滑音手，并在末尾均匀重排节奏、可选补齐漏检琴键。
                        </InfoTip>
                      </div>
                      <Switch
                        size="xs"
                        color="felt"
                        aria-label="启用滑音保护"
                        checked={cleanup.gliss.enabled}
                        onChange={(e) => updateGliss({ enabled: e.currentTarget.checked })}
                      />
                    </div>
                    {!cleanup.gliss.enabled ? (
                      <p className="pmc-module-desc">防止快速刮奏被误删或拆分到两只手，并可修复刮奏中的漏音与节奏抖动。</p>
                    ) : (
                      <>
                        <div className="pmc-sub-row">
                          <Switch
                            size="xs"
                            color="felt"
                            label="自动补齐滑音中漏检的琴键"
                            checked={cleanup.gliss.fill}
                            onChange={(e) => updateGliss({ fill: e.currentTarget.checked })}
                          />
                        </div>
                        <div className="pmc-micro-stats">
                          <span>已识别 {glissRuns.length} 段滑音</span>
                          {(report?.glissFilledNotes ?? 0) > 0 && <span>补键 {report?.glissFilledNotes} 音</span>}
                          {(report?.glissRejected ?? 0) > 0 && <span>排除快音阶 {report?.glissRejected} 段</span>}
                        </div>
                      </>
                    )}
                  </section>

                  {/* Module 5 (Full-Width): Rhythm Grid & Key Signature */}
                  <section className={`pmc-module-card is-wide ${cleanup.keySignature.enabled || (!duetModeActive && cleanup.bpmFix.enabled) ? 'is-enabled' : ''}`}>
                    <div className="pmc-module-head">
                      <div className="title-with-help">
                        <h4>节奏网格与调号</h4>
                        <InfoTip label="节奏与调号说明" width={330}>
                          调号识别采用 Viterbi 逐小节投票并写入标准 MIDI 0xFF 0x59 元事件；节拍对齐支持自动/手动 BPM、4/4·3/4·6/8 拍号检测与第一拍强拍对齐。
                        </InfoTip>
                      </div>
                      {duetModeActive && <Badge size="xs" variant="light" color="teal">DuET 拍点轨已锁定</Badge>}
                    </div>

                    <div className="pmc-wide-split">
                      {/* Left: Key Signature */}
                      <div className="pmc-wide-col">
                        <div className="pmc-sub-head">
                          <Switch
                            size="xs"
                            color="felt"
                            label="调号识别（写入 0xFF 0x59）"
                      description="开启后，单独导出和项目包内的处理版 MIDI 使用识别调号。关闭或未识别时保留原调号。DuET 的速度、拍号与分手保持不变。"
                            checked={cleanup.keySignature.enabled}
                            onChange={(e) => updateKeySig({ enabled: e.currentTarget.checked })}
                          />
                          {cleanup.keySignature.enabled && (
                            <RuleNumber
                              size="xs"
                              className="pmc-compact-input"
                              aria-label="转调惩罚门槛"
                              prefix="门槛 "
                              min={0}
                              max={20}
                              step={1}
                              value={cleanup.keySignature.changeCost}
                              onChange={(v) => updateKeySig({ changeCost: numericInputValue(v, cleanup.keySignature.changeCost) })}
                            />
                          )}
                        </div>
                        {cleanup.keySignature.enabled && keySegments.length > 0 && (
                          <div className="pmc-key-pills">
                            {keySegments.map((seg) => (
                              <Badge key={`${seg.bar}-${seg.key}`} size="xs" variant="light" color="brass">
                                第 {seg.bar} 小节 · {seg.key}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>

                      {/* Right: BPM / Meter / First Beat */}
                      <div className="pmc-wide-col">
                        <div className="pmc-sub-head">
                          <Switch
                            size="xs"
                            color="felt"
                            label="BPM / 拍号 / 第一拍网格对齐"
                            disabled={duetModeActive}
                            checked={!duetModeActive && cleanup.bpmFix.enabled}
                            onChange={(e) => updateBpmFix({ enabled: e.currentTarget.checked })}
                          />
                        </div>
                        {duetModeActive ? (
                          <Text size="xs" c="dimmed" mt={4}>
                            DuET 乐谱 MIDI 已自带逐拍 Beat-Mapped 速度轨，此项仅在原始演奏 MIDI 模式下可用。
                          </Text>
                        ) : cleanup.bpmFix.enabled ? (
                          <>
                            <div className="pmc-bpm-grid">
                              <Select
                                size="xs"
                                label="BPM 模式"
                                allowDeselect={false}
                                value={cleanup.bpmFix.bpmMode}
                                onChange={(v) => updateBpmFix({ bpmMode: (v as BpmFixOptions['bpmMode']) || 'auto' })}
                                data={[
                                  { value: 'keep', label: '保持原速' },
                                  { value: 'auto', label: '自动估算' },
                                  { value: 'manual', label: '手动指定' },
                                ]}
                              />
                              <Select
                                size="xs"
                                label="拍号"
                                allowDeselect={false}
                                value={cleanup.bpmFix.timeSignature}
                                onChange={(v) => updateBpmFix({ timeSignature: (v as 'keep' | 'auto' | SupportedMeter) || 'auto' })}
                                data={[
                                  { value: 'keep', label: '保持原拍号' },
                                  { value: 'auto', label: '自动检测' },
                                  { value: '4/4', label: '4/4' },
                                  { value: '3/4', label: '3/4' },
                                  { value: '6/8', label: '6/8' },
                                ]}
                              />
                              <Select
                                size="xs"
                                label="第一拍对齐"
                                allowDeselect={false}
                                value={cleanup.bpmFix.firstBeatMode}
                                onChange={(v) => updateBpmFix({ firstBeatMode: (v as BpmFixOptions['firstBeatMode']) || 'off' })}
                                data={[
                                  { value: 'off', label: '关闭' },
                                  { value: 'auto', label: '自动对齐' },
                                  { value: 'manual', label: '手动秒数' },
                                ]}
                              />
                            </div>
                            {(cleanup.bpmFix.bpmMode === 'manual' || cleanup.bpmFix.firstBeatMode === 'manual') && (
                              <div className="pmc-mini-grid" style={{ marginTop: 8 }}>
                                {cleanup.bpmFix.bpmMode === 'manual' && (
                                  <RuleNumber
                                    size="xs"
                                    label="手动 BPM"
                                    min={20}
                                    max={300}
                                    step={1}
                                    decimalScale={1}
                                    value={cleanup.bpmFix.manualBpm}
                                    onChange={(v) => updateBpmFix({ manualBpm: numericInputValue(v, cleanup.bpmFix.manualBpm) })}
                                  />
                                )}
                                {cleanup.bpmFix.firstBeatMode === 'manual' && (
                                  <RuleNumber
                                    size="xs"
                                    label="第一拍时刻 (s)"
                                    min={0}
                                    max={60}
                                    step={0.05}
                                    decimalScale={3}
                                    value={cleanup.bpmFix.firstBeatSeconds}
                                    onChange={(v) => updateBpmFix({ firstBeatSeconds: numericInputValue(v, cleanup.bpmFix.firstBeatSeconds) })}
                                  />
                                )}
                              </div>
                            )}
                            {cleanup.bpmFix.firstBeatMode !== 'off' && (
                              <div className="pmc-notice-line">
                                <IconAlertCircle size={14} />
                                <Switch size="xs" color="felt" label="仅在导出 MIDI 时对齐第一拍"
                        description="开启后试听和视频保持原时间轴。关闭后播放、原音频、源视频和乐谱游标一起平移，手动偏移会在此基础上叠加。"
                        checked={!!cleanup.bpmFix.exportOnly} onChange={e => updateBpmFix({ exportOnly: e.currentTarget.checked })} />
                              </div>
                            )}
                          </>
                        ) : null}
                      </div>
                    </div>
                  </section>
                </div>
              )}

              {/* Single Clean Collapsible Advanced Parameters Drawer */}
              {showAdvancedParams && (
                <details className="review-fold" onToggle={e => { if (e.currentTarget.open) setAdvancedVisited(true) }}>
                  <summary>
                    <IconChevronDown size={16} />
                    <span>高级阈值与算法参数</span>
                    <small>手指跨度、连续性、延音与滑音细调</small>
                  </summary>
                  {advancedVisited && <div className="pmc-advanced-shell">
                    <div className="algorithm-panel-head">
                      <SegmentedControl
                        size="xs"
                        color="felt"
                        value={advancedTab}
                        onChange={(v) => setAdvancedTab(v as 'split' | 'trim_gliss')}
                        data={[
                          { label: '分手与连续性', value: 'split' },
                          { label: '延音与滑音细调', value: 'trim_gliss', disabled: !anyCleanupRulesActive },
                        ]}
                      />
                      <Button
                        size="xs"
                        variant="default"
                        leftSection={<IconRefresh size={13} />}
                        onClick={advancedTab === 'split' ? resetHandSplit : resetTrimAndGliss}
                      >
                        重置本页参数
                      </Button>
                    </div>

                    {advancedTab === 'split' && (
                      <div className="pmc-advanced-body">
                        {HAND_SPLIT_GROUPS.map((group) => (
                          <div className="algorithm-group" key={group.title}>
                            <span className="algorithm-group-title">{group.title}</span>
                            <div className="algorithm-grid">
                              {group.fields.map(renderHandSplitField)}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {advancedTab === 'trim_gliss' && anyCleanupRulesActive && (
                      <div className="pmc-advanced-body">
                        <div className="algorithm-group">
                          <span className="algorithm-group-title">乐理级延音裁剪阈值</span>
                          <div className="algorithm-grid">
                            <RuleNumber
                              size="xs"
                              label="快音间隔上限 (拍)"
                              min={0.05}
                              max={2}
                              step={0.05}
                              decimalScale={2}
                              value={cleanup.trim.fastFigureBeats}
                              onChange={(v) => updateTrim({ fastFigureBeats: numericInputValue(v, cleanup.trim.fastFigureBeats) })}
                            />
                            <RuleNumber
                              size="xs"
                              label="快音最少起音数"
                              min={2}
                              max={16}
                              step={1}
                              value={cleanup.trim.fastFigureMinOnsets}
                              onChange={(v) => updateTrim({ fastFigureMinOnsets: numericInputValue(v, cleanup.trim.fastFigureMinOnsets) })}
                            />
                            <RuleNumber
                              size="xs"
                              label="和声最少音类数"
                              min={2}
                              max={6}
                              step={1}
                              value={cleanup.trim.harmonyMinPitchClasses}
                              onChange={(v) => updateTrim({ harmonyMinPitchClasses: numericInputValue(v, cleanup.trim.harmonyMinPitchClasses) })}
                            />
                            <RuleNumber
                              size="xs"
                              label="外声部级进 (半音)"
                              min={1}
                              max={12}
                              step={1}
                              value={cleanup.trim.outerStepSemitones}
                              onChange={(v) => updateTrim({ outerStepSemitones: numericInputValue(v, cleanup.trim.outerStepSemitones) })}
                            />
                          </div>
                        </div>
                        <div className="algorithm-group">
                          <span className="algorithm-group-title">滑音识别与节奏归一化阈值</span>
                          <div className="algorithm-grid">
                            <RuleNumber
                              size="xs"
                              label="最少音级数"
                              min={3}
                              max={24}
                              step={1}
                              value={cleanup.gliss.minDegrees}
                              onChange={(v) => updateGliss({ minDegrees: numericInputValue(v, cleanup.gliss.minDegrees) })}
                            />
                            <RuleNumber
                              size="xs"
                              label="最少音符数"
                              min={3}
                              max={24}
                              step={1}
                              value={cleanup.gliss.minNotes}
                              onChange={(v) => updateGliss({ minNotes: numericInputValue(v, cleanup.gliss.minNotes) })}
                            />
                            <RuleNumber
                              size="xs"
                              label="每音级最大间隔 (s)"
                              min={0.01}
                              max={0.2}
                              step={0.005}
                              decimalScale={3}
                              value={cleanup.gliss.maxSecondsPerDegree}
                              onChange={(v) => updateGliss({ maxSecondsPerDegree: numericInputValue(v, cleanup.gliss.maxSecondsPerDegree) })}
                            />
                            <RuleNumber
                              size="xs"
                              label="快音阶阈值 (s/级)"
                              min={0.01}
                              max={0.2}
                              step={0.005}
                              decimalScale={3}
                              value={cleanup.gliss.fastScaleSecondsPerDegree}
                              onChange={(v) => updateGliss({ fastScaleSecondsPerDegree: numericInputValue(v, cleanup.gliss.fastScaleSecondsPerDegree) })}
                            />
                            <RuleNumber
                              size="xs"
                              label="最小音阶覆盖率"
                              min={0.3}
                              max={1}
                              step={0.05}
                              decimalScale={2}
                              value={cleanup.gliss.minCoverage}
                              onChange={(v) => updateGliss({ minCoverage: numericInputValue(v, cleanup.gliss.minCoverage) })}
                            />
                            <RuleNumber
                              size="xs"
                              label="最大重复音占比"
                              min={0}
                              max={0.5}
                              step={0.05}
                              decimalScale={2}
                              value={cleanup.gliss.maxRepeatedShare}
                              onChange={(v) => updateGliss({ maxRepeatedShare: numericInputValue(v, cleanup.gliss.maxRepeatedShare) })}
                            />
                            <RuleNumber
                              size="xs"
                              label="长度间隔比"
                              min={0.3}
                              max={3}
                              step={0.1}
                              decimalScale={2}
                              value={cleanup.gliss.lengthGapRatio}
                              onChange={(v) => updateGliss({ lengthGapRatio: numericInputValue(v, cleanup.gliss.lengthGapRatio) })}
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>}
                </details>
              )}
            </Paper>

            {/* Card 3: Engraving Options (when DuET is active) */}
            {!skipDuet && (
              <Paper className="engrave-paper" radius="md" p="lg">
                <Group justify="space-between" wrap="wrap" gap="xs">
                  <Group gap="xs" align="center">
                    <h3 style={{ margin: 0 }}>乐谱排版</h3>
                    {engraveDirty && <span className="engrave-dirty-note">· 有未应用的修改</span>}
                  </Group>
                  <Button
                    variant={engraveDirty ? 'filled' : 'default'}
                    color={engraveDirty ? 'felt' : undefined}
                    loading={busy}
                    disabled={!duet}
                    onClick={onReengrave}
                    leftSection={<IconRefresh size={15} />}
                  >
                    重新排版
                  </Button>
                </Group>
                <div className="engraving-switches review-switches">
                  <Switch size="xs" color="felt" label="自动调号拟合" checked={engraving.auto_keys} onChange={(e) => setEngraving({ auto_keys: e.currentTarget.checked })} />
                  <Switch size="xs" color="felt" label="调外音拼写" checked={engraving.auto_spelling} onChange={(e) => setEngraving({ auto_spelling: e.currentTarget.checked })} />
                  <Switch size="xs" color="felt" label="快音与装饰音" checked={engraving.auto_runs} onChange={(e) => setEngraving({ auto_runs: e.currentTarget.checked })} />
                  <Switch size="xs" color="felt" label="同奏和弦合并" checked={engraving.auto_chords} onChange={(e) => setEngraving({ auto_chords: e.currentTarget.checked })} />
                  <Switch size="xs" color="felt" label="滑音线" checked={engraving.auto_gliss} onChange={(e) => setEngraving({ auto_gliss: e.currentTarget.checked })} />
                </div>
              </Paper>
            )}
          </div>

          {/* Right Aside: Diagnostic Hub + Structured Summary */}
          <aside className="review-aside">
            <Paper radius="md" p="lg" className="review-side-card">
              <Group justify="space-between" align="center" wrap="wrap" gap="xs" className="panel-title-row">
                <h3>复核与诊断</h3>
                {raw && (
                  <Button size="xs" color="felt" rightSection={<IconArrowRight size={14} />} disabled={busy} onClick={onOpenScore}>
                    {duet ? '打开乐谱与瀑布流' : '前往导出与瀑布流'}
                  </Button>
                )}
              </Group>

              <SegmentedControl
                className="review-side-tabs"
                size="xs"
                fullWidth
                color="felt"
                mt="sm"
                value={sideTab}
                onChange={(v) => setSideTab(v as 'review' | 'quality' | 'chords')}
                data={[
                  { label: `DuET 复核${duet ? ` (${duet.review.length})` : ''}`, value: 'review' },
                  { label: '质量诊断', value: 'quality' },
                  { label: '和弦进行', value: 'chords' },
                ]}
              />

              {/* Tab 1: DuET Review */}
              {sideTab === 'review' && (
                <>
                  {!duet && (
                    <div className="empty-note">
                      <IconSparkles size={22} />
                      <span>尚未运行 DuET</span>
                    </div>
                  )}
                  {duet && duet.review.length === 0 && (
                    <div className="empty-note">
                      <IconCheck size={22} />
                      <span>本次没有产生 review 项。</span>
                    </div>
                  )}
                  {duet && duet.review.length > 0 && (
                    <ScrollArea.Autosize mah={440} type="auto" mt="md">
                      <Stack gap="xs">
                        {(duet.review as any[]).map((item, i) => {
                          const rawKind = String(item.kind ?? item.type ?? item.category ?? 'review')
                          const rawPriority = item.priority ? String(item.priority) : ''
                          return (
                            <div className="review-item" key={item.id ?? i}>
                              <Group gap={5} wrap="wrap">
                                <Badge size="xs" variant="light" color="brass">
                                  {REVIEW_KIND_LABELS[rawKind] ?? rawKind}
                                </Badge>
                                {item.bars && (
                                  <Badge size="xs" variant="outline" color="gray">
                                    小节 {String(item.bars)}
                                  </Badge>
                                )}
                                {rawPriority && (
                                  <Badge size="xs" variant="dot" color="gray">
                                    优先级：{REVIEW_PRIORITY_LABELS[rawPriority] ?? rawPriority}
                                  </Badge>
                                )}
                              </Group>
                              <strong>{String(item.question ?? item.title ?? item.message ?? item.reason ?? `第 ${i + 1} 项`)}</strong>
                              {item.evidence && (
                                <small>
                                  {String(item.evidence)}
                                  {Array.isArray(item.options) ? ` · ${item.options.length} 个可选处理` : ''}
                                </small>
                              )}
                            </div>
                          )
                        })}
                      </Stack>
                    </ScrollArea.Autosize>
                  )}
                </>
              )}

              {/* Tab 2: Measure Quality & Repair Candidates */}
              {sideTab === 'quality' && (
                <>
                  {!qualityBundle && (
                    <div className="empty-note">
                      <IconSparkles size={22} />
                      <span>{qualityFailed ? '诊断线程不可用，请重新打开整理页。' : activeMidi?.notes.length ? '正在分析小节质量…' : '暂无可分析的 MIDI 音符'}</span>
                    </div>
                  )}
                  {qualityBundle && (
                    <div className="pmc-side-panel">
                      <div className="pmc-risk-summary">
                        <Badge size="xs" variant="light" color="red">高 {qualityBundle.report.summary.highRisk}</Badge>
                        <Badge size="xs" variant="light" color="orange">中 {qualityBundle.report.summary.mediumRisk}</Badge>
                        <Badge size="xs" variant="light" color="gray">低 {qualityBundle.report.summary.lowRisk}</Badge>
                        <span className="pmc-risk-total">共 {qualityBundle.report.summary.totalIssues} 项</span>
                      </div>
                      {qualityBundle.flagged.length === 0 ? (
                        <div className="empty-note">
                          <IconCheck size={22} />
                          <span>全部 {qualityBundle.report.summary.totalMeasures} 小节通过三维度检验。</span>
                        </div>
                      ) : (
                        <ScrollArea.Autosize mah={410} type="auto" mt="xs">
                          <Stack gap="xs">
                            {qualityBundle.flagged.slice(0, 60).map((m) => {
                              const meta = RISK_META[m.risk]
                              const isOpen = expandedMeasure === m.measure
                              const routed = qualityBundle.routedByMeasure.get(m.measure) ?? []
                              return (
                                <div className="review-item pmc-quality-card" key={m.measure}>
                                  <button
                                    type="button"
                                    className="pmc-quality-trigger"
                                    onClick={() => {
                                      setExpandedMeasure(isOpen ? null : m.measure)
                                      if (!isOpen) focusRangeInRoll(resolveMeasureRange(m.measure, m.issues), false)
                                    }}
                                  >
                                    <Group gap={6} wrap="wrap">
                                      <Badge size="xs" variant="light" color={meta.color}>
                                        第 {m.measure} 小节 · {meta.label}
                                      </Badge>
                                      <span className="pmc-dim-scores">
                                        可弹 {m.scores.playability ?? '-'} · 自然 {m.scores.naturalness ?? '-'}
                                        {m.scores.notation !== null ? ` · 记谱 ${m.scores.notation}` : ''}
                                      </span>
                                    </Group>
                                    <IconChevronDown size={14} className={isOpen ? 'is-open' : ''} />
                                  </button>
                                  <div className="pmc-issue-list">
                                    {m.issues.map((issue, idx) => (
                                      <div key={`${issue.code}-${idx}`} className="pmc-issue-line">
                                        <strong>{issue.reason}</strong>
                                        <small>{issue.suggestedReview}</small>
                                      </div>
                                    ))}
                                  </div>
                                  <Group gap={6} mt={6} wrap="wrap" className="pmc-quality-actions">
                                    <Button
                                      size="compact-xs"
                                      variant="subtle"
                                      color="felt"
                                      leftSection={<IconPlayerPlay size={12} />}
                                      onClick={() => focusRangeInRoll(resolveMeasureRange(m.measure, m.issues), true)}
                                    >
                                      试听本小节
                                    </Button>
                                    {quickFixesForIssues(m.issues).map((fix) =>
                                      fix.active ? (
                                        <Badge key={fix.id} size="xs" variant="light" color="teal">已启用：{fix.label}</Badge>
                                      ) : (
                                        <Button
                                          key={fix.id}
                                          size="compact-xs"
                                          variant="light"
                                          color="brass"
                                          leftSection={<IconWand size={12} />}
                                          onClick={fix.apply}
                                        >
                                          一键开启{fix.label}
                                        </Button>
                                      ),
                                    )}
                                  </Group>
                                  {isOpen && !qualityBundle.routedByMeasure.has(m.measure) && (
                                    <small>{qualityFailed ? '无法生成建议' : '正在分析本小节的修复建议…'}</small>
                                  )}
                                  {isOpen && routed.length > 0 && (
                                    <div className="pmc-repair-box">
                                      {routed.map((r, rIdx) => (
                                        <div key={`${r.issue.code}-${rIdx}`} className="pmc-repair-group">
                                          <small className="pmc-repair-when">保留参考：{r.strategy.whenKeep}</small>
                                          <div className="pmc-candidate-list">
                                            {r.candidates.slice(0, 4).map((cand, cIdx) => (
                                              <div key={cIdx} className="pmc-candidate-row">
                                                <span>{cand.label}</span>
                                                {cand.metrics && (
                                                  <Badge size="xs" variant="dot" color={cand.metrics.playable ? 'teal' : 'orange'}>
                                                    {cand.metrics.playable ? '可弹' : '偏难'}
                                                    {cand.metrics.widestSpan !== null ? ` · 跨${cand.metrics.widestSpan}` : ''}
                                                  </Badge>
                                                )}
                                              </div>
                                            ))}
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )
                            })}
                          </Stack>
                        </ScrollArea.Autosize>
                      )}
                    </div>
                  )}
                </>
              )}

              {/* Tab 3: Chord Progression */}
              {sideTab === 'chords' && (
                <>
                  {chordSegments.length === 0 ? (
                    <div className="empty-note">
                      <IconMusic size={22} />
                      <span>{pending ? '正在分析和弦…' : failed ? '和弦分析失败，请重新载入项目' : '暂无可识别的和弦进行'}</span>
                    </div>
                  ) : (
                    <div className="pmc-side-panel">
                      <Text size="xs" c="dimmed" mb="xs">
                        共识别 {chordSegments.length} 段和弦（Magenta HMM + 踏板延音模型）
                      </Text>
                      <ScrollArea.Autosize mah={415} type="auto">
                        <div className="pmc-chord-grid">
                          {chordSegments.slice(0, 120).map((seg, idx) => (
                            <button
                              type="button"
                              className="pmc-chord-pill is-clickable"
                              key={`${seg.startTick}-${idx}`}
                              title={seg.candidates.length > 1 ? `点击定位并试听 · 备选：${seg.candidates.join(' / ')}` : '点击定位到卷帘'}
                              onClick={() => focusRangeInRoll({ start: seg.start, end: Math.max(seg.start + 0.5, seg.end), label: `${seg.name} (M${seg.bar})` }, false)}
                            >
                              <span className="pmc-chord-pos">
                                M{seg.bar}·B{seg.beat.toFixed(0)}
                              </span>
                              <strong>{seg.name}</strong>
                              {seg.bass && <small>低音 {seg.bass}</small>}
                            </button>
                          ))}
                        </div>
                      </ScrollArea.Autosize>
                    </div>
                  )}
                </>
              )}
            </Paper>

            {/* Structured Summary Card */}
            <Paper radius="md" p="lg" className="review-side-card">
              <Group justify="space-between" className="panel-title-row">
                <h3>结构化结果</h3>
                {duet ? (
                  <Badge color="teal" variant="light" size="sm">乐谱已生成</Badge>
                ) : (
                  <Button
                    size="xs"
                    color="felt"
                    loading={busy}
                    disabled={!duetReady}
                    title={duetReady ? undefined : '请先下载 DuET'}
                    onClick={onRunDuet}
                    leftSection={<IconSparkles size={14} />}
                  >
                    运行 DuET FP32
                  </Button>
                )}
              </Group>
              <div className="stat-list">
                <div><span>输入音符</span><strong className="mono">{raw?.notes.length ?? 0}</strong></div>
                <div><span>当前输出</span><strong className="mono">{playback?.notes.length ?? 0}</strong></div>
                <div><span>拍点帧</span><strong className="mono">{duet?.frames.length ?? 0}</strong></div>
                <div><span>DuET 复核</span><strong className="mono">{duet?.review.length ?? 0}</strong></div>
              </div>
              {anyCleanupRulesActive && report && (
                <div className="cleanup-report pmc-summary-chips">
                  <span>过短 {report.removedTooShort}</span>
                  <span>过轻 {report.removedTooQuiet}</span>
                  <span>轻短 {report.removedSoftShort}</span>
                  <span>半音 {report.removedSemitonePairs}</span>
                  <span>可弹 {report.removedUnplayable}</span>
                  <span>裁剪 {report.trimmedOverlaps}</span>
                  {(report.glissFilledNotes ?? 0) > 0 && <span>滑音补键 {report.glissFilledNotes}</span>}
                </div>
              )}
            </Paper>
          </aside>
        </div>
      </div>
    </div>
  )
}
