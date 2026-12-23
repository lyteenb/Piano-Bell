import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay'
import type { EngravedBar, SyncMap } from '../lib/types'
import { measureIndexAtBeat, performanceTimeToScoreBeat, resolveScoreBars, scoreBeatToPerformanceTime } from '../lib/scoreSync'
import { beatAtSvgPoint, buildScoreTimeline, locateBeatOnTimeline, type ScoreTimelineIndex } from '../lib/scoreTimeline'
import type { ScoreSettings } from '../lib/visualizer/settings'

export interface ScorePageInfo {
  totalMeasures: number
  totalPages: number
  fromMeasure: number
  toMeasure: number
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
  measuresPerPage?: number
  zoom?: number
  showMeasureNumbers?: boolean
  measureOffset?: number
  autoPageTurn?: boolean
  onPageInfo?: (info: ScorePageInfo) => void
  onAutoPageChange?: (page: number) => void
  onSeekTime?: (seconds: number) => void
  onActiveMeasureChange?: (measureNumber: number) => void
}

function applySafeSvgColors(host: HTMLElement, mainHex: string): void {
  const svg = host.querySelector('svg')
  if (!svg) return
  const color = `#${mainHex.replace('#', '').slice(0, 6)}`
  const els = svg.querySelectorAll('path, line, rect, polygon, polyline, circle, ellipse, text')
  for (const el of els) {
    const tag = el.tagName.toLowerCase()
    if (tag === 'text') {
      el.setAttribute('fill', color)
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
      const padY = 10
      const cropY = Math.max(0, Math.floor(bbox.y - padY))
      const cropBottom = Math.ceil(bbox.y + bbox.height + padY)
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

export const ScoreView = forwardRef<ScoreViewHandle, ScoreViewProps>(function ScoreView(
  {
    musicxml,
    sync,
    scoreSettings,
    className,
    mode,
    compact = false,
    page = 1,
    measuresPerPage = 16,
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
  const viewportRef = useRef<HTMLDivElement>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const hostRef = useRef<HTMLDivElement>(null)
  const cursorRef = useRef<HTMLDivElement>(null)
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null)
  const timelineRef = useRef<ScoreTimelineIndex | null>(null)
  const lastTimeRef = useRef(0)
  const lastWidthRef = useRef(0)
  const lastReportedMeasureRef = useRef(-1)
  const resizeTimerRef = useRef<number | null>(null)

  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')

  const bars = useMemo(() => resolveScoreBars(sync, musicxml), [sync, musicxml])
  const totalMeasures = Math.max(1, bars.length)
  const safePerPage = Math.max(4, Math.min(64, Math.round(measuresPerPage || 16)))
  const totalPages = effectiveMode === 'page' ? Math.max(1, Math.ceil(totalMeasures / safePerPage)) : 1
  const safePage = effectiveMode === 'page' ? Math.max(1, Math.min(totalPages, Math.round(page || 1))) : 1
  const startIdx = effectiveMode === 'page' ? (safePage - 1) * safePerPage : 0
  const endIdx = effectiveMode === 'page' ? Math.min(bars.length - 1, safePage * safePerPage - 1) : Math.max(0, bars.length - 1)
  const fromMeasure = effectiveMode === 'page' ? (bars[startIdx]?.number ?? (startIdx + 1)) : (bars[0]?.number ?? 1)
  const toMeasure = effectiveMode === 'page' ? (bars[endIdx]?.number ?? (endIdx + 1)) : (bars[endIdx]?.number ?? totalMeasures)

  const refs = useRef({
    sync,
    bars,
    scoreSettings,
    effectiveMode,
    safePage,
    safePerPage,
    totalPages,
    measureOffset,
    autoPageTurn,
    onAutoPageChange,
    onActiveMeasureChange,
  })
  refs.current = {
    sync,
    bars,
    scoreSettings,
    effectiveMode,
    safePage,
    safePerPage,
    totalPages,
    measureOffset,
    autoPageTurn,
    onAutoPageChange,
    onActiveMeasureChange,
  }

  useEffect(() => {
    onPageInfo?.({ totalMeasures, totalPages, fromMeasure, toMeasure })
  }, [totalMeasures, totalPages, fromMeasure, toMeasure, onPageInfo])

  const getScaleInfo = () => {
    const svg = hostRef.current?.querySelector('svg') ?? null
    const timeline = timelineRef.current
    if (!svg || !timeline || timeline.svgWidth <= 0) return null
    const rect = svg.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    return {
      svg,
      rect,
      scaleX: rect.width / timeline.svgWidth,
      scaleY: rect.height / Math.max(1, timeline.svgHeight),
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

    if (current.effectiveMode === 'page') {
      const targetPage = Math.max(1, Math.min(current.totalPages, Math.floor(measureIdx / current.safePerPage) + 1))
      if (allowAutoTurn && current.autoPageTurn && targetPage !== current.safePage) {
        current.onAutoPageChange?.(targetPage)
        return
      }
      if (targetPage !== current.safePage) {
        if (cursorEl) cursorEl.style.opacity = '0'
        return
      }
    }

    const located = locateBeatOnTimeline(timeline, beat)
    const scaleInfo = getScaleInfo()
    if (!located || !scaleInfo) {
      if (cursorEl) cursorEl.style.opacity = '0'
      return
    }

    const x = located.x * scaleInfo.scaleX
    const y = located.y * scaleInfo.scaleY
    const h = Math.max(24, located.height * scaleInfo.scaleY)
    const s = current.scoreSettings
    const isTypewriter = s?.displayEffect === 'typewriter'
    const cursorColor = s ? `#${s.cursorColor.slice(0, 6)}` : '#00a8cf'
    const cursorOpacity = s ? Math.max(0.15, Math.min(1, s.cursorBrightness)) : 0.9

    if (cursorEl) {
      if (isTypewriter && current.effectiveMode === 'strip') {
        cursorEl.style.opacity = '0'
      } else {
        cursorEl.style.opacity = String(cursorOpacity)
        cursorEl.style.backgroundColor = cursorColor
        cursorEl.style.height = `${h.toFixed(1)}px`
        cursorEl.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`
      }
    }

    if (current.effectiveMode === 'strip') {
      const viewport = viewportRef.current
      const track = trackRef.current
      const host = hostRef.current
      if (viewport && track) {
        const vw = viewport.clientWidth
        const totalW = scaleInfo.rect.width
        const anchor = vw * 0.3
        const maxScroll = Math.max(0, totalW - vw)
        const scrollX = Math.max(0, Math.min(maxScroll, x - anchor))
        track.style.transform = `translate3d(${(-scrollX).toFixed(1)}px, 0, 0)`
        if (host) {
          if (isTypewriter) {
            const revealRight = Math.max(0, totalW - Math.min(totalW, x + 6))
            host.style.clipPath = `inset(0 ${revealRight.toFixed(1)}px 0 0)`
          } else {
            host.style.clipPath = ''
          }
        }
      }
    } else if (hostRef.current) {
      hostRef.current.style.clipPath = ''
    }
  }

  const rebuildTimeline = () => {
    const osmd = osmdRef.current
    const host = hostRef.current
    if (!osmd || !host) return
    const svg = host.querySelector('svg') as SVGSVGElement | null
    if (!svg) return
    if (refs.current.effectiveMode === 'strip') {
      applySafeSvgColors(host, refs.current.scoreSettings?.mainColor ?? 'ffffffff')
      cropAndFitStripSvg(host)
    }
    timelineRef.current = buildScoreTimeline(osmd, svg, refs.current.bars)
    updateCursorAtTime(lastTimeRef.current, false)
  }

  useImperativeHandle(ref, () => ({
    setTime: (seconds: number) => updateCursorAtTime(seconds, true),
    resize: () => {
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current)
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null
        const osmd = osmdRef.current
        const host = hostRef.current
        if (!osmd || !host) return
        if (refs.current.effectiveMode === 'page') {
          const w = viewportRef.current?.clientWidth ?? 0
          if (w <= 0 || Math.abs(w - lastWidthRef.current) < 6) {
            updateCursorAtTime(lastTimeRef.current, false)
            return
          }
          lastWidthRef.current = w
          try {
            osmd.render()
            rebuildTimeline()
          } catch { /* noop */ }
        } else {
          updateCursorAtTime(lastTimeRef.current, false)
        }
      }, 120)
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
    setReady(false)
    setError('')
    if (!musicxml) return

    try {
      const isStrip = effectiveMode === 'strip'
      const mainHex = isStrip ? `#${(scoreSettings?.mainColor ?? 'ffffffff').replace('#', '').slice(0, 6)}` : '#16232d'
      const osmd = new OpenSheetMusicDisplay(host, {
        backend: 'svg',
        autoResize: false,
        drawTitle: !isStrip && safePage === 1,
        drawSubtitle: false,
        drawComposer: false,
        drawLyricist: false,
        drawPartNames: false,
        drawCredits: false,
        drawMeasureNumbers: isStrip ? true : showMeasureNumbers,
        drawMeasureNumbersOnlyAtSystemStart: false,
        followCursor: false,
        renderSingleHorizontalStaffline: isStrip,
        drawFromMeasureNumber: isStrip ? 0 : fromMeasure,
        drawUpToMeasureNumber: isStrip ? Number.MAX_SAFE_INTEGER : toMeasure,
        defaultColorMusic: mainHex,
        defaultColorTitle: mainHex,
        defaultColorLabel: mainHex,
        defaultColorRest: mainHex,
        defaultColorNotehead: mainHex,
        defaultColorStem: mainHex,
      } as any)
      osmd.EngravingRules.RenderSingleHorizontalStaffline = isStrip
      osmd.EngravingRules.PageTopMargin = isStrip ? 0.2 : 3
      osmd.EngravingRules.PageBottomMargin = isStrip ? 0.2 : 3
      osmd.EngravingRules.PageLeftMargin = isStrip ? 0.8 : 2.5
      osmd.EngravingRules.PageRightMargin = isStrip ? 0.8 : 2.5
      if (isStrip) {
        if ('StaffDistance' in osmd.EngravingRules) osmd.EngravingRules.StaffDistance = 6.0
        if ('BetweenStaffDistance' in osmd.EngravingRules) osmd.EngravingRules.BetweenStaffDistance = 5.5
        osmd.Zoom = 0.58
      } else {
        osmd.Zoom = Math.max(0.5, Math.min(1.8, zoom || 0.9))
      }
      osmdRef.current = osmd
      lastWidthRef.current = viewportRef.current?.clientWidth ?? 0

      osmd.load(musicxml).then(() => {
        if (disposed) return
        osmd.render()
        if (isStrip) {
          applySafeSvgColors(host, scoreSettings?.mainColor ?? 'ffffffff')
          cropAndFitStripSvg(host)
        }
        timelineRef.current = buildScoreTimeline(osmd, host.querySelector('svg') as SVGSVGElement | null, refs.current.bars)
        setReady(true)
        updateCursorAtTime(lastTimeRef.current, false)
      }).catch((err) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err))
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }

    return () => {
      disposed = true
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = null
      }
      osmdRef.current = null
      timelineRef.current = null
      host.innerHTML = ''
    }
  }, [musicxml, effectiveMode, fromMeasure, toMeasure, safePage, showMeasureNumbers, zoom])

  // Re-apply strip color without reloading MusicXML
  useEffect(() => {
    if (!ready || effectiveMode !== 'strip' || !hostRef.current) return
    applySafeSvgColors(hostRef.current, scoreSettings?.mainColor ?? 'ffffffff')
    updateCursorAtTime(lastTimeRef.current, false)
  }, [ready, effectiveMode, scoreSettings?.mainColor])

  // Re-position cursor immediately on displayEffect / cursorColor / measureOffset changes
  useEffect(() => {
    if (ready) updateCursorAtTime(lastTimeRef.current, false)
  }, [ready, scoreSettings?.displayEffect, scoreSettings?.cursorColor, scoreSettings?.cursorBrightness, measureOffset])

  const handleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!onSeekTime || effectiveMode !== 'page') return
    const timeline = timelineRef.current
    const scaleInfo = getScaleInfo()
    if (!timeline || !scaleInfo) return
    const localX = (event.clientX - scaleInfo.rect.left) / scaleInfo.scaleX
    const localY = (event.clientY - scaleInfo.rect.top) / scaleInfo.scaleY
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
      {error && <div className="score-error">乐谱渲染失败：{error}</div>}
      <div ref={trackRef} className="score-strip-track">
        <div ref={hostRef} className="score-osmd-host" aria-label="MusicXML 乐谱" />
        <div ref={cursorRef} className="score-playhead-cursor" aria-hidden="true" />
      </div>
    </div>
  )
})
