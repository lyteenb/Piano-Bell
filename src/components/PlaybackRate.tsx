import { useEffect, useRef, useState } from 'react'
import type { ParsedMidi } from '../lib/types'

// Keep the rehearsal tempo when switching between the two views of a song.
const rates = new WeakMap<ParsedMidi, number>()
export function usePlaybackRate(song: ParsedMidi | null) {
  const [rate, setRate] = useState(() => song ? rates.get(song) ?? 1 : 1)
  useEffect(() => { setRate(song ? rates.get(song) ?? 1 : 1) }, [song])
  function apply(value: number) {
    if (song) rates.set(song, value)
    setRate(value)
  }
  return [rate, apply] as const
}

export function PlaybackRate({ value, onChange, label }: { value: number; onChange: (value: number) => void; label?: string }) {
  const [draft, setDraft] = useState<number | null>(null)
  const dragging = useRef(false)
  const rate = draft ?? value
  // Changing sampled playback speed reschedules notes. Commit once on release.
  function commit(next: number) {
    dragging.current = false
    setDraft(null)
    onChange(next)
  }
  const modified = Math.abs(rate - 1) > 0.005
  return <div className="playback-rate">
    {label && <span className="playback-rate-label">{label}</span>}
    <input type="range" min={0.25} max={2} step={0.01} value={rate}
      aria-label="播放倍速" aria-valuetext={rate.toFixed(2) + ' 倍'}
      onPointerDown={e => {
        dragging.current = true
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onChange={e => dragging.current ? setDraft(e.currentTarget.valueAsNumber) : commit(e.currentTarget.valueAsNumber)}
      onLostPointerCapture={e => commit(e.currentTarget.valueAsNumber)}
      onBlur={e => { if (dragging.current) commit(e.currentTarget.valueAsNumber) }} />
    <button type="button" className={modified ? 'rate-modified' : undefined} title="点击恢复 1.00× 原速" aria-label={`当前 ${rate.toFixed(2)} 倍速，点击恢复原速`} onClick={() => commit(1)}>
      {rate.toFixed(2)}×
    </button>
  </div>
}
