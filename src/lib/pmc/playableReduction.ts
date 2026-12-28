import { buildMidiTimeline, collectSplitNotes, groupNotes, handFits, secondsToTick, tickToSeconds, HAND_CHANNELS } from '../handSplit.ts'
import type { HandName, HandSplitOptions, MidiNoteEvent, ParsedMidi, PlayableReductionOptions } from '../types.ts'

export const DOUBLED_COST = 1
export const SINGLE_COST = 3
export const OUTER_COST = 5
export const MERGE_FAST_CHORD_WINDOW_BEATS = 0.3

export function playableCuts(pitches: number[], maxNotes: number, maxSpan: number): number[] {
  const sorted = [...pitches].sort((a, b) => a - b)
  const cuts: number[] = []
  for (let cut = 0; cut <= sorted.length; cut++) {
    if (handFits(sorted.slice(0, cut), maxNotes, maxSpan) && handFits(sorted.slice(cut), maxNotes, maxSpan)) {
      cuts.push(cut)
    }
  }
  return cuts
}

export function isPlayableTwoHands(pitches: number[], maxNotes: number, maxSpan: number): boolean {
  return playableCuts(pitches, maxNotes, maxSpan).length > 0
}

function removalCost(note: MidiNoteEvent, sortedGroup: MidiNoteEvent[]): number {
  const pc = ((note.pitch % 12) + 12) % 12
  let pcCount = 0
  for (const other of sortedGroup) {
    if (((other.pitch % 12) + 12) % 12 === pc) pcCount++
  }
  let cost = pcCount > 1 ? DOUBLED_COST : SINGLE_COST
  if (note === sortedGroup[0] || note === sortedGroup[sortedGroup.length - 1]) {
    cost += OUTER_COST
  }
  return cost + note.velocity / 1000
}

function* combinations<T>(items: T[], size: number, start = 0, prefix: T[] = []): Generator<T[]> {
  if (prefix.length === size) {
    yield prefix
    return
  }
  for (let i = start; i <= items.length - (size - prefix.length); i++) {
    prefix.push(items[i])
    yield* combinations(items, size, i + 1, prefix)
    prefix.pop()
  }
}

/**
 * Exact 1:1 port of playable_reduction.plan_group:
 * Returns cheapest fewest notes (up to maxRemovalsPerGroup) to remove so the group is playable,
 * [] when already playable, or null when unsolved (caller leaves group unchanged).
 */
export function planPlayableGroup(
  group: MidiNoteEvent[],
  maxNotes: number,
  maxSpan: number,
  maxRemovalsPerGroup: number,
): MidiNoteEvent[] | null {
  const sorted = [...group].sort((a, b) => a.pitch - b.pitch)
  if (isPlayableTwoHands(sorted.map((n) => n.pitch), maxNotes, maxSpan)) return []
  const maxSize = Math.min(maxRemovalsPerGroup, sorted.length - 1)
  for (let size = 1; size <= maxSize; size++) {
    let best: MidiNoteEvent[] | null = null
    let bestCost = Infinity
    for (const removed of combinations(sorted, size)) {
      const removedSet = new Set(removed)
      const keptPitches: number[] = []
      for (const n of sorted) if (!removedSet.has(n)) keptPitches.push(n.pitch)
      if (!isPlayableTwoHands(keptPitches, maxNotes, maxSpan)) continue
      let cost = 0
      for (const n of removed) cost += removalCost(n, sorted)
      if (cost < bestCost) {
        bestCost = cost
        best = [...removed]
      }
    }
    if (best) return best
  }
  return null
}

function reassignHands(notes: MidiNoteEvent[], channels: [number, number], maxNotes: number, maxSpan: number): number {
  const sorted = [...notes].sort((a, b) => a.pitch - b.pitch)
  const [low, high] = channels
  const lowPitches = sorted.filter((n) => n.channel === low).map((n) => n.pitch)
  const highPitches = sorted.filter((n) => n.channel === high).map((n) => n.pitch)
  if (handFits(lowPitches, maxNotes, maxSpan) && handFits(highPitches, maxNotes, maxSpan)) return 0
  const cuts = playableCuts(sorted.map((n) => n.pitch), maxNotes, maxSpan)
  if (!cuts.length) return 0
  let bestCut = cuts[0]
  let bestDiff = Infinity
  for (const cut of cuts) {
    let diff = 0
    for (let i = 0; i < sorted.length; i++) {
      const target = i < cut ? low : high
      if (sorted[i].channel !== target) diff++
    }
    if (diff < bestDiff) {
      bestDiff = diff
      bestCut = cut
    }
  }
  let moved = 0
  for (let i = 0; i < sorted.length; i++) {
    const target = i < bestCut ? low : high
    if (sorted[i].channel !== target) {
      sorted[i].channel = target
      sorted[i].staff = target === HAND_CHANNELS.left || target === HAND_CHANNELS.second_left ? 1 : 0
      moved++
    }
  }
  return moved
}

