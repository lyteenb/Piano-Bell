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

/** Configurable constants for the two-hand split (defaults match piano-midi-cleanup v1.5.19 1:1). */
export interface HandSplitOptions {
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
}

export interface CleanupOptions {
  /** Use DuET's native two-staff Beat-Mapped MIDI (*_score.midi) for score playback & waterfall. Default true when DuET runs. */
  useDuetMidi: boolean
  /** When useDuetMidi is enabled, optionally apply lightweight piano-midi-cleanup rules while keeping DuET's staff split (splitHands stays off). */
  cleanDuetMidi: boolean
  enabled: boolean
  splitHands: boolean
  /** Shared hand-split algorithm settings; playable reduction also uses window / maxFingers / hardSpan. */
  handSplit: HandSplitOptions
  minDurationMs: number
  minVelocity: number
  softVelocity: number
  softShortMs: number
  removeSemitonePairs: boolean
  semitoneWindowMs: number
  playableReduction: boolean
  trimOverlaps: boolean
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
  trimmedOverlaps: number
  changed: boolean
}

export interface HandSplitStats {
  left: number
  right: number
  onsetGroups: number
  wideSpanGroups: number
  fastRunChords: number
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
}

export const DEFAULT_CLEANUP_OPTIONS: CleanupOptions = {
  useDuetMidi: true,
  cleanDuetMidi: false,
  enabled: false,
  splitHands: false,
  handSplit: DEFAULT_HAND_SPLIT_OPTIONS,
  minDurationMs: 30,
  minVelocity: 35,
  softVelocity: 50,
  softShortMs: 250,
  removeSemitonePairs: false,
  semitoneWindowMs: 50,
  playableReduction: false,
  trimOverlaps: false,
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
  return {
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
  return {
    useDuetMidi,
    cleanDuetMidi,
    enabled,
    splitHands,
    handSplit: normalizeHandSplitOptions(source.handSplit, handSplitFallback),
    minDurationMs: numericConfigValue(source.minDurationMs, DEFAULT_CLEANUP_OPTIONS.minDurationMs),
    minVelocity: numericConfigValue(source.minVelocity, DEFAULT_CLEANUP_OPTIONS.minVelocity),
    softVelocity: numericConfigValue(source.softVelocity, DEFAULT_CLEANUP_OPTIONS.softVelocity),
    softShortMs: numericConfigValue(source.softShortMs, DEFAULT_CLEANUP_OPTIONS.softShortMs),
    removeSemitonePairs: source.removeSemitonePairs === true,
    semitoneWindowMs: numericConfigValue(source.semitoneWindowMs, DEFAULT_CLEANUP_OPTIONS.semitoneWindowMs),
    playableReduction: source.playableReduction === true,
    trimOverlaps: source.trimOverlaps === true,
  }
}

export const DEFAULT_ENGRAVING_CONFIG: EngravingConfig = {
  auto_keys: true,
  auto_spelling: true,
  auto_runs: true,
  auto_chords: true,
  auto_gliss: true,
}
