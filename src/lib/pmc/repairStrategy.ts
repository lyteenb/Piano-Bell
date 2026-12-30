import { buildMidiTimeline, collectSplitNotes, groupNotes, type SplitNote } from '../handSplit.ts'
import type { HandSplitOptions, MidiNoteEvent, ParsedMidi } from '../types.ts'
import { MQ_MAX_HAND_SPAN, MQ_MAX_NOTES_PER_HAND, pitchToName, type MeasureQualityReport, type QualityIssue } from './measureQuality.ts'

export type RepairActionKind =
  | 'keep'
  | 'delete'
  | 'octave'
  | 'semitone'
  | 'add_octave'
  | 'move_hand'
  | 'notation'
  | 'simplify'

export interface RepairStrategySpec {
  meaning: string
  actions: RepairActionKind[]
  whenKeep: string
}

export interface RepairCandidateMetrics {
  playable: boolean
  widestSpan: number | null
  maxLeap: number
  patternMatch: number
  pcSupport: number
}

export interface RepairCandidate {
  action: RepairActionKind
  label: string
  targetPitch?: string
  newPitch?: string
  metrics: RepairCandidateMetrics | null
}

export interface RoutedQualityIssue {
  measure: number
  issue: QualityIssue
  strategy: RepairStrategySpec
  candidates: RepairCandidate[]
}

const CONTEXT_GROUPS = 3

export const REPAIR_STRATEGIES: Record<string, RepairStrategySpec> = {
  unplayable_onset_group: {
    meaning: '单次齐奏超过双手极限（每手 >4 音或跨度 >12 半音）',
    actions: ['keep', 'delete', 'move_hand', 'simplify'],
    whenKeep: '确实为四手联弹、双钢琴或带滚奏琶音的大和弦时保留',
  },
  dense_chord: {
    meaning: '7 音以上密集齐奏和弦',
    actions: ['keep', 'delete', 'simplify'],
    whenKeep: '强奏高潮满和弦且双手可达时保留',
  },
  wide_hand_span: {
    meaning: '5 音以上且单手跨度 ≥10 半音',
    actions: ['keep', 'move_hand', 'simplify'],
    whenKeep: '演奏者可跨十度或通过轻滚奏完成时保留',
  },
  sustained_overlap: {
    meaning: '延音导致的跨起音按键重叠',
    actions: ['keep', 'notation'],
    whenKeep: '开启「延音重叠裁剪」或保留踏板延音听感即可',
  },
  fast_parallel_double_stops: {
    meaning: '连续快速平行五度 / 八度双音',
    actions: ['keep', 'delete', 'simplify'],
    whenKeep: '原曲确为快速八度推进段落时保留',
  },
  fast_hand_shift: {
    meaning: '单手短时间内大跳 ≥12 半音',
    actions: ['keep', 'move_hand'],
    whenKeep: '确认左右手分工合理且非跨手误分时保留',
  },
  rapid_chord_changes: {
    meaning: '单小节内频繁切换多个三音以上和弦',
    actions: ['keep', 'simplify'],
    whenKeep: '快节奏柱式和弦伴奏段落保留',
  },
  unusual_chord_spacing: {
    meaning: '四音和弦呈中间宽空洞分布，疑似混入杂音',
    actions: ['keep', 'delete', 'octave'],
    whenKeep: '原和声确为开放排列（如双音伴奏+双音旋律）时保留',
  },
  suspected_missing_octave_note: {
    meaning: '连续八度跑动中间突然变成单音，疑似漏检八度伴音',
    actions: ['keep', 'add_octave'],
    whenKeep: '原曲此处刻意弱化或单音收尾时保留',
  },
  melodic_doubling: {
    meaning: '单音旋律线中偶发 1 拍双音',
    actions: ['keep', 'delete'],
    whenKeep: '原曲此处确实带和声倚音或双音强调时保留',
  },
  single_note_semitone_shift: {
    meaning: '重复和弦中有 1 个音突然偏移半音',
    actions: ['keep', 'semitone', 'delete'],
    whenKeep: '确为半音经过音或离调色彩音时保留',
  },
  semitone_dyad_candidate: {
    meaning: '相邻小二度/大二度齐奏，疑似半音误检',
    actions: ['keep', 'delete', 'semitone'],
    whenKeep: '确为挂留音、二度和声或半音撞音效果时保留',
  },
  octave_run_single_note: {
    meaning: '八度织体旁出现孤立单音',
    actions: ['keep', 'add_octave', 'delete'],
    whenKeep: '原曲为单音过渡句时保留',
  },
  octave_run_thickened: {
    meaning: '连续八度中多出一个附加音',
    actions: ['keep', 'delete'],
    whenKeep: '原曲在八度内加入了三度/五度填充音时保留',
  },
  fast_short_burst_candidate: {
    meaning: '极短时间内的连续快速单音串',
    actions: ['keep', 'delete'],
    whenKeep: '确为真实装饰音、颤音或快速经过句时保留',
  },
  octave_pattern_outlier: {
    meaning: '双音中有一音远离邻近织体 ≥12 半音',
    actions: ['keep', 'octave', 'delete', 'move_hand'],
    whenKeep: '确为高低音区大跨度呼应时保留',
  },
  extra_voices: {
    meaning: '单一谱表内拆分出 ≥3 个声部',
    actions: ['keep', 'notation'],
    whenKeep: '复调多声部写作时保留，否则建议开启重叠裁剪后重新排版',
  },
  rare_extra_voice: {
    meaning: '单小节临时出现罕见副声部',
    actions: ['keep', 'notation'],
    whenKeep: '确有局部声部保持音时保留',
  },
  short_rest_clutter: {
    meaning: '单小节内细碎短休止符过多',
    actions: ['keep', 'notation'],
    whenKeep: '快节奏切分或断奏段落保留',
  },
  grace_note_cluster: {
    meaning: '小节内出现多个装饰音',
    actions: ['keep', 'notation'],
    whenKeep: '确为倚音/回音段落保留',
  },
  extreme_staff_register: {
    meaning: '音符大幅越过所在谱表舒适音区',
    actions: ['keep', 'move_hand', 'notation'],
    whenKeep: '确为交错手演奏时保留',
  },
}

