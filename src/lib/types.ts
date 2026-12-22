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
  notes: Array<{ pitch: number; onsetSample: number; durationSample: number; velocity: number }>
  pedal: Array<{ sample: number; on: boolean }>
  sampleRate: number
  noteCount: number
}

export interface CleanupOptions {
  enabled: boolean
  splitHands: boolean
  minDurationMs: number
  minVelocity: number
  softVelocity: number
  softShortMs: number
  removeSemitonePairs: boolean
  semitoneWindowMs: number
  playableReduction: boolean
  maxNotesPerHand: number
  maxSpan: number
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

export interface SyncMap {
  duration: number
  scoreDurationQuarters: number
  bpm: number
  points: SyncPoint[]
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

export const DEFAULT_CLEANUP_OPTIONS: CleanupOptions = {
  enabled: false,
  splitHands: true,
  minDurationMs: 30,
  minVelocity: 35,
  softVelocity: 50,
  softShortMs: 250,
  removeSemitonePairs: false,
  semitoneWindowMs: 50,
  playableReduction: false,
  maxNotesPerHand: 5,
  maxSpan: 14,
  trimOverlaps: false,
}

/** Fill cleanup options from older local projects / `.pianobell.zip` packages. Missing splitHands defaults on. */
export function normalizeCleanupOptions(saved?: Partial<CleanupOptions> | null): CleanupOptions {
  const source = saved ?? {}
  const numberOr = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
  return {
    enabled: source.enabled === true,
    splitHands: source.splitHands !== false,
    minDurationMs: numberOr(source.minDurationMs, DEFAULT_CLEANUP_OPTIONS.minDurationMs),
    minVelocity: numberOr(source.minVelocity, DEFAULT_CLEANUP_OPTIONS.minVelocity),
    softVelocity: numberOr(source.softVelocity, DEFAULT_CLEANUP_OPTIONS.softVelocity),
    softShortMs: numberOr(source.softShortMs, DEFAULT_CLEANUP_OPTIONS.softShortMs),
    removeSemitonePairs: source.removeSemitonePairs === true,
    semitoneWindowMs: numberOr(source.semitoneWindowMs, DEFAULT_CLEANUP_OPTIONS.semitoneWindowMs),
    playableReduction: source.playableReduction === true,
    maxNotesPerHand: numberOr(source.maxNotesPerHand, DEFAULT_CLEANUP_OPTIONS.maxNotesPerHand),
    maxSpan: numberOr(source.maxSpan, DEFAULT_CLEANUP_OPTIONS.maxSpan),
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
