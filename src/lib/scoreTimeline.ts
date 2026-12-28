import type { OpenSheetMusicDisplay } from 'opensheetmusicdisplay'
import type { EngravedBar, SyncMap } from './types'
import { performanceTimeToScoreBeat } from './scoreSync'
import { cssColor, type ScoreSettings } from './visualizer/settings'

export interface TimelineEntry {
  beat: number
  measureIndex: number // 0-based index into the full piece bars
  x: number
  y: number
  height: number
  systemTop: number
  systemBottom: number
}

export interface TimelineMeasure {
  measureIndex: number // 0-based index into full piece bars
  measureNumber: number
  startBeat: number
  endBeat: number
  x: number
  y: number
  width: number
  height: number
  systemTop: number
  systemBottom: number
}

export interface ScoreTimelineIndex {
  svgWidth: number
  svgHeight: number
  entries: TimelineEntry[]
  measures: TimelineMeasure[]
}

export interface LocatedCursor {
  x: number
  y: number
  height: number
  measureIndex: number
  systemTop: number
  systemBottom: number
}

/**
 * Extract exact SVG pixel coordinates for every rendered measure and vertical staff entry
 * once after `osmd.render()`. Playback then uses O(log N) binary search with zero reflow
 * and zero `cursor.reset()` / `cursor.next()` thrashing.
 */
