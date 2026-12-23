import type { EngravedBar, SyncMap } from './types'

/**
 * Parse exact measure boundaries (in MusicXML quarter beats from beat 0) directly from MusicXML.
 * Used as a fallback when loading legacy saved projects that do not carry `sync.bars`.
 */
export function parseMusicXmlBars(musicxml: string | undefined): EngravedBar[] {
  if (!musicxml) return []
  const bars: EngravedBar[] = []
  let divisions = 24
  let beats = 4
  let beatType = 4
  let cursorBeat = 0

  const measureRe = /<measure\b([^>]*)>([\s\S]*?)<\/measure>/g
  let match: RegExpExecArray | null
  let index = 0
  while ((match = measureRe.exec(musicxml)) !== null) {
    const attrs = match[1] ?? ''
    const body = match[2] ?? ''
    const numMatch = /\bnumber="([^"]+)"/.exec(attrs)
    const parsedNum = numMatch ? Number.parseInt(numMatch[1], 10) : index + 1
    const number = Number.isFinite(parsedNum) ? parsedNum : index + 1
    const isImplicit = /\bimplicit="yes"/.test(attrs)

    const divMatch = /<divisions>\s*(\d+)\s*<\/divisions>/.exec(body)
    if (divMatch) {
      const nextDiv = Number.parseInt(divMatch[1], 10)
      if (Number.isFinite(nextDiv) && nextDiv > 0) divisions = nextDiv
    }
    const beatsMatch = /<beats>\s*(\d+)\s*<\/beats>/.exec(body)
    const beatTypeMatch = /<beat-type>\s*(\d+)\s*<\/beat-type>/.exec(body)
    if (beatsMatch && beatTypeMatch) {
      const n = Number.parseInt(beatsMatch[1], 10)
      const d = Number.parseInt(beatTypeMatch[1], 10)
      if (Number.isFinite(n) && n > 0 && Number.isFinite(d) && d > 0) {
        beats = n
        beatType = d
      }
    }

    let pos = 0
    let maxPos = 0
    const tokenRe = /<(backup|forward|note)\b[^>]*>([\s\S]*?)<\/\1>/g
    let tok: RegExpExecArray | null
    while ((tok = tokenRe.exec(body)) !== null) {
      const tag = tok[1]
      const inner = tok[2] ?? ''
      if (tag === 'note' && (/<grace\b/.test(inner) || /<chord\b/.test(inner))) continue
      const durMatch = /<duration>\s*(\d+)\s*<\/duration>/.exec(inner)
      if (!durMatch) continue
      const dur = Number.parseInt(durMatch[1], 10)
      if (!Number.isFinite(dur) || dur <= 0) continue
      if (tag === 'backup') pos = Math.max(0, pos - dur)
      else {
        pos += dur
        if (pos > maxPos) maxPos = pos
      }
    }

    const nominalBeats = (beats * 4) / beatType
    const lengthBeats = maxPos > 0 ? maxPos / divisions : nominalBeats
    bars.push({
      index,
      number,
      startBeat: cursorBeat,
      lengthBeats,
      numerator: beats,
      denominator: beatType,
      pickup: index === 0 && (isImplicit || lengthBeats < nominalBeats - 1e-4),
    })
    cursorBeat += lengthBeats
    index += 1
  }
  return bars
}

export function resolveScoreBars(sync?: SyncMap, musicxml?: string): EngravedBar[] {
  if (sync?.bars && sync.bars.length > 0) return sync.bars
  const fromXml = parseMusicXmlBars(musicxml)
  if (fromXml.length > 0) return fromXml
  const totalBeats = Math.max(4, sync?.scoreDurationQuarters ?? 4)
  const count = Math.max(1, Math.ceil(totalBeats / 4))
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    number: i + 1,
    startBeat: i * 4,
    lengthBeats: 4,
    numerator: 4,
    denominator: 4,
  }))
}

export function totalScoreBeats(sync?: SyncMap, bars?: EngravedBar[]): number {
  if (bars && bars.length > 0) {
    const last = bars[bars.length - 1]
    return Math.max(0, last.startBeat + last.lengthBeats)
  }
  return Math.max(0, sync?.scoreDurationQuarters ?? 0)
}

export function measureIndexAtBeat(bars: EngravedBar[], beat: number): number {
  if (!bars.length) return 0
  if (beat <= bars[0].startBeat) return 0
  let lo = 0
  let hi = bars.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (bars[mid].startBeat <= beat + 1e-5) lo = mid
    else hi = mid - 1
  }
  return lo
}

