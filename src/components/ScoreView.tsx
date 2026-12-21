import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { OpenSheetMusicDisplay } from 'opensheetmusicdisplay'
import type { SyncMap } from '../lib/types'
import type { ScoreSettings } from '../lib/visualizer/settings'

export interface ScoreViewHandle {
  setTime: (seconds: number) => void
  resize: () => void
}

interface ScoreViewProps {
  musicxml?: string
  sync?: SyncMap
  scoreSettings?: ScoreSettings
  className?: string
  compact?: boolean
}

function targetBeatAt(sync: SyncMap | undefined, seconds: number): number {
  if (!sync || sync.points.length === 0) return 0
  const points = sync.points
  if (seconds <= points[0].performanceTime) return 0
  const last = points[points.length - 1]
  if (seconds >= last.performanceTime) return sync.scoreDurationQuarters
  let lo = 0, hi = points.length - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1
    if (points[mid].performanceTime <= seconds) lo = mid
    else hi = mid
  }
  const a = points[lo], b = points[hi]
  const span = Math.max(1e-6, b.performanceTime - a.performanceTime)
  const u = Math.max(0, Math.min(1, (seconds - a.performanceTime) / span))
  return a.scoreBeat + (b.scoreBeat - a.scoreBeat) * u
}

export const ScoreView = forwardRef<ScoreViewHandle, ScoreViewProps>(function ScoreView(
  { musicxml, sync, scoreSettings, className, compact = false }, ref,
) {
  const hostRef = useRef<HTMLDivElement>(null)
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const syncRef = useRef(sync)
  const settingsRef = useRef(scoreSettings)
  syncRef.current = sync
  settingsRef.current = scoreSettings

  const applyTypewriter = () => {
    const host = hostRef.current
    const osmd = osmdRef.current
    const s = settingsRef.current
    if (!host || !osmd) return
    if (!s || s.displayEffect !== 'typewriter') {
      host.style.maskImage = ''
      host.style.webkitMaskImage = ''
      return
    }
    const cursorEl = osmd.cursor?.cursorElement
    if (!cursorEl) return
    const hostRect = host.getBoundingClientRect()
    const cursorRect = cursorEl.getBoundingClientRect()
    const reveal = Math.max(0, Math.min(hostRect.width, cursorRect.left - hostRect.left + Math.max(8, cursorRect.width * 0.5)))
    const mask = `linear-gradient(to right, rgba(0,0,0,1) 0px, rgba(0,0,0,1) ${Math.max(0, reveal - 18)}px, rgba(0,0,0,0) ${reveal + 8}px)`
    host.style.maskImage = mask
    host.style.webkitMaskImage = mask
  }

  const moveToTime = (seconds: number) => {
    const osmd = osmdRef.current
    const s = settingsRef.current
    if (!osmd || !osmd.cursor || !osmd.Sheet) return
    const targetQuarter = targetBeatAt(syncRef.current, seconds)
    const targetWhole = targetQuarter / 4
    const cursor = osmd.cursor
    let current = cursor.Iterator?.CurrentSourceTimestamp?.RealValue ?? 0
    if (targetWhole < current - 1e-5) cursor.reset()
    let guard = 0
    while (!cursor.Iterator.EndReached && guard < 100000) {
      current = cursor.Iterator.CurrentSourceTimestamp.RealValue
      if (current >= targetWhole - 1e-6) break
      cursor.next()
      guard++
    }
    if (s?.displayEffect === 'typewriter') {
      cursor.hide()
      applyTypewriter()
    } else {
      cursor.show()
    }
  }

  useImperativeHandle(ref, () => ({
    setTime: moveToTime,
    resize: () => {
      try { osmdRef.current?.render() } catch { /* noop */ }
    },
  }), [])

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let disposed = false
    host.innerHTML = ''
    setReady(false)
    setError('')
    if (!musicxml) return
    try {
      const currentSettings = settingsRef.current
      const cursorColor = currentSettings ? `#${currentSettings.cursorColor.slice(0, 6)}` : '#00a8cf'
      const osmd = new OpenSheetMusicDisplay(host, {
        backend: 'svg',
        autoResize: false,
        drawTitle: false,
        drawSubtitle: false,
        drawComposer: false,
        drawLyricist: false,
        drawPartNames: false,
        drawMeasureNumbers: false,
        drawCredits: false,
        followCursor: true,
        renderSingleHorizontalStaffline: true,
        drawFromMeasureNumber: 1,
        cursorsOptions: [{ type: 0, color: cursorColor, alpha: currentSettings ? Math.max(0.1, Math.min(1, currentSettings.cursorBrightness)) : 0.9, follow: true }],
      } as any)
      osmd.EngravingRules.RenderSingleHorizontalStaffline = true
      osmdRef.current = osmd
      osmd.load(musicxml).then(() => {
        if (disposed) return
        osmd.render()
        osmd.cursor.show()
        osmd.FollowCursor = true
        setReady(true)
        moveToTime(0)
      }).catch((err) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err))
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    return () => { disposed = true; osmdRef.current = null; host.innerHTML = '' }
  }, [musicxml, compact])

  useEffect(() => {
    if (ready) {
      moveToTime(0)
      applyTypewriter()
    }
  }, [ready, scoreSettings?.displayEffect, scoreSettings?.cursorColor, scoreSettings?.cursorBrightness])

  return (
    <div className={`score-view ${className ?? ''}`}>
      {!musicxml && <div className="score-empty">完成 DuET 规范化后，这里会显示可读乐谱。</div>}
      {error && <div className="score-error">乐谱渲染失败：{error}</div>}
      <div ref={hostRef} className="score-osmd-host" aria-label="MusicXML 乐谱" />
    </div>
  )
})