export function buildScoreTimeline(
  osmd: OpenSheetMusicDisplay,
  svg: SVGSVGElement | null,
  bars: EngravedBar[],
): ScoreTimelineIndex {
  if (!svg) return { svgWidth: 0, svgHeight: 0, entries: [], measures: [] }
  const vb = svg.viewBox?.baseVal
  const vbX = vb && Number.isFinite(vb.x) ? vb.x : 0
  const vbY = vb && Number.isFinite(vb.y) ? vb.y : 0
  const svgWidth = vb && vb.width > 0 ? vb.width : Number(svg.getAttribute('width')) || svg.getBoundingClientRect().width || 1
  const svgHeight = vb && vb.height > 0 ? vb.height : Number(svg.getAttribute('height')) || svg.getBoundingClientRect().height || 1

  const graphic = osmd.GraphicSheet
  if (!graphic) return { svgWidth, svgHeight, entries: [], measures: [] }

  // VexFlow draws in unscaled SVG user units. Zoom is applied by the SVG
  // viewport. The strip's padded viewBox is wider than the music itself.
  const unitPx = 10
  const firstPage = graphic.MusicPages?.[0]
  const inverse = svg.getScreenCTM()?.inverse()
  const centers = new WeakMap<SVGGraphicsElement, number>()
  const renderedCenter = (head: SVGGraphicsElement): number | undefined => {
    if (centers.has(head)) return centers.get(head)
    if (!inverse || !svg.contains(head)) return
    const rect = head.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const pt = new DOMPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    const x = pt.matrixTransform(inverse).x - vbX
    if (!Number.isFinite(x)) return
    centers.set(head, x)
    return x
  }

  const pageTop = firstPage ? Number((firstPage as any)?.PositionAndShape?.AbsolutePosition?.y || 0) : 0

  interface BuiltMeasure {
    meta: TimelineMeasure
    entries: TimelineEntry[]
  }
  const builtMeasures: BuiltMeasure[] = []

  const measureList = graphic.MeasureList ?? []
  for (let mIdx = 0; mIdx < measureList.length; mIdx++) {
    const row = measureList[mIdx]
    if (!row || !row.length) continue
    const firstVisible = row.find((gm) => gm && gm.PositionAndShape && gm.ParentMusicSystem)
    if (!firstVisible) continue
    if ((firstVisible as any).IsExtraGraphicalMeasure) continue

    const sys = firstVisible.ParentMusicSystem
    const staffLines = sys?.StaffLines ?? []
    let sysTop = Infinity
    let sysBottom = -Infinity
    for (const sl of staffLines) {
      const bb = (sl as any)?.PositionAndShape
      if (!bb) continue
      const yAbs = (bb.AbsolutePosition?.y ?? 0) - pageTop
      const top = yAbs + (bb.BorderTop ?? 0)
      const bottom = yAbs + (bb.BorderBottom ?? 4)
      if (top < sysTop) sysTop = top
      if (bottom > sysBottom) sysBottom = bottom
    }
    if (!Number.isFinite(sysTop) || !Number.isFinite(sysBottom)) {
      const bb = firstVisible.PositionAndShape
      const yAbs = (bb.AbsolutePosition?.y ?? 0) - pageTop
      sysTop = yAbs + (bb.BorderTop ?? 0)
      sysBottom = yAbs + (bb.BorderBottom ?? 14)
    }

    const mbb = firstVisible.PositionAndShape
    const mX = ((mbb.AbsolutePosition?.x ?? 0) + (mbb.BorderLeft ?? 0)) * unitPx - vbX
    const mRight = ((mbb.AbsolutePosition?.x ?? 0) + (mbb.BorderRight ?? (mbb.Size?.width ?? 0))) * unitPx - vbX
    const mY = sysTop * unitPx - vbY
    const mH = Math.max(16, (sysBottom - sysTop) * unitPx)
    const mW = Math.max(1, mRight - mX)

    const srcMeasure = firstVisible.parentSourceMeasure
    const srcIndex = typeof (srcMeasure as any)?.measureListIndex === 'number'
      ? (srcMeasure as any).measureListIndex as number
      : mIdx
    const barMeta = bars[srcIndex] ?? bars[mIdx]
    const measureNumber = barMeta?.number ?? firstVisible.MeasureNumber ?? (srcIndex + 1)
    const startBeat = barMeta
      ? barMeta.startBeat
      : ((srcMeasure as any)?.AbsoluteTimestamp?.RealValue ?? 0) * 4
    const endBeat = barMeta
      ? barMeta.startBeat + barMeta.lengthBeats
      : startBeat + (((srcMeasure as any)?.Duration?.RealValue ?? 1) * 4)
    const measureAbsTs = Number((srcMeasure as any)?.AbsoluteTimestamp?.RealValue)

    const meta: TimelineMeasure = {
      measureIndex: srcIndex,
      measureNumber,
      startBeat,
      endBeat,
      x: mX,
      y: mY,
      width: mW,
      height: mH,
      systemTop: mY,
      systemBottom: mY + mH,
    }

    // Collect every non-grace vertical staff entry relative to this measure's startBeat.
    // Use actual glyphs before the model fallback. Stems, flags and dots do
    // not belong in the cursor anchor. Chords share a median horizontal center.
    const noteXsByBeatKey = new Map<number, number[]>()
    const fallbackXsByBeatKey = new Map<number, number[]>()
    const pushMedian = (map: Map<number, number[]>, key: number, values: number[]) => {
      if (!values.length) return
      let list = map.get(key)
      if (!list) { list = []; map.set(key, list) }
      list.push(...values)
    }
    for (const gm of row) {
      if (!gm || !gm.staffEntries) continue
      for (const se of gm.staffEntries) {
        if (!se || !se.PositionAndShape) continue
        const gves = (se as any).graphicalVoiceEntries
        if (Array.isArray(gves) && gves.length > 0) {
          const allGrace = gves.every((gve: any) => {
            const notes = gve?.notes
            return Array.isArray(notes) && notes.length > 0 && notes.every((gn: any) => Boolean(gn?.sourceNote?.isGraceNote))
          })
          if (allGrace) continue
        }

        let relBeat: number | null = null
        const relTs = (se as any).relInMeasureTimestamp?.RealValue
          ?? (se as any).sourceStaffEntry?.Timestamp?.RealValue
        if (Number.isFinite(relTs) && relTs >= -1e-6) {
          relBeat = Math.max(0, relTs * 4)
        } else {
          const absTs = (se as any).getAbsoluteTimestamp?.()?.RealValue
            ?? (se as any).sourceStaffEntry?.AbsoluteTimestamp?.RealValue
          if (Number.isFinite(absTs) && Number.isFinite(measureAbsTs)) {
            relBeat = Math.max(0, (absTs - measureAbsTs) * 4)
          } else if (Number.isFinite(absTs)) {
            relBeat = Math.max(0, absTs * 4 - startBeat)
          }
        }
        if (relBeat === null || !Number.isFinite(relBeat)) continue
        const beat = Math.max(startBeat, Math.min(endBeat - 1e-4, startBeat + relBeat))
        const roundedKey = Math.round(beat * 48)
        const seAbsX = se.PositionAndShape.AbsolutePosition?.x
        const noteXs: number[] = []
        if (Array.isArray(gves)) {
          for (const gve of gves) {
            if (!gve || gve?.parentVoiceEntry?.IsGrace) continue
            const notes = Array.isArray(gve.notes) ? gve.notes : []
            if (notes.length > 0 && notes.every((gn: any) => Boolean(gn?.sourceNote?.isGraceNote))) continue
            const hasNonRestNote = notes.some((gn: any) => !gn?.sourceNote?.isGraceNote && !gn?.sourceNote?.isRest?.())
            if (hasNonRestNote) {
              const note = notes.find((gn: any) => !gn?.sourceNote?.isGraceNote && !gn?.sourceNote?.isRest?.())
              const heads = note?.getNoteheadSVGs?.() ?? []
              const before = noteXs.length
              for (const head of heads) {
                const x = renderedCenter(head)
                if (x !== undefined) noteXs.push(x)
              }
              if (noteXs.length > before) continue
            }
            if (hasNonRestNote && typeof gve.noteHeadsCenterX === 'number' && Number.isFinite(gve.noteHeadsCenterX) && Number.isFinite(seAbsX)) {
              const gveRelX = Number.isFinite(gve.PositionAndShape?.RelativePosition?.x) ? gve.PositionAndShape.RelativePosition.x : 0
              const centerX = (seAbsX + gveRelX + gve.noteHeadsCenterX) * unitPx - vbX
              if (Number.isFinite(centerX)) {
                noteXs.push(centerX)
                continue
              }
            }
            for (const gn of notes) {
              if (!gn || gn?.sourceNote?.isGraceNote || gn?.sourceNote?.isRest?.()) continue
              const gnAbsX = gn?.PositionAndShape?.AbsolutePosition?.x
              if (typeof gnAbsX === 'number' && Number.isFinite(gnAbsX)) {
                const centerX = gnAbsX * unitPx - vbX
                if (Number.isFinite(centerX)) noteXs.push(centerX)
              }
            }
          }
        }
        if (noteXs.length > 0) {
          noteXs.sort((a, b) => a - b)
          const med = noteXs.length % 2 === 1 ? noteXs[noteXs.length >>> 1] : (noteXs[(noteXs.length >>> 1) - 1] + noteXs[noteXs.length >>> 1]) * 0.5
          pushMedian(noteXsByBeatKey, roundedKey, [med])
        } else if (typeof seAbsX === 'number' && Number.isFinite(seAbsX)) {
          const seX = seAbsX * unitPx - vbX
          if (Number.isFinite(seX)) pushMedian(fallbackXsByBeatKey, roundedKey, [seX])
        }
      }
    }

    const mEntries: TimelineEntry[] = []
    const allKeys = new Set<number>([...noteXsByBeatKey.keys(), ...fallbackXsByBeatKey.keys()])
    const sortedKeys = [...allKeys].sort((a, b) => a - b)
    for (const key of sortedKeys) {
      const preferred = noteXsByBeatKey.get(key)
      const xs = (preferred && preferred.length > 0 ? preferred : fallbackXsByBeatKey.get(key)!).slice().sort((a, b) => a - b)
      const x = xs.length % 2 === 1 ? xs[xs.length >>> 1] : (xs[(xs.length >>> 1) - 1] + xs[xs.length >>> 1]) * 0.5
      mEntries.push({
        beat: Math.max(startBeat, Math.min(endBeat - 1e-4, key / 48)),
        measureIndex: srcIndex,
        x,
        y: mY,
        height: mH,
        systemTop: mY,
        systemBottom: mY + mH,
      })
    }
    builtMeasures.push({ meta, entries: mEntries })
  }

  const measures: TimelineMeasure[] = builtMeasures.map((b) => b.meta)
  const entries: TimelineEntry[] = []
  for (let i = 0; i < builtMeasures.length; i++) {
    const cur = builtMeasures[i]
    const prev = i > 0 ? builtMeasures[i - 1] : null
    const next = i + 1 < builtMeasures.length ? builtMeasures[i + 1] : null
    const isSystemStart = !prev || Math.abs(prev.meta.systemTop - cur.meta.systemTop) > 4
    const isSystemEnd = !next || Math.abs(next.meta.systemTop - cur.meta.systemTop) > 4
    const { startBeat, endBeat, x: mX, width: mW, y: mY, height: mH } = cur.meta

    // Only add a measure-start anchor at system starts or empty/rest measures so mid-system
    // barlines interpolate smoothly from last note of bar m to first note of bar m+1.
    const firstEntry = cur.entries[0]
    if (!firstEntry) {
      const startX = mX + Math.min(mW * 0.18, 12)
      entries.push({ beat: startBeat, measureIndex: cur.meta.measureIndex, x: startX, y: mY, height: mH, systemTop: mY, systemBottom: mY + mH })
    } else if (isSystemStart && firstEntry.beat > startBeat + 0.05) {
      const startX = mX + Math.min(mW * 0.18, Math.max(6, (firstEntry.x - mX) * 0.3))
      entries.push({ beat: startBeat, measureIndex: cur.meta.measureIndex, x: Math.min(startX, firstEntry.x), y: mY, height: mH, systemTop: mY, systemBottom: mY + mH })
    }

    for (const e of cur.entries) entries.push(e)

    // Only add a bar-end anchor at the end of a staff system / piece (no stall at mid-system barlines).
    if (isSystemEnd) {
      entries.push({
        beat: Math.max(startBeat, endBeat - 1e-4),
        measureIndex: cur.meta.measureIndex,
        x: Math.max(mX, mX + mW - 2),
        y: mY,
        height: mH,
        systemTop: mY,
        systemBottom: mY + mH,
      })
    }
  }

  entries.sort((a, b) => a.measureIndex - b.measureIndex || a.beat - b.beat || a.x - b.x)
  // Deduplicate exact same beat and enforce strict monotonic x within each staff system
  const compact: TimelineEntry[] = []
  for (const e of entries) {
    const prev = compact[compact.length - 1]
    if (prev && Math.abs(e.beat - prev.beat) < 1e-3 && prev.measureIndex === e.measureIndex) continue
    if (prev && Math.abs(e.systemTop - prev.systemTop) <= 4 && e.x < prev.x) {
      compact.push({ ...e, x: prev.x })
    } else {
      compact.push(e)
    }
  }

  return { svgWidth, svgHeight, entries: compact, measures }
}

