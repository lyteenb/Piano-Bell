import { Store } from '@tanstack/store'
import {
  DEFAULT_CLEANUP_OPTIONS, DEFAULT_ENGRAVING_CONFIG,
  DEFAULT_PIANO_QUALITY, type AppMode, type AudioSourceMode, type CleanupOptions, type DuetArtifacts,
  type EngravingConfig, type ParsedMidi, type PianoQuality, type ProjectRecord, type TranskunResult,
} from './types'
import { cloneSettings, DEFAULT_VISUAL_SETTINGS, type VisualSettings } from './visualizer/settings'
import type { CleanedResult } from './types'

export interface ProgressState {
  stage: string
  progress: number
  message: string
  step?: string
}

export interface StudioState {
  projectId: string | null
  projectName: string
  mode: AppMode
  busy: boolean
  error: string | null
  progress: ProgressState
  sourceFile: File | null
  sourceUrl: string | null
  sourceBlob: Blob | null
  sourceKind: 'audio' | 'video' | 'midi' | null
  audioSource: AudioSourceMode
  pianoQuality: PianoQuality
  sourceName: string
  clipStart: number
  clipEnd: number | null
  skipDuet: boolean
  waveform: number[]
  performanceMidi: ParsedMidi | null
  transkunResult: TranskunResult | null
  cleanedResult: CleanedResult | null
  playbackMidi: ParsedMidi | null
  duetArtifacts: DuetArtifacts | null
  cleanupOptions: CleanupOptions
  engravingConfig: EngravingConfig
  visualSettings: VisualSettings
  recentProjects: ProjectRecord[]
  gpu: { checked: boolean; supported: boolean; label: string }
  settingsOpen: boolean
  helpOpen: boolean
}

export const initialStudioState: StudioState = {
  projectId: null,
  projectName: '',
  mode: 'input',
  busy: false,
  error: null,
  progress: { stage: '', progress: 0, message: '' },
  sourceFile: null,
  sourceUrl: null,
  sourceBlob: null,
  sourceKind: null,
  audioSource: 'synth',
  pianoQuality: DEFAULT_PIANO_QUALITY,
  sourceName: '',
  clipStart: 0,
  clipEnd: null,
  skipDuet: false,
  waveform: [],
  performanceMidi: null,
  transkunResult: null,
  cleanedResult: null,
  playbackMidi: null,
  duetArtifacts: null,
  cleanupOptions: { ...DEFAULT_CLEANUP_OPTIONS },
  engravingConfig: { ...DEFAULT_ENGRAVING_CONFIG },
  visualSettings: cloneSettings(DEFAULT_VISUAL_SETTINGS),
  recentProjects: [],
  gpu: { checked: false, supported: false, label: '尚未检测' },
  settingsOpen: false,
  helpOpen: false,
}

export function canUseOriginalAudio(sourceKind: StudioState['sourceKind'], sourceUrl: string | null): boolean {
  return !!sourceUrl && (sourceKind === 'audio' || sourceKind === 'video')
}

export function normalizeAudioSource(mode: AudioSourceMode | undefined, sourceKind: StudioState['sourceKind'], sourceUrl: string | null): AudioSourceMode {
  return mode === 'original' && canUseOriginalAudio(sourceKind, sourceUrl) ? 'original' : 'synth'
}

export function normalizePianoQuality(value: unknown): PianoQuality {
  return value === 'high' ? 'high' : DEFAULT_PIANO_QUALITY
}

export const studioStore = new Store<StudioState>(initialStudioState)

export function patchStudio(patch: Partial<StudioState> | ((state: StudioState) => Partial<StudioState>)): void {
  studioStore.setState((prev) => ({
    ...prev,
    ...(typeof patch === 'function' ? patch(prev) : patch),
  }))
}

export function setProgress(stage: string, progress: number, message: string, step?: string): void {
  patchStudio({ progress: { stage, progress: Math.max(0, Math.min(1, progress)), message, ...(step ? { step } : {}) } })
}

export function resetStudio(keepRecent = true): void {
  const recent = keepRecent ? studioStore.state.recentProjects : []
  const gpu = studioStore.state.gpu
  studioStore.setState(() => ({ ...initialStudioState, recentProjects: recent, gpu }))
}

export function applyVisualSettings(settings: VisualSettings): void {
  patchStudio({ visualSettings: cloneSettings(settings) })
}

export function buildProjectRecord(state: StudioState): ProjectRecord {
  return {
    id: state.projectId || 'draft',
    name: state.projectName || state.sourceName || '未命名演奏',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sourceKind: state.sourceKind ?? 'midi',
    audioSource: state.audioSource,
    pianoQuality: state.pianoQuality,
    sourceName: state.sourceName,
    duration: state.playbackMidi?.duration ?? state.performanceMidi?.duration ?? 0,
    hasAudio: !!state.sourceBlob,
    clipStart: state.clipStart,
    clipEnd: state.clipEnd ?? undefined,
    skipDuet: state.skipDuet,
    performanceMidi: state.performanceMidi ?? undefined,
    transkunResult: state.transkunResult ?? undefined,
    cleaned: state.cleanedResult ?? undefined,
    duet: state.duetArtifacts ? {
      musicxml: state.duetArtifacts.musicxml,
      review: state.duetArtifacts.review,
      scoreMidiBase64: undefined,
      records: state.duetArtifacts.records,
      frames: state.duetArtifacts.frames,
      report: state.duetArtifacts.report,
      sync: state.duetArtifacts.sync,
      engravingConfig: state.duetArtifacts.engravingConfig,
    } : undefined,
    cleanupOptions: state.cleanupOptions,
    visualSettings: state.visualSettings as unknown as Record<string, unknown>,
    stage: state.mode,
  }
}