const ACTION_LABELS: Record<RepairActionKind, string> = {
  keep: '保留原样',
  delete: '移除疑似多余音',
  octave: '八度修正',
  semitone: '半音修正',
  add_octave: '补回八度伴音',
  move_hand: '调整左右手归属',
  notation: '仅记谱/裁剪处理',
  simplify: '可弹精简取舍',
}

function bestSplitSpan(pitches: number[]): number | null {
  const sorted = [...pitches].sort((a, b) => a - b)
  let best: number | null = null
  for (let cut = 0; cut <= sorted.length; cut++) {
    const l = sorted.slice(0, cut)
    const r = sorted.slice(cut)
    if (l.length > MQ_MAX_NOTES_PER_HAND || r.length > MQ_MAX_NOTES_PER_HAND) continue
    const ls = l.length > 1 ? l[l.length - 1] - l[0] : 0
    const rs = r.length > 1 ? r[r.length - 1] - r[0] : 0
    if (ls > MQ_MAX_HAND_SPAN || rs > MQ_MAX_HAND_SPAN) continue
    const w = Math.max(ls, rs)
    if (best === null || w < best) best = w
  }
  return best
}

function jaccard(a: Set<number>, b: Set<number>): number {
  if (!a.size && !b.size) return 1
  let inter = 0
  for (const v of a) if (b.has(v)) inter++
  return inter / (a.size + b.size - inter)
}

function computeMetrics(
  pitches: number[],
  previous: SplitNote[][],
  following: SplitNote[][],
  support: Set<number>,
): RepairCandidateMetrics {
  const widestSpan = bestSplitSpan(pitches)
  const neighbors = [...previous.slice(-1), ...following.slice(0, 1)]
  let maxLeap = 0
  for (const g of neighbors) {
    const np = g.map((n) => n.pitch)
    for (const p of pitches) {
      const dist = Math.min(...np.map((v) => Math.abs(p - v)))
      if (dist > maxLeap) maxLeap = dist
    }
  }
  const curPcs = new Set(pitches.map((p) => ((p % 12) + 12) % 12))
  let bestMatch = 0
  for (const g of [...previous, ...following]) {
    const m = jaccard(curPcs, new Set(g.map((n) => ((n.pitch % 12) + 12) % 12)))
    if (m > bestMatch) bestMatch = m
  }
  const supported = pitches.length
    ? pitches.filter((p) => support.has(((p % 12) + 12) % 12)).length / pitches.length
    : 1
  return {
    playable: widestSpan !== null,
    widestSpan,
    maxLeap,
    patternMatch: Math.round(bestMatch * 100) / 100,
    pcSupport: Math.round(supported * 100) / 100,
  }
}

