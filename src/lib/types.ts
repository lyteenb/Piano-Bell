export type AppMode = 'input' | 'transcribe' | 'review' | 'score' | 'perform'
export type AudioSourceMode = 'synth' | 'original'
export type PianoQuality = 'fast' | 'high'
export const DEFAULT_PIANO_QUALITY: PianoQuality = 'fast'

export interface MidiNoteEvent {
  id: string
  track: number
  channel: number
  pitch: number
  velocity: number
  start: number
  end: number
  staff?: number
  sourceId?: number
}

export interface TempoEvent { time: number; bpm: number; microsecondsPerBeat: number }
export interface TimeSignatureEvent { tick: number; numerator: number; denominator: number; time: number }
export interface KeySignatureEvent { tick: number; key: string; time: number }

export interface ParsedMidi {
  playbackShift?: number
  name: string
  format: number
  ppq: number
  tracks: Array<{ index: number; name: string; noteCount: number; channels: number[] }>
  notes: MidiNoteEvent[]
  pedal: Array<{ time: number; value: number }>
  tempos: TempoEvent[]
  timeSignatures: TimeSignatureEvent[]
  keySignatures: KeySignatureEvent[]
  channelEvents: Array<{ time: number; status: number; data1: number; data2: number }>
  duration: number
  endTime: number
  cleanup: {
    inputNoteOnEvents: number
    retainedNotes: number
    unmatchedNoteOffEvents: number
    nonpositiveDurationNotes: number
    unclosedNoteOnEvents: number
  }
}

export interface TranskunProgress {
  stage: 'models' | 'decode' | 'mel' | 'onnx' | 'viterbi' | 'heads' | 'merge' | 'midi' | 'done'
  segmentsDone: number
  segmentsTotal: number
  message?: string
  progress?: number
}

export interface TranskunResult {
  notes: Array<{
    pitch: number
    onsetSample: number
    durationSample: number
    velocity: number
    startSeconds?: number
    endSeconds?: number
  }>
  pedal: Array<{ sample: number; on: boolean; timeSeconds?: number }>
  sampleRate: number
  noteCount: number
}

export type HandName = 'left' | 'right' | 'second_left' | 'second_right'
export type HandCount = 2 | 3 | 4
export type SupportedMeter = '4/4' | '3/4' | '6/8'

/** Configurable constants for hand splitting (synced 1:1 with piano-midi-cleanup). */
export interface HandSplitOptions {
  hands: HandCount
  groupStartWindowSeconds: number
  beamWidth: number
  comfortSpan: number
  hardSpan: number
  spanCostPerSemitone: number
  hardSpanCostPerSemitone: number
  leftComfortMax: number
  rightComfortMin: number
  registerCostPerSemitone: number
  moveCostWeight: number
  minMoveSeconds: number
  fastRunSeconds: number
  fastRunMinNotes: number
  fastRunExtraNoteCost: number
  maxFingers: number
  extraFingerCost: number
  blobLowestLine: number
  blobHighestLine: number
  blobContextBeats: number
  blobMaxGap: number
  blobLineMoveCost: number
  blobSideCost: number
  blobClearGap: number
  repeatNoteCost: number
  melodicContinuityCost: number
  materialGroupingBars: number
  secondPlayerMinBars: number
  secondRightMinPitch: number
}

export interface PlayableReductionOptions {
  maxNotesPerHand: number
  maxSpan: number
  maxRemovalsPerGroup: number
  mergeFastChords: boolean
}

export interface TrimOverlapsOptions {
  protectPedal: boolean
  fastFigureHands: HandName[]
  fastFigureBeats: number
  fastFigureMinOnsets: number
  harmonyMinPitchClasses: number
  outerStepSemitones: number
}

export interface GlissOptions {
  enabled: boolean
  fill: boolean
  minDegrees: number
  minNotes: number
  maxSecondsPerDegree: number
  fastScaleSecondsPerDegree: number
  minCoverage: number
  maxRepeatedShare: number
  lengthGapRatio: number
}

