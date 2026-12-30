import { measureIndexAtBeat, performanceTimeToScoreBeat, resolveScoreBars } from '../scoreSync.ts'
import type { EngravedBar, ParsedMidi, SyncMap } from '../types.ts'
import { analyzeChords, NO_CHORD, type ChordSegment } from './chordAnalysis.ts'

export interface HarmonyDegree {
  value: number
  alter: number
  type: 'add' | 'alter' | 'subtract'
}

export interface ParsedHarmony {
  symbol: string
  rootStep: string
  rootAlter: number
  kindValue: string
  kindText: string
  degrees: HarmonyDegree[]
  bassStep?: string
  bassAlter?: number
}

interface QualitySpec {
  kindValue: string
  kindText: string
  degrees?: HarmonyDegree[]
}

const QUALITY_MAP: Record<string, QualitySpec> = {
  '': { kindValue: 'major', kindText: '' },
  m: { kindValue: 'minor', kindText: 'm' },
  min: { kindValue: 'minor', kindText: 'm' },
  '7': { kindValue: 'dominant', kindText: '7' },
  maj7: { kindValue: 'major-seventh', kindText: 'maj7' },
  M7: { kindValue: 'major-seventh', kindText: 'maj7' },
  m7: { kindValue: 'minor-seventh', kindText: 'm7' },
  sus4: { kindValue: 'suspended-fourth', kindText: 'sus4' },
  sus2: { kindValue: 'suspended-second', kindText: 'sus2' },
  '6': { kindValue: 'major-sixth', kindText: '6' },
  m6: { kindValue: 'minor-sixth', kindText: 'm6' },
  add9: {
    kindValue: 'major',
    kindText: 'add9',
    degrees: [{ value: 9, alter: 0, type: 'add' }],
  },
  madd9: {
    kindValue: 'minor',
    kindText: 'madd9',
    degrees: [{ value: 9, alter: 0, type: 'add' }],
  },
  '9': { kindValue: 'dominant-ninth', kindText: '9' },
  maj9: { kindValue: 'major-ninth', kindText: 'maj9' },
  m9: { kindValue: 'minor-ninth', kindText: 'm9' },
  '11': { kindValue: 'dominant-11th', kindText: '11' },
  maj11: { kindValue: 'major-11th', kindText: 'maj11' },
  m11: { kindValue: 'minor-11th', kindText: 'm11' },
  '13': { kindValue: 'dominant-13th', kindText: '13' },
  maj13: { kindValue: 'major-13th', kindText: 'maj13' },
  m13: { kindValue: 'minor-13th', kindText: 'm13' },
  '7sus4': {
    kindValue: 'dominant',
    kindText: '7sus4',
    degrees: [
      { value: 4, alter: 0, type: 'add' },
      { value: 3, alter: 0, type: 'subtract' },
    ],
  },
  dim: { kindValue: 'diminished', kindText: 'dim' },
  m7b5: { kindValue: 'half-diminished', kindText: 'm7b5' },
  dim7: { kindValue: 'diminished-seventh', kindText: 'dim7' },
  aug: { kindValue: 'augmented', kindText: 'aug' },
  '+': { kindValue: 'augmented', kindText: 'aug' },
  '5': { kindValue: 'power', kindText: '5' },
}

const MIN_CHORD_DURATION_BEATS = 0.85