/** O(log N) lookup of exact cursor pixel position for a given MusicXML quarter beat. */
export function locateBeatOnTimeline(index: ScoreTimelineIndex, beat: number): LocatedCursor | null {
  const entries = index.entries
  if (!entries.length) return null
  if (beat <= entries[0].beat) {
    const e = entries[0]
    return { x: e.x, y: e.y, height: e.height, measureIndex: e.measureIndex, systemTop: e.systemTop, systemBottom: e.systemBottom }
  }
  const last = entries[entries.length - 1]
  if (beat >= last.beat) {
    return { x: last.x, y: last.y, height: last.height, measureIndex: last.measureIndex, systemTop: last.systemTop, systemBottom: last.systemBottom }
  }
  let lo = 0
  let hi = entries.length - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1
    if (entries[mid].beat <= beat) lo = mid
    else hi = mid
  }
  const a = entries[lo]
  const b = entries[hi]
  // Never interpolate horizontally across two different staff systems (would sweep across page!)
  if (Math.abs(a.systemTop - b.systemTop) > 4 || b.x < a.x) {
    return { x: a.x, y: a.y, height: a.height, measureIndex: a.measureIndex, systemTop: a.systemTop, systemBottom: a.systemBottom }
  }
  const span = Math.max(1e-6, b.beat - a.beat)
  const u = Math.max(0, Math.min(1, (beat - a.beat) / span))
  return {
    x: a.x + (b.x - a.x) * u,
    y: a.y,
    height: a.height,
    measureIndex: a.measureIndex,
    systemTop: a.systemTop,
    systemBottom: a.systemBottom,
  }
}

