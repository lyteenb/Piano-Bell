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

export function preloadModeChunk(mode: AppMode): void {
  if (mode === 'review') void preloadReviewStage().catch(() => undefined)
  else if (mode === 'score') void preloadScoreView().catch(() => undefined)
  else if (mode === 'perform') {
    void preloadWaterfallStage().catch(() => undefined)
    void preloadScoreView().catch(() => undefined)
  }
}

export function preloadAllStageChunks(): void {
  void preloadReviewStage().catch(() => undefined)
  void preloadWaterfallStage().catch(() => undefined)
  void preloadScoreView().catch(() => undefined)
}

/** Staggered idle prefetch after First Paint so Cloudflare stage switches feel instant without slowing initial load. */
export function scheduleIdleStagePrefetch(): () => void {
  if (typeof window === 'undefined') return () => undefined
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
  if (conn?.saveData) return () => undefined

  let cancelled = false
  let scoreTimer = 0
  const run = () => {
    if (cancelled) return
    void preloadReviewStage().catch(() => undefined)
    void preloadWaterfallStage().catch(() => undefined)
    scoreTimer = window.setTimeout(() => {
      if (!cancelled) void preloadScoreView().catch(() => undefined)
    }, 650)
  }

  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number
    cancelIdleCallback?: (id: number) => void
  }
  let idleId = 0
  let fallbackTimer = 0
  if (typeof w.requestIdleCallback === 'function') {
    idleId = w.requestIdleCallback(run, { timeout: 1800 })
  } else {
    fallbackTimer = window.setTimeout(run, 1000)
  }
  return () => {
    cancelled = true
    if (idleId && typeof w.cancelIdleCallback === 'function') w.cancelIdleCallback(idleId)
    if (fallbackTimer) window.clearTimeout(fallbackTimer)
    if (scoreTimer) window.clearTimeout(scoreTimer)
  }
}
