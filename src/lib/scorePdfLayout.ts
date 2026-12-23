export interface SystemBounds {
  top: number
  bottom: number
  fromMeasure?: number
  toMeasure?: number
}

export interface PlannedSlice {
  y0: number
  y1: number
  fromMeasure?: number
  toMeasure?: number
}

// A4 portrait dimensions in mm
export const A4_W_MM = 210
export const A4_H_MM = 297
export const MARGIN_X_MM = 10
export const MARGIN_TOP_MM = 10
export const MARGIN_BOTTOM_MM = 14
export const CONTENT_W_MM = A4_W_MM - MARGIN_X_MM * 2 // 190 mm
export const CONTENT_H_MM = A4_H_MM - MARGIN_TOP_MM - MARGIN_BOTTOM_MM // 273 mm
export const MAX_ASPECT = CONTENT_H_MM / CONTENT_W_MM // ~1.4368

// Shared layout parameters so web Score page and exported A4 PDF paginate identically
export const PDF_RENDER_WIDTH_PX = 1060
export const PDF_PAGE_MARGINS = { top: 2, bottom: 2, left: 2, right: 2 } as const

export function resolveScorePageZoom(zoom?: number): number {
  const safe = typeof zoom === 'number' && Number.isFinite(zoom) ? zoom : 0.9
  return Math.max(0.55, Math.min(1.26, safe * 0.9))
}

function measureNumberFromSystem(sys: any): { fromMeasure?: number; toMeasure?: number } {
  let minNum = Infinity
  let maxNum = -Infinity
  const record = (gm: any) => {
    const num = Number(gm?.MeasureNumber ?? gm?.parentSourceMeasure?.MeasureNumber)
    if (Number.isFinite(num) && num > 0) {
      if (num < minNum) minNum = num
      if (num > maxNum) maxNum = num
    }
  }
  const gms = sys?.GraphicalMeasures
  if (Array.isArray(gms)) {
    for (const row of gms) {
      if (Array.isArray(row)) {
        for (const gm of row) record(gm)
      } else {
        record(row)
      }
    }
  }
  const staffLines = sys?.StaffLines
  if (Array.isArray(staffLines)) {
    for (const sl of staffLines) {
      if (Array.isArray(sl?.Measures)) {
        for (const gm of sl.Measures) record(gm)
      }
    }
  }
  return Number.isFinite(minNum) && Number.isFinite(maxNum)
    ? { fromMeasure: minNum, toMeasure: maxNum }
    : {}
}

/** Extract rendered grand-staff system vertical bounds and measure ranges from OSMD. */
export function extractSystemBounds(osmd: any, svgEl: SVGSVGElement, svgW: number, svgH: number): SystemBounds[] {
  // Prefer OSMD's exact MusicSystems bounding boxes (never splits a grand staff brace/pedal line!).
  const bounds: SystemBounds[] = []
  try {
    const graphic = osmd?.GraphicSheet ?? osmd?.graphic
    const pages = graphic?.MusicPages ?? []
    const firstPage = pages[0]
    const baseUnitPx = 10 * (osmd?.Zoom || 1)
    const pageWidthUnits = Number(firstPage?.PositionAndShape?.Size?.width ?? 0)
    let unitPx = baseUnitPx
    if (pageWidthUnits > 0 && svgW > 0) {
      const inferred = svgW / pageWidthUnits
      if (inferred > baseUnitPx * 0.5 && inferred < baseUnitPx * 2.0) {
        unitPx = inferred
      }
    }
    const pageTop = Number(firstPage?.PositionAndShape?.AbsolutePosition?.y ?? 0)
    const vb = svgEl.viewBox?.baseVal
    const vbY = vb && Number.isFinite(vb.y) ? vb.y : 0

    for (const mp of pages) {
      for (const sys of mp?.MusicSystems ?? []) {
        const bb = sys?.PositionAndShape
        if (!bb || !Number.isFinite(bb.AbsolutePosition?.y)) continue
        const absY = bb.AbsolutePosition.y
        const bTop = Number.isFinite(bb.BorderTop) ? bb.BorderTop : -2
        const bBot = Number.isFinite(bb.BorderBottom) ? bb.BorderBottom : 12
        const top = Math.max(0, (absY + bTop - pageTop) * unitPx - vbY - 6)
        const bottom = Math.min(svgH, (absY + bBot - pageTop) * unitPx - vbY + 10)
        if (bottom - top > 12) {
          bounds.push({ top, bottom, ...measureNumberFromSystem(sys) })
        }
      }
    }
  } catch { /* fall through to DOM fallback */ }

  if (bounds.length >= 1) {
    bounds.sort((a, b) => a.top - b.top)
    return bounds
  }

  // Fallback: measure DOM grand-staff vertical groups inside SVG (VexFlow staves grouped by Y gap).
  try {
    const staves = [...svgEl.querySelectorAll('g.vf-stavenote, g.vf-measure, g.vf-clef')]
    if (staves.length > 0) {
      const svgRect = svgEl.getBoundingClientRect()
      const ys: Array<{ top: number; bottom: number }> = []
      for (const el of staves) {
        const r = el.getBoundingClientRect()
        if (r.height < 8) continue
        ys.push({ top: r.top - svgRect.top, bottom: r.bottom - svgRect.top })
      }
      if (ys.length > 0) {
        ys.sort((a, b) => a.top - b.top)
        const merged: SystemBounds[] = [ys[0]]
        for (let i = 1; i < ys.length; i++) {
          const cur = ys[i]
          const prev = merged[merged.length - 1]
          if (cur.top <= prev.bottom + 26) {
            prev.bottom = Math.max(prev.bottom, cur.bottom)
          } else {
            merged.push({ ...cur })
          }
        }
        return merged.filter((m) => m.bottom - m.top > 18)
      }
    }
  } catch { /* fall through */ }

  return [{ top: 0, bottom: svgH }]
}