/** Map a click coordinate in SVG user-space px back to the closest MusicXML quarter beat. */
export function beatAtSvgPoint(index: ScoreTimelineIndex, svgX: number, svgY: number): number | null {
  if (!index.measures.length) return null
  // First find the system/measure containing the click (prefer exact vertical hit, else nearest system)
  let chosen: TimelineMeasure | null = null
  let bestDist = Infinity
  for (const m of index.measures) {
    const dy = svgY < m.y ? m.y - svgY : svgY > m.y + m.height ? svgY - (m.y + m.height) : 0
    const dx = svgX < m.x ? m.x - svgX : svgX > m.x + m.width ? svgX - (m.x + m.width) : 0
    const dist = dy * 10 + dx
    if (dist < bestDist) {
      bestDist = dist
      chosen = m
    }
  }
  if (!chosen) return null
  // Refine within that measure using entries
  const inMeasure = index.entries.filter((e) => e.measureIndex === chosen!.measureIndex)
  if (inMeasure.length >= 2) {
    if (svgX <= inMeasure[0].x) return inMeasure[0].beat
    const last = inMeasure[inMeasure.length - 1]
    if (svgX >= last.x) return last.beat
    for (let i = 0; i + 1 < inMeasure.length; i++) {
      const a = inMeasure[i]
      const b = inMeasure[i + 1]
      if (svgX >= a.x && svgX <= b.x) {
        const span = Math.max(1e-6, b.x - a.x)
        const u = Math.max(0, Math.min(1, (svgX - a.x) / span))
        return a.beat + (b.beat - a.beat) * u
      }
    }
  }
  const u = Math.max(0, Math.min(1, (svgX - chosen.x) / Math.max(1, chosen.width)))
  return chosen.startBeat + (chosen.endBeat - chosen.startBeat) * u
}

