import { useEffect, useRef, useState } from 'react'
import type { ParsedMidi } from '../lib/types'

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return '0:00'
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

function noteHandColor(note: ParsedMidi['notes'][number]): string {
  if (note.channel === 3) return '#66e2c4'
  if (note.channel === 4) return '#c59bff'
  if (note.channel === 2 || (note.staff !== undefined && note.staff >= 1)) return '#ffc76b'
  return '#69d2ff'
}

export interface PianoRollHighlight {
  start: number
  end: number
  label?: string
}

export function PianoRollPreview({
  raw,
  preview,
  showGhost,
  height = 300,
  zoom = 1,
  highlightRange = null,
  playheadSeconds = null,
  playheadRef,
  onSeekAudition,
}: {
  raw: ParsedMidi | null
  preview: ParsedMidi | null
  showGhost: boolean
  height?: number
  zoom?: number
  highlightRange?: PianoRollHighlight | null
  playheadSeconds?: number | null
  playheadRef?: React.RefObject<HTMLDivElement | null>
  onSeekAudition?: (seconds: number) => void
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const metricsRef = useRef({ width: 1, duration: 1 })
  const dragRef = useRef<{ active: boolean; pointerId: number; startX: number; startScrollLeft: number; moved: boolean }>({
    active: false, pointerId: -1, startX: 0, startScrollLeft: 0, moved: false,
  })
  const [dragging, setDragging] = useState(false)
  const safeZoom = Math.max(1, Math.min(8, zoom))

  useEffect(() => {
    const scrollEl = scrollRef.current
    const canvas = canvasRef.current
    if (!scrollEl || !canvas) return
    const host = canvas.parentElement!
    let frame = 0
    const draw = () => {
      frame = 0
      const rect = scrollEl.getBoundingClientRect()
      const viewportW = Math.max(240, rect.width)
      const w = Math.round(viewportW * safeZoom)
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const previewHeight = Math.min(height, Math.max(168, Math.round(viewportW * 0.56)))
      host.style.width = w + 'px'
      const left = scrollEl.scrollLeft
      const width = Math.max(1, Math.round(viewportW * dpr))
      const pixelsHigh = Math.round(previewHeight * dpr)
      if (canvas.width !== width) canvas.width = width
      if (canvas.height !== pixelsHigh) canvas.height = pixelsHigh
      canvas.style.width = viewportW + "px"
      canvas.style.height = `${previewHeight}px`
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, -left * dpr, 0)
      const h = previewHeight
      ctx.fillStyle = '#0e1920'
      ctx.fillRect(left, 0, viewportW, h)
      const song = preview ?? raw
      const dur = Math.max(1, song?.duration ?? 1)
      metricsRef.current = { width: w, duration: dur }
      const minP = 21
      const maxP = 108

      if (highlightRange && highlightRange.end > highlightRange.start) {
        const hx1 = Math.max(0, (highlightRange.start / dur) * w)
        const hx2 = Math.min(w, (highlightRange.end / dur) * w)
        const hw = Math.max(6, hx2 - hx1)
        ctx.fillStyle = 'rgba(251, 191, 36, 0.14)'
        ctx.fillRect(hx1, 0, hw, h)
        ctx.strokeStyle = 'rgba(251, 191, 36, 0.55)'
        ctx.lineWidth = 1.2
        ctx.strokeRect(hx1 + 0.5, 0.5, Math.max(4, hw - 1), h - 1)
        if (highlightRange.label) {
          ctx.fillStyle = '#fde68a'
          ctx.font = '600 11px system-ui, sans-serif'
          ctx.fillText(highlightRange.label, Math.min(w - 72, hx1 + 6), 14)
        }
      }

      ctx.strokeStyle = 'rgba(255,255,255,0.055)'
      ctx.lineWidth = 1
      for (let p = 24; p <= 108; p += 12) {
        const y = h - ((p - minP) / (maxP - minP)) * (h - 20) - 10
        ctx.beginPath()
        ctx.moveTo(0, y)
        ctx.lineTo(w, y)
        ctx.stroke()
      }
      const gridCount = Math.max(8, Math.round(8 * safeZoom))
      for (let i = 0; i <= gridCount; i++) {
        const x = (i / gridCount) * w
        ctx.beginPath()
        ctx.moveTo(x, 0)
        ctx.lineTo(x, h)
        ctx.stroke()
      }
      const drawNotes = (notes: ParsedMidi['notes'], ghost: boolean) => {
        for (const n of notes) {
          const x = (n.start / dur) * w
          const nw = Math.max(2, ((n.end - n.start) / dur) * w)
          if (x > left + viewportW || x + nw < left) continue
          const y = h - ((n.pitch - minP) / (maxP - minP)) * (h - 20) - 10
          ctx.globalAlpha = ghost ? 0.22 : 0.92
          ctx.fillStyle = ghost ? '#9fb4bf' : noteHandColor(n)
          ctx.fillRect(x, y - 2.6, nw, 5.2)
        }
      }
      if (showGhost && raw && preview && preview.notes !== raw.notes) drawNotes(raw.notes, true)
      if (song) drawNotes(song.notes, false)
      ctx.globalAlpha = 1

      ctx.fillStyle = 'rgba(255,255,255,0.44)'
      ctx.font = '11px "IBM Plex Mono", monospace'
      const rawStep = dur / Math.max(6, 8 * safeZoom)
      const tickStep = rawStep <= 1.5 ? 1 : rawStep <= 3 ? 2 : rawStep <= 7 ? 5 : Math.max(5, Math.round(rawStep / 5) * 5)
      for (let t = 0; t < dur; t += tickStep) {
        ctx.fillText(formatDuration(t), (t / dur) * w + 4, h - 4)
      }
    }
    draw()
    const schedule = () => { if (!frame) frame = requestAnimationFrame(draw) }
    scrollEl.addEventListener('scroll', schedule, { passive: true })
    const ro = new ResizeObserver(schedule)
    ro.observe(scrollEl)
    return () => {
      ro.disconnect()
      scrollEl.removeEventListener('scroll', schedule)
      cancelAnimationFrame(frame)
    }
  }, [raw, preview, showGhost, height, safeZoom, highlightRange])

  useEffect(() => {
    const scrollEl = scrollRef.current
    if (!scrollEl || !highlightRange) return
    const { width, duration } = metricsRef.current
    if (width <= scrollEl.clientWidth + 4 || duration <= 0) return
    const midX = (((highlightRange.start + highlightRange.end) * 0.5) / duration) * width
    const targetLeft = Math.max(0, Math.min(width - scrollEl.clientWidth, midX - scrollEl.clientWidth * 0.45))
    scrollEl.scrollTo({ left: targetLeft, behavior: 'smooth' })
  }, [highlightRange, safeZoom])

  // Convert vertical wheel into horizontal pan when zoomed in
  useEffect(() => {
    const scrollEl = scrollRef.current
    if (!scrollEl || safeZoom <= 1) return
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        const maxLeft = scrollEl.scrollWidth - scrollEl.clientWidth
        if (maxLeft > 1) {
          e.preventDefault()
          scrollEl.scrollLeft = Math.max(0, Math.min(maxLeft, scrollEl.scrollLeft + e.deltaY))
        }
      }
    }
    scrollEl.addEventListener('wheel', onWheel, { passive: false })
    return () => scrollEl.removeEventListener('wheel', onWheel)
  }, [safeZoom])

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) return
    const scrollEl = scrollRef.current
    if (!scrollEl) return
    dragRef.current = {
      active: true,
      pointerId: event.pointerId,
      startX: event.clientX,
      startScrollLeft: scrollEl.scrollLeft,
      moved: false,
    }
    if (safeZoom > 1) {
      event.currentTarget.setPointerCapture(event.pointerId)
      setDragging(true)
    }
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const d = dragRef.current
    if (!d.active || safeZoom <= 1) return
    const scrollEl = scrollRef.current
    if (!scrollEl) return
    const dx = event.clientX - d.startX
    if (Math.abs(dx) > 4) d.moved = true
    if (d.moved) {
      scrollEl.scrollLeft = d.startScrollLeft - dx
    }
  }

  const finishPointer = (event: React.PointerEvent<HTMLCanvasElement>, allowClickSeek: boolean) => {
    const d = dragRef.current
    if (!d.active) return
    const wasDrag = d.moved
    d.active = false
    d.moved = false
    setDragging(false)
    try {
      if (event.currentTarget.hasPointerCapture(d.pointerId)) {
        event.currentTarget.releasePointerCapture(d.pointerId)
      }
    } catch { /* ignore */ }
    if (allowClickSeek && !wasDrag && onSeekAudition) {
      const rect = event.currentTarget.getBoundingClientRect()
      if (rect.width > 0) {
        const x = event.clientX - rect.left + (scrollRef.current?.scrollLeft ?? 0)
        const ratio = Math.max(0, Math.min(1, x / metricsRef.current.width))
        onSeekAudition(ratio * metricsRef.current.duration)
      }
    }
  }

  const cursorStyle = safeZoom > 1 ? (dragging ? 'grabbing' : 'grab') : (onSeekAudition ? 'pointer' : undefined)

  return (
    <div ref={scrollRef} className={`pianoroll-scroll ${safeZoom > 1 ? 'is-zoomed' : ''}`}>
      <div className="pianoroll-host">
        <canvas
          ref={canvasRef}
          aria-label="钢琴卷帘对比"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={(e) => finishPointer(e, true)}
          onPointerCancel={(e) => finishPointer(e, false)}
          style={{ position: 'sticky', left: 0, cursor: cursorStyle, touchAction: safeZoom > 1 ? 'pan-x pan-y' : undefined }}
        />
        <div ref={playheadRef} aria-hidden="true" className="roll-playhead" style={{
          display: playheadSeconds == null ? 'none' : 'block',
          left: Math.min(100, (playheadSeconds ?? 0) * 100 / Math.max(1, (preview ?? raw)?.duration ?? 1)) + '%',
        }} />
      </div>
    </div>
  )
}
