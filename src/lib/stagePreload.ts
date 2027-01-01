import { createElement, useEffect, useState, type ReactNode, type ComponentType } from 'react'
import type { AppMode, ProjectSummary } from './types'

// Share the component itself across prefetch and render. A resolved import must
// not suspend again on first mount, even when two stages use the score viewer.
function stage<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let ready: ComponentType<Props> | undefined
  let pending: Promise<ComponentType<Props>> | undefined
  function preload() {
    return pending ??= load().then(component => {
      ready = component
      return component
    }, error => {
      pending = undefined
      throw error
    })
  }
  function Stage({ fallback, ...props }: Props & { fallback?: ReactNode }) {
    const [loaded, setLoaded] = useState(!!ready)
    const [failed, setFailed] = useState(false)
    useEffect(() => {
      if (loaded || failed) return
      let active = true
      preload().then(() => { if (active) setLoaded(true) }, () => { if (active) setFailed(true) })
      return () => { active = false }
    }, [loaded, failed])
    if (failed) return createElement('button', {
      type: 'button', onClick: () => setFailed(false),
    }, '加载失败，点击重试')
    return ready ? createElement(ready, props as Props) : fallback ?? null
  }
  return { Stage, preload }
}

export const { Stage: ReviewStage, preload: preloadReviewStage } =
  stage(() => import('../components/ReviewStage').then(m => m.ReviewStage))
export const { Stage: WaterfallStage, preload: preloadWaterfallStage } =
  stage(() => import('../components/WaterfallStage').then(m => m.WaterfallStage))
export const { Stage: ScoreView, preload: preloadScoreView } =
  stage(() => import('../components/ScoreView').then(m => m.ScoreView))

let pdfPromise: Promise<typeof import('./scorePdf')> | null = null
let audioExportPromise: Promise<typeof import('./visualizer/exportAudio')> | null = null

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

export function preloadProject(project: ProjectSummary) {
  // Older summaries lack stage information. Wait for the full record in that case.
  if (!project.stage) return
  const target = project.stage === 'perform' ? 'perform'
    : project.hasDuet || project.stage === 'score' ? 'score' : 'review'
  preloadModeChunk(target, project.hasDuet)
}
