import { buildMidiTimeline, collectSplitNotes, groupNotes, HAND_CHANNELS, type SplitNote } from '../handSplit.ts'
import type { HandSplitOptions, MidiNoteEvent, ParsedMidi } from '../types.ts'
import { barBeatsOfMidi } from './meter.ts'

export const MQ_MAX_NOTES_PER_HAND = 4
export const MQ_MAX_HAND_SPAN = 12
export const MQ_FAST_ONSET_SECONDS = 0.4
export const MQ_HAND_SHIFT_SECONDS = 0.35
export const MQ_OUTER_SHIFT_SEMITONES = 12
export const MQ_SUSTAINED_OVERLAP_MIN = 2
export const MQ_REPEATED_CHORD_WINDOW_BEATS = 1.5
export const MQ_OCTAVE_RUN_WINDOW_SECONDS = 0.45
export const MQ_GAPPED_CHORD_MIN_MIDDLE = 4

export type QualityDimension = 'playability' | 'naturalness' | 'notation'
export type RiskLevel = 'none' | 'low' | 'medium' | 'high'

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const
export function pitchToName(pitch: number): string {
  return `${NOTE_NAMES[((pitch % 12) + 12) % 12]}${Math.floor(pitch / 12) - 1}`
}

const HAND_LABELS: Record<number, string> = {
  [HAND_CHANNELS.right]: '右手',
  [HAND_CHANNELS.second_right]: '第二右手',
  [HAND_CHANNELS.left]: '左手',
  [HAND_CHANNELS.second_left]: '第二左手',
}

export interface QualityNoteRef {
  pitch: number
  name: string
  startTick: number
  velocity: number
  channel: number
  hand: string
}

export interface QualityIssue {
  dimension: QualityDimension
  code: string
  weight: number
  reason: string
  suggestedReview: string
  beat: number | null
  timeSeconds: number | null
  notes: QualityNoteRef[]
}

export interface MeasureQualityItem {
  measure: number
  onsets: number
  notes: number
  scores: Record<QualityDimension, number | null>
  riskScore: number
  risk: RiskLevel
  issues: QualityIssue[]
}

export interface MeasureQualityReport {
  beatsPerBar: number
  ppq: number
  hasNotation: boolean
  measures: MeasureQualityItem[]
  summary: {
    totalMeasures: number
    highRisk: number
    mediumRisk: number
    lowRisk: number
    totalIssues: number
  }
}

function riskLevel(score: number): RiskLevel {
  if (score >= 60) return 'high'
  if (score >= 30) return 'medium'
  if (score > 0) return 'low'
  return 'none'
}

function bestTwoHandSplit(pitches: number[]): { widest: number; cut: number } | null {
  const sorted = [...pitches].sort((a, b) => a - b)
  let best: { widest: number; cut: number } | null = null
  for (let cut = 0; cut <= sorted.length; cut++) {
    const left = sorted.slice(0, cut)
    const right = sorted.slice(cut)
    if (left.length > MQ_MAX_NOTES_PER_HAND || right.length > MQ_MAX_NOTES_PER_HAND) continue
    const lSpan = left.length > 1 ? left[left.length - 1] - left[0] : 0
    const rSpan = right.length > 1 ? right[right.length - 1] - right[0] : 0
    if (lSpan > MQ_MAX_HAND_SPAN || rSpan > MQ_MAX_HAND_SPAN) continue
    const widest = Math.max(lSpan, rSpan)
    if (!best || widest < best.widest) best = { widest, cut }
  }
  return best
}

function octavePairs(pitches: number[]): Array<[number, number]> {
  const unique = Array.from(new Set(pitches)).sort((a, b) => a - b)
  const set = new Set(unique)
  const pairs: Array<[number, number]> = []
  for (const p of unique) if (set.has(p + 12)) pairs.push([p, p + 12])
  return pairs
}

function groupRefs(group: SplitNote[]): QualityNoteRef[] {
  return [...group]
    .sort((a, b) => a.pitch - b.pitch)
    .map((sn) => ({
      pitch: sn.pitch,
      name: pitchToName(sn.pitch),
      startTick: sn.startTicks,
      velocity: sn.source.velocity,
      channel: sn.source.channel,
      hand: HAND_LABELS[sn.source.channel] ?? `通道 ${sn.source.channel + 1}`,
    }))
}

