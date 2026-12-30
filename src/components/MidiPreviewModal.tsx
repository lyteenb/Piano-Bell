import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { ActionIcon, Alert, Badge, Button, Group, Loader, Modal, SegmentedControl, Stack, Switch, Text } from '@mantine/core'
import {
  IconAlertCircle, IconFileMusic, IconPlayerPause, IconPlayerPlay, IconRotateClockwise,
} from '@tabler/icons-react'
import { runMidiTask } from '../lib/midiTasks'
import { DEFAULT_ENGRAVING_CONFIG, type EngravingConfig, type ParsedMidi, type PianoQuality } from '../lib/types'
import { PlaybackEngine } from '../lib/visualizer/playback'
import { DuetOptionsPanel } from './DuetOptionsPanel'
import { PianoSampleStatusLine } from './PianoSampleStatusLine'
import { PianoRollPreview } from './PianoRollPreview'

export interface MidiModalSelection {
  parsed: ParsedMidi
  skipDuet: boolean
  engravingConfig: EngravingConfig
  pianoQuality: PianoQuality
}

interface MidiPreviewModalProps {
  duetReady: boolean
  opened: boolean
  file: File | null
  pianoQuality: PianoQuality
  onPianoQualityChange: (quality: PianoQuality) => void
  onCancel: () => void
  onConfirm: (selection: MidiModalSelection) => void
}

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

