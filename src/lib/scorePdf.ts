import { jsPDF } from 'jspdf'
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay'
import { safeDownloadBase, downloadBlob } from './projectStore'
import {
  A4_H_MM,
  CONTENT_H_MM,
  CONTENT_W_MM,
  MARGIN_TOP_MM,
  MARGIN_X_MM,
  planVerticalSlices,
  type PlannedSlice,
  type SystemBounds,
} from './scorePdfLayout'

export { planVerticalSlices, type PlannedSlice, type SystemBounds }

export interface ExportScorePdfOptions {
  musicxml: string
  title: string
  totalMeasures: number
  /** Kept optional for backwards compatibility; PDF export packs systems continuously onto A4 pages. */
  measuresPerPage?: number
  showMeasureNumbers: boolean
  zoom: number
  onProgress?: (current: number, total: number, message: string) => void
}

export interface ExportScorePdfResult {
  pageCount: number
  filename: string
}

const RENDER_WIDTH_PX = 1060
const CANVAS_SCALE = 2.4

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

function extractSystemBounds(osmd: OpenSheetMusicDisplay, svgEl: SVGSVGElement, svgW: number, svgH: number): SystemBounds[] {
  // Prefer OSMD's exact MusicSystems bounding boxes (never splits a grand staff brace/pedal line!).
  const bounds: SystemBounds[] = []
  try {
    const graphic = (osmd as any).GraphicSheet ?? (osmd as any).graphic
    const pages = graphic?.MusicPages ?? []
    const firstPage = pages[0]
    const baseUnitPx = 10 * (osmd.Zoom || 1)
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

function loadSvgImage(svgMarkup: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const blob = new Blob([svgMarkup], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('SVG 渲染到图像失败'))
    }
    img.src = url
  })
}

function replaceSvgOpeningAttr(openingTag: string, attr: string, value: string): string {
  const re = new RegExp(`\\s${attr}="[^"]*"`)
  return re.test(openingTag)
    ? openingTag.replace(re, ` ${attr}="${value}"`)
    : openingTag.replace(/>$/, ` ${attr}="${value}">`)
}

async function svgSliceToPngDataUrl(
  baseSvgMarkup: string,
  vbX: number,
  svgW: number,
  y0: number,
  y1: number,
): Promise<{ dataUrl: string; widthPx: number; heightPx: number }> {
  const sliceH = Math.max(1, y1 - y0)
  const targetW = Math.max(1, Math.round(svgW * CANVAS_SCALE))
  const targetH = Math.max(1, Math.round(sliceH * CANVAS_SCALE))
  const viewBox = `${vbX.toFixed(2)} ${y0.toFixed(2)} ${svgW.toFixed(2)} ${sliceH.toFixed(2)}`
  const markup = baseSvgMarkup.replace(/<svg\b[^>]*>/, (tag) => {
    let next = replaceSvgOpeningAttr(tag, 'viewBox', viewBox)
    next = replaceSvgOpeningAttr(next, 'width', String(targetW))
    next = replaceSvgOpeningAttr(next, 'height', String(targetH))
    return next
  })

  const img = await loadSvgImage(markup)
  const canvas = document.createElement('canvas')
  canvas.width = targetW
  canvas.height = targetH
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建 PDF 导出画布')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, targetW, targetH)
  ctx.drawImage(img, 0, 0, targetW, targetH)
  return { dataUrl: canvas.toDataURL('image/png'), widthPx: targetW, heightPx: targetH }
}

function drawFooterDataUrl(text: string): { dataUrl: string; wMm: number; hMm: number } {
  const canvas = document.createElement('canvas')
  const scale = 4
  const wPx = Math.round(CONTENT_W_MM * scale)
  const hPx = Math.round(7 * scale)
  canvas.width = wPx
  canvas.height = hPx
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, wPx, hPx)
  ctx.fillStyle = '#5f6c75'
  ctx.font = '13px "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillText(text, wPx / 2, hPx / 2)
  return { dataUrl: canvas.toDataURL('image/png'), wMm: CONTENT_W_MM, hMm: 7 }
}

/**
 * Directly generate & download a crisp multi-page A4 PDF from DuET MusicXML without browser printing.
 * Renders the full score continuously once and greedily packs complete grand-staff systems onto A4 pages.
 */
