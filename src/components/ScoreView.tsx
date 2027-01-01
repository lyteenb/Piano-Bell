import { Loader } from '@mantine/core'
import { forwardRef, useEffect, useLayoutEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay'
import type { EngravedBar, SyncMap } from '../lib/types'
import { measureIndexAtBeat, performanceTimeToScoreBeat, resolveScoreBars, scoreBeatToPerformanceTime } from '../lib/scoreSync'
import { beatAtSvgPoint, buildScoreTimeline, locateBeatOnTimeline, type ScoreTimelineIndex } from '../lib/scoreTimeline'
import {
  PDF_PAGE_MARGINS,
  PDF_RENDER_WIDTH_PX,
  extractSystemBounds,
  findPageForMeasure,
  planVerticalSlices,
  resolveScorePageZoom,
  type PlannedSlice,
} from '../lib/scorePdfLayout'
import type { ScoreSettings } from '../lib/visualizer/settings'

export interface ScorePageInfo {
  totalMeasures: number
  totalPages: number
  fromMeasure: number
  toMeasure: number
  pages: Array<{ fromMeasure: number; toMeasure: number }>
}

export interface ScoreExportSource {
  svg: SVGSVGElement
  timeline: ScoreTimelineIndex
  bars: EngravedBar[]
}

export interface ScoreViewHandle {
  setTime: (seconds: number) => void
  resize: () => void
  getExportSource: () => ScoreExportSource | null
}

interface ScoreViewProps {
  musicxml?: string
  sync?: SyncMap
  scoreSettings?: ScoreSettings
  className?: string
  mode?: 'page' | 'strip'
  /** Kept for backwards compatibility; `mode` takes precedence. */
  compact?: boolean
  page?: number
  zoom?: number
  showMeasureNumbers?: boolean
  measureOffset?: number
  autoPageTurn?: boolean
  onPageInfo?: (info: ScorePageInfo) => void
  onAutoPageChange?: (page: number) => void
  onSeekTime?: (seconds: number) => void
  onActiveMeasureChange?: (measureNumber: number) => void
}

// OSMD needs one full layout for ties and cursor geometry. Only paint measures
// on the current or adjacent pages. Keep unmeasurable groups visible.
function pageMeasures(svg: SVGSVGElement, slices: PlannedSlice[]) {
  if (slices.length < 5) return []
  const matrix = svg.getScreenCTM()
  if (!matrix || matrix.d <= 0 || matrix.b || matrix.c) return []
  const groups: { element: SVGGElement; top: number; bottom: number }[] = []
  for (const element of svg.querySelectorAll<SVGGElement>('g.vf-measure')) {
    const rect = element.getBoundingClientRect()
    if (!rect.height || element.style.display) continue
    groups.push({ element, top: (rect.top - matrix.f) / matrix.d,
      bottom: (rect.bottom - matrix.f) / matrix.d })
  }
  return groups
}

function liftWordExpressions(svg: SVGSVGElement | null, zoom: number): void {
  if (!svg) return
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1
  const lift = Math.max(4, Math.round(15 * z))
  const pad = Math.max(3, Math.round(5 * z))
  const words = Array.from(svg.querySelectorAll<SVGTextElement>('text.osmd-words, .osmd-words text'))
  const chords = Array.from(svg.querySelectorAll<SVGTextElement>('text.osmd-chord-symbol, .osmd-chord-symbol text'))
  const tempos = Array.from(svg.querySelectorAll<SVGTextElement>('text.osmd-tempo, .osmd-tempo text'))

  const safeBox = (el: SVGGraphicsElement) => {
    try {
      const b = el.getBBox()
      return b && b.width > 0 && b.height > 0 ? b : null
    } catch {
      return null
    }
  }
  const shiftY = (el: SVGTextElement, dy: number) => {
    const y = Number.parseFloat(el.getAttribute('y') ?? '')
    if (Number.isFinite(y)) el.setAttribute('y', (y + dy).toFixed(2))
  }

  if (!words.length) return
  for (const node of words) shiftY(node, -lift)
  const chordBoxes = chords.map(safeBox)
  for (const node of words) {
    const wb = safeBox(node)
    if (!wb) continue
    // If word expression (e.g. Swing) overlaps a beat-1 chord symbol, lift the word cleanly above the chord
    for (const cb of chordBoxes) {
      if (!cb) continue
      const xOverlap = wb.x < cb.x + cb.width + 4 && wb.x + wb.width > cb.x - 4
      const yOverlap = wb.y < cb.y + cb.height + 2 && wb.y + wb.height > cb.y - 2
      if (xOverlap && yOverlap) {
        const extra = (wb.y + wb.height) - (cb.y - pad)
        if (extra > 0) shiftY(node, -extra)
        break
      }
    }
    // Keep metronome / tempo label cleanly above any lifted word expression
    const wb2 = safeBox(node)
    if (!wb2) continue
    for (const tm of tempos) {
      const tb = safeBox(tm)
      if (!tb) continue
      const xOverlap = wb2.x < tb.x + tb.width + 6 && wb2.x + wb2.width > tb.x - 6
      const yOverlap = tb.y < wb2.y + wb2.height + 2 && tb.y + tb.height > wb2.y - 2
      if (xOverlap && yOverlap) {
        const extra = (tb.y + tb.height) - (wb2.y - pad)
        if (extra > 0) shiftY(tm, -extra)
      }
    }
  }
}

function applySafeSvgColors(host: HTMLElement, mainHex: string): void {
  const svg = host.querySelector('svg')
  if (!svg) return
  const color = `#${mainHex.replace('#', '').slice(0, 6)}`
  const els = svg.querySelectorAll('path, line, rect, polygon, polyline, circle, ellipse, text, tspan')
  for (const el of els) {
    const tag = el.tagName.toLowerCase()
    if (tag === 'text' || tag === 'tspan') {
      el.setAttribute('fill', color)
      const stAttr = el.getAttribute('style')
      if (stAttr && /fill\s*:/i.test(stAttr)) {
        el.setAttribute('style', stAttr.replace(/fill\s*:[^;]+;?/gi, ''))
      }
      continue
    }
    const fill = (el.getAttribute('fill') || '').trim().toLowerCase()
    const stroke = (el.getAttribute('stroke') || '').trim().toLowerCase()
    const style = el.getAttribute('style') || ''
    if (fill && fill !== 'none' && fill !== 'transparent') {
      el.setAttribute('fill', color)
    } else if (!fill && tag !== 'line' && tag !== 'polyline' && !/fill\s*:\s*none/i.test(style)) {
      el.setAttribute('fill', color)
    }
    if (stroke && stroke !== 'none' && stroke !== 'transparent') {
      el.setAttribute('stroke', color)
    }
  }
}

function cropAndFitStripSvg(host: HTMLElement): void {
  const svg = host.querySelector('svg') as SVGSVGElement | null
  if (!svg) return
  // Ensure OSMD's wrapper div propagates 100% height down to the SVG
  const wrapper = host.firstElementChild as HTMLElement | null
  if (wrapper && wrapper.tagName.toLowerCase() !== 'svg') {
    wrapper.style.height = '100%'
    wrapper.style.display = 'flex'
    wrapper.style.alignItems = 'center'
  }
  const vb = svg.viewBox?.baseVal
  const vbW = vb && vb.width > 0 ? vb.width : Number(svg.getAttribute('width')) || 800
  const vbH = vb && vb.height > 0 ? vb.height : Number(svg.getAttribute('height')) || 200
  try {
    const bbox = svg.getBBox()
    if (bbox && bbox.height > 20 && Number.isFinite(bbox.y) && Number.isFinite(bbox.height)) {
      const padTop = 14
      const padBottom = 10
      const cropY = Math.floor(bbox.y - padTop)
      const cropBottom = Math.ceil(bbox.y + bbox.height + padBottom)
      const cropH = Math.max(40, cropBottom - cropY)
      svg.setAttribute('viewBox', `0 ${cropY} ${vbW} ${cropH}`)
    } else if (!svg.getAttribute('viewBox')) {
      svg.setAttribute('viewBox', `0 0 ${vbW} ${vbH}`)
    }
  } catch {
    if (!svg.getAttribute('viewBox')) {
      svg.setAttribute('viewBox', `0 0 ${vbW} ${vbH}`)
    }
  }
  svg.removeAttribute('width')
  svg.removeAttribute('height')
  svg.setAttribute('preserveAspectRatio', 'xMinYMid meet')
  svg.style.height = '100%'
  svg.style.width = 'auto'
  svg.style.maxWidth = 'none'
  svg.style.display = 'block'
}

type PageLayout = { vbX: number; svgW: number; svgH: number; slices: PlannedSlice[]; groups: ReturnType<typeof pageMeasures> }

// Keep at most one detached page score. The project owns the weak key, so
// unloading the project also releases the DOM, its page groups and its timeline.
type SavedPage = {
  xml: string
  zoom: number
  numbers: boolean
  nodes: DocumentFragment
  layout: PageLayout
  timeline: ScoreTimelineIndex
}
let savedPage = new WeakMap<SyncMap, SavedPage>()

export const ScoreView = forwardRef<ScoreViewHandle, ScoreViewProps>(function ScoreView(
  {
    musicxml,
    sync,
    scoreSettings,
    className,
    mode,
    compact = false,
    page = 1,
    zoom = 0.9,
    showMeasureNumbers = true,
    measureOffset = 0,
    autoPageTurn = true,
    onPageInfo,
    onAutoPageChange,
    onSeekTime,
    onActiveMeasureChange,
  },
  ref,
) {
  const effectiveMode: 'page' | 'strip' = mode ?? (compact ? 'strip' : 'page')
  const [layoutZoom, setLayoutZoom] = useState(zoom)
  useEffect(() => {
    if (effectiveMode !== 'page' || zoom === layoutZoom) return
    const timer = setTimeout(() => setLayoutZoom(zoom), 180)
    return () => clearTimeout(timer)
  }, [zoom, layoutZoom, effectiveMode])
  const viewportRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const cursorRef = useRef<HTMLDivElement>(null)
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null)
  const timelineRef = useRef<ScoreTimelineIndex | null>(null)
  const pageLayoutRef = useRef<PageLayout | null>(null)
  const activeSliceRef = useRef<{ y0: number; y1: number }>({ y0: 0, y1: 0 })
  const lastTimeRef = useRef(0)
  const lastReportedMeasureRef = useRef(-1)
  const resizeTimerRef = useRef<number | null>(null)

  const [preview, setPreview] = useState(false)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')

  const bars = useMemo(() => resolveScoreBars(sync, musicxml), [sync, musicxml])
  const totalMeasures = Math.max(1, bars.length)
  const firstBarNum = bars[0]?.number ?? 1
  const lastBarNum = bars[bars.length - 1]?.number ?? totalMeasures
  const safePage = effectiveMode === 'page' ? Math.max(1, Math.round(page || 1)) : 1

  const refs = useRef({
    sync,
    bars,
    totalMeasures,
    firstBarNum,
    lastBarNum,
    scoreSettings,
    effectiveMode,
    safePage,
    measureOffset,
    autoPageTurn,
    onPageInfo,
    onAutoPageChange,
    onActiveMeasureChange,
  })
  refs.current = {
    sync,
    bars,
    totalMeasures,
    firstBarNum,
    lastBarNum,
    scoreSettings,
    effectiveMode,
    safePage,
    measureOffset,
    autoPageTurn,
    onPageInfo,
    onAutoPageChange,
    onActiveMeasureChange,
  }

  const getScaleInfo = () => {
    const svg = hostRef.current?.querySelector('svg') ?? null
    const timeline = timelineRef.current
    if (!svg || !timeline || timeline.svgWidth <= 0) return null
    const rect = svg.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const layout = refs.current.effectiveMode === 'page' ? pageLayoutRef.current : null
    const sliceY0 = layout ? activeSliceRef.current.y0 : 0
    const viewW = layout ? layout.svgW : timeline.svgWidth
    const viewH = layout
      ? Math.max(1, activeSliceRef.current.y1 - activeSliceRef.current.y0)
      : Math.max(1, timeline.svgHeight)
    // Account for preserveAspectRatio and fractional padding after page slicing.
    const matrix = svg.getScreenCTM()
    const vb = svg.viewBox.baseVal
    const mapped = matrix && matrix.a > 0 && matrix.d > 0 && vb.width > 0 && vb.height > 0
    return {
      svg,
      rect,
      sliceY0,
      insetX: mapped ? matrix.e + vb.x * matrix.a - rect.left : 0,
      insetY: mapped ? matrix.f + vb.y * matrix.d - rect.top : 0,
      scaleX: mapped ? matrix.a : rect.width / viewW,
      scaleY: mapped ? matrix.d : rect.height / viewH,
    }
  }

  const updateCursorAtTime = (seconds: number, allowAutoTurn = true) => {
    lastTimeRef.current = seconds
    const current = refs.current
    const cursorEl = cursorRef.current
    const timeline = timelineRef.current
    if (!timeline || !timeline.entries.length) {
      if (cursorEl) cursorEl.style.opacity = '0'
      return
    }
    const beat = performanceTimeToScoreBeat(current.sync, seconds, current.measureOffset, current.bars)
    const measureIdx = measureIndexAtBeat(current.bars, beat)
    const measureNum = current.bars[measureIdx]?.number ?? (measureIdx + 1)
    if (measureNum !== lastReportedMeasureRef.current) {
      lastReportedMeasureRef.current = measureNum
      current.onActiveMeasureChange?.(measureNum)
    }

    const located = locateBeatOnTimeline(timeline, beat)
    if (current.effectiveMode === 'page') {
      const slices = pageLayoutRef.current?.slices ?? []
      if (slices.length > 0) {
        const clampedCurrent = Math.max(1, Math.min(slices.length, current.safePage))
        let targetPage = findPageForMeasure(slices, measureNum)
        if (located && slices[targetPage - 1]) {
          const s = slices[targetPage - 1]
          const hasMeasureBounds = typeof s.fromMeasure === 'number' && typeof s.toMeasure === 'number'
          if (!hasMeasureBounds) {
            const idx = slices.findIndex((sl) => located.y < sl.y1)
            targetPage = idx >= 0 ? idx + 1 : slices.length
          }
        }
        if (allowAutoTurn && current.autoPageTurn && targetPage !== clampedCurrent) {
          current.onAutoPageChange?.(targetPage)
          return
        }
        if (targetPage !== clampedCurrent) {
          if (cursorEl) cursorEl.style.opacity = '0'
          return
        }
      }
    }

    const scaleInfo = getScaleInfo()
    if (!located || !scaleInfo) {
      if (cursorEl) cursorEl.style.opacity = '0'
      return
    }

    const x = scaleInfo.insetX + located.x * scaleInfo.scaleX
    const y = scaleInfo.insetY + (located.y - scaleInfo.sliceY0) * scaleInfo.scaleY
    const h = Math.max(24, located.height * scaleInfo.scaleY)
    const s = current.scoreSettings
    const cursorColor = s ? `#${s.cursorColor.slice(0, 6)}` : '#00a8cf'
    const cursorOpacity = s ? Math.max(0.15, Math.min(1, s.cursorBrightness)) : 0.9

    if (cursorEl) {
      cursorEl.style.opacity = String(cursorOpacity)
      cursorEl.style.backgroundColor = cursorColor
      cursorEl.style.height = `${h.toFixed(1)}px`
      cursorEl.style.transform = `translate3d(${(x - 1.5).toFixed(1)}px, ${y.toFixed(1)}px, 0)`
    }

    if (current.effectiveMode === 'strip') {
      const viewport = viewportRef.current
      const track = trackRef.current
      if (viewport && track) {
        const vw = viewport.clientWidth
        const totalW = scaleInfo.rect.width
        const anchor = vw * 0.3
        const maxScroll = Math.max(0, totalW - vw)
        const scrollX = Math.max(0, Math.min(maxScroll, x - anchor))
        track.style.transform = `translate3d(${(-scrollX).toFixed(1)}px, 0, 0)`
      }
    }
    if (hostRef.current) {
      hostRef.current.style.clipPath = ''
    }
  }

  const applyPageSlice = (requestedPage: number) => {
    const layout = pageLayoutRef.current
    const host = hostRef.current
    const svg = host?.querySelector('svg') as SVGSVGElement | null
    const current = refs.current
    if (!layout || !host || !svg || !layout.slices.length) return
    const clampedPage = Math.max(1, Math.min(layout.slices.length, Math.round(requestedPage || 1)))
    const slice = layout.slices[clampedPage - 1]
    const top = layout.slices[Math.max(0, clampedPage - 2)].y0
    const bottom = layout.slices[Math.min(layout.slices.length - 1, clampedPage)].y1
    for (const group of layout.groups) {
      const display = group.bottom < top || group.top > bottom ? 'none' : ''
      if (group.element.style.display !== display) group.element.style.display = display
    }
    const sliceH = Math.max(1, slice.y1 - slice.y0)
    activeSliceRef.current = { y0: slice.y0, y1: slice.y1 }

    const wrapper = host.firstElementChild as HTMLElement | null
    if (wrapper && wrapper.tagName.toLowerCase() !== 'svg') {
      wrapper.style.width = '100%'
      wrapper.style.height = 'auto'
    }
    svg.setAttribute('viewBox', `${layout.vbX.toFixed(2)} ${slice.y0.toFixed(2)} ${layout.svgW.toFixed(2)} ${sliceH.toFixed(2)}`)
    svg.setAttribute('width', String(Math.round(layout.svgW)))
    svg.setAttribute('height', String(Math.round(sliceH)))
    svg.style.width = '100%'
    svg.style.maxWidth = '100%'
    svg.style.height = 'auto'

    const pages = layout.slices.map((s) => ({
      fromMeasure: typeof s.fromMeasure === 'number' ? s.fromMeasure : current.firstBarNum,
      toMeasure: typeof s.toMeasure === 'number' ? s.toMeasure : current.lastBarNum,
    }))
    const active = pages[clampedPage - 1]
    current.onPageInfo?.({
      totalMeasures: current.totalMeasures,
      totalPages: layout.slices.length,
      fromMeasure: active.fromMeasure,
      toMeasure: active.toMeasure,
      pages,
    })
    updateCursorAtTime(lastTimeRef.current, false)
  }

  useImperativeHandle(ref, () => ({
    setTime: (seconds: number) => updateCursorAtTime(seconds, true),
    resize: () => {
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current)
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null
        updateCursorAtTime(lastTimeRef.current, false)
      }, 60)
    },
    getExportSource: () => {
      const svg = hostRef.current?.querySelector('svg') as SVGSVGElement | null
      const timeline = timelineRef.current
      if (!svg || !timeline || !timeline.entries.length) return null
      return { svg, timeline, bars: refs.current.bars }
    },
  }), [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let disposed = false
    host.innerHTML = ''
    host.style.clipPath = ''
    if (trackRef.current) trackRef.current.style.transform = ''
    if (cursorRef.current) cursorRef.current.style.opacity = '0'
    timelineRef.current = null
    pageLayoutRef.current = null
    activeSliceRef.current = { y0: 0, y1: 0 }
    setPreview(false)
    setReady(false)
    setError('')
    if (!musicxml) return

    const isStrip = effectiveMode === 'strip'
    const firstLayout = !sync || !savedPage.has(sync)
    const key = !isStrip ? sync : undefined
    const previous = key && savedPage.get(key)
    if (!isStrip) savedPage = new WeakMap()
    let frame = 0
    let resume: (() => void) | undefined
    const yieldForPaint = () => new Promise<void>(resolve => {
      resume = resolve
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => resolve())
      })
    })
    const cleanup = () => {
      disposed = true
      cancelAnimationFrame(frame)
      resume?.()
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = null
      }
      const layout = pageLayoutRef.current
      const timeline = timelineRef.current
      // Limit retained DOM on very large scores. Do not retain the OSMD instance.
      if (key && layout && timeline && host.childElementCount &&
          host.getElementsByTagName('*').length <= 50000) {
        const nodes = document.createDocumentFragment()
        nodes.append(...Array.from(host.childNodes))
        savedPage.set(key, { xml: musicxml, zoom: layoutZoom, numbers: showMeasureNumbers, nodes, layout, timeline })
      }
      host.style.width = ''
      osmdRef.current = null
      timelineRef.current = null
      pageLayoutRef.current = null
      host.replaceChildren()
    }
    if (previous && previous.xml === musicxml && previous.zoom === layoutZoom &&
        previous.numbers === showMeasureNumbers) {
      host.appendChild(previous.nodes)
      timelineRef.current = previous.timeline
      pageLayoutRef.current = previous.layout
      applyPageSlice(refs.current.safePage)
      setReady(true)
      return cleanup
    }

    try {
      const mainHex = isStrip ? `#${(scoreSettings?.mainColor ?? 'ffffffff').replace('#', '').slice(0, 6)}` : '#111820'
      const osmd = new OpenSheetMusicDisplay(host, {
        backend: 'svg',
        autoResize: false,
        disableCursor: true,
        drawTitle: !isStrip,
        drawSubtitle: false,
        drawComposer: false,
        drawLyricist: false,
        drawPartNames: false,
        drawCredits: false,
        drawMeasureNumbers: isStrip ? true : showMeasureNumbers,
        drawMeasureNumbersOnlyAtSystemStart: false,
        followCursor: false,
        renderSingleHorizontalStaffline: isStrip,
        drawFromMeasureNumber: isStrip ? 0 : 1,
        drawUpToMeasureNumber: Number.MAX_SAFE_INTEGER,
        defaultColorMusic: mainHex,
        defaultColorTitle: mainHex,
        defaultColorLabel: mainHex,
        defaultColorRest: mainHex,
        defaultColorNotehead: mainHex,
        defaultColorStem: mainHex,
      } as any)
      const hasHarmony = musicxml.includes('<harmony')
      osmd.EngravingRules.RenderSingleHorizontalStaffline = isStrip
      osmd.EngravingRules.RenderChordSymbols = true
      osmd.EngravingRules.DefaultColorChordSymbol = mainHex
      osmd.EngravingRules.TempoYSpacing = 1.2
      if (hasHarmony) {
        // Keep alignment enabled with identical chord typography/baseline on both score page and strip;
        // strip uses per-measure alignment so distant high climaxes never lift the whole song's baseline.
        osmd.EngravingRules.ChordSymbolYAlignment = true
        osmd.EngravingRules.ChordSymbolYAlignmentScope = isStrip ? 'measure' : 'staffline'
        osmd.EngravingRules.ChordOverlapAllowedIntoNextMeasure = 0
        osmd.EngravingRules.ChordSymbolTextHeight = 1.75
        osmd.EngravingRules.ChordSymbolYOffset = 0.35
        osmd.EngravingRules.ChordSymbolMinimumBaselineAboveStaff = 2.5
        try { osmd.EngravingRules.addChordName('7sus4', '7sus4', ['4'], [], ['3']) } catch { /* ignore */ }
      }
      osmd.EngravingRules.PageTopMargin = isStrip ? (hasHarmony ? 0.6 : 0.2) : PDF_PAGE_MARGINS.top
      osmd.EngravingRules.PageBottomMargin = isStrip ? 0.2 : PDF_PAGE_MARGINS.bottom
      osmd.EngravingRules.PageLeftMargin = isStrip ? 0.8 : PDF_PAGE_MARGINS.left
      osmd.EngravingRules.PageRightMargin = isStrip ? 0.8 : PDF_PAGE_MARGINS.right
      if (isStrip) {
        if ('StaffDistance' in osmd.EngravingRules) osmd.EngravingRules.StaffDistance = 6.0
        if ('BetweenStaffDistance' in osmd.EngravingRules) osmd.EngravingRules.BetweenStaffDistance = 5.5
        osmd.Zoom = 0.58
      } else {
        osmd.Zoom = resolveScorePageZoom(layoutZoom)
      }
      osmdRef.current = osmd

      osmd.load(musicxml).then(async () => {
        if (disposed) return
        if (!isStrip) {
          // Give the opening systems one paint before finishing the layout.
          // Always measure at the same width as the PDF, including after yielding.
          const renderAtPageWidth = <T,>(draw: () => T) => {
            host.style.width = `${PDF_RENDER_WIDTH_PX}px`
            try { return draw() } finally { host.style.width = '' }
          }
          if (refs.current.safePage === 1 && refs.current.bars.length >= 96 && !document.hidden && firstLayout) {
            try {
              const batch = renderAtPageWidth(() => osmd.renderNext({ measures: 24 }))
              if (!batch.done && batch.renderedMeasures > 0) {
                setPreview(true)
                await yieldForPaint()
                if (disposed) return
                renderAtPageWidth(() => osmd.renderRemaining())
              } else if (!batch.renderedMeasures) {
                renderAtPageWidth(() => osmd.render())
              }
            } catch {
              if (disposed) return
              renderAtPageWidth(() => osmd.render())
            }
          } else {
            renderAtPageWidth(() => osmd.render())
          }
          const svgEl = host.querySelector('svg') as SVGSVGElement | null
          if (svgEl) {
            liftWordExpressions(svgEl, osmd.Zoom)
            const vb = svgEl.viewBox?.baseVal
            const vbX = vb && Number.isFinite(vb.x) ? vb.x : 0
            const svgW = (vb && vb.width > 0)
              ? vb.width
              : (Number.parseFloat(svgEl.getAttribute('width') || '0') || PDF_RENDER_WIDTH_PX)
            const svgH = (vb && vb.height > 0)
              ? vb.height
              : (Number.parseFloat(svgEl.getAttribute('height') || '0') || svgEl.getBoundingClientRect().height || 600)
            // Build timeline against full un-sliced SVG coordinates before applying page viewBox slice
            timelineRef.current = buildScoreTimeline(osmd, svgEl, refs.current.bars)
            const systems = extractSystemBounds(osmd, svgEl, svgW, svgH)
            const slices = planVerticalSlices(svgW, svgH, systems)
            pageLayoutRef.current = { vbX, svgW, svgH, slices, groups: pageMeasures(svgEl, slices) }
            // A fast re-layout can batch ready=false and ready=true into one React commit.
            // Clip the new SVG now, even when neither the page nor readiness changed.
            applyPageSlice(refs.current.safePage)
          }
          setReady(true)
        } else {
          osmd.render()
          liftWordExpressions(host.querySelector('svg') as SVGSVGElement | null, osmd.Zoom)
          applySafeSvgColors(host, scoreSettings?.mainColor ?? 'ffffffff')
          cropAndFitStripSvg(host)
          timelineRef.current = buildScoreTimeline(osmd, host.querySelector('svg') as SVGSVGElement | null, refs.current.bars)
          setReady(true)
          updateCursorAtTime(lastTimeRef.current, false)
        }
      }).catch((err) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err))
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }

    return cleanup
  }, [musicxml, effectiveMode, showMeasureNumbers, layoutZoom, sync?.bars])

  // Switch page slice instantaneously without reloading MusicXML or re-rendering OSMD
  useLayoutEffect(() => {
    if (effectiveMode === 'page') applyPageSlice(safePage)
  }, [effectiveMode, safePage])

  // Re-apply strip color without reloading MusicXML
  useEffect(() => {
    if (!ready || effectiveMode !== 'strip' || !hostRef.current) return
    applySafeSvgColors(hostRef.current, scoreSettings?.mainColor ?? 'ffffffff')
    updateCursorAtTime(lastTimeRef.current, false)
  }, [ready, effectiveMode, scoreSettings?.mainColor])

  // Re-position cursor immediately on cursorColor / cursorBrightness / measureOffset changes
  useEffect(() => {
    if (ready) updateCursorAtTime(lastTimeRef.current, false)
  }, [ready, scoreSettings?.cursorColor, scoreSettings?.cursorBrightness, measureOffset])

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!ready || !onSeekTime || effectiveMode !== 'page') return
    const timeline = timelineRef.current
    const scaleInfo = getScaleInfo()
    if (!timeline || !scaleInfo) return
    const localX = (event.clientX - scaleInfo.rect.left - scaleInfo.insetX) / scaleInfo.scaleX
    const localY = scaleInfo.sliceY0 + (event.clientY - scaleInfo.rect.top - scaleInfo.insetY) / scaleInfo.scaleY
    const beat = beatAtSvgPoint(timeline, localX, localY)
    if (beat === null) return
    const time = scoreBeatToPerformanceTime(sync, beat, measureOffset, bars)
    if (Number.isFinite(time)) onSeekTime(time)
  }

  return (
    <div
      ref={viewportRef}
      className={`score-view score-view-${effectiveMode} ${onSeekTime && effectiveMode === 'page' ? 'is-seekable' : ''} ${className ?? ''}`}
      onClick={handleClick}
    >
      {!musicxml && <div className="score-empty">完成 DuET 规范化后，这里会显示可读乐谱。</div>}
      {musicxml && !ready && !error && <div className={preview ? 'score-preview-status' : 'score-loading-overlay'} role="status"><Loader size="sm" color="felt" /><span>{preview ? '正在排版其余小节…' : '正在排版乐谱…'}</span></div>}
      {error && <div className="score-error">乐谱渲染失败：{error}</div>}
      <div ref={trackRef} className="score-strip-track" data-ready={ready && !error} data-progressive={preview && !error ? true : undefined}>
        <div ref={hostRef} className="score-osmd-host" aria-label="MusicXML 乐谱" />
        <div ref={cursorRef} className="score-playhead-cursor" aria-hidden="true" />
      </div>
    </div>
  )
})