/** Deterministic read-only repair routing synced with upstream repair_strategy.py. */
export function createRepairRouter(
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'>,
  inputNotes: MidiNoteEvent[],
  handSplit: HandSplitOptions,
  report: MeasureQualityReport,
) {
  const timeline = buildMidiTimeline(midi)
  const groups = groupNotes(collectSplitNotes(inputNotes, timeline), handSplit)
  const barTicks = Math.max(1, Math.round(timeline.ppq * report.beatsPerBar))
  const byTick = new Map<number, number>()
  groups.forEach((group, i) => {
    for (const sn of group) if (!byTick.has(sn.startTicks)) byTick.set(sn.startTicks, i)
  })
  const locateGroup = (issue: QualityIssue): number | null => {
    let first = Infinity
    for (const note of issue.notes) first = Math.min(first, byTick.get(note.startTick) ?? Infinity)
    return Number.isFinite(first) ? first : null
  }
  return (measures = report.measures) => {
    const out: RoutedQualityIssue[] = []
    for (const m of measures) {
      for (const issue of m.issues) {
        const strategy = REPAIR_STRATEGIES[issue.code] ?? {
          meaning: issue.reason,
          actions: ['keep'] as RepairActionKind[],
          whenKeep: '结合原音频核对无误则保留',
        }
        const gIdx = locateGroup(issue)
        const candidates: RepairCandidate[] = []
        if (gIdx !== null) {
          const group = groups[gIdx]
          const prev = groups.slice(Math.max(0, gIdx - CONTEXT_GROUPS), gIdx)
          const next = groups.slice(gIdx + 1, gIdx + 1 + CONTEXT_GROUPS)
          const start = group[0].startTicks
          const support = new Set<number>()
          let lo = gIdx
          while (lo > 0 && groups[lo - 1][0].startTicks >= start - barTicks) lo--
          for (let i = lo; i < groups.length && groups[i][0].startTicks <= start + barTicks; i++) {
            if (i !== gIdx) for (const sn of groups[i]) support.add(((sn.pitch % 12) + 12) % 12)
          }
          const base = group.map((n) => n.pitch)
          if (strategy.actions.includes('keep')) {
            candidates.push({
              action: 'keep',
              label: ACTION_LABELS.keep,
              metrics: computeMetrics(base, prev, next, support),
            })
          }
          const sorted = [...group].sort((a, b) => a.pitch - b.pitch)
          for (const sn of sorted) {
            const rest = base.filter((_, idx) => idx !== base.indexOf(sn.pitch))
            if (strategy.actions.includes('delete')) {
              candidates.push({
                action: 'delete',
                label: `移除 ${pitchToName(sn.pitch)}`,
                targetPitch: pitchToName(sn.pitch),
                metrics: computeMetrics(rest, prev, next, support),
              })
            }
            if (strategy.actions.includes('octave')) {
              for (const shift of [-12, 12]) {
                const np = sn.pitch + shift
                if (np >= 21 && np <= 108 && !base.includes(np)) {
                  candidates.push({
                    action: 'octave',
                    label: `${pitchToName(sn.pitch)} → ${pitchToName(np)}`,
                    targetPitch: pitchToName(sn.pitch),
                    newPitch: pitchToName(np),
                    metrics: computeMetrics([...rest, np], prev, next, support),
                  })
                }
              }
            }
            if (strategy.actions.includes('semitone')) {
              for (const shift of [-1, 1]) {
                const np = sn.pitch + shift
                if (np >= 21 && np <= 108 && !base.includes(np)) {
                  candidates.push({
                    action: 'semitone',
                    label: `${pitchToName(sn.pitch)} → ${pitchToName(np)}`,
                    targetPitch: pitchToName(sn.pitch),
                    newPitch: pitchToName(np),
                    metrics: computeMetrics([...rest, np], prev, next, support),
                  })
                }
              }
            }
          }
          if (strategy.actions.includes('add_octave')) {
            for (const sn of sorted) {
              for (const shift of [-12, 12]) {
                const partner = sn.pitch + shift
                if (partner >= 21 && partner <= 108 && !base.includes(partner)) {
                  candidates.push({
                    action: 'add_octave',
                    label: `补音 ${pitchToName(partner)}`,
                    targetPitch: pitchToName(sn.pitch),
                    newPitch: pitchToName(partner),
                    metrics: computeMetrics([...base, partner], prev, next, support),
                  })
                }
              }
            }
          }
          for (const kind of ['move_hand', 'notation', 'simplify'] as const) {
            if (strategy.actions.includes(kind)) {
              candidates.push({ action: kind, label: ACTION_LABELS[kind], metrics: null })
            }
          }
        } else {
          for (const kind of strategy.actions) {
            candidates.push({ action: kind, label: ACTION_LABELS[kind], metrics: null })
          }
        }
        out.push({ measure: m.measure, issue, strategy, candidates })
      }
    }
    return out
  }
}

export function routeQualityRepairs(...args: Parameters<typeof createRepairRouter>): RoutedQualityIssue[] {
  return createRepairRouter(...args)()
}
