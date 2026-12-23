import { jsPDF } from 'jspdf'
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay'
import { safeDownloadBase, downloadBlob } from './projectStore'

export interface ExportScorePdfOptions {
  musicxml: string
  title: string
  totalMeasures: number
  measuresPerPage: number
  showMeasureNumbers: boolean
  zoom: number
  onProgress?: (current: number, total: number, message: string) => void
}

export interface ExportScorePdfResult {
  pageCount: number
  filename: string
}

interface SystemBounds {
  top: number
  bottom: number
}

// A4 portrait dimensions in mm
const A4_W_MM = 210
const A4_H_MM = 297
const MARGIN_X_MM = 10
const MARGIN_TOP_MM = 10
const MARGIN_BOTTOM_MM = 14
const CONTENT_W_MM = A4_W_MM - MARGIN_X_MM * 2 // 190 mm
const CONTENT_H_MM = A4_H_MM - MARGIN_TOP_MM - MARGIN_BOTTOM_MM // 273 mm
const MAX_ASPECT = CONTENT_H_MM / CONTENT_W_MM // ~1.4368
const RENDER_WIDTH_PX = 1060
const CANVAS_SCALE = 2.4

function extractSystemBounds(osmd: OpenSheetMusicDisplay, svgEl: SVGSVGElement, svgH: number): SystemBounds[] {
  // Prefer OSMD's exact MusicSystems bounding boxes (never splits a grand staff brace/pedal line!).
  const bounds: SystemBounds[] = []
  try {
    const pages = (osmd as any).graphic?.MusicPages ?? []
    const scale = 10 * (osmd.Zoom || 1)
    for (const mp of pages) {
      for (const sys of mp?.MusicSystems ?? []) {
        const bb = sys?.PositionAndShape
        if (!bb || !Number.isFinite(bb.AbsolutePosition?.y)) continue
        const absY = bb.AbsolutePosition.y
        const bTop = Number.isFinite(bb.BorderTop) ? bb.BorderTop : -2
        const bBot = Number.isFinite(bb.BorderBottom) ? bb.BorderBottom : 12
        const top = Math.max(0, (absY + bTop) * scale - 6)
        const bottom = Math.min(svgH, (absY + bBot) * scale + 10)
        if (bottom - top > 12) bounds.push({ top, bottom })
      }
    }
  } catch { /* fall through to DOM fallback */ }

  if (bounds.length >= 2) {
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
 * Group consecutive complete grand-staff systems into vertical slices that fit A4 portrait
 * without ever slicing through a staff, treble/bass brace, or pedal line.
 */
function planVerticalSlices(svgW: number, svgH: number, systems: SystemBounds[]): Array<{ y0: number; y1: number }> {
  if (svgW <= 0 || svgH <= 0) return [{ y0: 0, y1: Math.max(1, svgH) }]
  const maxSliceH = svgW * MAX_ASPECT
  if (svgH <= maxSliceH * 1.06 || systems.length <= 1) {
    return [{ y0: 0, y1: svgH }]
  }

  // Compute safe cut lines strictly at the midpoint of empty gaps between complete grand-staff systems.
  const slices: Array<{ y0: number; y1: number }> = []
  let startY = 0
  let lastEndIdx = 0
  for (let i = 1; i < systems.length; i++) {
    const prev = systems[i - 1]
    const cur = systems[i]
    const midY = (prev.bottom + cur.top) * 0.5
    if (midY - startY > maxSliceH && i - 1 >= lastEndIdx) {
      // Cut before system i (or after system lastEndIdx if a single system is taller than maxSliceH)
      const cutY = Math.max(prev.bottom, Math.min(cur.top, midY))
      slices.push({ y0: startY, y1: cutY > startY + 20 ? cutY : cur.top })
      startY = slices[slices.length - 1].y1
      lastEndIdx = i
    }
  }
  if (svgH > startY + 10) slices.push({ y0: startY, y1: svgH })
  return slices.length ? slices : [{ y0: 0, y1: svgH }]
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

async function svgSliceToPngDataUrl(
  svgEl: SVGSVGElement,
  svgW: number,
  y0: number,
  y1: number,
): Promise<{ dataUrl: string; widthPx: number; heightPx: number }> {
  const sliceH = Math.max(1, y1 - y0)
  const clone = svgEl.cloneNode(true) as SVGSVGElement
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  clone.setAttribute('xmlns:xlink', 'http://www.w3.org/1999/xlink')
  clone.setAttribute('viewBox', `0 ${y0.toFixed(2)} ${svgW.toFixed(2)} ${sliceH.toFixed(2)}`)
  const targetW = Math.max(1, Math.round(svgW * CANVAS_SCALE))
  const targetH = Math.max(1, Math.round(sliceH * CANVAS_SCALE))
  clone.setAttribute('width', String(targetW))
  clone.setAttribute('height', String(targetH))
  clone.style.background = '#ffffff'

  const markup = new XMLSerializer().serializeToString(clone)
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
 * Guarantees no browser header/footer URLs and never splits a grand staff system across two pages.
 */
export async function exportScoreToPdf(opts: ExportScorePdfOptions): Promise<ExportScorePdfResult> {
  const { musicxml, title, totalMeasures, measuresPerPage, showMeasureNumbers, zoom, onProgress } = opts
  const logicalPages = Math.max(1, Math.ceil(totalMeasures / Math.max(1, measuresPerPage)))

  const sandbox = document.createElement('div')
  sandbox.style.cssText =
    `position:fixed;left:-12000px;top:0;width:${RENDER_WIDTH_PX}px;background:#ffffff;pointer-events:none;z-index:-1;`
  document.body.appendChild(sandbox)

  const renderedPages: Array<{ dataUrl: string; widthPx: number; heightPx: number; from: number; to: number }> = []
  try {
    for (let p = 1; p <= logicalPages; p++) {
      const from = (p - 1) * measuresPerPage + 1
      const to = Math.min(totalMeasures, p * measuresPerPage)
      onProgress?.(p, logicalPages, `正在排版第 ${p} / ${logicalPages} 页（小节 ${from}–${to}）`)

      const host = document.createElement('div')
      host.style.cssText = `width:${RENDER_WIDTH_PX}px;background:#ffffff;`
      sandbox.innerHTML = ''
      sandbox.appendChild(host)

      const osmd = new OpenSheetMusicDisplay(host, {
        backend: 'svg',
        autoResize: false,
        drawTitle: p === 1,
        drawSubtitle: false,
        drawComposer: false,
        drawLyricist: false,
        drawPartNames: false,
        drawCredits: false,
        drawMeasureNumbers: showMeasureNumbers,
        drawMeasureNumbersOnlyAtSystemStart: false,
        followCursor: false,
        renderSingleHorizontalStaffline: false,
        drawFromMeasureNumber: from,
        drawUpToMeasureNumber: to,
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
      if (!svgEl) continue
      const viewBox = svgEl.getAttribute('viewBox')?.split(/\s+/).map(Number)
      const svgW = (viewBox && viewBox.length === 4 && viewBox[2] > 0)
        ? viewBox[2]
        : (Number.parseFloat(svgEl.getAttribute('width') || '0') || RENDER_WIDTH_PX)
      const svgH = (viewBox && viewBox.length === 4 && viewBox[3] > 0)
        ? viewBox[3]
        : (Number.parseFloat(svgEl.getAttribute('height') || '0') || svgEl.getBoundingClientRect().height || 600)

      const systems = extractSystemBounds(osmd, svgEl, svgH)
      const slices = planVerticalSlices(svgW, svgH, systems)
      for (const slice of slices) {
        const png = await svgSliceToPngDataUrl(svgEl, svgW, slice.y0, slice.y1)
        renderedPages.push({ ...png, from, to })
      }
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
    const footer = drawFooterDataUrl(`第 ${i + 1} / ${totalPdfPages} 页 · 小节 ${pg.from}–${pg.to}`)
    pdf.addImage(footer.dataUrl, 'PNG', MARGIN_X_MM, A4_H_MM - 11, footer.wMm, footer.hMm, undefined, 'FAST')
  }

  const filename = `${safeDownloadBase(title)}.pdf`
  downloadBlob(pdf.output('blob'), filename)
  return { pageCount: totalPdfPages, filename }
}