export interface BpmFixOptions {
  enabled: boolean
  bpmMode: 'keep' | 'auto' | 'manual'
  manualBpm: number
  timeSignature: 'keep' | 'auto' | SupportedMeter
  firstBeatMode: 'off' | 'auto' | 'manual'
  firstBeatSeconds: number
  exportOnly?: boolean
}

export interface KeySignatureOptions {
  enabled: boolean
  changeCost: number
}

export interface CleanupOptions {
  /** Use DuET's native two-staff Beat-Mapped MIDI (*_score.midi) for score playback & waterfall. Default true when DuET runs. */
  useDuetMidi: boolean
  /** When useDuetMidi is enabled, optionally apply piano-midi-cleanup rules while keeping DuET's staff split (splitHands stays off). */
  cleanDuetMidi: boolean
  enabled: boolean
  splitHands: boolean
  /** Shared hand-split algorithm settings. */
  handSplit: HandSplitOptions
  minDurationMs: number
  minVelocity: number
  softVelocity: number
  /** Beat-based threshold (upstream default 0.25 beat = 16th note). */
  softShortBeats: number
  /** Legacy millisecond mirror kept for backward compatibility. */
  softShortMs: number
  removeSemitonePairs: boolean
  semitoneWindowMs: number
  playableReduction: boolean
  playable: PlayableReductionOptions
  trimOverlaps: boolean
  trim: TrimOverlapsOptions
  gliss: GlissOptions
  bpmFix: BpmFixOptions
  keySignature: KeySignatureOptions
}

export interface TrimOverlapsDetail {
  protectPedal: boolean
  sustainTrimmed: number
  sustainKept: number
  uncertainKept: number
  arpeggioKept: number
  fastFigure: number
  harmonyChange: number
  chordChange: number
  outerLine: number
  outOfReach: number
  beatLine: number
  samePitch: number
}

export interface GlissRunSummary {
  bar: number
  beat: number
  direction: 'up' | 'down'
  scaleName: string
  hand: HandName | 'source'
  noteCount: number
  filledCount: number
  releasedCount: number
  struckRemovedCount: number
}

export interface BpmFixSummary {
  originalBpm: number
  appliedBpm: number
  bpmSource: 'keep' | 'auto' | 'manual'
  meter: string | null
  meterConfidence?: 'high' | 'medium' | 'undetermined'
  dottedQuarterAdjusted: boolean
  firstBeatSeconds: number | null
  shiftTicks: number
  shiftSeconds: number
  paddingBars: number
}

export interface KeySignatureSegmentSummary {
  bar: number
  key: string
  tick: number
  notes: number
  accidentals: number
}

export interface CleanupReport {
  inputNotes: number
  outputNotes: number
  removedTooShort: number
  removedTooQuiet: number
  removedSoftShort: number
  removedOutOfRange: number
  removedSemitonePairs: number
  removedUnplayable: number
  unsolvedPlayableGroups?: number
  mergedFastChords?: number
  mergedFastChordNotes?: number
  trimmedOverlaps: number
  trimDetail?: TrimOverlapsDetail
  glissRuns?: GlissRunSummary[]
  glissRejected?: number
  glissFilledNotes?: number
  bpmFix?: BpmFixSummary
  keySegments?: KeySignatureSegmentSummary[]
  changed: boolean
}

export interface HandSplitStats {
  hands?: HandCount
  left: number
  right: number
  secondRight?: number
  secondLeft?: number
  onsetGroups: number
  wideSpanGroups: number
  fastRunChords: number
  glissMoved?: number
  glissOverLimit?: number
}

export interface CleanedResult {
  notes: MidiNoteEvent[]
  pedal: Array<{ time: number; value: number }>
  report: CleanupReport
  handSplit?: HandSplitStats
}

export interface DuetRecord {
  input_id: number
  pitch: number
  bar: number
  row: number[]
}

export interface DuetFrame {
  time: number
  p_background: number
  p_ordinary_beat: number
  p_downbeat: number
  p_any_beat: number
  phase_cos_raw: number
  phase_sin_raw: number
  bar_phase_0_1: number
}

