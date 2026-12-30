import type { AppMode } from './types'

let reviewPromise: Promise<typeof import('../components/ReviewStage')> | null = null
let waterfallPromise: Promise<typeof import('../components/WaterfallStage')> | null = null
let scoreViewPromise: Promise<typeof import('../components/ScoreView')> | null = null
let pdfPromise: Promise<typeof import('./scorePdf')> | null = null
let audioExportPromise: Promise<typeof import('./visualizer/exportAudio')> | null = null

export function preloadReviewStage() {
  if (!reviewPromise) {
    reviewPromise = import('../components/ReviewStage').catch((err) => {
      reviewPromise = null
      throw err
    })
  }
  return reviewPromise
}

export function preloadWaterfallStage() {
  if (!waterfallPromise) {
    waterfallPromise = import('../components/WaterfallStage').catch((err) => {
      waterfallPromise = null
      throw err
    })
  }
  return waterfallPromise
}

export function preloadScoreView() {
  if (!scoreViewPromise) {
    scoreViewPromise = import('../components/ScoreView').catch((err) => {
      scoreViewPromise = null
      throw err
    })
  }
  return scoreViewPromise
}

export function preloadPdfExporter() {
  if (!pdfPromise) {
    pdfPromise = import('./scorePdf').catch((err) => {
      pdfPromise = null
      throw err
    })
  }
  return pdfPromise
}

export function preloadAudioExporter() {
  if (!audioExportPromise) {
    audioExportPromise = import('./visualizer/exportAudio').catch((err) => {
      audioExportPromise = null
      throw err
    })
  }
  return audioExportPromise
}

export function allowPrefetch(): boolean {
  if (typeof navigator === 'undefined' || !navigator.onLine) return false
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection
  return !conn?.saveData && !['slow-2g', '2g', '3g'].includes(conn?.effectiveType ?? '')
}

export function preloadModeChunk(mode: AppMode, withScore = false): void {
  if (!allowPrefetch()) return
  if (mode === 'review') void preloadReviewStage().catch(() => undefined)
  if (mode === 'perform') void preloadWaterfallStage().catch(() => undefined)
  if (withScore && (mode === 'score' || mode === 'perform')) void preloadScoreView().catch(() => undefined)
}

export function preloadForFile(): void {
  preloadModeChunk('review')
  preloadModeChunk('perform')
}
