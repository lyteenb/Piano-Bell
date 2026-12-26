import { Popover } from '@mantine/core'
import { IconChevronUp, IconRestore, IconVolume, IconVolume2, IconVolumeOff } from '@tabler/icons-react'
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

export function usePreviewVolume() {
  const [volume, setVolume] = useState(() => lastVolume)
  return [volume, (next: number) => {
    lastVolume = next
    if (next > 0) audibleVolume = next
    setVolume(next)
  }] as const
}

// Session-only monitor level. Project files and exports retain their own mix.
let lastVolume = 1
let audibleVolume = 1

type ToolProps = {
  value: number
  onChange: (rate: number) => void
  volume: number
  onVolume: (volume: number) => void
  dark?: boolean
}

const speedText = (value: number) => Number(value.toFixed(2)) + '×'

export function PlaybackTools({ value, onChange, volume, onVolume, dark }: ToolProps) {
  const [panel, setPanel] = useState<'speed' | 'volume' | null>(null)
  const [draft, setDraft] = useState<number | null>(null)
  const dragging = useRef(false)
  const rate = draft ?? value
  const percent = Math.round(volume * 100)
  const Speaker = !volume ? IconVolumeOff : volume < 0.5 ? IconVolume2 : IconVolume
  function commit(next: number) {
    dragging.current = false
    setDraft(null)
    onChange(next)
  }
  const popup = (kind: 'speed' | 'volume', trigger: React.ReactElement, content: React.ReactNode) => (
    <Popover position="top-end" offset={10} width={228} radius="lg" shadow="md" withinPortal={!dark}
      opened={panel === kind} onChange={open => setPanel(open ? kind : null)}
      onDismiss={() => setPanel(current => current === kind ? null : current)}
      closeOnEscape returnFocus>
      <Popover.Target>{trigger}</Popover.Target>
      <Popover.Dropdown className={`playback-panel${dark ? ' playback-dark' : ''}`}>
        {content}
      </Popover.Dropdown>
    </Popover>
  )
  return <div className="playback-tools" data-open={!!panel}>
    {popup('volume',
      <button type="button" aria-label={`音量 ${percent}%`} title="调整音量" onClick={() => setPanel(panel === 'volume' ? null : 'volume')}>
        <Speaker size={18} stroke={1.8} />
      </button>,
      <>
        <div className="playback-panel-head"><span>试听音量</span><strong>{percent}%</strong></div>
        <input className="playback-slider" type="range" min={0} max={100} value={percent} aria-label="试听音量"
          aria-valuetext={percent + '%'} style={{ '--range-progress': percent + '%' } as React.CSSProperties}
          onChange={event => onVolume(event.currentTarget.valueAsNumber / 100)} />
        <button type="button" onClick={() => onVolume(volume ? 0 : audibleVolume)}>
          {volume ? <IconVolumeOff size={15} /> : <IconVolume size={15} />}{volume ? '静音' : '取消静音'}
        </button>
      </>
    )}
    {popup('speed',
      <button type="button" className="speed-trigger" aria-label={`播放倍速 ${speedText(value)}`} title="调整播放倍速"
        onClick={() => setPanel(panel === 'speed' ? null : 'speed')}>{speedText(value)}<IconChevronUp size={12} /></button>,
      <>
        <div className="playback-panel-head"><span>播放倍速</span><strong>{speedText(rate)}</strong></div>
        <input className="playback-slider speed-slider" type="range" min={0.25} max={2} step={0.01} value={rate}
          style={{ '--range-progress': ((rate - 0.25) / 1.75 * 100) + '%' } as React.CSSProperties}
          aria-label="播放倍速" aria-valuetext={rate.toFixed(2) + ' 倍'}
          onPointerDown={e => {
            dragging.current = true
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onChange={e => dragging.current ? setDraft(e.currentTarget.valueAsNumber) : commit(e.currentTarget.valueAsNumber)}
          onLostPointerCapture={e => { if (dragging.current) commit(e.currentTarget.valueAsNumber) }}
          onBlur={e => { if (dragging.current) commit(e.currentTarget.valueAsNumber) }} />
        <div className="speed-scale"><span>0.25×</span><span>2×</span></div>
        <button type="button" onClick={() => commit(1)}><IconRestore size={15} />恢复 1× 原速</button>
      </>
    )}
    {value !== 1 && <button type="button" className="speed-reset" aria-label="恢复 1 倍速" title="恢复 1 倍速"
      onClick={() => { commit(1); setPanel(null) }}><IconRestore size={14} /><span><span className="reset-word">恢复 </span>1×</span></button>}
  </div>
}

export function SeekBar({ className, ...props }: React.ComponentPropsWithRef<'input'>) {
  const hint = useRef<HTMLOutputElement>(null)
  function preview(event: React.PointerEvent<HTMLInputElement>) {
    const el = event.currentTarget
    const bubble = hint.current
    if (!bubble) return
    const rect = el.getBoundingClientRect()
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left - 6) / Math.max(1, rect.width - 12)))
    const tenths = Math.round(Number(el.max) * ratio * 10)
    bubble.textContent = Math.floor(tenths / 600) + ':' + ((tenths % 600) / 10).toFixed(1).padStart(4, '0')
    bubble.style.left = (6 + ratio * (rect.width - 12)) + 'px'
  }
  return <div className={`seek-bar ${className}`}>
    <input {...props} className="playback-slider" onPointerMove={preview}
      onPointerDown={e => { preview(e); props.onPointerDown?.(e) }} />
    <output aria-hidden="true" ref={hint} />
  </div>
}