/**
 * Greedily pack consecutive complete grand-staff systems onto A4 portrait slices
 * without overflowing maxSliceH or slicing through a staff, brace, or pedal line.
 */
export function planVerticalSlices(svgW: number, svgH: number, systems: SystemBounds[]): PlannedSlice[] {
  if (svgW <= 0 || svgH <= 0) return [{ y0: 0, y1: Math.max(1, svgH) }]
  if (systems.length === 0) return [{ y0: 0, y1: svgH }]

  const maxSliceH = svgW * MAX_ASPECT
  const sorted = [...systems].sort((a, b) => a.top - b.top)
  const slices: PlannedSlice[] = []
  let groupStart = 0
  let sliceTop = 0

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]
    const cur = sorted[i]
    if (cur.bottom - sliceTop > maxSliceH) {
      const midY = (prev.bottom + cur.top) * 0.5
      const safeCut = midY > sliceTop + 10 ? midY : Math.max(sliceTop + 10, prev.bottom)
      slices.push({
        y0: sliceTop,
        y1: safeCut,
        fromMeasure: sorted[groupStart].fromMeasure,
        toMeasure: prev.toMeasure,
      })
      groupStart = i
      sliceTop = safeCut
    }
  }

  const last = sorted[sorted.length - 1]
  const finalBottom = Math.min(svgH, Math.max(sliceTop + 20, last.bottom + 16))
  if (finalBottom > sliceTop + 10) {
    slices.push({
      y0: sliceTop,
      y1: finalBottom,
      fromMeasure: sorted[groupStart].fromMeasure,
      toMeasure: last.toMeasure,
    })
  }

  return slices.length ? slices : [{ y0: 0, y1: svgH, fromMeasure: sorted[0].fromMeasure, toMeasure: last.toMeasure }]
}

/** Find the 1-based page index containing a measure number. */
export function findPageForMeasure(
  pages: Array<{ fromMeasure?: number; toMeasure?: number }>,
  measureNumber: number,
): number {
  if (!pages.length) return 1
  const firstFrom = pages[0]?.fromMeasure
  if (typeof firstFrom === 'number' && Number.isFinite(firstFrom) && measureNumber < firstFrom) {
    return 1
  }
  for (let i = 0; i < pages.length; i++) {
    const { fromMeasure, toMeasure } = pages[i]
    if (typeof fromMeasure === 'number' && typeof toMeasure === 'number') {
      if (measureNumber >= fromMeasure && measureNumber <= toMeasure) return i + 1
    }
  }
  for (let i = 0; i < pages.length; i++) {
    const { toMeasure } = pages[i]
    if (typeof toMeasure === 'number' && measureNumber <= toMeasure) return i + 1
  }
  return pages.length
}