export interface ReviewItem {
  id?: string
  kind?: string
  type?: string
  title?: string
  message?: string
  [key: string]: unknown
}

export interface EngravingConfig {
  auto_keys: boolean
  auto_spelling: boolean
  auto_runs: boolean
  auto_chords: boolean
  auto_gliss: boolean
  key_switch?: number
  spelling_window?: number
}

export interface DuetArtifacts {
  musicxml: string
  review: unknown[]
  scoreMidi: Uint8Array
  records: DuetRecord[]
  frames: DuetFrame[]
  report: Record<string, unknown>
  sync: SyncMap
  engravingConfig: EngravingConfig
}

export interface SyncPoint {
  inputId: number
  scoreBar: number
  scoreBeat: number
  performanceTime: number
  pitch: number
}

export interface EngravedBar {
  index: number
  number: number
  startBeat: number
  lengthBeats: number
  numerator: number
  denominator: number
  pickup?: boolean
}

export interface SyncMap {
  duration: number
  scoreDurationQuarters: number
  bpm: number
  points: SyncPoint[]
  bars?: EngravedBar[]
  originBeats?: number
  engraved?: boolean
}

export type ProjectSummary = Pick<ProjectRecord, 'id' | 'name' | 'createdAt' | 'updatedAt' | 'sourceKind' | 'duration'> & { hasDuet: boolean; stage?: AppMode }

export interface ProjectRecord {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  sourceKind: 'audio' | 'video' | 'midi'
  audioSource?: AudioSourceMode
  pianoQuality?: PianoQuality
  sourceName: string
  duration: number
  hasAudio: boolean
  clipStart?: number
  clipEnd?: number
  skipDuet?: boolean
  performanceMidi?: ParsedMidi
  transkunResult?: TranskunResult
  cleaned?: CleanedResult
  duet?: {
    musicxml: string
    review: unknown[]
    scoreMidiBase64?: string
    records: DuetRecord[]
    frames: DuetFrame[]
    report: Record<string, unknown>
    sync: SyncMap
    engravingConfig: EngravingConfig
  }
  cleanupOptions: CleanupOptions
  visualSettings?: Record<string, unknown>
  stage: AppMode
}

export interface ModelSourceConfig {
  transkunBase: string
  duetBase: string
  duetLocalFiles?: { encoder?: string; step?: string }
}

export const DEFAULT_HAND_SPLIT_OPTIONS: HandSplitOptions = {
  hands: 2,
  groupStartWindowSeconds: 0.05,
  beamWidth: 32,
  comfortSpan: 12,
  hardSpan: 14,
  spanCostPerSemitone: 3.0,
  hardSpanCostPerSemitone: 20.0,
  leftComfortMax: 62,
  rightComfortMin: 55,
  registerCostPerSemitone: 1.0,
  moveCostWeight: 0.01,
  minMoveSeconds: 0.05,
  fastRunSeconds: 0.25,
  fastRunMinNotes: 3,
  fastRunExtraNoteCost: 3.0,
  maxFingers: 5,
  extraFingerCost: 20.0,
  blobLowestLine: 21,
  blobHighestLine: 108,
  blobContextBeats: 1,
  blobMaxGap: 12,
  blobLineMoveCost: 0.5,
  blobSideCost: 4.0,
  blobClearGap: 4,
  repeatNoteCost: 0.0,
  melodicContinuityCost: 0.0,
  materialGroupingBars: 0,
  secondPlayerMinBars: 4,
  secondRightMinPitch: 0,
}

export const DEFAULT_PLAYABLE_OPTIONS: PlayableReductionOptions = {
  maxNotesPerHand: 4,
  maxSpan: 12,
  maxRemovalsPerGroup: 3,
  mergeFastChords: false,
}

export const DEFAULT_TRIM_OVERLAPS_OPTIONS: TrimOverlapsOptions = {
  protectPedal: true,
  fastFigureHands: ['right', 'second_right'],
  fastFigureBeats: 0.5,
  fastFigureMinOnsets: 3,
  harmonyMinPitchClasses: 3,
  outerStepSemitones: 2,
}