function scoreMeasure(m: MeasureQualityItem, hasNotation: boolean): void {
  const byDim: Record<QualityDimension, number[]> = { playability: [], naturalness: [], notation: [] }
  for (const iss of m.issues) {
    if (iss.weight > 0) byDim[iss.dimension].push(iss.weight)
  }
  for (const dim of ['playability', 'naturalness', 'notation'] as const) {
    const vals = byDim[dim]
    if (vals.length) {
      m.scores[dim] = Math.min(100, Math.max(...vals) + 5 * (vals.length - 1))
    } else if (dim === 'notation' && !hasNotation) {
      m.scores[dim] = null
    } else {
      m.scores[dim] = 0
    }
  }
  const avail = (['playability', 'naturalness', 'notation'] as const)
    .map((d) => m.scores[d])
    .filter((v): v is number => v !== null)
  m.riskScore = avail.length ? Math.max(...avail) : 0
  m.risk = riskLevel(m.riskScore)
}

/** Lightweight regex-based MusicXML notation quality scan (works identically in browser & Node). */
function analyzeMusicXmlNotation(musicxml: string): Map<number, QualityIssue[]> {
  const byMeasure = new Map<number, QualityIssue[]>()
  const measureRegex = /<measure\b[^>]*number="(\d+)"[^>]*>([\s\S]*?)<\/measure>/g
  let match: RegExpExecArray | null
  let totalMeasures = 0
  const parsed: Array<{
    num: number
    notes: Array<{ staff: string; voice: string; type: string; grace: boolean; tie: string[]; pitch: number | null; chord: boolean }>
    rests: Array<{ type: string }>
  }> = []

  const stepPc: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
  while ((match = measureRegex.exec(musicxml)) !== null) {
    totalMeasures++
    const num = Number.parseInt(match[1], 10)
    const body = match[2]
    const notes: typeof parsed[number]['notes'] = []
    const rests: Array<{ type: string }> = []
    const noteRegex = /<note\b[^>]*>([\s\S]*?)<\/note>/g
    let nm: RegExpExecArray | null
    while ((nm = noteRegex.exec(body)) !== null) {
      const nb = nm[1]
      const type = /<type>([^<]+)<\/type>/.exec(nb)?.[1] ?? ''
      if (/<rest\b/.test(nb)) {
        rests.push({ type })
        continue
      }
      const staff = /<staff>([^<]+)<\/staff>/.exec(nb)?.[1] ?? '1'
      const voice = /<voice>([^<]+)<\/voice>/.exec(nb)?.[1] ?? '1'
      const grace = /<grace\b/.test(nb)
      const chord = /<chord\b/.test(nb)
      const ties: string[] = []
      const tieRe = /<tie\b[^>]*type="([^"]+)"/g
      let tm: RegExpExecArray | null
      while ((tm = tieRe.exec(nb)) !== null) ties.push(tm[1])
      let pitch: number | null = null
      const step = /<step>([A-G])<\/step>/.exec(nb)?.[1]
      const oct = /<octave>(-?\d+)<\/octave>/.exec(nb)?.[1]
      if (step && oct) {
        const alter = Number.parseInt(/<alter>(-?\d+)<\/alter>/.exec(nb)?.[1] ?? '0', 10)
        pitch = (Number.parseInt(oct, 10) + 1) * 12 + stepPc[step] + alter
      }
      notes.push({ staff, voice, type, grace, tie: ties, pitch, chord })
    }
    parsed.push({ num, notes, rests })
  }

  const voiceMeasures = new Map<string, number>()
  for (const m of parsed) {
    const seen = new Set<string>()
    for (const n of m.notes) seen.add(`${n.staff}:${n.voice}`)
    for (const k of seen) voiceMeasures.set(k, (voiceMeasures.get(k) ?? 0) + 1)
  }
  const rareLimit = Math.max(2, Math.floor(totalMeasures * 0.03))
  const shortRestSet = new Set(['16th', '32nd', '64th'])

  for (const m of parsed) {
    const issues: QualityIssue[] = []
    const voicesByStaff = new Map<string, Set<string>>()
    let graceCount = 0
    let extremeReg = 0
    for (const n of m.notes) {
      const set = voicesByStaff.get(n.staff) ?? new Set<string>()
      set.add(n.voice)
      voicesByStaff.set(n.staff, set)
      if (n.grace) graceCount++
      if (n.pitch !== null && ((n.staff === '1' && n.pitch < 52) || (n.staff === '2' && n.pitch > 69))) {
        extremeReg++
      }
    }
    for (const [staff, voices] of voicesByStaff.entries()) {
      if (voices.size >= 3) {
        issues.push({
          dimension: 'notation',
          code: 'extra_voices',
          weight: 30,
          reason: `第 ${staff === '1' ? '高音' : '低音'}谱表出现 ${voices.size} 个声部，建议核对是否有多余拆分声部。`,
          suggestedReview: '仅记谱问题',
          beat: null,
          timeSeconds: null,
          notes: [],
        })
      } else if (voices.size === 2) {
        const rare = [...voices].some((v) => (voiceMeasures.get(`${staff}:${v}`) ?? 0) <= rareLimit)
        if (rare) {
          issues.push({
            dimension: 'notation',
            code: 'rare_extra_voice',
            weight: 20,
            reason: `第 ${staff === '1' ? '高音' : '低音'}谱表临时出现罕见副声部，建议核对时值重叠。`,
            suggestedReview: '仅记谱问题',
            beat: null,
            timeSeconds: null,
            notes: [],
          })
        }
      }
    }
    const shortRests = m.rests.filter((r) => shortRestSet.has(r.type)).length
    if (shortRests >= 3) {
      issues.push({
        dimension: 'notation',
        code: 'short_rest_clutter',
        weight: 25,
        reason: `本小节包含 ${shortRests} 个极短休止符（16/32/64 分），可能存在细碎截断。`,
        suggestedReview: '仅记谱问题',
        beat: null,
        timeSeconds: null,
        notes: [],
      })
    }
    if (graceCount >= 2) {
      issues.push({
        dimension: 'notation',
        code: 'grace_note_cluster',
        weight: 20,
        reason: `本小节出现 ${graceCount} 个装饰音，建议确认是否为错位起音。`,
        suggestedReview: '仅记谱问题',
        beat: null,
        timeSeconds: null,
        notes: [],
      })
    }
    if (extremeReg >= 2) {
      issues.push({
        dimension: 'notation',
        code: 'extreme_staff_register',
        weight: 20,
        reason: `本小节有 ${extremeReg} 个跨谱表极端音区音符，建议核对左右手谱表归属。`,
        suggestedReview: '仅记谱问题',
        beat: null,
        timeSeconds: null,
        notes: [],
      })
    }
    if (issues.length) byMeasure.set(m.num, issues)
  }
  return byMeasure
}