export function applyMeasureOffset(beat: number, measureOffset: number | undefined, bars: EngravedBar[]): number {
  const offset = Math.round(Number(measureOffset ?? 0))
  if (!offset || !Number.isFinite(offset) || !bars.length) return Math.max(0, beat)
  const idx = measureIndexAtBeat(bars, beat)
  const bar = bars[idx]
  const within = Math.max(0, Math.min(1, bar.lengthBeats > 1e-6 ? (beat - bar.startBeat) / bar.lengthBeats : 0))
  const targetIdx = Math.max(0, Math.min(bars.length - 1, idx + offset))
  const targetBar = bars[targetIdx]
  return targetBar.startBeat + within * targetBar.lengthBeats
}

export function removeMeasureOffset(beat: number, measureOffset: number | undefined, bars: EngravedBar[]): number {
  const offset = Math.round(Number(measureOffset ?? 0))
  if (!offset || !Number.isFinite(offset) || !bars.length) return Math.max(0, beat)
  return applyMeasureOffset(beat, -offset, bars)
}

const sanitizedPointsCache = new WeakMap<SyncMap['points'], SyncMap['points']>()

function getSanitizedPoints(sync: SyncMap): SyncMap['points'] {
  const cached = sanitizedPointsCache.get(sync.points)
  if (cached) return cached
  const cleaned = enforceMonotonicSyncPoints(sync.points)
  sanitizedPointsCache.set(sync.points, cleaned)
  return cleaned
}

function rawPerformanceTimeToScoreBeat(sync: SyncMap | undefined, seconds: number): number {
  if (!sync || sync.points.length === 0) return 0
  const points = getSanitizedPoints(sync)
  if (points.length === 0) return 0
  const t = Math.max(0, Number.isFinite(seconds) ? seconds : 0)
  const endBeat = Math.max(0, sync.scoreDurationQuarters)
  if (t <= points[0].performanceTime) {
    if (points[0].performanceTime > 1e-6 && points[0].scoreBeat > 0) {
      return Math.max(0, t / points[0].performanceTime) * points[0].scoreBeat
    }
    return points[0].scoreBeat
  }
  const last = points[points.length - 1]
  if (t >= last.performanceTime) {
    const tailPerf = Math.max(0, sync.duration - last.performanceTime)
    const tailBeat = Math.max(0, endBeat - last.scoreBeat)
    if (tailPerf > 1e-4 && tailBeat > 1e-4) {
      const u = Math.max(0, Math.min(1, (t - last.performanceTime) / tailPerf))
      return last.scoreBeat + tailBeat * u
    }
    return Math.max(last.scoreBeat, endBeat)
  }
  let lo = 0
  let hi = points.length - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1
    if (points[mid].performanceTime <= t) lo = mid
    else hi = mid
  }
  const a = points[lo]
  const b = points[hi]
  const span = Math.max(1e-6, b.performanceTime - a.performanceTime)
  const u = Math.max(0, Math.min(1, (t - a.performanceTime) / span))
  return a.scoreBeat + (b.scoreBeat - a.scoreBeat) * u
}

export function performanceTimeToScoreBeat(
  sync: SyncMap | undefined,
  seconds: number,
  measureOffset = 0,
  bars?: EngravedBar[],
): number {
  const baseBeat = rawPerformanceTimeToScoreBeat(sync, seconds)
  const resolved = bars && bars.length > 0 ? bars : (sync?.bars ?? [])
  const shifted = measureOffset ? applyMeasureOffset(baseBeat, measureOffset, resolved) : baseBeat
  const limit = totalScoreBeats(sync, resolved)
  return limit > 0 ? Math.max(0, Math.min(limit, shifted)) : Math.max(0, shifted)
}