/**
 * Recolor an OSMD SVG cleanly WITHOUT turning stroke-only paths (slurs, ties, hollow noteheads)
 * into solid filled blobs.
 */
export function buildColoredSvgMarkup(svg: SVGSVGElement, mainColorHex: string): string {
  const clone = svg.cloneNode(true) as SVGSVGElement
  const color = cssColor(mainColorHex, 1)
  const color6 = mainColorHex.replace('#', '').slice(0, 6)
  const hex = `#${color6}`
  const elements = clone.querySelectorAll('path, line, rect, polygon, polyline, circle, ellipse, text, tspan')
  for (const el of elements) {
    const fill = (el.getAttribute('fill') || '').trim().toLowerCase()
    const stroke = (el.getAttribute('stroke') || '').trim().toLowerCase()
    const tag = el.tagName.toLowerCase()
    if (tag === 'text' || tag === 'tspan') {
      el.setAttribute('fill', hex)
      const stAttr = el.getAttribute('style')
      if (stAttr && /fill\s*:/i.test(stAttr)) {
        el.setAttribute('style', stAttr.replace(/fill\s*:[^;]+;?/gi, ''))
      }
      continue
    }
    if (fill && fill !== 'none' && fill !== 'transparent') {
      el.setAttribute('fill', hex)
    } else if (!fill && tag !== 'line' && tag !== 'polyline') {
      // SVG default fill is black unless explicitly 'none'
      const style = el.getAttribute('style') || ''
      if (!/fill\s*:\s*none/i.test(style)) {
        el.setAttribute('fill', hex)
      }
    }
    if (stroke && stroke !== 'none' && stroke !== 'transparent') {
      el.setAttribute('stroke', hex)
    }
  }
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  const vb = svg.viewBox?.baseVal
  const w = vb && vb.width > 0 ? vb.width : Number(svg.getAttribute('width')) || 800
  const h = vb && vb.height > 0 ? vb.height : Number(svg.getAttribute('height')) || 200
  if (!clone.getAttribute('viewBox')) {
    clone.setAttribute('viewBox', `0 0 ${w} ${h}`)
  }
  void color
  return new XMLSerializer().serializeToString(clone)
}