export const DEFAULT_GLISS_OPTIONS: GlissOptions = {
  enabled: false,
  fill: false,
  minDegrees: 8,
  minNotes: 8,
  maxSecondsPerDegree: 0.075,
  fastScaleSecondsPerDegree: 0.04,
  minCoverage: 0.7,
  maxRepeatedShare: 0.3,
  lengthGapRatio: 1.25,
}

export const DEFAULT_BPM_FIX_OPTIONS: BpmFixOptions = {
  enabled: false,
  bpmMode: 'keep',
  manualBpm: 120,
  timeSignature: 'keep',
  firstBeatMode: 'off',
  firstBeatSeconds: 0,
  exportOnly: true,
}

export const DEFAULT_KEY_SIGNATURE_OPTIONS: KeySignatureOptions = {
  enabled: false,
  changeCost: 4,
}

export const DEFAULT_CLEANUP_OPTIONS: CleanupOptions = {
  useDuetMidi: true,
  cleanDuetMidi: false,
  enabled: false,
  splitHands: false,
  handSplit: DEFAULT_HAND_SPLIT_OPTIONS,
  minDurationMs: 50,
  minVelocity: 35,
  softVelocity: 50,
  softShortBeats: 0.25,
  softShortMs: 250,
  removeSemitonePairs: false,
  semitoneWindowMs: 50,
  playableReduction: false,
  playable: DEFAULT_PLAYABLE_OPTIONS,
  trimOverlaps: false,
  trim: DEFAULT_TRIM_OVERLAPS_OPTIONS,
  gliss: DEFAULT_GLISS_OPTIONS,
  bpmFix: DEFAULT_BPM_FIX_OPTIONS,
  keySignature: DEFAULT_KEY_SIGNATURE_OPTIONS,
}

/** Build default Review options: DuET MIDI on (cleanup/split off) normally; splitHands on when skipDuet is true. */
export function defaultCleanupOptions(skipDuet = false): CleanupOptions {
  return skipDuet
    ? { ...DEFAULT_CLEANUP_OPTIONS, useDuetMidi: false, cleanDuetMidi: false, enabled: false, splitHands: true }
    : { ...DEFAULT_CLEANUP_OPTIONS }
}

function numericConfigValue(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : fallback
}