export function MidiPreviewModal({ duetReady, opened, file, pianoQuality, onPianoQualityChange, onCancel, onConfirm }: MidiPreviewModalProps) {
  const engineRef = useRef<PlaybackEngine | null>(null)
  const pianoQualityRef = useRef(pianoQuality)
  pianoQualityRef.current = pianoQuality
  const rollRef = useRef<HTMLDivElement>(null)
  const lastFileRef = useRef<File | null>(null)
  const [parsed, setParsed] = useState<ParsedMidi | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [draftQuality, setDraftQuality] = useState<PianoQuality>(pianoQuality)
  useEffect(() => { if (opened) setDraftQuality(pianoQuality) }, [opened, pianoQuality])
  const [currentTime, setCurrentTime] = useState(0)
  const [skipRequested, setSkipDuet] = useState(false)
  const skipDuet = !duetReady || skipRequested
  const [engravingConfig, setEngravingConfig] = useState<EngravingConfig>({ ...DEFAULT_ENGRAVING_CONFIG })

  if (file) lastFileRef.current = file
  const shownFile = file ?? lastFileRef.current

  useEffect(() => {
    if (!opened || !file) return
    let cancelled = false
    engineRef.current?.dispose()
    engineRef.current = null
    setParsed(null)
    setLoading(true)
    setError(null)
    setPlaying(false)
    setCurrentTime(0)
    setSkipDuet(false)
    setEngravingConfig({ ...DEFAULT_ENGRAVING_CONFIG })

    const controller = new AbortController()
    void runMidiTask({ kind: 'parse', file }, controller.signal).then((midi) => {
      if (cancelled) return
      const engine = new PlaybackEngine()
      engine.setPianoQuality(pianoQualityRef.current)
      engine.setSong(midi)
      engine.setMedia(null, null, 0, false)
      engine.setDuration(midi.duration)
      engineRef.current = engine
      setParsed(midi)
      setLoading(false)
    }).catch((reason) => {
      if (cancelled) return
      setError(reason instanceof Error ? reason.message : String(reason))
      setLoading(false)
    })

    return () => {
      cancelled = true
      controller.abort()
      engineRef.current?.dispose()
      engineRef.current = null
    }
  }, [opened, file])

  useEffect(() => {
    if (!opened) return
    engineRef.current?.setPianoQuality(pianoQuality)
  }, [opened, pianoQuality])

  useEffect(() => {
    if (!playing || !opened) return
    let raf = 0
    let lastUi = 0
    const tick = (now: number) => {
      const engine = engineRef.current
      if (!engine) return
      const time = engine.tick()
      if (!engine.isPlaying()) {
        setCurrentTime(engine.getTime())
        setPlaying(false)
        return
      }
      if (now - lastUi > 40) {
        lastUi = now
        setCurrentTime(time)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playing, opened])

  const handleCancel = () => {
    engineRef.current?.pause()
    setPlaying(false)
    onCancel()
  }

  const togglePlayback = () => {
    const engine = engineRef.current
    if (!engine || !parsed || parsed.duration <= 0) return
    if (engine.isPlaying()) {
      engine.pause()
      setPlaying(false)
      setCurrentTime(engine.getTime())
      return
    }
    if (engine.getTime() >= engine.getDuration() - 0.02) engine.seek(0)
    engine.play()
    setPlaying(true)
  }

  const restartPreview = () => {
    engineRef.current?.stop()
    setPlaying(false)
    setCurrentTime(0)
  }

  const seekFromPointer = (event: ReactPointerEvent<HTMLDivElement>) => {
    const engine = engineRef.current
    const rect = rollRef.current?.getBoundingClientRect()
    if (!engine || !rect || !parsed || parsed.duration <= 0) return
    const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1)
    const target = ratio * parsed.duration
    engine.seek(target)
    setCurrentTime(target)
    setPlaying(engine.isPlaying())
  }

  const canConfirm = !loading && !error && !!parsed && parsed.notes.length > 0 && parsed.duration > 0

  const togglePlaybackRef = useRef(togglePlayback)
  togglePlaybackRef.current = togglePlayback
  useEffect(() => {
    if (!opened || !parsed || parsed.notes.length === 0) return
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable || target.closest('button, [role="button"]'))) return
      if (event.code === 'Space') { event.preventDefault(); togglePlaybackRef.current() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [opened, parsed])

  const handleConfirm = () => {
    if (!canConfirm || !parsed) return
    engineRef.current?.pause()
    setPlaying(false)
    if (draftQuality !== pianoQuality) onPianoQualityChange(draftQuality)
    onConfirm({ parsed, skipDuet, engravingConfig, pianoQuality: draftQuality })
  }

  const currentPercent = parsed && parsed.duration > 0 ? clamp(currentTime / parsed.duration, 0, 1) * 100 : 0

  return (
    <Modal
      opened={opened}
      onClose={handleCancel}
      title="MIDI 预览与处理选项"
      size="860px"
      centered
      closeOnClickOutside={false}
      overlayProps={{ backgroundOpacity: 0.42, blur: 3 }}
      classNames={{ content: 'clip-modal-content', body: 'clip-modal-body' }}
    >
      {shownFile && (
        <Stack gap="md">
          <div className="clip-file-row">
            <div className="clip-file-meta">
              <Badge variant="light" color="brass" size="sm" leftSection={<IconFileMusic size={13} />}>MIDI</Badge>
              <strong title={shownFile.name}>{shownFile.name}</strong>
            </div>
            <span className="clip-file-size">{formatBytes(shownFile.size)}</span>
          </div>

          {loading && (
            <div className="midi-preview-loading">
              <Loader size="sm" color="teal" />
              <Text size="xs" c="dimmed">正在解析 MIDI…</Text>
            </div>
          )}

          {error && (
            <Alert color="red" variant="light" icon={<IconAlertCircle size={17} />}>
              <Text size="xs">{error}</Text>
            </Alert>
          )}

          {parsed && !error && (
            <>
              <div className="midi-preview-stats">
                <span>{parsed.notes.length} 个音符</span>
                <span>{parsed.tracks.length} 轨</span>
                <span>{formatClock(parsed.duration, true)}</span>
              </div>
              {parsed.notes.length === 0 && (
                <Alert color="orange" variant="light" icon={<IconAlertCircle size={17} />}>
                  <Text size="xs">该 MIDI 文件不包含可播放音符，无法继续导入。</Text>
                </Alert>
              )}
              <div
                ref={rollRef}
                className="midi-preview-roll"
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture?.(e.pointerId)
                  seekFromPointer(e)
                }}
                onPointerMove={(e) => {
                  if (e.buttons & 1) seekFromPointer(e)
                }}
              >
                <PianoRollPreview raw={parsed} preview={parsed} showGhost={false} height={220} />
                <div className="midi-preview-playhead" style={{ left: `${currentPercent}%` }} />
              </div>
              <Group justify="space-between" align="center">
                <Group gap="xs">
                  <ActionIcon size="xl" radius="xl" color="felt" disabled={parsed.notes.length === 0} onClick={togglePlayback} aria-label={playing ? '暂停 MIDI 预览' : '播放 MIDI 预览'}>
                    {playing ? <IconPlayerPause size={20} /> : <IconPlayerPlay size={20} />}
                  </ActionIcon>
                  <ActionIcon size="lg" radius="xl" variant="default" onClick={restartPreview} aria-label="回到 MIDI 开头">
                    <IconRotateClockwise size={18} />
                  </ActionIcon>
                  <Text size="xs" className="mono clip-time-readout">{formatClock(currentTime, true)} / {formatClock(parsed.duration, true)}</Text>
                </Group>
              </Group>
              <Group justify="space-between" align="center" gap="sm" wrap="wrap">
                <Text size="xs" c="dimmed">钢琴音质</Text>
                <SegmentedControl
                  size="xs" color="felt" aria-label="钢琴音质"
                  value={draftQuality}
                  onChange={(value) => {
                    const next = value as PianoQuality
                    setDraftQuality(next)
                    engineRef.current?.setPianoQuality(next)
                  }}
                  data={[
                    { label: '快速 · 8 层', value: 'fast' },
                    { label: '高质量 · 16 层', value: 'high' },
                  ]}
                />
              </Group>
              <PianoSampleStatusLine compact />

              <div className={`clip-duet-option ${skipDuet ? 'is-active' : ''}`}>
                <div>
                  <strong>{duetReady ? '跳过 DuET' : '未下载 DuET，已跳过制谱'}</strong>
                  <span>解析 MIDI 后直接进入瀑布流。仍可在「乐谱」页导出演奏 MIDI 和项目包，五线谱同步需先制谱。</span>
                </div>
                <Switch size="md" color="felt" disabled={!duetReady} checked={skipDuet} onChange={(event) => setSkipDuet(event.currentTarget.checked)} aria-label="跳过 DuET" />
              </div>

              {!skipDuet && <DuetOptionsPanel value={engravingConfig} onChange={setEngravingConfig} />}
            </>
          )}

          <div className="clip-modal-footer">
            <Button variant="default" onClick={handleCancel}>取消</Button>
            <Button color="felt" onClick={handleConfirm} disabled={!canConfirm} loading={loading}>
              {skipDuet ? '解析 MIDI 并进入瀑布流' : '解析 MIDI 并生成乐谱'}
            </Button>
          </div>
        </Stack>
      )}
    </Modal>
  )
}