/** Read-only per-measure quality analysis synced with upstream measure_quality.py. */
export function analyzeMeasureQuality(
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'>,
  inputNotes: MidiNoteEvent[],
  handSplit: HandSplitOptions,
  musicxml?: string | null,
): MeasureQualityReport {
  const timeline = buildMidiTimeline(midi)
  const beatsPerBar = barBeatsOfMidi(midi)
  const barTicks = Math.max(1, Math.round(timeline.ppq * beatsPerBar))
  const snapTicks = Math.round(timeline.ppq / 16)
  const splitNotes = collectSplitNotes(inputNotes, timeline)
  const groups = groupNotes(splitNotes, handSplit)

  const measureOf = (tick: number) => {
    const snapped = Math.round(tick / barTicks) * barTicks
    const effective = Math.abs(tick - snapped) <= snapTicks ? snapped : tick
    return Math.floor(Math.max(0, effective) / barTicks) + 1
  }
  const beatInBar = (tick: number) => {
    const m = measureOf(tick)
    const rel = Math.max(0, tick - (m - 1) * barTicks)
    return Math.round(((rel / timeline.ppq) + 1) * 100) / 100
  }

  const measureMap = new Map<number, MeasureQualityItem>()
  const groupsByMeasure = new Map<number, SplitNote[][]>()
  const getMeasure = (num: number): MeasureQualityItem => {
    let m = measureMap.get(num)
    if (!m) {
      m = {
        measure: num,
        onsets: 0,
        notes: 0,
        scores: { playability: 0, naturalness: 0, notation: null },
        riskScore: 0,
        risk: 'none',
        issues: [],
      }
      measureMap.set(num, m)
    }
    return m
  }

  // 1. Per-onset-group checks
  for (const group of groups) {
    const mNum = measureOf(group[0].startTicks)
    const m = getMeasure(mNum)
    m.onsets++
    m.notes += group.length
    const list = groupsByMeasure.get(mNum) ?? []
    list.push(group)
    groupsByMeasure.set(mNum, list)

    const pitches = group.map((n) => n.pitch).sort((a, b) => a - b)
    const beat = beatInBar(group[0].startTicks)
    const sec = group[0].startSeconds
    const refs = groupRefs(group)
    const split = bestTwoHandSplit(pitches)
    if (!split) {
      m.issues.push({
        dimension: 'playability',
        code: 'unplayable_onset_group',
        weight: 65,
        reason: `${pitches.length} 个同时起音无法分入双手（每手 ≤${MQ_MAX_NOTES_PER_HAND} 音、≤${MQ_MAX_HAND_SPAN} 半音）。`,
        suggestedReview: '演奏困难',
        beat,
        timeSeconds: sec,
        notes: refs,
      })
    } else if (pitches.length >= 7) {
      m.issues.push({
        dimension: 'playability',
        code: 'dense_chord',
        weight: 15,
        reason: `${pitches.length} 音齐奏，最佳双手分配为 ${split.cut}+${pitches.length - split.cut}（最大跨度 ${split.widest} 半音）。`,
        suggestedReview: '演奏困难',
        beat,
        timeSeconds: sec,
        notes: refs,
      })
    } else if (pitches.length >= 5 && split.widest >= 10) {
      m.issues.push({
        dimension: 'playability',
        code: 'wide_hand_span',
        weight: 10,
        reason: `${pitches.length} 音齐奏最佳分配仍需 ${split.widest} 半音手跨度。`,
        suggestedReview: '演奏困难',
        beat,
        timeSeconds: sec,
        notes: refs,
      })
    }

    if (pitches.length === 4) {
      const g0 = pitches[1] - pitches[0]
      const g1 = pitches[2] - pitches[1]
      const g2 = pitches[3] - pitches[2]
      if (g0 <= 4 && g2 <= 4 && g1 >= MQ_GAPPED_CHORD_MIN_MIDDLE && g1 <= 8 && g1 > g0 && g1 > g2 && g1 - Math.max(g0, g2) >= 1) {
        m.issues.push({
          dimension: 'naturalness',
          code: 'unusual_chord_spacing',
          weight: 45,
          reason: `四音和弦 ${pitches.map(pitchToName).join(' ')} 呈中间空洞排列（音程 ${g0}/${g1}/${g2}），请核对是否有多余音。`,
          suggestedReview: '疑似多余音',
          beat,
          timeSeconds: sec,
          notes: refs,
        })
      }
    }
  }

  // 2. Sustained overlap per measure
  for (const [mNum, mGroups] of groupsByMeasure.entries()) {
    let maxOnset = 0
    const evs: Array<[number, number]> = []
    for (const g of mGroups) {
      if (g.length > maxOnset) maxOnset = g.length
      for (const sn of g) {
        evs.push([sn.source.start, 1], [Math.max(sn.source.start, sn.source.end), -1])
      }
    }
    evs.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    let held = 0
    let maxHeld = 0
    for (const [, d] of evs) {
      held += d
      if (held > maxHeld) maxHeld = held
    }
    if (maxHeld - maxOnset >= MQ_SUSTAINED_OVERLAP_MIN) {
      getMeasure(mNum).issues.push({
        dimension: 'playability',
        code: 'sustained_overlap',
        weight: 0,
        reason: `跨起音延音重叠（同时按住 ${maxHeld} 键 vs 单次起音 ${maxOnset} 键），多由踏板或音长造成。`,
        suggestedReview: '仅记谱问题',
        beat: null,
        timeSeconds: null,
        notes: [],
      })
    }
  }

  // 3. Cross-group detectors (octave run breaks, fast double stops, hand shifts, melodic doubling,
  // repeated chord shifts, semitone dyads, octave singles/thickening, rapid chord changes, fast bursts, wide leaps)
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i]
    const pitches = g.map((n) => n.pitch).sort((a, b) => a - b)
    const mNum = measureOf(g[0].startTicks)
    const beat = beatInBar(g[0].startTicks)
    const sec = g[0].startSeconds
    const refs = groupRefs(g)

    // Octave run break
    if (g.length === 1 && i > 0 && i + 1 < groups.length) {
      const prev = groups[i - 1]
      const next = groups[i + 1]
      const prevPairs = octavePairs(prev.map((n) => n.pitch))
      const nextPairs = octavePairs(next.map((n) => n.pitch))
      const p = g[0].pitch
      if (prevPairs.length && nextPairs.length
        && prevPairs.some(([, hi]) => Math.abs(hi - p) <= 2)
        && nextPairs.some(([, hi]) => Math.abs(hi - p) <= 2)) {
        const gb = sec - prev[0].startSeconds
        const ga = next[0].startSeconds - sec
        if (gb > 0 && gb <= MQ_OCTAVE_RUN_WINDOW_SECONDS && ga > 0 && ga <= MQ_OCTAVE_RUN_WINDOW_SECONDS
          && Math.abs(gb - ga) <= 0.35 * Math.max(gb, ga)) {
          const partner = p - 12 >= 0 ? p - 12 : p + 12
          getMeasure(mNum).issues.push({
            dimension: 'naturalness',
            code: 'suspected_missing_octave_note',
            weight: 50,
            reason: `单音 ${pitchToName(p)} 夹在连续八度之间，疑似遗漏八度音 ${pitchToName(partner)}。`,
            suggestedReview: '疑似漏音',
            beat,
            timeSeconds: sec,
            notes: refs,
          })
        }
      }
    }

    // Melodic doubling
    if (i > 0 && i + 1 < groups.length && groups[i - 1].length === 1 && g.length === 2 && groups[i + 1].length === 1) {
      const diff = Math.abs(pitches[1] - pitches[0])
      const gb = sec - groups[i - 1][0].startSeconds
      const ga = groups[i + 1][0].startSeconds - sec
      if (diff !== 7 && diff !== 12 && gb > 0 && gb <= MQ_FAST_ONSET_SECONDS && ga > 0 && ga <= MQ_FAST_ONSET_SECONDS) {
        getMeasure(mNum).issues.push({
          dimension: 'naturalness',
          code: 'melodic_doubling',
          weight: 15,
          reason: `单音旋律线中突发双音 ${pitches.map(pitchToName).join(' / ')} 后又回到单音，请核对是否误检。`,
          suggestedReview: '疑似多余音',
          beat,
          timeSeconds: sec,
          notes: refs,
        })
      }
    }

    // Repeated chord single-note semitone shift
    if (i + 1 < groups.length && g.length >= 3 && g.length === groups[i + 1].length) {
      const nxt = groups[i + 1]
      if (nxt[0].startTicks - g[0].startTicks <= MQ_REPEATED_CHORD_WINDOW_BEATS * timeline.ppq) {
        const p2 = nxt.map((n) => n.pitch).sort((a, b) => a - b)
        const diffs = p2.map((v, k) => v - pitches[k]).filter((d) => d !== 0)
        if (diffs.length === 1 && Math.abs(diffs[0]) === 1) {
          let returns = false
          if (i + 2 < groups.length) {
            const third = groups[i + 2]
            if (third.length === g.length && third[0].startTicks - nxt[0].startTicks <= MQ_REPEATED_CHORD_WINDOW_BEATS * timeline.ppq) {
              const p3 = third.map((n) => n.pitch).sort((a, b) => a - b)
              returns = p3.every((v, k) => v === pitches[k])
            }
          }
          getMeasure(measureOf(nxt[0].startTicks)).issues.push({
            dimension: 'naturalness',
            code: 'single_note_semitone_shift',
            weight: returns ? 40 : 30,
            reason: `重复 ${g.length} 音和弦中仅有 1 个音偏移 1 半音${returns ? '且随后回到原和弦' : ''}，疑似音高识别误差。`,
            suggestedReview: '疑似音高错误',
            beat: beatInBar(nxt[0].startTicks),
            timeSeconds: nxt[0].startSeconds,
            notes: groupRefs(nxt),
          })
        }
      }
    }

    // Semitone/close dyad candidate
    if (pitches.length >= 2 && pitches.length <= 4) {
      let pair: [number, number] | null = null
      for (let k = 0; k + 1 < pitches.length; k++) {
        if (pitches[k + 1] - pitches[k] <= 2) {
          pair = [pitches[k], pitches[k + 1]]
          break
        }
      }
      if (pair) {
        const sel = g.filter((n) => n.pitch === pair![0] || n.pitch === pair![1])
        getMeasure(mNum).issues.push({
          dimension: 'naturalness',
          code: 'semitone_dyad_candidate',
          weight: 20,
          reason: `相邻小二度/大二度齐奏 ${pair.map(pitchToName).join(' / ')}，若非和声需要请核对是否半音误检。`,
          suggestedReview: '疑似音高错误',
          beat,
          timeSeconds: sec,
          notes: groupRefs(sel),
        })
      }
    }

    // Octave thickening
    if (i > 0 && pitches.length >= 3 && octavePairs(pitches).length) {
      const prev = groups[i - 1]
      if (octavePairs(prev.map((n) => n.pitch)).length && sec - prev[0].startSeconds <= MQ_OCTAVE_RUN_WINDOW_SECONDS) {
        getMeasure(mNum).issues.push({
          dimension: 'naturalness',
          code: 'octave_run_thickened',
          weight: 30,
          reason: `连续八度跑动中多出附加音（${pitches.map(pitchToName).join(' ')}），请核对是否杂音。`,
          suggestedReview: '疑似多余音',
          beat,
          timeSeconds: sec,
          notes: refs,
        })
      }
    }

    // Isolated wide leaps (2-note)
    if (pitches.length === 2) {
      const iv = pitches[1] - pitches[0]
      if (iv >= 19) {
        const nearby: number[] = []
        for (const off of [-2, -1, 1, 2]) {
          const o = i + off
          if (o >= 0 && o < groups.length) for (const n of groups[o]) nearby.push(n.pitch)
        }
        if (nearby.length) {
          const d0 = Math.min(...nearby.map((v) => Math.abs(pitches[0] - v)))
          const d1 = Math.min(...nearby.map((v) => Math.abs(pitches[1] - v)))
          const maxD = Math.max(d0, d1)
          if (maxD >= 12) {
            getMeasure(mNum).issues.push({
              dimension: 'naturalness',
              code: 'octave_pattern_outlier',
              weight: 45,
              reason: `双音 ${pitches.map(pitchToName).join(' / ')} 中有一音偏离邻近织体 ${maxD} 半音，疑似八度误判或分手异常。`,
              suggestedReview: '疑似音高错误',
              beat,
              timeSeconds: sec,
              notes: refs,
            })
          }
        }
      }
    }
  }

  // Fast parallel double stops (5ths / octaves)
  let dsRun: Array<{ group: SplitNote[]; iv: number }> = []
  const flushDs = () => {
    if (dsRun.length < 3) return
    const first = dsRun[0].group
    const iv = dsRun[0].iv
    getMeasure(measureOf(first[0].startTicks)).issues.push({
      dimension: 'playability',
      code: 'fast_parallel_double_stops',
      weight: 35,
      reason: `连续 ${dsRun.length} 组快速平行${iv === 12 ? '八度' : '五度'}双音（间隔 ≤${MQ_FAST_ONSET_SECONDS}s）。`,
      suggestedReview: '演奏困难',
      beat: beatInBar(first[0].startTicks),
      timeSeconds: first[0].startSeconds,
      notes: groupRefs(first),
    })
  }
  for (const g of groups) {
    const ps = g.map((n) => n.pitch).sort((a, b) => a - b)
    const iv = ps.length === 2 ? ps[1] - ps[0] : null
    const fast = (iv === 7 || iv === 12) && (!dsRun.length || g[0].startSeconds - dsRun[dsRun.length - 1].group[0].startSeconds <= MQ_FAST_ONSET_SECONDS)
    if (fast && dsRun.length && iv === dsRun[dsRun.length - 1].iv) dsRun.push({ group: g, iv: iv! })
    else if (fast) { flushDs(); dsRun = [{ group: g, iv: iv! }] }
    else { flushDs(); dsRun = [] }
  }
  flushDs()

  // Fast hand shifts per channel
  const prevHand = new Map<number, { low: number; high: number; sec: number }>()
  for (const g of groups) {
    const byCh = new Map<number, number[]>()
    for (const sn of g) {
      const list = byCh.get(sn.source.channel) ?? []
      list.push(sn.pitch)
      byCh.set(sn.source.channel, list)
    }
    for (const [ch, ps] of byCh.entries()) {
      const lo = Math.min(...ps)
      const hi = Math.max(...ps)
      const prev = prevHand.get(ch)
      if (prev) {
        const gap = g[0].startSeconds - prev.sec
        const move = Math.max(Math.abs(lo - prev.low), Math.abs(hi - prev.high))
        if (gap > 0 && gap <= MQ_HAND_SHIFT_SECONDS && move >= MQ_OUTER_SHIFT_SEMITONES) {
          getMeasure(measureOf(g[0].startTicks)).issues.push({
            dimension: 'playability',
            code: 'fast_hand_shift',
            weight: 20,
            reason: `${HAND_LABELS[ch] ?? `通道 ${ch + 1}`}在 ${gap.toFixed(2)}s 内大跳 ${move} 半音。`,
            suggestedReview: '演奏困难',
            beat: beatInBar(g[0].startTicks),
            timeSeconds: g[0].startSeconds,
            notes: groupRefs(g),
          })
        }
      }
      prevHand.set(ch, { low: lo, high: hi, sec: g[0].startSeconds })
    }
  }

  // Rapid chord changes within a bar
  for (const [mNum, mGroups] of groupsByMeasure.entries()) {
    const chords = mGroups.filter((g) => g.length >= 3)
    if (chords.length >= 4) {
      const distinct = new Set(chords.map((g) => g.map((n) => n.pitch).sort((a, b) => a - b).join(',')))
      if (distinct.size >= 3 && chords[chords.length - 1][0].startTicks - chords[0][0].startTicks <= 4 * timeline.ppq) {
        getMeasure(mNum).issues.push({
          dimension: 'playability',
          code: 'rapid_chord_changes',
          weight: 40,
          reason: `单小节内快速切换 ${distinct.size} 个不同三音以上和弦。`,
          suggestedReview: '演奏困难',
          beat: beatInBar(chords[0][0].startTicks),
          timeSeconds: chords[0][0].startSeconds,
          notes: groupRefs(chords[0]),
        })
      }
    }
  }

  // Fast short bursts (>=3 distinct single notes within 0.2s each)
  let burst: SplitNote[][] = []
  const flushBurst = () => {
    if (burst.length < 3) return
    const unique = new Set(burst.map((g) => g[0].pitch))
    if (unique.size < 2) return
    const first = burst[0][0]
    getMeasure(measureOf(first.startTicks)).issues.push({
      dimension: 'naturalness',
      code: 'fast_short_burst_candidate',
      weight: 30,
      reason: `连续 ${burst.length} 个极快单音（≤0.2s 间隔），请核对是否为真实跑动或模型幻听。`,
      suggestedReview: '疑似多余音',
      beat: beatInBar(first.startTicks),
      timeSeconds: first.startSeconds,
      notes: groupRefs(burst.flat()),
    })
  }
  for (const g of groups) {
    if (g.length !== 1) { flushBurst(); burst = []; continue }
    if (!burst.length || g[0].startSeconds - burst[burst.length - 1][0].startSeconds <= 0.2) burst.push(g)
    else { flushBurst(); burst = [g] }
  }
  flushBurst()

  // Optional MusicXML notation checks
  const hasNotation = Boolean(musicxml && musicxml.includes('<measure'))
  if (hasNotation && musicxml) {
    const xmlIssues = analyzeMusicXmlNotation(musicxml)
    for (const [mNum, issues] of xmlIssues.entries()) {
      getMeasure(mNum).issues.push(...issues)
    }
  }

  const measures = [...measureMap.values()].sort((a, b) => a.measure - b.measure)
  let highRisk = 0
  let mediumRisk = 0
  let lowRisk = 0
  let totalIssues = 0
  for (const m of measures) {
    scoreMeasure(m, hasNotation)
    totalIssues += m.issues.length
    if (m.risk === 'high') highRisk++
    else if (m.risk === 'medium') mediumRisk++
    else if (m.risk === 'low') lowRisk++
  }
  return {
    beatsPerBar,
    ppq: timeline.ppq,
    hasNotation,
    measures,
    summary: {
      totalMeasures: measures.length,
      highRisk,
      mediumRisk,
      lowRisk,
      totalIssues,
    },
  }
}