export function scoreBeatToPerformanceTime(
  sync: SyncMap | undefined,
  beat: number,
  measureOffset = 0,
  bars?: EngravedBar[],
): number {
  if (!sync || sync.points.length === 0) return 0
  const resolved = bars && bars.length > 0 ? bars : (sync.bars ?? [])
  const target = measureOffset ? removeMeasureOffset(beat, measureOffset, resolved) : Math.max(0, beat)
  const points = getSanitizedPoints(sync)
  if (points.length === 0) return 0
  if (target <= points[0].scoreBeat) {
    if (points[0].scoreBeat > 1e-6 && points[0].performanceTime > 0) {
      return Math.max(0, (target / points[0].scoreBeat) * points[0].performanceTime)
    }
    return Math.max(0, points[0].performanceTime)
  }
  const last = points[points.length - 1]
  if (target >= last.scoreBeat) {
    const tailBeat = Math.max(0, sync.scoreDurationQuarters - last.scoreBeat)
    const tailPerf = Math.max(0, sync.duration - last.performanceTime)
    if (tailBeat > 1e-4 && tailPerf > 1e-4) {
      const u = Math.max(0, Math.min(1, (target - last.scoreBeat) / tailBeat))
      return Math.min(sync.duration, last.performanceTime + tailPerf * u)
    }
    return Math.max(0, Math.min(sync.duration, last.performanceTime))
  }
  let lo = 0
  let hi = points.length - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1
    if (points[mid].scoreBeat <= target) lo = mid
    else hi = mid
  }
  const a = points[lo]
  const b = points[hi]
  const span = Math.max(1e-6, b.scoreBeat - a.scoreBeat)
  const u = Math.max(0, Math.min(1, (target - a.scoreBeat) / span))
  return a.performanceTime + (b.performanceTime - a.performanceTime) * u
}

/**
 * Build a strictly increasing, invertible (scoreBeat <-> performanceTime) sync curve:
 * 1. Group all notes quantized to the same written beat (1/48 quarter) and take the median
 *    performance onset time so rolled chords / multi-note chords never create flat plateaus.
 * 2. Run weighted Pool-Adjacent-Violators (PAVA) isotonic regression on performanceTime over
 *    ascending scoreBeat to absorb isolated mis-quantized outliers cleanly.
 * 3. Collapse remaining tied performanceTime blocks so both performanceTime and scoreBeat
 *    are strictly monotonic.
 */
export function enforceMonotonicSyncPoints(points: SyncMap['points']): SyncMap['points'] {
  if (!points || points.length === 0) return []
  const valid = points.filter((p) => Number.isFinite(p.performanceTime) && Number.isFinite(p.scoreBeat))
  if (valid.length <= 1) {
    return valid.map((p) => ({ ...p, performanceTime: Math.max(0, p.performanceTime), scoreBeat: Math.max(0, p.scoreBeat) }))
  }

  // Step 1: Group by quantized written beat (1/48 quarter beat)
  const buckets = new Map<number, SyncMap['points']>()
  for (const p of valid) {
    const key = Math.round(Math.max(0, p.scoreBeat) * 48)
    let list = buckets.get(key)
    if (!list) { list = []; buckets.set(key, list) }
    list.push(p)
  }
  const keys = [...buckets.keys()].sort((a, b) => a - b)
  interface PavaBlock { timeSum: number; beatSum: number; weight: number; sample: SyncMap['points'][number] }
  const blocks: PavaBlock[] = []

  // Step 2: Weighted PAVA ensuring non-decreasing performanceTime as scoreBeat grows
  for (const key of keys) {
    const list = buckets.get(key)!
    const times = list.map((p) => Math.max(0, p.performanceTime)).sort((a, b) => a - b)
    const medianTime = times.length % 2 === 1
      ? times[times.length >>> 1]
      : (times[(times.length >>> 1) - 1] + times[times.length >>> 1]) * 0.5
    const beat = key / 48
    const weight = list.length
    blocks.push({ timeSum: medianTime * weight, beatSum: beat * weight, weight, sample: list[0] })
    while (blocks.length >= 2) {
      const last = blocks[blocks.length - 1]
      const prev = blocks[blocks.length - 2]
      if (last.timeSum / last.weight < prev.timeSum / prev.weight) {
        prev.timeSum += last.timeSum
        prev.beatSum += last.beatSum
        prev.weight += last.weight
        blocks.pop()
      } else {
        break
      }
    }
  }

  // Step 3: Collapse tied performanceTime blocks into strictly increasing (t, b) anchors
  const result: SyncMap['points'] = []
  for (const blk of blocks) {
    const t = blk.timeSum / blk.weight
    const b = blk.beatSum / blk.weight
    const prev = result[result.length - 1]
    if (prev && Math.abs(t - prev.performanceTime) < 1e-4) {
      prev.scoreBeat = Math.max(prev.scoreBeat, b)
      continue
    }
    if (prev && b <= prev.scoreBeat + 1e-6) {
      continue
    }
    result.push({ ...blk.sample, performanceTime: t, scoreBeat: b })
  }
  return result
}