export async function exportScoreToPdf(opts: ExportScorePdfOptions): Promise<ExportScorePdfResult> {
  const { musicxml, title, totalMeasures, showMeasureNumbers, zoom, onProgress } = opts
  void totalMeasures

  const sandbox = document.createElement('div')
  sandbox.style.cssText =
    `position:fixed;left:-12000px;top:0;width:${RENDER_WIDTH_PX}px;background:#ffffff;pointer-events:none;z-index:-1;`
  document.body.appendChild(sandbox)

  const renderedPages: Array<{ dataUrl: string; widthPx: number; heightPx: number; fromMeasure?: number; toMeasure?: number }> = []
  try {
    onProgress?.(0, 1, '正在排版完整乐谱…')
    const host = document.createElement('div')
    host.style.cssText = `width:${RENDER_WIDTH_PX}px;background:#ffffff;`
    sandbox.appendChild(host)

    const osmd = new OpenSheetMusicDisplay(host, {
      backend: 'svg',
      autoResize: false,
      drawTitle: true,
      drawSubtitle: false,
      drawComposer: false,
      drawLyricist: false,
      drawPartNames: false,
      drawCredits: false,
      drawMeasureNumbers: showMeasureNumbers,
      drawMeasureNumbersOnlyAtSystemStart: false,
      followCursor: false,
      renderSingleHorizontalStaffline: false,
      drawFromMeasureNumber: 1,
      drawUpToMeasureNumber: Math.max(1, totalMeasures),
      defaultColorMusic: '#111820',
      defaultColorTitle: '#111820',
      defaultColorLabel: '#111820',
      defaultColorRest: '#111820',
      defaultColorNotehead: '#111820',
      defaultColorStem: '#111820',
    } as any)
    osmd.EngravingRules.RenderSingleHorizontalStaffline = false
    osmd.EngravingRules.PageTopMargin = 2
    osmd.EngravingRules.PageBottomMargin = 2
    osmd.EngravingRules.PageLeftMargin = 2
    osmd.EngravingRules.PageRightMargin = 2
    osmd.Zoom = Math.max(0.55, Math.min(1.15, zoom * 0.9))
    await osmd.load(musicxml)
    osmd.render()

    const svgEl = host.querySelector('svg') as SVGSVGElement | null
    if (!svgEl) {
      throw new Error('未能生成任何乐谱页面。')
    }
    const vb = svgEl.viewBox?.baseVal
    const vbX = vb && Number.isFinite(vb.x) ? vb.x : 0
    const svgW = (vb && vb.width > 0)
      ? vb.width
      : (Number.parseFloat(svgEl.getAttribute('width') || '0') || RENDER_WIDTH_PX)
    const svgH = (vb && vb.height > 0)
      ? vb.height
      : (Number.parseFloat(svgEl.getAttribute('height') || '0') || svgEl.getBoundingClientRect().height || 600)

    const systems = extractSystemBounds(osmd, svgEl, svgW, svgH)
    const slices = planVerticalSlices(svgW, svgH, systems)

    // Serialize SVG once and slice via viewBox swaps
    const clone = svgEl.cloneNode(true) as SVGSVGElement
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
    clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink')
    clone.style.background = '#ffffff'
    const baseSvgMarkup = new XMLSerializer().serializeToString(clone)

    for (let idx = 0; idx < slices.length; idx++) {
      const slice = slices[idx]
      const rangeText = slice.fromMeasure && slice.toMeasure ? `（小节 ${slice.fromMeasure}–${slice.toMeasure}）` : ''
      onProgress?.(idx + 1, slices.length, `正在生成 PDF 第 ${idx + 1} / ${slices.length} 页${rangeText}`)
      const png = await svgSliceToPngDataUrl(baseSvgMarkup, vbX, svgW, slice.y0, slice.y1)
      renderedPages.push({
        ...png,
        fromMeasure: slice.fromMeasure,
        toMeasure: slice.toMeasure,
      })
      // Yield to main thread so progress spinner/label stays responsive
      await new Promise((r) => window.setTimeout(r, 0))
    }
  } finally {
    sandbox.remove()
  }

  if (!renderedPages.length) {
    throw new Error('未能生成任何乐谱页面。')
  }

  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true })
  const totalPdfPages = renderedPages.length
  for (let i = 0; i < totalPdfPages; i++) {
    if (i > 0) pdf.addPage('a4', 'portrait')
    const pg = renderedPages[i]
    const scaleMm = Math.min(CONTENT_W_MM / pg.widthPx, CONTENT_H_MM / pg.heightPx)
    const drawW = pg.widthPx * scaleMm
    const drawH = pg.heightPx * scaleMm
    const x = MARGIN_X_MM + (CONTENT_W_MM - drawW) / 2
    const y = MARGIN_TOP_MM
    pdf.addImage(pg.dataUrl, 'PNG', x, y, drawW, drawH, undefined, 'FAST')
    const rangeLabel = pg.fromMeasure && pg.toMeasure ? ` · 小节 ${pg.fromMeasure}–${pg.toMeasure}` : ''
    const footer = drawFooterDataUrl(`第 ${i + 1} / ${totalPdfPages} 页${rangeLabel}`)
    pdf.addImage(footer.dataUrl, 'PNG', MARGIN_X_MM, A4_H_MM - 11, footer.wMm, footer.hMm, undefined, 'FAST')
  }

  const filename = `${safeDownloadBase(title)}.pdf`
  downloadBlob(pdf.output('blob'), filename)
  return { pageCount: totalPdfPages, filename }
}