function parseAlter(acc: string | undefined): number {
  if (!acc) return 0
  if (acc === '#' || acc === '♯') return 1
  if (acc === 'b' || acc === '♭') return -1
  if (acc === '##' || acc === 'x') return 2
  if (acc === 'bb') return -2
  return 0
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/** Parse a chord symbol such as `C`, `Am/E`, `E7/G#`, `Dm11`, `F#m7b5` into MusicXML harmony fields. */
export function parseChordSymbol(symbol: string): ParsedHarmony | null {
  const trimmed = symbol.trim()
  if (!trimmed || trimmed === NO_CHORD) return null
  const match = /^([A-G])([#b♯♭]{0,2})([^/]*)(?:\/([A-G])([#b♯♭]{0,2}))?$/.exec(trimmed)
  if (!match) return null
  const rootStep = match[1]
  const rootAlter = parseAlter(match[2])
  const rawQuality = (match[3] ?? '').trim()
  const bassStep = match[4]
  const bassAlter = bassStep ? parseAlter(match[5]) : undefined

  const spec = QUALITY_MAP[rawQuality] ?? { kindValue: 'major', kindText: rawQuality }
  const sameBass = bassStep === rootStep && (bassAlter ?? 0) === rootAlter
  return {
    symbol: trimmed,
    rootStep,
    rootAlter,
    kindValue: spec.kindValue,
    kindText: spec.kindText,
    degrees: spec.degrees ?? [],
    ...(bassStep && !sameBass ? { bassStep, bassAlter } : {}),
  }
}


const STEP_TO_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }
const FLAT_PC_SPELLING: ReadonlyArray<readonly [string, number]> = [
  ['C', 0], ['D', -1], ['D', 0], ['E', -1], ['E', 0], ['F', 0],
  ['G', -1], ['G', 0], ['A', -1], ['A', 0], ['B', -1], ['B', 0],
]
const SHARP_PC_SPELLING: ReadonlyArray<readonly [string, number]> = [
  ['C', 0], ['C', 1], ['D', 0], ['D', 1], ['E', 0], ['F', 0],
  ['F', 1], ['G', 0], ['G', 1], ['A', 0], ['A', 1], ['B', 0],
]

function respellStepAlter(step: string, alter: number, fifths: number): { step: string; alter: number } {
  if (!Number.isFinite(fifths) || fifths === 0 || alter === 0) return { step, alter }
  const basePc = STEP_TO_PC[step]
  if (basePc === undefined) return { step, alter }
  const pc = (((basePc + alter) % 12) + 12) % 12
  if (fifths < 0 && alter > 0) {
    // In flat keys, prefer flats for C#/D#/G#/A#, and Gb once fifths <= -4 (Ab/Db/Gb major)
    if (pc === 6 && fifths > -4) return { step, alter }
    const [s, a] = FLAT_PC_SPELLING[pc]
    return { step: s, alter: a }
  }
  if (fifths > 0 && alter < 0) {
    // In sharp keys, prefer sharps for key-signature accidentals (F# always, C# >= 2, G# >= 3, D# >= 4, A# >= 5)
    if (pc === 1 && fifths < 2) return { step, alter }
    if (pc === 8 && fifths < 3) return { step, alter }
    if (pc === 3 && fifths < 4) return { step, alter }
    if (pc === 10 && fifths < 5) return { step, alter }
    const [s, a] = SHARP_PC_SPELLING[pc]
    return { step: s, alter: a }
  }
  return { step, alter }
}

/** Respell a parsed harmony's root & slash bass to match the active MusicXML `<key><fifths>` signature. */
export function respellHarmonyForKey(harmony: ParsedHarmony, fifths: number): ParsedHarmony {
  if (!Number.isFinite(fifths) || fifths === 0) return harmony
  const nextRoot = respellStepAlter(harmony.rootStep, harmony.rootAlter, fifths)
  const nextBass = harmony.bassStep
    ? respellStepAlter(harmony.bassStep, harmony.bassAlter ?? 0, fifths)
    : undefined
  const accStr = (a: number) => (a === 1 ? '#' : a === -1 ? 'b' : a === 2 ? '##' : a === -2 ? 'bb' : '')
  const rootLabel = `${nextRoot.step}${accStr(nextRoot.alter)}`
  const bassLabel = nextBass ? `/${nextBass.step}${accStr(nextBass.alter)}` : ''
  return {
    ...harmony,
    rootStep: nextRoot.step,
    rootAlter: nextRoot.alter,
    ...(nextBass ? { bassStep: nextBass.step, bassAlter: nextBass.alter } : {}),
    symbol: `${rootLabel}${harmony.kindText}${bassLabel}`,
  }
}

/** Serialize a parsed chord into a MusicXML 3.1/4.0 `<harmony>` element for Staff 1. */
export function formatHarmonyXml(harmony: ParsedHarmony): string {
  const parts: string[] = ['<harmony placement="above">']
  parts.push('<root>')
  parts.push(`<root-step>${harmony.rootStep}</root-step>`)
  if (harmony.rootAlter !== 0) parts.push(`<root-alter>${harmony.rootAlter}</root-alter>`)
  parts.push('</root>')
  parts.push(`<kind text="${escapeXmlAttr(harmony.kindText)}">${harmony.kindValue}</kind>`)
  if (harmony.bassStep) {
    parts.push('<bass>')
    parts.push(`<bass-step>${harmony.bassStep}</bass-step>`)
    if (harmony.bassAlter && harmony.bassAlter !== 0) {
      parts.push(`<bass-alter>${harmony.bassAlter}</bass-alter>`)
    }
    parts.push('</bass>')
  }
  for (const deg of harmony.degrees) {
    parts.push(
      `<degree><degree-value>${deg.value}</degree-value><degree-alter>${deg.alter}</degree-alter><degree-type>${deg.type}</degree-type></degree>`,
    )
  }
  parts.push('<staff>1</staff>')
  parts.push('</harmony>')
  return parts.join('')
}

export interface MeasureChordPlacement {
  barIndex: number
  localBeat: number
  durationBeats: number
  symbol: string
  parsed: ParsedHarmony
}

function snapGridBeats(bar: EngravedBar): number {
  // Compound 6/8 / 12/8: snap to dotted-quarter beats (1.5 quarter beats)
  if (bar.denominator === 8 && bar.numerator % 3 === 0) return 1.5
  // Simple meters (4/4, 3/4, 2/4): snap to whole quarter-note beats (never 0.5-beat passing notes)
  return 1.0
}

/**
 * Align HMM chord segments onto engraved MusicXML bars:
 * - Filters out fleeting < 0.85-beat passing-note chords
 * - Snaps to primary beat grid (whole beats in 4/4 & 3/4; dotted-quarter in 6/8)
 * - Suppresses redundant repeats and overcrowded pre-barline pickups that cause vertical stacking
 */
export function mapChordsToScoreMeasures(
  segments: ChordSegment[],
  bars: EngravedBar[],
  sync?: SyncMap | null,
): Map<number, MeasureChordPlacement[]> {
  const rawPlaced: MeasureChordPlacement[] = []
  if (!segments.length || !bars.length) return new Map()

  const toScoreBeat = (seconds: number, segBar: number, segBeat: number): number => {
    if (sync && sync.points.length > 0) {
      return performanceTimeToScoreBeat(sync, seconds, 0, bars)
    }
    const targetIdx = Math.max(0, Math.min(bars.length - 1, segBar - 1))
    return bars[targetIdx].startBeat + Math.max(0, segBeat - 1)
  }

  for (const seg of segments) {
    const parsed = parseChordSymbol(seg.name)
    if (!parsed) continue

    const startBeat = toScoreBeat(seg.start, seg.bar, seg.beat)
    const endBeat =
      sync && sync.points.length > 0
        ? performanceTimeToScoreBeat(sync, seg.end, 0, bars)
        : startBeat + Math.max(0, (seg.endTick - seg.startTick) / Math.max(1, (seg.endTick - seg.startTick) / Math.max(0.5, (seg.end - seg.start) * 2)))
    // Accurate duration in score beats (fallback to segment beats when sync is absent)
    const fallbackBeats = Math.max(0, (seg.end - seg.start) * ((sync?.bpm ?? 120) / 60))
    const durationBeats = sync && sync.points.length > 0 ? Math.max(0, endBeat - startBeat) : fallbackBeats

    // Skip fleeting passing-tone chords shorter than ~1 beat (unless it's the only segment)
    if (segments.length > 1 && durationBeats < MIN_CHORD_DURATION_BEATS) continue

    let barIndex = measureIndexAtBeat(bars, startBeat)
    let bar = bars[barIndex]
    const grid = snapGridBeats(bar)
    let localBeat = Math.max(0, startBeat - bar.startBeat)
    localBeat = Math.round(localBeat / grid) * grid
    if (localBeat < 0.25) localBeat = 0

    // Roll chords snapping onto the barline forward to beat 0 of the next measure
    if (localBeat >= bar.lengthBeats - 1e-4) {
      if (barIndex + 1 < bars.length) {
        barIndex += 1
        bar = bars[barIndex]
        localBeat = 0
      } else {
        localBeat = Math.max(0, Math.floor((bar.lengthBeats - grid) / grid) * grid)
      }
    }

    // Merge collisions on the exact same (barIndex, localBeat), preferring the longer/stronger chord
    const prev = rawPlaced[rawPlaced.length - 1]
    if (prev && prev.barIndex === barIndex && Math.abs(prev.localBeat - localBeat) < 1e-4) {
      if (durationBeats >= prev.durationBeats) {
        rawPlaced[rawPlaced.length - 1] = { barIndex, localBeat, durationBeats, symbol: parsed.symbol, parsed }
      }
    } else {
      rawPlaced.push({ barIndex, localBeat, durationBeats, symbol: parsed.symbol, parsed })
    }
  }

  // Deduplicate consecutive identical chords & enforce readable horizontal spacing (prevent OSMD 2-row stacking)
  const filtered: MeasureChordPlacement[] = []
  for (let i = 0; i < rawPlaced.length; i++) {
    const item = rawPlaced[i]
    const prev = filtered[filtered.length - 1]
    if (prev && prev.symbol === item.symbol) continue

    const bar = bars[item.barIndex]
    const globalBeat = bar.startBeat + item.localBeat

    if (prev) {
      const prevBar = bars[prev.barIndex]
      const prevGlobalBeat = prevBar.startBeat + prev.localBeat
      const gap = globalBeat - prevGlobalBeat
      // Wide symbols (e.g. Ebmaj7/D, F7sus4) need at least 2 beats clearance to avoid stacking
      const minGap = prev.symbol.length >= 6 ? 1.9 : 1.0
      if (gap < minGap - 1e-4) continue
    }

    // Avoid a short late-bar chord on the final beat right before a new chord on next bar's downbeat
    const next = rawPlaced[i + 1]
    if (next && item.localBeat > 0) {
      const remainingInBar = bar.lengthBeats - item.localBeat
      const nextBar = bars[next.barIndex]
      const nextGap = nextBar.startBeat + next.localBeat - globalBeat
      if (remainingInBar <= 1.0 + 1e-4 && next.localBeat < 1e-4 && nextGap <= 1.0 + 1e-4 && item.durationBeats < 1.5) {
        continue
      }
    }

    filtered.push(item)
  }

  const byBar = new Map<number, MeasureChordPlacement[]>()
  for (const item of filtered) {
    const list = byBar.get(item.barIndex) ?? []
    list.push(item)
    byBar.set(item.barIndex, list)
  }
  return byBar
}

interface MeasureOnsetMap {
  allOnsets: number[]
  staff1Onsets: number[]
}

/** Collect real non-rest note onset ticks in a measure so chord symbols never float over empty space. */
function extractMeasureNoteOnsets(body: string): MeasureOnsetMap {
  const all = new Set<number>()
  const staff1 = new Set<number>()
  let pos = 0
  let lastNotePos = 0
  const tokenRe = /<(backup|forward|note)\b[^>]*>([\s\S]*?)<\/\1>/g
  let tok: RegExpExecArray | null
  while ((tok = tokenRe.exec(body)) !== null) {
    const tag = tok[1]
    const inner = tok[2] ?? ''
    if (tag === 'note') {
      if (/<grace\b/.test(inner)) continue
      const isChord = /<chord\b/.test(inner)
      const isRest = /<rest\b/.test(inner)
      const durMatch = /<duration>\s*(\d+)\s*<\/duration>/.exec(inner)
      const dur = durMatch ? Number.parseInt(durMatch[1], 10) : 0
      // MusicXML <chord/> notes share the preceding note's onset tick, NOT post-advance `pos`!
      const onsetTick = isChord ? lastNotePos : pos
      if (!isRest) {
        all.add(onsetTick)
        const staffMatch = /<staff>\s*(\d+)\s*<\/staff>/.exec(inner)
        if (!staffMatch || staffMatch[1] === '1') staff1.add(onsetTick)
      }
      if (!isChord) {
        lastNotePos = pos
        if (Number.isFinite(dur) && dur > 0) pos += dur
      }
    } else {
      const durMatch = /<duration>\s*(\d+)\s*<\/duration>/.exec(inner)
      const dur = durMatch ? Number.parseInt(durMatch[1], 10) : 0
      if (!Number.isFinite(dur) || dur <= 0) continue
      if (tag === 'backup') pos = Math.max(0, pos - dur)
      else pos += dur
      lastNotePos = pos
    }
  }
  return {
    allOnsets: [...all].sort((a, b) => a - b),
    staff1Onsets: [...staff1].sort((a, b) => a - b),
  }
}

function snapTickToRealOnset(
  targetTick: number,
  durationBeats: number,
  onsets: MeasureOnsetMap,
  divisions: number,
): number | null {
  if (!onsets.allOnsets.length) return null
  const tight = Math.round(divisions * 0.25)
  const tolerance = Math.round(divisions * 0.5)
  const pickNearest = (list: number[], maxDist: number): number | null => {
    let best: number | null = null
    let bestDist = Infinity
    for (const t of list) {
      const d = Math.abs(t - targetTick)
      if (d <= maxDist && d < bestDist) {
        best = t
        bestDist = d
      }
    }
    return best
  }
  // Prefer Staff 1 (treble) note onsets so chord sits directly over a treble attack
  const exactStaff1 = pickNearest(onsets.staff1Onsets, tight)
  if (exactStaff1 !== null) return exactStaff1
  const nearStaff1 = pickNearest(onsets.staff1Onsets, tolerance)
  if (nearStaff1 !== null) return nearStaff1
  // For mid-measure chords with no treble attack nearby, only place over bass if it's a substantial harmonic change (>= 1.5 beats)
  if (targetTick > 0 && durationBeats < 1.5) return null
  const exactAny = pickNearest(onsets.allOnsets, tight)
  if (exactAny !== null) return exactAny
  return pickNearest(onsets.allOnsets, tolerance)
}

function findMeasureBodyInsertionIndex(body: string): number {
  // Insert right before the first <note>, <backup>, or <forward> (after leading <attributes>, <print>, <direction>, <sound>)
  const firstTiming = /<(note|backup|forward)\b/.exec(body)
  if (firstTiming && firstTiming.index !== undefined) return firstTiming.index
  const attrEnd = /<\/attributes>/i.exec(body)
  if (attrEnd && attrEnd.index !== undefined) return attrEnd.index + attrEnd[0].length
  return 0
}

/**
 * Inject inferred Magenta-HMM chord symbols as MusicXML `<harmony>` tags into DuET MusicXML.
 * Anchors chords to real note onsets on clean beat boundaries, never floats symbols in empty space,
 * and does NOT emit key-signature boxes, rehearsal marks, or modulation double barlines.
 */
export function injectChordSymbolsIntoMusicXml(
  musicxml: string,
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures' | 'notes' | 'pedal'> | null | undefined,
  sync?: SyncMap | null,
  analyzed?: ChordSegment[],
): string {
  if (!musicxml || !midi || !midi.notes.length) return musicxml
  const segments = analyzed ?? analyzeChords(midi, midi.notes, midi.pedal ?? [])
  if (!segments.length) return musicxml

  const bars = resolveScoreBars(sync ?? undefined, musicxml)
  if (!bars.length) return musicxml

  const chordsByBar = mapChordsToScoreMeasures(segments, bars, sync)
  if (chordsByBar.size === 0) return musicxml

  // Only inject into the first <part> (piano grand staff)
  const partMatch = /<part\b[^>]*>[\s\S]*?<\/part>/.exec(musicxml)
  if (!partMatch || partMatch.index === undefined) return musicxml

  const partXml = partMatch[0]
  const measureMeta: Array<{ divisions: number; fifths: number; onsets: MeasureOnsetMap; maxMeasureTicks: number }> = []
  let scanDivisions = 24
  let scanFifths = 0
  let scanIdx = 0
  partXml.replace(/<measure\b([^>]*)>([\s\S]*?)<\/measure>/g, (_full, _attrs: string, body: string) => {
    const divMatch = /<divisions>\s*(\d+)\s*<\/divisions>/.exec(body)
    if (divMatch) {
      const parsedDiv = Number.parseInt(divMatch[1], 10)
      if (Number.isFinite(parsedDiv) && parsedDiv > 0) scanDivisions = parsedDiv
    }
    const fifthsMatch = /<key\b[^>]*>[\s\S]*?<fifths>\s*(-?\d+)\s*<\/fifths>/i.exec(body)
    if (fifthsMatch) {
      const parsedFifths = Number.parseInt(fifthsMatch[1], 10)
      if (Number.isFinite(parsedFifths)) scanFifths = parsedFifths
    }
    const bar = bars[scanIdx]
    const maxMeasureTicks = bar ? Math.max(1, Math.round(bar.lengthBeats * scanDivisions)) : scanDivisions * 4
    measureMeta.push({
      divisions: scanDivisions,
      fifths: scanFifths,
      onsets: extractMeasureNoteOnsets(body),
      maxMeasureTicks,
    })
    scanIdx += 1
    return _full
  })

  // Anchor every chord to a real non-rest onset; if it landed on a rest near a barline and extends into
  // the next measure, roll it forward to beat 0 of the next measure so the harmony is not lost or floating on a rest.
  const anchoredByBar = new Map<number, Array<{ tick: number; item: MeasureChordPlacement }>>()
  const orderedAll: MeasureChordPlacement[] = []
  for (const idx of [...chordsByBar.keys()].sort((a, b) => a - b)) {
    const list = chordsByBar.get(idx) ?? []
    for (const item of [...list].sort((a, b) => a.localBeat - b.localBeat)) orderedAll.push(item)
  }

  let lastEmittedSymbol = ''
  for (const item of orderedAll) {
    let targetBar = item.barIndex
    let targetLocalBeat = item.localBeat
    let meta = measureMeta[targetBar]
    if (!meta) continue

    let rawTick = Math.round(targetLocalBeat * meta.divisions)
    let clampedTick = meta.maxMeasureTicks > 0 ? Math.max(0, Math.min(meta.maxMeasureTicks - 1, rawTick)) : Math.max(0, rawTick)
    let snapped = snapTickToRealOnset(clampedTick, item.durationBeats, meta.onsets, meta.divisions)

    if (snapped === null && targetBar + 1 < measureMeta.length) {
      const bar = bars[targetBar]
      const extendsToNext = bar && targetLocalBeat + item.durationBeats > bar.lengthBeats - 0.1
      if (extendsToNext) {
        const nextMeta = measureMeta[targetBar + 1]
        const nextSnapped = snapTickToRealOnset(0, item.durationBeats, nextMeta.onsets, nextMeta.divisions)
        if (nextSnapped !== null) {
          targetBar += 1
          targetLocalBeat = 0
          meta = nextMeta
          snapped = nextSnapped
        }
      }
    }
    if (snapped === null) continue
    if (item.symbol === lastEmittedSymbol) continue

    const list = anchoredByBar.get(targetBar) ?? []
    const prevInBar = list[list.length - 1]
    if (prevInBar && snapped - prevInBar.tick < Math.round(meta.divisions * 0.9)) continue
    list.push({ tick: snapped, item })
    anchoredByBar.set(targetBar, list)
    lastEmittedSymbol = item.symbol
  }

  let measureIdx = 0
  const updatedPart = partXml.replace(/<measure\b([^>]*)>([\s\S]*?)<\/measure>/g, (full, attrs: string, body: string) => {
    const idx = measureIdx
    measureIdx += 1

    const anchored = anchoredByBar.get(idx)
    if (!anchored || !anchored.length) return full

    const chunks: string[] = []
    let cursor = 0
    for (const { tick, item } of anchored) {
      if (tick > cursor) {
        chunks.push(`<forward><duration>${tick - cursor}</duration><staff>1</staff></forward>`)
        cursor = tick
      }
      const fifths = measureMeta[idx]?.fifths ?? 0
      chunks.push(formatHarmonyXml(respellHarmonyForKey(item.parsed, fifths)))
    }
    if (cursor > 0) chunks.push(`<backup><duration>${cursor}</duration></backup>`)
    const block = chunks.join('\n        ')
    if (!block) return full

    const insertAt = findMeasureBodyInsertionIndex(body)
    const nextBody = `${body.slice(0, insertAt)}${block}\n        ${body.slice(insertAt)}`
    return `<measure${attrs}>${nextBody}</measure>`
  })

  return `${musicxml.slice(0, partMatch.index)}${updatedPart}${musicxml.slice(partMatch.index + partXml.length)}`
}