const MAX_TILE_WIDTH = 4096

/**
 * Tiled offscreen canvas rasterizer for compositing the synced horizontal score strip
 * onto WebCodecs video export frames without exceeding GPU/canvas texture limits.
 */
export class ScoreStripRasterizer {
  private tiles = new Map<number, HTMLCanvasElement>()
  private tileWidth = MAX_TILE_WIDTH
  private vbX = 0
  private vbY = 0
  private svgWidth = 1
  private svgHeight = 1
  private timeline: ScoreTimelineIndex
  private bars: EngravedBar[]
  private svgMarkup: string
  private ready = false

  constructor(svg: SVGSVGElement, timeline: ScoreTimelineIndex, bars: EngravedBar[], mainColorHex: string) {
    this.timeline = timeline
    this.bars = bars
    const vb = svg.viewBox?.baseVal
    this.vbX = vb && Number.isFinite(vb.x) ? vb.x : 0
    this.vbY = vb && Number.isFinite(vb.y) ? vb.y : 0
    this.svgWidth = Math.max(1, vb && vb.width > 0 ? vb.width : Number(svg.getAttribute('width')) || timeline.svgWidth || 800)
    this.svgHeight = Math.max(1, vb && vb.height > 0 ? vb.height : Number(svg.getAttribute('height')) || timeline.svgHeight || 200)
    this.svgMarkup = buildColoredSvgMarkup(svg, mainColorHex)
  }

  async prepare(): Promise<void> {
    if (this.ready) return
    const tileCount = Math.max(1, Math.ceil(this.svgWidth / this.tileWidth))
    // Limit eager rasterization to first tile; remaining tiles rasterize on demand
    await this.ensureTile(0)
    void tileCount
    this.ready = true
  }