function clampConfig(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

const VALID_HAND_NAMES: ReadonlySet<HandName> = new Set(['left', 'right', 'second_left', 'second_right'])

/** Normalize partial/old configs while keeping every algorithm constant numeric and structurally valid. */
export function normalizeHandSplitOptions(
  saved?: Partial<HandSplitOptions> | null,
  fallback: HandSplitOptions = DEFAULT_HAND_SPLIT_OPTIONS,
): HandSplitOptions {
  const source = saved ?? {}
  const read = (key: keyof HandSplitOptions) => numericConfigValue(source[key], numericConfigValue(fallback[key], DEFAULT_HAND_SPLIT_OPTIONS[key]))
  const comfortSpan = clampConfig(read('comfortSpan'), 0, 128)
  const hardSpan = clampConfig(Math.max(comfortSpan, read('hardSpan')), 0, 128)
  const blobLowestLine = clampConfig(Math.round(read('blobLowestLine')), 0, 127)
  const blobHighestLine = clampConfig(Math.max(blobLowestLine, Math.round(read('blobHighestLine'))), 0, 127)
  const rawHands = Math.round(read('hands'))
  const hands: HandCount = rawHands === 3 ? 3 : rawHands === 4 ? 4 : 2
  return {
    hands,
    groupStartWindowSeconds: clampConfig(read('groupStartWindowSeconds'), 0, 60),
    beamWidth: clampConfig(Math.round(read('beamWidth')), 1, 4096),
    comfortSpan,
    hardSpan,
    spanCostPerSemitone: clampConfig(read('spanCostPerSemitone'), 0, 1_000_000),
    hardSpanCostPerSemitone: clampConfig(read('hardSpanCostPerSemitone'), 0, 1_000_000),
    leftComfortMax: clampConfig(Math.round(read('leftComfortMax')), 0, 127),
    rightComfortMin: clampConfig(Math.round(read('rightComfortMin')), 0, 127),
    registerCostPerSemitone: clampConfig(read('registerCostPerSemitone'), 0, 1_000_000),
    moveCostWeight: clampConfig(read('moveCostWeight'), 0, 1_000_000),
    minMoveSeconds: clampConfig(read('minMoveSeconds'), 0, 60),
    fastRunSeconds: clampConfig(read('fastRunSeconds'), 0, 60),
    fastRunMinNotes: clampConfig(Math.round(read('fastRunMinNotes')), 1, 1024),
    fastRunExtraNoteCost: clampConfig(read('fastRunExtraNoteCost'), 0, 1_000_000),
    maxFingers: clampConfig(Math.round(read('maxFingers')), 1, 128),
    extraFingerCost: clampConfig(read('extraFingerCost'), 0, 1_000_000),
    blobLowestLine,
    blobHighestLine,
    blobContextBeats: clampConfig(Math.round(read('blobContextBeats')), 0, 64),
    blobMaxGap: clampConfig(read('blobMaxGap'), 0, 127),
    blobLineMoveCost: clampConfig(read('blobLineMoveCost'), 0, 1_000_000),
    blobSideCost: clampConfig(read('blobSideCost'), 0, 1_000_000),
    blobClearGap: clampConfig(read('blobClearGap'), 0, 127),
    repeatNoteCost: clampConfig(read('repeatNoteCost'), 0, 1_000_000),
    melodicContinuityCost: clampConfig(read('melodicContinuityCost'), 0, 1_000_000),
    materialGroupingBars: clampConfig(Math.round(read('materialGroupingBars')), 0, 16),
    secondPlayerMinBars: clampConfig(Math.round(read('secondPlayerMinBars')), 1, 64),
    secondRightMinPitch: clampConfig(Math.round(read('secondRightMinPitch')), 0, 127),
  }
}

export function normalizePlayableOptions(
  saved?: Partial<PlayableReductionOptions> | null,
  fallback: PlayableReductionOptions = DEFAULT_PLAYABLE_OPTIONS,
): PlayableReductionOptions {
  const source = saved ?? {}
  return {
    maxNotesPerHand: clampConfig(Math.round(numericConfigValue(source.maxNotesPerHand, fallback.maxNotesPerHand)), 1, 12),
    maxSpan: clampConfig(Math.round(numericConfigValue(source.maxSpan, fallback.maxSpan)), 0, 48),
    maxRemovalsPerGroup: clampConfig(Math.round(numericConfigValue(source.maxRemovalsPerGroup, fallback.maxRemovalsPerGroup)), 1, 12),
    mergeFastChords: source.mergeFastChords ?? fallback.mergeFastChords,
  }
}

export function normalizeTrimOverlapsOptions(
  saved?: Partial<TrimOverlapsOptions> | null,
  fallback: TrimOverlapsOptions = DEFAULT_TRIM_OVERLAPS_OPTIONS,
): TrimOverlapsOptions {
  const source = saved ?? {}
  const rawHands = Array.isArray(source.fastFigureHands)
    ? source.fastFigureHands.filter((h): h is HandName => VALID_HAND_NAMES.has(h as HandName))
    : fallback.fastFigureHands
  return {
    protectPedal: source.protectPedal !== undefined ? source.protectPedal === true : fallback.protectPedal,
    fastFigureHands: Array.from(new Set(rawHands)),
    fastFigureBeats: clampConfig(numericConfigValue(source.fastFigureBeats, fallback.fastFigureBeats), 0.05, 8),
    fastFigureMinOnsets: clampConfig(Math.round(numericConfigValue(source.fastFigureMinOnsets, fallback.fastFigureMinOnsets)), 2, 32),
    harmonyMinPitchClasses: clampConfig(Math.round(numericConfigValue(source.harmonyMinPitchClasses, fallback.harmonyMinPitchClasses)), 2, 12),
    outerStepSemitones: clampConfig(Math.round(numericConfigValue(source.outerStepSemitones, fallback.outerStepSemitones)), 0, 12),
  }
}

export function normalizeGlissOptions(
  saved?: Partial<GlissOptions> | null,
  fallback: GlissOptions = DEFAULT_GLISS_OPTIONS,
): GlissOptions {
  const source = saved ?? {}
  return {
    enabled: source.enabled !== undefined ? source.enabled === true : fallback.enabled,
    fill: source.fill !== undefined ? source.fill === true : fallback.fill,
    minDegrees: clampConfig(Math.round(numericConfigValue(source.minDegrees, fallback.minDegrees)), 4, 32),
    minNotes: clampConfig(Math.round(numericConfigValue(source.minNotes, fallback.minNotes)), 4, 32),
    maxSecondsPerDegree: clampConfig(numericConfigValue(source.maxSecondsPerDegree, fallback.maxSecondsPerDegree), 0.01, 0.5),
    fastScaleSecondsPerDegree: clampConfig(numericConfigValue(source.fastScaleSecondsPerDegree, fallback.fastScaleSecondsPerDegree), 0.005, 0.2),
    minCoverage: clampConfig(numericConfigValue(source.minCoverage, fallback.minCoverage), 0.3, 1.0),
    maxRepeatedShare: clampConfig(numericConfigValue(source.maxRepeatedShare, fallback.maxRepeatedShare), 0.05, 1.0),
    lengthGapRatio: clampConfig(numericConfigValue(source.lengthGapRatio, fallback.lengthGapRatio), 0.25, 4.0),
  }
}

export function normalizeBpmFixOptions(
  saved?: Partial<BpmFixOptions> | null,
  fallback: BpmFixOptions = DEFAULT_BPM_FIX_OPTIONS,
): BpmFixOptions {
  const source = saved ?? {}
  const bpmMode = source.bpmMode === 'auto' || source.bpmMode === 'manual' || source.bpmMode === 'keep'
    ? source.bpmMode : fallback.bpmMode
  const timeSignature = source.timeSignature === 'auto' || source.timeSignature === '4/4' || source.timeSignature === '3/4' || source.timeSignature === '6/8' || source.timeSignature === 'keep'
    ? source.timeSignature : fallback.timeSignature
  const firstBeatMode = source.firstBeatMode === 'auto' || source.firstBeatMode === 'manual' || source.firstBeatMode === 'off'
    ? source.firstBeatMode : fallback.firstBeatMode
  return {
    enabled: source.enabled !== undefined ? source.enabled === true : fallback.enabled,
    bpmMode,
    manualBpm: clampConfig(numericConfigValue(source.manualBpm, fallback.manualBpm), 20, 300),
    timeSignature,
    firstBeatMode,
    exportOnly: source.exportOnly ?? (source.firstBeatMode && source.firstBeatMode !== 'off' ? false : true),
    firstBeatSeconds: clampConfig(numericConfigValue(source.firstBeatSeconds, fallback.firstBeatSeconds), -60, 600),
  }
}

export function normalizeKeySignatureOptions(
  saved?: Partial<KeySignatureOptions> | null,
  fallback: KeySignatureOptions = DEFAULT_KEY_SIGNATURE_OPTIONS,
): KeySignatureOptions {
  const source = saved ?? {}
  return {
    enabled: source.enabled !== undefined ? source.enabled === true : fallback.enabled,
    changeCost: clampConfig(Math.round(numericConfigValue(source.changeCost, fallback.changeCost)), 1, 32),
  }
}

type LegacyCleanupOptions = {
  maxNotesPerHand?: unknown
  maxSpan?: unknown
}

/** Fill cleanup options from older local projects / `.pianobell.zip` packages while enforcing mutual exclusion rules. */
export function normalizeCleanupOptions(
  saved?: (Partial<CleanupOptions> & LegacyCleanupOptions) | null,
  context?: { skipDuet?: boolean },
): CleanupOptions {
  const skipDuet = context?.skipDuet === true
  const source = saved ?? {}
  const legacyHandSplit: Partial<HandSplitOptions> = {}
  if (source.maxNotesPerHand !== undefined) legacyHandSplit.maxFingers = numericConfigValue(source.maxNotesPerHand, DEFAULT_HAND_SPLIT_OPTIONS.maxFingers)
  if (source.maxSpan !== undefined) {
    const legacyMaxSpan = Math.max(0, numericConfigValue(source.maxSpan, DEFAULT_HAND_SPLIT_OPTIONS.hardSpan))
    legacyHandSplit.hardSpan = legacyMaxSpan
    legacyHandSplit.comfortSpan = Math.min(DEFAULT_HAND_SPLIT_OPTIONS.comfortSpan, legacyMaxSpan)
  }
  const handSplitFallback = normalizeHandSplitOptions(legacyHandSplit)
  const handSplit = normalizeHandSplitOptions(source.handSplit, handSplitFallback)
  const playableFallback: PlayableReductionOptions = {
    ...DEFAULT_PLAYABLE_OPTIONS,
    ...(source.playable?.maxNotesPerHand === undefined && source.handSplit?.maxFingers !== undefined
      ? { maxNotesPerHand: handSplit.maxFingers }
      : {}),
    ...(source.playable?.maxSpan === undefined && source.handSplit?.hardSpan !== undefined
      ? { maxSpan: handSplit.hardSpan }
      : {}),
  }
  const hasExplicitUseDuet = source.useDuetMidi !== undefined
  const isLegacySaved = !!saved && !hasExplicitUseDuet
  const useDuetMidi = skipDuet
    ? false
    : hasExplicitUseDuet
      ? source.useDuetMidi === true
      : !isLegacySaved
  const cleanDuetMidi = useDuetMidi && source.cleanDuetMidi === true
  const enabled = useDuetMidi ? false : source.enabled === true
  const splitHands = useDuetMidi
    ? false
    : skipDuet
      ? source.splitHands !== false
      : isLegacySaved
        ? source.splitHands !== false
        : source.splitHands === true
  const softShortMs = numericConfigValue(source.softShortMs, DEFAULT_CLEANUP_OPTIONS.softShortMs)
  const defaultSoftBeats = source.softShortBeats === undefined && source.softShortMs !== undefined && softShortMs <= 0
    ? 0
    : DEFAULT_CLEANUP_OPTIONS.softShortBeats
  return {
    useDuetMidi,
    cleanDuetMidi,
    enabled,
    splitHands,
    handSplit,
    minDurationMs: numericConfigValue(source.minDurationMs, DEFAULT_CLEANUP_OPTIONS.minDurationMs),
    minVelocity: numericConfigValue(source.minVelocity, DEFAULT_CLEANUP_OPTIONS.minVelocity),
    softVelocity: numericConfigValue(source.softVelocity, DEFAULT_CLEANUP_OPTIONS.softVelocity),
    softShortBeats: clampConfig(numericConfigValue(source.softShortBeats, defaultSoftBeats), 0, 4),
    softShortMs,
    removeSemitonePairs: source.removeSemitonePairs === true,
    semitoneWindowMs: numericConfigValue(source.semitoneWindowMs, DEFAULT_CLEANUP_OPTIONS.semitoneWindowMs),
    playableReduction: source.playableReduction === true,
    playable: normalizePlayableOptions(source.playable, playableFallback),
    trimOverlaps: source.trimOverlaps === true,
    trim: normalizeTrimOverlapsOptions(source.trim),
    gliss: normalizeGlissOptions(source.gliss),
    bpmFix: normalizeBpmFixOptions(source.bpmFix),
    keySignature: normalizeKeySignatureOptions(source.keySignature),
  }
}

export const DEFAULT_ENGRAVING_CONFIG: EngravingConfig = {
  auto_keys: true,
  auto_spelling: true,
  auto_runs: true,
  auto_chords: true,
  auto_gliss: true,
}
