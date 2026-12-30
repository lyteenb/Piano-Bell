import { jsPDF } from 'jspdf'
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay'
import { safeDownloadBase, downloadBlob } from './projectStore'
import {
  A4_H_MM,
  CONTENT_H_MM,
  CONTENT_W_MM,
  MARGIN_TOP_MM,
  MARGIN_X_MM,
  PDF_PAGE_MARGINS,
  PDF_RENDER_WIDTH_PX,
  extractSystemBounds,
  planVerticalSlices,
  resolveScorePageZoom,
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

const CANVAS_SCALE = 2.4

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
    `position:fixed;left:-12000px;top:0;width:${PDF_RENDER_WIDTH_PX}px;background:#ffffff;pointer-events:none;z-index:-1;`
  document.body.appendChild(sandbox)

  const renderedPages: Array<{ dataUrl: string; widthPx: number; heightPx: number; fromMeasure?: number; toMeasure?: number }> = []
  try {
    onProgress?.(0, 1, '正在排版完整乐谱…')
    const host = document.createElement('div')
    host.style.cssText = `width:${PDF_RENDER_WIDTH_PX}px;background:#ffffff;`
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
    osmd.EngravingRules.RenderChordSymbols = true
    osmd.EngravingRules.DefaultColorChordSymbol = '#111820'
    osmd.EngravingRules.TempoYSpacing = 1.2
    if (musicxml.includes('<harmony')) {
      osmd.EngravingRules.ChordSymbolYAlignment = true
      osmd.EngravingRules.ChordOverlapAllowedIntoNextMeasure = 0
      osmd.EngravingRules.ChordSymbolTextHeight = 1.75
      osmd.EngravingRules.ChordSymbolYOffset = 0.35
      osmd.EngravingRules.ChordSymbolMinimumBaselineAboveStaff = 2.5
      try { osmd.EngravingRules.addChordName('7sus4', '7sus4', ['4'], [], ['3']) } catch { /* ignore */ }
    }
    osmd.EngravingRules.PageTopMargin = PDF_PAGE_MARGINS.top
    osmd.EngravingRules.PageBottomMargin = PDF_PAGE_MARGINS.bottom
    osmd.EngravingRules.PageLeftMargin = PDF_PAGE_MARGINS.left
    osmd.EngravingRules.PageRightMargin = PDF_PAGE_MARGINS.right
    osmd.Zoom = resolveScorePageZoom(zoom)
    await osmd.load(musicxml)
    osmd.render()

    const svgEl = host.querySelector('svg') as SVGSVGElement | null
    if (!svgEl) {
      throw new Error('未能生成任何乐谱页面。')
    }
    const z = Number.isFinite(osmd.Zoom) && osmd.Zoom > 0 ? osmd.Zoom : 1
    const wordLift = Math.max(4, Math.round(15 * z))
    const wordPad = Math.max(3, Math.round(5 * z))
    const chordEls = Array.from(svgEl.querySelectorAll<SVGTextElement>('text.osmd-chord-symbol, .osmd-chord-symbol text'))
    const tempoEls = Array.from(svgEl.querySelectorAll<SVGTextElement>('text.osmd-tempo, .osmd-tempo text'))
    for (const node of svgEl.querySelectorAll<SVGTextElement>('text.osmd-words, .osmd-words text')) {
      const y0 = Number.parseFloat(node.getAttribute('y') ?? '')
      if (Number.isFinite(y0)) node.setAttribute('y', (y0 - wordLift).toFixed(2))
      try {
        const wb = node.getBBox()
        for (const ch of chordEls) {
          const cb = ch.getBBox()
          if (wb.x < cb.x + cb.width + 4 && wb.x + wb.width > cb.x - 4 && wb.y < cb.y + cb.height + 2 && wb.y + wb.height > cb.y - 2) {
            const extra = (wb.y + wb.height) - (cb.y - wordPad)
            const cur = Number.parseFloat(node.getAttribute('y') ?? '')
            if (extra > 0 && Number.isFinite(cur)) node.setAttribute('y', (cur - extra).toFixed(2))
            break
          }
        }
        const wb2 = node.getBBox()
        for (const tm of tempoEls) {
          const tb = tm.getBBox()
          if (wb2.x < tb.x + tb.width + 6 && wb2.x + wb2.width > tb.x - 6 && tb.y < wb2.y + wb2.height + 2 && tb.y + tb.height > wb2.y - 2) {
            const extra = (tb.y + tb.height) - (wb2.y - wordPad)
            const cur = Number.parseFloat(tm.getAttribute('y') ?? '')
            if (extra > 0 && Number.isFinite(cur)) tm.setAttribute('y', (cur - extra).toFixed(2))
          }
        }
      } catch { /* ignore offscreen getBBox errors */ }
    }
    const vb = svgEl.viewBox?.baseVal
    const vbX = vb && Number.isFinite(vb.x) ? vb.x : 0
    const svgW = (vb && vb.width > 0)
      ? vb.width
      : (Number.parseFloat(svgEl.getAttribute('width') || '0') || PDF_RENDER_WIDTH_PX)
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