  private async ensureTile(tileIdx: number): Promise<HTMLCanvasElement | null> {
    const existing = this.tiles.get(tileIdx)
    if (existing) return existing
    const startX = tileIdx * this.tileWidth
    if (startX >= this.svgWidth) return null
    const width = Math.min(this.tileWidth, Math.ceil(this.svgWidth - startX))
    const height = Math.ceil(this.svgHeight)
    let sliceMarkup = this.svgMarkup
    const nextVb = `viewBox="${this.vbX + startX} ${this.vbY} ${width} ${height}"`
    sliceMarkup = /viewBox="[^"]*"/.test(sliceMarkup)
      ? sliceMarkup.replace(/viewBox="[^"]*"/, nextVb)
      : sliceMarkup.replace(/<svg\b/, `<svg ${nextVb}`)
    sliceMarkup = /<svg\b[^>]*\swidth="/.test(sliceMarkup)
      ? sliceMarkup.replace(/(<svg\b[^>]*?)\swidth="[^"]*"/, `$1 width="${width}"`)
      : sliceMarkup.replace(/<svg\b/, `<svg width="${width}"`)
    sliceMarkup = /<svg\b[^>]*\sheight="/.test(sliceMarkup)
      ? sliceMarkup.replace(/(<svg\b[^>]*?)\sheight="[^"]*"/, `$1 height="${height}"`)
      : sliceMarkup.replace(/<svg\b/, `<svg height="${height}"`)
    sliceMarkup = sliceMarkup.replace(/\sstyle="[^"]*"/, '')
    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sliceMarkup)}`
    const img = new Image()
    img.decoding = 'async'
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve()
      img.onerror = () => reject(new Error('曲谱切片渲染失败'))
      img.src = dataUrl
    })
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const cctx = canvas.getContext('2d', { willReadFrequently: true })
    if (cctx) cctx.drawImage(img, 0, 0, width, height)
    this.tiles.set(tileIdx, canvas)
    return canvas
  }

  async drawOverlay(
    ctx: CanvasRenderingContext2D,
    stageW: number,
    stageH: number,
    time: number,
    sync: SyncMap,
    scoreSettings: ScoreSettings,
    measureOffset = 0,
  ): Promise<void> {
    if (!scoreSettings.enabled) return
    const beat = performanceTimeToScoreBeat(sync, time, measureOffset, this.bars)
    const located = locateBeatOnTimeline(this.timeline, beat)
    if (!located) return

    const boxW = Math.max(240, stageW * Math.max(0.3, Math.min(1, scoreSettings.width)))
    const boxX = (stageW - boxW) * 0.5
    const scoreScale = Math.max(0.5, Math.min(1.8, scoreSettings.scale ?? 1))
    const boxH = Math.max(90, Math.min(stageH * Math.min(0.58, 0.26 * scoreScale), 235 * scoreScale * (stageH / 1080)))
    const boxY = Math.max(16 * (stageH / 1080), stageH * Math.max(0, Math.min(0.55, scoreSettings.y)))
    const padX = 12 * (stageH / 1080)
    const padY = 8 * (stageH / 1080)
    const innerW = Math.max(10, boxW - padX * 2)
    const innerH = Math.max(10, boxH - padY * 2)

    const scale = innerH / Math.max(1, this.svgHeight)
    const anchorPx = innerW * 0.3
    const maxScroll = Math.max(0, this.svgWidth * scale - innerW)
    const scrollPx = Math.max(0, Math.min(maxScroll, located.x * scale - anchorPx))
    const cursorLocalX = located.x * scale - scrollPx

    const srcStartX = scrollPx / scale
    const srcEndX = srcStartX + innerW / scale
    const firstTile = Math.max(0, Math.floor(srcStartX / this.tileWidth))
    const lastTile = Math.min(Math.floor(this.svgWidth / this.tileWidth), Math.floor(srcEndX / this.tileWidth))

    for (let t = firstTile; t <= lastTile; t++) {
      await this.ensureTile(t)
    }

    ctx.save()
    ctx.globalAlpha = Math.max(0.15, Math.min(1, scoreSettings.brightness))
    if (!scoreSettings.removeBackground) {
      const grad = ctx.createLinearGradient(0, boxY, 0, boxY + boxH)
      grad.addColorStop(0, 'rgba(6, 14, 20, 0.9)')
      grad.addColorStop(1, 'rgba(6, 14, 20, 0.72)')
      ctx.fillStyle = grad
      ctx.beginPath()
      ctx.roundRect(boxX, boxY, boxW, boxH, 10 * (stageH / 1080))
      ctx.fill()
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)'
      ctx.lineWidth = Math.max(1, stageH / 1080)
      ctx.stroke()
    }

    // Clip to score viewport
    ctx.beginPath()
    ctx.rect(boxX + padX, boxY + padY, innerW, innerH)
    ctx.clip()

    for (let t = firstTile; t <= lastTile; t++) {
      const tile = this.tiles.get(t)
      if (!tile) continue
      const tileStartX = t * this.tileWidth
      const destX = boxX + padX + tileStartX * scale - scrollPx
      const destW = tile.width * scale
      ctx.drawImage(tile, destX, boxY + padY, destW, innerH)
    }
    ctx.restore()

    ctx.save()
    ctx.fillStyle = cssColor(scoreSettings.cursorColor, Math.max(0.15, Math.min(1, scoreSettings.cursorBrightness)))
    const cx = boxX + padX + Math.max(0, Math.min(innerW, cursorLocalX))
    const cy = boxY + padY + Math.max(0, located.y * scale)
    const ch = Math.max(20, Math.min(innerH, located.height * scale))
    ctx.fillRect(cx - 1.5, cy, 3, ch)
    ctx.restore()
  }

  dispose(): void {
    this.tiles.clear()
  }
}
