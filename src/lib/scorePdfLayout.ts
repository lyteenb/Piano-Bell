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