export interface PlayableReductionResult {
  notes: MidiNoteEvent[]
  removedCount: number
  unsolvedGroups: number
  mergedFastChords: number
  mergedFastChordNotes: number
  movedBetweenHands: number
}

/**
 * Exact 1:1 port of upstream playable_reduction.reduce_in_place.
 * When `hands` is provided (e.g. ['left', 'right'] for 3-hand player 1), only those channels are reduced.
 */
export function applyPlayableReduction(
  midi: Pick<ParsedMidi, 'ppq' | 'tempos' | 'timeSignatures'>,
  inputNotes: MidiNoteEvent[],
  options: PlayableReductionOptions,
  handSplit: HandSplitOptions,
  hands: [HandName, HandName] | null = null,
): PlayableReductionResult {
  const timeline = buildMidiTimeline(midi)
  const clones = inputNotes.map((n) => ({ ...n }))
  const channelFilter: [number, number] | null = hands ? [HAND_CHANNELS[hands[0]], HAND_CHANNELS[hands[1]]] : null
  const targetNotes = channelFilter
    ? clones.filter((n) => n.channel === channelFilter[0] || n.channel === channelFilter[1])
    : clones

  const splitNotes = collectSplitNotes(targetNotes, timeline)
  let groups = groupNotes(splitNotes, handSplit)

  const removedIds = new Set<string>()
  const extendedEnds = new Map<string, number>()
  let mergedFastChords = 0
  let mergedFastChordNotes = 0

  if (options.mergeFastChords) {
    const windowTicks = MERGE_FAST_CHORD_WINDOW_BEATS * timeline.ppq
    const repeatedGroupIndices = new Set<number>()
    interface ChordMerge {
      group: typeof groups[number]
      repeats: Array<typeof groups[number]>
      pitches: number[]
      nextTicks: number | null
    }
    const merges: ChordMerge[] = []
    let idx = 0
    while (idx < groups.length) {
      const pitchSet = new Set(groups[idx].map((n) => n.pitch))
      if (pitchSet.size < 2) {
        idx++
        continue
      }
      let end = idx + 1
      while (end < groups.length) {
        const nextSet = new Set(groups[end].map((n) => n.pitch))
        if (nextSet.size !== pitchSet.size || [...pitchSet].some((p) => !nextSet.has(p))) break
        if (groups[end][0].startTicks - groups[end - 1][0].startTicks > windowTicks) break
        end++
      }
      if (end > idx + 1) {
        for (let r = idx + 1; r < end; r++) repeatedGroupIndices.add(r)
        merges.push({
          group: groups[idx],
          repeats: groups.slice(idx + 1, end),
          pitches: [...pitchSet].sort((a, b) => a - b),
          nextTicks: end < groups.length ? groups[end][0].startTicks : null,
        })
      }
      idx = end
    }
    groups = groups.filter((_, i) => !repeatedGroupIndices.has(i))

    for (const merge of merges) {
      mergedFastChords++
      for (const pitch of merge.pitches) {
        const keep = merge.group.find((n) => n.pitch === pitch)
        const repeats = merge.repeats
          .map((g) => g.find((n) => n.pitch === pitch))
          .filter((n): n is NonNullable<typeof n> => !!n)
        if (!keep) continue
        let chosen: NonNullable<typeof repeats[number]> | null = null
        for (let r = repeats.length - 1; r >= 0; r--) {
          const repEndTick = secondsToTick(repeats[r].source.end, timeline)
          if (merge.nextTicks === null || repEndTick <= merge.nextTicks) {
            chosen = repeats[r]
            break
          }
        }
        if (chosen && chosen.source.end > keep.source.end) {
          extendedEnds.set(keep.source.id, chosen.source.end)
        }
        for (const rep of repeats) {
          removedIds.add(rep.source.id)
          mergedFastChordNotes++
        }
      }
    }
  }

  let removedCount = 0
  let unsolvedGroups = 0
  let movedBetweenHands = 0

  for (const group of groups) {
    const groupNotesRaw = group.map((sn) => sn.source)
    const removed = planPlayableGroup(
      groupNotesRaw,
      options.maxNotesPerHand,
      options.maxSpan,
      options.maxRemovalsPerGroup,
    )
    if (removed === null) {
      unsolvedGroups++
      continue
    }
    const removedSet = new Set(removed)
    if (channelFilter) {
      const kept = groupNotesRaw.filter((n) => !removedSet.has(n))
      movedBetweenHands += reassignHands(kept, channelFilter, options.maxNotesPerHand, options.maxSpan)
    }
    for (const n of removed) {
      removedIds.add(n.id)
      removedCount++
    }
  }

  const outNotes = clones
    .filter((n) => !removedIds.has(n.id))
    .map((n) => {
      const ext = extendedEnds.get(n.id)
      return ext !== undefined ? { ...n, end: ext } : n
    })

  // Ensure timeline tick conversion import stays cleanly used if needed
  void tickToSeconds
  return {
    notes: outNotes,
    removedCount,
    unsolvedGroups,
    mergedFastChords,
    mergedFastChordNotes,
    movedBetweenHands,
  }
}
