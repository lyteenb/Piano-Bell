import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import {
  ActionIcon, Alert, Badge, Button, Group, Loader, Modal, NumberInput, Progress, Stack, Switch, Text,
} from '@mantine/core'
import {
  IconAlertCircle, IconFileMusic, IconPlayerPause, IconPlayerPlay, IconRotateClockwise, IconVideo,
} from '@tabler/icons-react'
import {
  audioPrepKeyForFile, audioPrepPhasePercent, ensureAudioPrepTask, markAudioPrepSubmitted,
  peekAudioPrepSnapshot, useAudioPrepSnapshot,
} from '../lib/audioPrep'
import { DEFAULT_ENGRAVING_CONFIG, type EngravingConfig } from '../lib/types'
import { DuetOptionsPanel } from './DuetOptionsPanel'

export interface MediaClipSelection {
  start: number
  end: number
  skipDuet: boolean
  engravingConfig: EngravingConfig
  prepKey: string
}

interface MediaClipModalProps {
  duetReady: boolean
  opened: boolean
  file: File | null
  url: string | null
  kind: 'audio' | 'video'
  onCancel: () => void
  onDismiss: () => void
  onConfirm: (selection: MediaClipSelection) => void
}

const MIN_CLIP_SECONDS = 0.2

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function formatClock(seconds: number, precise = false): string {
  if (!Number.isFinite(seconds) || seconds < 0) return precise ? '0:00.00' : '0:00'
  const minutes = Math.floor(seconds / 60)
  const rest = seconds - minutes * 60
  if (precise) return `${minutes}:${rest.toFixed(2).padStart(5, '0')}`
  return `${minutes}:${String(Math.floor(rest)).padStart(2, '0')}`
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

export function MediaClipModal({ duetReady, opened, file, url, kind, onCancel, onDismiss: _onDismiss, onConfirm }: MediaClipModalProps) {
  const mediaRef = useRef<HTMLMediaElement | null>(null)
  const timelineRef = useRef<HTMLDivElement>(null)
  const durationRef = useRef(0)
  const lastClipRef = useRef<{ file: File; url: string; kind: 'audio' | 'video' } | null>(null)
  if (file && url) lastClipRef.current = { file, url, kind }
  const shownClip = file && url ? { file, url, kind } : lastClipRef.current
  const prep = useAudioPrepSnapshot(file ?? shownClip?.file ?? null)
  const peaks = prep?.peaks ?? []
  const prepPercent = prep ? audioPrepPhasePercent(prep) : 0
  const prepareError = prep?.status === 'error' ? (prep.error || '音频预处理失败') : null

  const [duration, setDuration] = useState(0)
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(0)
  const [currentTime, setCurrentTime] = useState(0)
  const playRequest = useRef(0)
  const [playing, setPlaying] = useState(false)
  const [loop, setLoop] = useState(true)
  const [skipRequested, setSkipDuet] = useState(false)
  const skipDuet = !duetReady || skipRequested
  const [engravingConfig, setEngravingConfig] = useState<EngravingConfig>({ ...DEFAULT_ENGRAVING_CONFIG })
  const [playbackError, setPlaybackError] = useState<string | null>(null)

  const applyDuration = (value: number) => {
    if (!Number.isFinite(value) || value <= 0) return
    durationRef.current = value
    setDuration(value)
    setStart((previous) => Math.min(previous, Math.max(0, value - Math.min(MIN_CLIP_SECONDS, value))))
    setEnd((previous) => previous > 0 ? Math.min(previous, value) : value)
  }

  const handleMediaMetadata = () => {
    const media = mediaRef.current
    if (media && Number.isFinite(media.duration) && media.duration > 0) applyDuration(media.duration)
  }

  useEffect(() => {
    if (!opened || !file || !url) return
    playRequest.current++
    mediaRef.current?.pause()
    durationRef.current = 0
    setDuration(0)
    setStart(0)
    setEnd(0)
    setCurrentTime(0)
    setPlaying(false)
    setLoop(true)
    setSkipDuet(false)
    setEngravingConfig({ ...DEFAULT_ENGRAVING_CONFIG })
    setPlaybackError(null)
    if (mediaRef.current?.readyState) handleMediaMetadata()
    const cached = peekAudioPrepSnapshot(file)
    if (cached?.status === 'ready' && cached.duration > 0) applyDuration(cached.duration)
    // Let the native media preview paint before starting the off-main-thread spectrum extraction.
    let frameA = 0
    let frameB = 0
    let prepTimer = 0
    frameA = requestAnimationFrame(() => {
      frameB = requestAnimationFrame(() => {
        prepTimer = window.setTimeout(() => ensureAudioPrepTask(file), 0)
      })
    })
    return () => {
      playRequest.current++
      cancelAnimationFrame(frameA)
      cancelAnimationFrame(frameB)
      window.clearTimeout(prepTimer)
      mediaRef.current?.pause()
    }
  }, [opened, file, url])

  useEffect(() => {
    if (!opened || !file || prep?.status !== 'ready' || !prep.duration || prep.duration <= 0) return
    applyDuration(prep.duration)
  }, [opened, file, prep?.status, prep?.duration])

  useEffect(() => {
    if (opened) return
    mediaRef.current?.pause()
    setPlaying(false)
  }, [opened])

  useEffect(() => {
    if (!playing || !opened) return
    let raf = 0
    let lastUiUpdate = 0
    const tick = (now: number) => {
      const media = mediaRef.current
      if (!media) return
      const t = media.currentTime
      const clipEnd = end || durationRef.current
      if (!media.seeking && clipEnd > 0 && (media.ended || t >= clipEnd - 0.015)) {
        if (loop && clipEnd > start) {
          media.currentTime = start
          setCurrentTime(start)
          void media.play().catch(() => {
            setPlaying(false)
            setPlaybackError('当前浏览器无法播放该媒体文件。')
          })
        } else {
          media.pause()
          media.currentTime = clipEnd
          setCurrentTime(clipEnd)
          setPlaying(false)
          return
        }
      } else if (now - lastUiUpdate > 40) {
        lastUiUpdate = now
        setCurrentTime(clamp(t, 0, durationRef.current))
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playing, opened, start, end, loop])

  const pausePreview = () => {
    playRequest.current++
    const media = mediaRef.current
    if (media) {
      media.pause()
      setCurrentTime(media.currentTime)
    }
    setPlaying(false)
  }

  const seekPreview = (time: number) => {
    const media = mediaRef.current
    const next = clamp(time, 0, durationRef.current)
    if (media) media.currentTime = next
    setCurrentTime(next)
  }

  const togglePreview = () => {
    const media = mediaRef.current
    if (!media || duration <= 0) return
    if (playing) { pausePreview(); return }
    setPlaybackError(null)
    if (media.currentTime < start || media.currentTime >= end - 0.02) media.currentTime = start
    const request = ++playRequest.current
    setPlaying(true)
    void media.play().then(() => {
      if (request !== playRequest.current) return
      setCurrentTime(media.currentTime)
      setPlaying(true)
    }).catch((error) => {
      if (request !== playRequest.current) return
      setPlaying(false)
      setPlaybackError(error instanceof Error ? error.message : '当前浏览器无法播放该媒体文件。')
    })
  }

  const restartPreview = () => {
    pausePreview()
    seekPreview(start)
  }

  const clipMin = Math.min(MIN_CLIP_SECONDS, Math.max(0.01, duration))

  const updateStart = (raw: number) => {
    if (duration <= 0 || !Number.isFinite(raw)) return
    const next = clamp(raw, 0, Math.max(0, end - clipMin))
    pausePreview()
    setStart(next)
    if (currentTime < next || currentTime > end) seekPreview(next)
  }

  const updateEnd = (raw: number) => {
    if (duration <= 0 || !Number.isFinite(raw)) return
    const next = clamp(raw, Math.min(duration, start + clipMin), duration)
    pausePreview()
    setEnd(next)
    if (currentTime < start || currentTime > next) seekPreview(Math.min(next, Math.max(start, currentTime)))
  }

  const selectAtPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (duration <= 0) return
    const rect = timelineRef.current?.getBoundingClientRect()
    if (!rect) return
    const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1)
    pausePreview()
    seekPreview(clamp(ratio * duration, start, end))
  }

  const beginDrag = (which: 'start' | 'end', event: ReactPointerEvent<HTMLButtonElement>) => {
    if (duration <= 0) return
    event.preventDefault()
    event.stopPropagation()
    const timeline = timelineRef.current
    if (!timeline) return
    event.currentTarget.setPointerCapture?.(event.pointerId)
    pausePreview()
    const rect = timeline.getBoundingClientRect()
    const dragMin = Math.min(MIN_CLIP_SECONDS, duration)
    const onMove = (moveEvent: PointerEvent) => {
      const ratio = clamp((moveEvent.clientX - rect.left) / rect.width, 0, 1)
      const time = ratio * duration
      if (which === 'start') {
        const next = clamp(time, 0, Math.max(0, end - dragMin))
        setStart(next)
        seekPreview(next)
      } else {
        const next = clamp(time, Math.min(duration, start + dragMin), duration)
        setEnd(next)
        seekPreview(next)
      }
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', onUp)
      document.body.style.cursor = ''
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', onUp)
    document.body.style.cursor = 'ew-resize'
  }

  const nudgeHandle = (which: 'start' | 'end', event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const delta = (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 1 : 0.1)
    if (which === 'start') updateStart(start + delta)
    else updateEnd(end + delta)
  }

  const handleCancel = () => {
    pausePreview()
    onCancel()
  }

  const canConfirm = !prepareError && duration > 0 && end - start >= MIN_CLIP_SECONDS - 0.01

  const handleConfirm = () => {
    if (!canConfirm || !file) return
    const prepKey = audioPrepKeyForFile(file)
    ensureAudioPrepTask(file)
    markAudioPrepSubmitted(prepKey)
    pausePreview()
    onConfirm({ start, end, skipDuet, engravingConfig, prepKey })
  }

  const waveform = useMemo(() => (
    <div className="clip-waveform" aria-hidden="true">
      {peaks.map((peak, index) => <span key={index} style={{ height: `${Math.max(5, peak * 100)}%` }} />)}
    </div>
  ), [peaks])

  const startPercent = duration > 0 ? (start / duration) * 100 : 0
  const endPercent = duration > 0 ? (end / duration) * 100 : 100
  const currentPercent = duration > 0 ? (clamp(currentTime, 0, duration) / duration) * 100 : 0

  return (
    <Modal
      opened={opened}
      onClose={handleCancel}
      title="选择处理片段"
      size="860px"
      centered
      closeOnClickOutside={false}
      overlayProps={{ backgroundOpacity: 0.42, blur: 3 }}
      classNames={{ content: 'clip-modal-content', body: 'clip-modal-body' }}
      className="media-clip-modal"
    >
      {shownClip && (
        <Stack gap="md">
          <div className="clip-file-row">
            <div className="clip-file-meta">
              <Badge variant="light" color={shownClip.kind === 'video' ? 'teal' : 'brass'} size="sm" leftSection={shownClip.kind === 'video' ? <IconVideo size={13} /> : <IconFileMusic size={13} />}>
                {shownClip.kind === 'video' ? '视频' : '音频'}
              </Badge>
              <strong title={shownClip.file.name}>{shownClip.file.name}</strong>
            </div>
            <span className="clip-file-size">{formatBytes(shownClip.file.size)}</span>
          </div>

          {shownClip.kind === 'video' ? (
            <div className="clip-video-wrap">
              <video
                ref={mediaRef as any}
                key={shownClip.url}
                src={shownClip.url}
                playsInline
                preload="auto"
                onLoadedMetadata={handleMediaMetadata}
                onError={() => setPlaybackError('当前浏览器无法预览该视频文件。')}
              />
            </div>
          ) : (
            <audio
              ref={mediaRef as any}
              src={shownClip.url}
              preload="auto"
              onLoadedMetadata={handleMediaMetadata}
              onError={() => setPlaybackError('当前浏览器无法预览该音频文件。')}
            />
          )}

          <div className="clip-editor">
            <div ref={timelineRef} className="clip-timeline" onPointerDown={selectAtPointer}>
              <div className="clip-track">
                {peaks.length > 0 ? waveform : (
                  <div className="clip-wave-placeholder">
                    {prepareError ? (
                      <Text size="xs" c="red">无法生成预览波形</Text>
                    ) : (
                      <>
                        <Loader size="sm" color="teal" />
                        <Text size="xs" c="dimmed">{prep?.status === 'ready' ? '音频已就绪' : `处理频谱图中 · ${prepPercent}%`}</Text>
                        <Progress value={prep?.status === 'ready' ? 100 : prepPercent} color="teal" size="xs" w={180} />
                      </>
                    )}
                  </div>
                )}
                {duration > 0 && (
                  <>
                    <div className="clip-outside" style={{ width: `${startPercent}%` }} />
                    <div className="clip-outside right" style={{ left: `${endPercent}%` }} />
                    <div className="clip-selection" style={{ left: `${startPercent}%`, width: `${Math.max(0, endPercent - startPercent)}%` }} />
                    <div className="clip-playhead" style={{ left: `${currentPercent}%` }} />
                  </>
                )}
              </div>
              {duration > 0 && (
                <>
                  <button type="button" className="clip-handle" style={{ left: `${startPercent}%`, zIndex: startPercent > 88 ? 7 : 5 }} aria-label="开始点" onPointerDown={(event) => beginDrag('start', event)} onKeyDown={(event) => nudgeHandle('start', event)} />
                  <button type="button" className="clip-handle" style={{ left: `${endPercent}%`, zIndex: startPercent > 88 ? 5 : 6 }} aria-label="结束点" onPointerDown={(event) => beginDrag('end', event)} onKeyDown={(event) => nudgeHandle('end', event)} />
                </>
              )}
            </div>
            <div className="clip-ticks"><span>0:00</span><span>{formatClock(duration)}</span></div>
          </div>

          <Group justify="space-between" align="flex-end" className="clip-controls">
            <Group gap="xs">
              <ActionIcon size="xl" radius="xl" color="felt" disabled={duration <= 0} onClick={togglePreview} aria-label={playing ? '暂停预览' : '播放选中片段'}>
                {playing ? <IconPlayerPause size={20} /> : <IconPlayerPlay size={20} />}
              </ActionIcon>
              <ActionIcon size="lg" radius="xl" variant="default" disabled={duration <= 0} onClick={restartPreview} aria-label="回到片段开头">
                <IconRotateClockwise size={18} />
              </ActionIcon>
              <Text size="xs" className="mono clip-time-readout">{formatClock(currentTime, true)} / {formatClock(duration, true)}</Text>
            </Group>
            <Group gap="sm" align="flex-end" wrap="wrap">
              <NumberInput
                size="xs" w={108} label="开始 (秒)" min={0} clampBehavior="blur"
                max={Math.max(0, duration - Math.min(MIN_CLIP_SECONDS, duration))}
                step={0.1} decimalScale={2} value={duration > 0 ? Number(start.toFixed(2)) : ''} disabled={duration <= 0}
                onBlur={(e) => { const n = Number(e.currentTarget.value); if (e.currentTarget.value !== '' && Number.isFinite(n)) updateStart(n) }}
                onKeyDown={(e) => { if (e.key === 'Enter') { const n = Number(e.currentTarget.value); if (e.currentTarget.value !== '' && Number.isFinite(n)) updateStart(n) } }}
              />
              <NumberInput
                size="xs" w={108} label="结束 (秒)" clampBehavior="blur"
                min={Math.min(duration, start + clipMin)} max={duration}
                step={0.1} decimalScale={2} value={duration > 0 ? Number(end.toFixed(2)) : ''} disabled={duration <= 0}
                onBlur={(e) => { const n = Number(e.currentTarget.value); if (e.currentTarget.value !== '' && Number.isFinite(n)) updateEnd(n) }}
                onKeyDown={(e) => { if (e.key === 'Enter') { const n = Number(e.currentTarget.value); if (e.currentTarget.value !== '' && Number.isFinite(n)) updateEnd(n) } }}
              />
              <div className="clip-duration-chip">
                <span>片段时长</span>
                <strong className="mono">{formatClock(Math.max(0, end - start), true)}</strong>
              </div>
              <Switch size="xs" color="felt" label="循环预览" checked={loop} onChange={(event) => setLoop(event.currentTarget.checked)} />
            </Group>
          </Group>

          {playbackError && (
            <Alert color="orange" variant="light" icon={<IconAlertCircle size={17} />}>
              <Text size="xs">{playbackError}</Text>
            </Alert>
          )}

          <div className={`clip-duet-option ${skipDuet ? 'is-active' : ''}`}>
            <div>
              <strong>{duetReady ? '跳过 DuET' : '未下载 DuET，已跳过制谱'}</strong>
              <span>只生成演奏 MIDI，Transkun 完成后直接进入瀑布流。仍可在「乐谱」页导出演奏 MIDI 和项目包，五线谱同步需先制谱。</span>
            </div>
            <Switch size="md" color="felt" disabled={!duetReady} checked={skipDuet} onChange={(event) => setSkipDuet(event.currentTarget.checked)} aria-label="跳过 DuET" />
          </div>

          {!skipDuet && <DuetOptionsPanel value={engravingConfig} onChange={setEngravingConfig} />}

          {prepareError && (
            <Alert color="red" variant="light" icon={<IconAlertCircle size={17} />}>
              <Text size="xs">{prepareError}</Text>
            </Alert>
          )}

          <div className="clip-modal-footer">
            <Button variant="default" onClick={handleCancel}>取消</Button>
            <Button color="felt" onClick={handleConfirm} disabled={!canConfirm}>
              {skipDuet ? '开始转写并进入瀑布流' : '开始转写与生成乐谱'}
            </Button>
          </div>
        </Stack>
      )}
    </Modal>
  )
}
