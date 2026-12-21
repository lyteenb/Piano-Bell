import { useEffect, useRef, useState } from 'react'
import {
  ActionIcon, Alert, Badge, Button, ColorInput, Group, NumberInput, Paper, Progress, ScrollArea,
  SegmentedControl, Slider, Stack, Switch, Text, ThemeIcon, Tooltip,
} from '@mantine/core'
import {
  IconAlertCircle, IconArrowRight, IconCheck, IconCloudOff, IconCpu, IconDeviceFloppy, IconDownload, IconFileMusic,
  IconFileUpload, IconGauge, IconHistory, IconInfoCircle, IconPlayerPause,
  IconPlayerPlay, IconPlayerStop, IconRefresh, IconSettings, IconSparkles, IconTrash, IconWaveSine,
} from '@tabler/icons-react'
import type { CleanupOptions, DuetArtifacts, EngravingConfig, ParsedMidi, ProjectRecord } from '../lib/types'
import type { CleanedResult } from '../lib/types'
import { ScoreView, type ScoreViewHandle } from './ScoreView'
import { PlaybackEngine } from '../lib/visualizer/playback'
import { fromHexInput, toHexInput, type ScoreSettings } from '../lib/visualizer/settings'

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return '0:00'
  const m = Math.floor(seconds / 60), s = Math.floor(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

export function InputStage({ gpu, dragging, onDragState, onFile, recent, onOpenProject, onDeleteProject, onDemo, onOpenSettings, onImportProject }: {
  gpu: { checked: boolean; supported: boolean; label: string }
  dragging: boolean
  onDragState: (dragging: boolean) => void
  onFile: (file: File) => void
  recent: ProjectRecord[]
  onOpenProject: (project: ProjectRecord) => void
  onDeleteProject: (id: string) => void
  onDemo: () => void
  onOpenSettings: () => void
  onImportProject: (file: File) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  const projectInputRef = useRef<HTMLInputElement>(null)
  return (
    <div className="stage-scroll">
      <div className="stage-container input-stage">
        <section className="input-hero">
          <div className="hero-copy">
            <span className="eyebrow">Piano Bell · 端侧钢琴工作台</span>
            <h1>把一段演奏，铺成能看、能听、能改的谱。</h1>
            <p>音频、视频或 MIDI 只在当前浏览器处理。Transkun 转写、DuET 规范化、五线谱排版、Trifle 瀑布流与视频导出，一条工作台完成。</p>
            <Group mt="lg">
              <Button size="md" color="felt" leftSection={<IconFileUpload size={18} />} onClick={() => inputRef.current?.click()}>选择音频 / 视频 / MIDI</Button>
              <Button size="md" variant="light" color="dark" leftSection={<IconSparkles size={17} />} onClick={onDemo}>载入示例演奏</Button>
              <Button size="md" variant="subtle" color="gray" leftSection={<IconDeviceFloppy size={16} />} onClick={() => projectInputRef.current?.click()}>导入项目包</Button>
            </Group>
            <input ref={projectInputRef} hidden type="file" accept=".zip,.pianobell.zip,application/zip" onChange={(e) => { const f = e.currentTarget.files?.[0]; if (f) onImportProject(f); e.currentTarget.value = '' }} />
            <input ref={inputRef} hidden type="file" accept=".wav,.mp3,.flac,.ogg,.m4a,.aac,.mp4,.mov,.m4v,.webm,.mkv,.mid,.midi,audio/*,video/*" onChange={(e) => { const f = e.currentTarget.files?.[0]; if (f) onFile(f); e.currentTarget.value = '' }} />
            <div className="privacy-line"><IconCloudOff size={15} /><span>不上传文件 · 不使用 Workers AI · 模型按需从 hf-mirror / Hugging Face 下载</span></div>
          </div>
          <div className={`drop-panel ${dragging ? 'is-dragging' : ''}`} onDragOver={(e) => { e.preventDefault(); onDragState(true) }} onDragLeave={() => onDragState(false)} onDrop={(e) => { e.preventDefault(); onDragState(false); const f = e.dataTransfer.files?.[0]; if (f) onFile(f) }} onClick={() => inputRef.current?.click()} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') inputRef.current?.click() }}>
            <div className="drop-roll" aria-hidden><span /><span /><span /><span /><span /><span /><span /><span /><span /><span /></div>
            <div className="drop-copy">
              <ThemeIcon size={44} radius="xl" color="felt" variant="light"><IconFileMusic size={24} /></ThemeIcon>
              <strong>拖入音频、视频或 MIDI</strong>
              <span>WAV / MP3 / FLAC / M4A / MP4 / MOV / WebM / MID</span>
              <small>单文件处理，不设云上传大小限制；实际上限取决于浏览器内存。</small>
            </div>
          </div>
        </section>

        <section className="capability-strip">
          <div className="cap-item"><ThemeIcon variant="light" color={gpu.supported ? 'teal' : 'felt'} radius="xl"><IconCpu size={18} /></ThemeIcon><div><strong>{gpu.checked ? (gpu.supported ? 'WebGPU 就绪' : 'WebGPU 不可用') : '正在检测 WebGPU'}</strong><span>{gpu.label}</span></div></div>
          <div className="cap-item"><ThemeIcon variant="light" color="brass" radius="xl"><IconGauge size={18} /></ThemeIcon><div><strong>DuET FP32</strong><span>原始精度 · 浏览器 WebGPU 推理</span></div></div>
          <div className="cap-item"><ThemeIcon variant="light" color="dark" radius="xl"><IconCloudOff size={18} /></ThemeIcon><div><strong>本地项目库</strong><span>IndexedDB / 浏览器内存</span></div></div>
          <Button variant="subtle" color="dark" size="xs" leftSection={<IconSettings size={15} />} onClick={onOpenSettings}>模型源设置</Button>
        </section>

        <section className="library-section">
          <div className="section-heading"><div><span className="eyebrow">本机</span><h2>最近项目</h2></div><Badge variant="light" color="gray">{recent.length} 个</Badge></div>
          {recent.length === 0 ? (
            <div className="library-empty"><IconHistory size={22} /><div><strong>还没有本机项目</strong><span>完成一次转写或点击示例演奏后，会自动保存在当前浏览器。</span></div></div>
          ) : (
            <div className="project-list">
              {recent.slice(0, 8).map((p) => (
                <div className="project-row" key={p.id}>
                  <button className="project-open" onClick={() => onOpenProject(p)}>
                    <ThemeIcon variant="light" color={p.sourceKind === 'midi' ? 'brass' : 'teal'} radius="lg"><IconFileMusic size={18} /></ThemeIcon>
                    <span className="project-meta"><strong>{p.name}</strong><small>{p.sourceKind.toUpperCase()} · {formatDuration(p.duration)} · {new Date(p.updatedAt).toLocaleString('zh-CN')}</small></span>
                    <Badge variant="dot" color={p.duet ? 'teal' : 'gray'}>{p.duet ? '乐谱已生成' : '仅演奏'}</Badge>
                  </button>
                  <Tooltip label="删除本机项目"><ActionIcon variant="subtle" color="gray" onClick={() => onDeleteProject(p.id)}><IconTrash size={16} /></ActionIcon></Tooltip>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}

export function TranscribeStage({ busy, progress, waveform, performance, hasTranskun, onRetryDuet, error }: {
  busy: boolean
  progress: { stage: string; progress: number; message: string }
  waveform: number[]
  performance: ParsedMidi | null
  hasTranskun: boolean
  onRetryDuet: () => void
  error: string | null
}) {
  return (
    <div className="stage-scroll"><div className="stage-container transcribe-stage">
      <section className="stage-header"><div><span className="eyebrow">01 · 输入与转写</span><h1>{busy ? '正在把声音变成可编辑的音符' : hasTranskun ? '演奏已进入工作台' : '准备处理输入'}</h1><p>{progress.message || (busy ? '端侧任务运行中…' : '如果任务中断，可以在这里重试。')}</p></div>{busy && <Badge color="felt" variant="light" size="lg">端侧运行中</Badge>}</section>
      {error && <Alert color="red" icon={<IconAlertCircle size={18} />} title="处理失败"><Text size="sm">{error}</Text></Alert>}
      <div className="transcribe-grid">
        <Paper className="wave-panel" radius="md" p="lg">
          <Group justify="space-between"><div><span className="eyebrow">波形预览</span><h3>{performance?.name || '等待音频'}</h3></div><Badge leftSection={<IconWaveSine size={13} />} variant="light" color="teal">{performance ? `${performance.notes.length} 个音符` : '尚无音符'}</Badge></Group>
          <div className="waveform-bars" aria-label="音频波形">{waveform.length ? waveform.map((v, i) => <span key={i} style={{ height: `${Math.max(4, v * 100)}%` }} />) : Array.from({ length: 96 }, (_, i) => <span key={i} style={{ height: `${20 + Math.sin(i * 0.52) * 12 + ((i * 17) % 19)}%` }} />)}</div>
          <div className="wave-axis"><span>00:00</span><span>{formatDuration(performance?.duration ?? 0)}</span></div>
        </Paper>
        <Paper className="pipeline-panel" radius="md" p="lg">
          <span className="eyebrow">处理流水线</span>
          <h3>模型只负责编排，数据留在本机</h3>
          <Stack gap="xs" mt="md">
            {[
              ['媒体解码', 'WebCodecs / MediaBunny 提取 44.1 kHz 单声道 PCM', progress.progress >= 0.2],
              ['Transkun 2.0.1', '57 MB ONNX · 16 秒窗口 / 8 秒步进 · hf-mirror', hasTranskun || !!performance],
              ['输入卫生', '非法事件、未闭合 note-off、音域与时值报告', hasTranskun || !!performance],
              ['DuET FP32', '1.07 亿参数 · 8 秒历史 + 32 秒窗口 · WebGPU', false],
              ['可读化排版', 'DuET 原版 Python 模块运行于 Pyodide', false],
            ].map(([title, detail, done], i) => (
              <div className={`pipe-step ${done ? 'done' : ''} ${busy && Math.floor(progress.progress * 5) === i ? 'active' : ''}`} key={String(title)}>
                <span className="pipe-dot">{done ? <IconCheck size={13} /> : String(i + 1).padStart(2, '0')}</span>
                <div><strong>{title}</strong><small>{detail}</small></div>
              </div>
            ))}
          </Stack>
          {busy && <div className="pipeline-progress"><Group justify="space-between"><Text size="xs">{progress.message || '处理中'}</Text><Text size="xs" className="mono">{Math.round(progress.progress * 100)}%</Text></Group><Progress value={progress.progress * 100} color="felt" size="md" radius="xl" /></div>}
          {!busy && performance && !error && <Button mt="md" color="felt" rightSection={<IconArrowRight size={16} />} onClick={onRetryDuet} leftSection={<IconRefresh size={15} />}>使用 DuET 继续生成乐谱</Button>}
        </Paper>
      </div>
    </div></div>
  )
}
export function PianoRollPreview({ raw, preview, showGhost, height = 300 }: { raw: ParsedMidi | null; preview: ParsedMidi | null; showGhost: boolean; height?: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const host = canvas.parentElement
    if (!host) return
    const draw = () => {
      const rect = host.getBoundingClientRect()
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.max(300, Math.round(rect.width * dpr)); canvas.height = Math.round(height * dpr)
      canvas.style.width = `${rect.width}px`; canvas.style.height = `${height}px`
      const ctx = canvas.getContext('2d'); if (!ctx) return
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const w = rect.width, h = height
      ctx.fillStyle = '#0e1920'; ctx.fillRect(0, 0, w, h)
      const song = preview ?? raw
      const dur = Math.max(1, song?.duration ?? 1)
      const minP = 21, maxP = 108
      ctx.strokeStyle = 'rgba(255,255,255,0.055)'; ctx.lineWidth = 1
      for (let p = 24; p <= 108; p += 12) { const y = h - ((p - minP) / (maxP - minP)) * (h - 16) - 8; ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke() }
      for (let i = 0; i <= 8; i++) { const x = (i / 8) * w; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke() }
      const drawNotes = (notes: ParsedMidi['notes'], ghost: boolean) => {
        for (const n of notes) {
          const x = (n.start / dur) * w, nw = Math.max(2, ((n.end - n.start) / dur) * w)
          const y = h - ((n.pitch - minP) / (maxP - minP)) * (h - 16) - 8
          ctx.globalAlpha = ghost ? 0.22 : 0.92
          ctx.fillStyle = ghost ? '#9fb4bf' : (n.channel ? '#ffc76b' : '#69d2ff')
          ctx.fillRect(x, y - 2.6, nw, 5.2)
        }
      }
      if (raw) drawNotes(raw.notes, showGhost && !!preview && preview.notes !== raw.notes)
      if (preview && (!showGhost || preview.notes !== raw?.notes)) drawNotes(preview.notes, false)
      ctx.globalAlpha = 1
      ctx.fillStyle = 'rgba(255,255,255,0.42)'; ctx.font = '11px "IBM Plex Mono", monospace'
      for (let t = 0; t < dur; t += Math.max(5, Math.round(dur / 8 / 5) * 5)) ctx.fillText(formatDuration(t), (t / dur) * w + 4, h - 4)
    }
    draw()
    const ro = new ResizeObserver(draw); ro.observe(host); return () => ro.disconnect()
  }, [raw, preview, showGhost, height])
  return <div className="pianoroll-host"><canvas ref={canvasRef} aria-label="钢琴卷帘对比" /></div>
}

export function ReviewStage({ raw, playback, cleaned, cleanup, engraving, duet, busy, onCleanupChange, onEngravingChange, onRunDuet, onReengrave, onOpenScore }: {
  raw: ParsedMidi | null
  playback: ParsedMidi | null
  cleaned: CleanedResult | null
  cleanup: CleanupOptions
  engraving: EngravingConfig
  duet: DuetArtifacts | null
  busy: boolean
  onCleanupChange: (next: CleanupOptions) => void
  onEngravingChange: (next: EngravingConfig) => void
  onRunDuet: () => void
  onReengrave: () => void
  onOpenScore: () => void
}) {
  const setCleanup = (patch: Partial<CleanupOptions>) => onCleanupChange({ ...cleanup, ...patch })
  const setEngraving = (patch: Partial<EngravingConfig>) => onEngravingChange({ ...engraving, ...patch })
  return (
    <div className="stage-scroll"><div className="stage-container review-stage">
      <section className="stage-header"><div><span className="eyebrow">02 · 整理与校对</span><h1>DuET 决定乐谱，清理只影响播放与保存</h1><p>传入 DuET 的始终是 Transkun 原始 MIDI 或你导入的原始 MIDI。可选的 piano-midi-cleanup 策略只生成另一份“播放 / 导出 MIDI”，不会回写 DuET。</p></div><Group>{duet ? <Badge color="teal" variant="light" size="lg">乐谱已生成</Badge> : <Button color="felt" loading={busy} onClick={onRunDuet} leftSection={<IconSparkles size={16} />}>运行 DuET FP32</Button>}</Group></section>
      <div className="review-grid">
        <div className="review-main">
          <Paper className="roll-paper" radius="md" p="md">
            <Group justify="space-between" mb="sm"><div><span className="eyebrow">钢琴卷帘</span><h3>原始 MIDI <span className="muted">/</span> 当前播放版本</h3></div><Group gap={8}><Badge color="teal" variant="light">细线：原始</Badge>{cleanup.enabled && <Badge color="brass" variant="light">实线：清理后</Badge>}</Group></Group>
            <PianoRollPreview raw={raw} preview={playback} showGhost={cleanup.enabled} height={320} />
            <Group justify="space-between" mt="sm"><Text size="xs" c="dimmed">DuET 输入：{raw?.notes.length ?? 0} 个音符</Text><Text size="xs" c={cleanup.enabled ? 'brass.8' : 'dimmed'}>瀑布流 / MIDI 保存：{playback?.notes.length ?? 0} 个音符</Text></Group>
          </Paper>

          <Paper className="cleanup-paper" radius="md" p="lg">
            <div className="toggle-panel-head"><div><span className="eyebrow">可选 · 默认关闭</span><h3>轻量演奏清理 <Badge size="xs" variant="light" color="brass" ml={6}>piano-midi-cleanup 策略</Badge></h3><p>只用于瀑布流与“保存 MIDI”。高音幻觉规则不移植，半音双音删除默认关闭，所有删除/截断都给出计数。</p></div><Switch size="lg" color="felt" checked={cleanup.enabled} onChange={(e) => setCleanup({ enabled: e.currentTarget.checked })} aria-label="启用轻量演奏清理" /></div>
            {cleanup.enabled && (
              <div className="cleanup-options">
                <div className="option-grid">
                  <NumberInput size="xs" label="极短音阈值 (ms)" min={0} max={500} value={cleanup.minDurationMs} onChange={(v) => setCleanup({ minDurationMs: Number(v) || 0 })} />
                  <NumberInput size="xs" label="最低力度" min={0} max={127} value={cleanup.minVelocity} onChange={(v) => setCleanup({ minVelocity: Number(v) || 0 })} />
                  <NumberInput size="xs" label="轻音力度上限" min={0} max={127} value={cleanup.softVelocity} onChange={(v) => setCleanup({ softVelocity: Number(v) || 0 })} />
                  <NumberInput size="xs" label="轻而短阈值 (ms)" min={0} max={2000} value={cleanup.softShortMs} onChange={(v) => setCleanup({ softShortMs: Number(v) || 0 })} />
                  <NumberInput size="xs" label="每手最多音符" min={1} max={10} value={cleanup.maxNotesPerHand} onChange={(v) => setCleanup({ maxNotesPerHand: Number(v) || 5 })} />
                  <NumberInput size="xs" label="单手最大跨度" min={5} max={24} value={cleanup.maxSpan} onChange={(v) => setCleanup({ maxSpan: Number(v) || 14 })} />
                </div>
                <Group mt="md" gap="lg"><Switch size="xs" color="felt" label="删除半音双音中较弱的一颗" checked={cleanup.removeSemitonePairs} onChange={(e) => setCleanup({ removeSemitonePairs: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="可演奏性减音" checked={cleanup.playableReduction} onChange={(e) => setCleanup({ playableReduction: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="截断同音重叠" checked={cleanup.trimOverlaps} onChange={(e) => setCleanup({ trimOverlaps: e.currentTarget.checked })} /></Group>
                {cleaned && <div className="cleanup-report"><Badge variant="light" color="brass">共移除 {cleaned.report.inputNotes - cleaned.report.outputNotes} 个音符</Badge><span>过短 {cleaned.report.removedTooShort}</span><span>过轻 {cleaned.report.removedTooQuiet}</span><span>轻而短 {cleaned.report.removedSoftShort}</span><span>半音双音 {cleaned.report.removedSemitonePairs}</span><span>可演奏性 {cleaned.report.removedUnplayable}</span><span>截断 {cleaned.report.trimmedOverlaps}</span></div>}
                <Alert mt="md" color="brass" variant="light" icon={<IconInfoCircle size={17} />}><Text size="xs">这些阈值主要来自 Pianotrans / Transkun 的真实曲目调参。开启前请对照上方卷帘预览；关闭开关会立即恢复原始演奏 MIDI，不影响 DuET 结果。</Text></Alert>
              </div>
            )}
          </Paper>

          <Paper className="engrave-paper" radius="md" p="lg">
            <Group justify="space-between"><div><span className="eyebrow">DuET 可读化</span><h3>只重排谱面，不重跑神经网络</h3><p>修改调号、拼写、快音、和弦与滑音策略后，直接调用原版 Python 可读化模块重新生成 MusicXML 与 review.json。</p></div><Button color="dark" variant="light" loading={busy} disabled={!duet} onClick={onReengrave} leftSection={<IconRefresh size={15} />}>重新排版</Button></Group>
            <div className="engraving-switches"><Switch size="xs" color="felt" label="自动调号拟合" checked={engraving.auto_keys} onChange={(e) => setEngraving({ auto_keys: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="调外音拼写" checked={engraving.auto_spelling} onChange={(e) => setEngraving({ auto_spelling: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="快音与装饰音" checked={engraving.auto_runs} onChange={(e) => setEngraving({ auto_runs: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="同奏和弦合并" checked={engraving.auto_chords} onChange={(e) => setEngraving({ auto_chords: e.currentTarget.checked })} /><Switch size="xs" color="felt" label="滑音线" checked={engraving.auto_gliss} onChange={(e) => setEngraving({ auto_gliss: e.currentTarget.checked })} /></div>
          </Paper>
        </div>
        <aside className="review-aside">
          <Paper radius="md" p="lg" className="review-side-card">
            <span className="eyebrow">DuET review</span><h3>需要人判断的地方</h3>
            {!duet && <div className="empty-note"><IconSparkles size={22} /><span>运行 DuET 后，这里会列出调号、拼写、连音、滑音与节奏疑点。</span></div>}
            {duet && duet.review.length === 0 && <div className="empty-note"><IconCheck size={22} /><span>本次没有产生 review 项。</span></div>}
            {duet && duet.review.length > 0 && <ScrollArea.Autosize mah={430} type="auto" mt="md"><Stack gap="xs">{(duet.review as any[]).map((item, i) => <div className="review-item" key={item.id ?? i}><Group gap={5}><Badge size="xs" variant="light" color="brass">{String(item.kind ?? item.type ?? item.category ?? 'review')}</Badge>{item.bars && <Badge size="xs" variant="outline" color="gray">小节 {String(item.bars)}</Badge>}{item.priority && <Badge size="xs" variant="dot" color="gray">{String(item.priority)}</Badge>}</Group><strong>{String(item.question ?? item.title ?? item.message ?? item.reason ?? `第 ${i + 1} 项`)}</strong>{item.evidence && <small>{String(item.evidence)}{Array.isArray(item.options) ? ` · ${item.options.length} 个可选处理` : ''}</small>}</div>)}</Stack></ScrollArea.Autosize>}
          </Paper>
          <Paper radius="md" p="lg" className="review-side-card">
            <span className="eyebrow">DuET 产出</span><h3>结构化结果</h3>
            <div className="stat-list"><div><span>输入音符</span><strong className="mono">{raw?.notes.length ?? 0}</strong></div><div><span>预测记录</span><strong className="mono">{duet?.records.length ?? 0}</strong></div><div><span>拍点帧</span><strong className="mono">{duet?.frames.length ?? 0}</strong></div><div><span>review 项</span><strong className="mono">{duet?.review.length ?? 0}</strong></div></div>
            {duet && <Button fullWidth mt="lg" color="felt" rightSection={<IconArrowRight size={16} />} onClick={onOpenScore}>打开乐谱与瀑布流</Button>}
          </Paper>
        </aside>
      </div>
    </div></div>
  )
}
export function ScoreStage({ duet, song, sourceUrl, sourceKind, projectName, scoreSettings, onScoreSettingsChange, onExportMusicXML, onExportScoreMidi, onExportReview, onExportProject, onOpenPerform, onSaveProject }: {
  duet: DuetArtifacts | null
  song: ParsedMidi | null
  sourceUrl: string | null
  sourceKind: 'audio' | 'video' | 'midi' | null
  projectName: string
  scoreSettings: ScoreSettings
  onScoreSettingsChange: (next: ScoreSettings) => void
  onExportMusicXML: () => void
  onExportScoreMidi: () => void
  onExportReview: () => void
  onExportProject: () => void
  onOpenPerform: () => void
  onSaveProject: () => void
}) {
  const scoreRef = useRef<ScoreViewHandle>(null)
  const engineRef = useRef<PlaybackEngine | null>(null)
  const mediaRef = useRef<HTMLMediaElement>(null)
  const rafRef = useRef(0)
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const setScore = (patch: Partial<ScoreSettings>) => onScoreSettingsChange({ ...scoreSettings, ...patch })

  useEffect(() => {
    const engine = new PlaybackEngine(); engineRef.current = engine
    return () => { cancelAnimationFrame(rafRef.current); engine.dispose(); engineRef.current = null }
  }, [])
  useEffect(() => {
    const engine = engineRef.current; if (!engine) return
    if (song) { engine.setSong(song); engine.setMedia(mediaRef.current, sourceUrl, 0, true); engine.setDuration(Math.max(song.duration, duet?.sync.duration ?? 0)) }
    setPlaying(false); setTime(0)
  }, [song, sourceUrl, duet?.sync.duration])
  useEffect(() => {
    const loop = () => {
      const engine = engineRef.current
      if (engine) {
        const t = engine.tick()
        scoreRef.current?.setTime(t)
        setTime((prev) => Math.abs(prev - t) > 0.06 ? t : prev)
      }
      rafRef.current = requestAnimationFrame(loop)
    }
    rafRef.current = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(rafRef.current)
  }, [])
  const toggle = () => { const e = engineRef.current; if (!e) return; if (e.isPlaying()) { e.pause(); setPlaying(false) } else { e.play(); setPlaying(true) } }
  const stop = () => { engineRef.current?.stop(); setPlaying(false); setTime(0); scoreRef.current?.setTime(0) }
  const seek = (v: number) => { engineRef.current?.seek(v); setTime(v); scoreRef.current?.setTime(v) }

  if (!duet) {
    return <div className="stage-scroll"><div className="stage-container"><div className="library-empty"><IconFileMusic size={24} /><div><strong>还没有生成乐谱</strong><span>回到“整理”运行 DuET，或先导入一个 MIDI / 音频文件。</span></div></div></div></div>
  }
  return (
    <div className="stage-scroll"><div className="stage-container score-stage">
      <section className="stage-header"><div><span className="eyebrow">03 · 乐谱</span><h1>{projectName || '未命名乐谱'}</h1><p>MusicXML 由 DuET 1.3.2 可读化模块在浏览器内生成；OSMD 负责排版与光标同步，打印即可另存 PDF。</p></div><Group><Button variant="light" color="dark" onClick={() => window.print()} leftSection={<IconDeviceFloppy size={15} />}>打印 / 另存 PDF</Button><Button color="felt" rightSection={<IconArrowRight size={16} />} onClick={onOpenPerform}>进入演奏瀑布流</Button></Group></section>
      {sourceUrl && sourceKind === 'audio' && <audio ref={mediaRef as any} src={sourceUrl} preload="auto" className="media-proxy" />}
      {sourceUrl && sourceKind === 'video' && <video ref={mediaRef as any} src={sourceUrl} preload="auto" playsInline className="media-proxy" />}
      <div className="score-workbench">
        <Paper className="score-sheet" radius="md" p="lg">
          <div className="score-sheet-meta"><Badge variant="light" color="brass">{duet.records.length} 个音符记录</Badge><Badge variant="light" color="teal">{duet.frames.length} 个拍点帧</Badge><Badge variant="light" color="gray">{duet.review.length} 个 review 项</Badge></div>
          <ScoreView ref={scoreRef} musicxml={duet.musicxml} sync={duet.sync} scoreSettings={scoreSettings} />
          <div className="score-transport"><Group gap={6}><ActionIcon size="lg" radius="xl" color="felt" onClick={toggle}>{playing ? <IconPlayerPause size={20} /> : <IconPlayerPlay size={20} />}</ActionIcon><ActionIcon size="lg" radius="xl" variant="light" color="dark" onClick={stop}><IconPlayerStop size={18} /></ActionIcon></Group><span className="mono">{formatDuration(time)}</span><input className="time-range dark" type="range" min={0} max={Math.max(0.01, Math.max(song?.duration ?? 0, duet.sync.duration))} step={0.01} value={time} onChange={(e) => seek(Number(e.currentTarget.value))} /><span className="mono">{formatDuration(Math.max(song?.duration ?? 0, duet.sync.duration))}</span></div>
        </Paper>
        <aside className="score-aside">
          <Paper radius="md" p="lg" className="review-side-card">
            <span className="eyebrow">导出</span><h3>文件与项目</h3>
            <Stack gap="xs" mt="md">
              <Button variant="light" color="dark" onClick={onExportMusicXML} leftSection={<IconDownload size={15} />}>下载 MusicXML</Button>
              <Button variant="light" color="dark" onClick={onExportScoreMidi} leftSection={<IconFileMusic size={15} />}>下载试听 / 乐谱 MIDI</Button>
              <Button variant="light" color="dark" onClick={onExportReview} leftSection={<IconInfoCircle size={15} />}>下载 review.json</Button>
              <Button variant="light" color="dark" onClick={onExportProject} leftSection={<IconDeviceFloppy size={15} />}>导出项目包（含源文件）</Button>
              <Button variant="subtle" color="gray" onClick={onSaveProject} leftSection={<IconDeviceFloppy size={15} />}>保存到本机项目库</Button>
            </Stack>
          </Paper>
          <Paper radius="md" p="lg" className="review-side-card">
            <span className="eyebrow">曲谱显示</span><h3>光标与版式</h3>
            <Stack gap="sm" mt="md">
              <SegmentedControl fullWidth size="xs" value={scoreSettings.displayEffect} onChange={(v) => setScore({ displayEffect: v as any })} data={[{ label: '光标线', value: 'cursorLine' }, { label: '打字机', value: 'typewriter' }]} />
              <div className="inspector-slider"><div className="inspector-slider-head"><span>曲谱宽度</span><span className="mono">{Math.round(scoreSettings.width * 100)}%</span></div><Slider size="xs" color="felt" min={0.3} max={1} step={0.01} value={scoreSettings.width} onChange={(v) => setScore({ width: v })} /></div>
              <div className="inspector-slider"><div className="inspector-slider-head"><span>垂直位置</span><span className="mono">{Math.round(scoreSettings.y * 100)}%</span></div><Slider size="xs" color="felt" min={0} max={0.55} step={0.005} value={scoreSettings.y} onChange={(v) => setScore({ y: v })} /></div>
              <Switch size="xs" color="felt" label="移除曲谱背景" checked={scoreSettings.removeBackground} onChange={(e) => setScore({ removeBackground: e.currentTarget.checked })} />
              <Group grow><ColorInput size="xs" label="主色" value={toHexInput(scoreSettings.mainColor)} onChange={(v) => setScore({ mainColor: fromHexInput(v) })} /><ColorInput size="xs" label="光标" value={toHexInput(scoreSettings.cursorColor)} onChange={(v) => setScore({ cursorColor: fromHexInput(v) })} /></Group>
              <div className="inspector-slider"><div className="inspector-slider-head"><span>曲谱亮度</span><span className="mono">{scoreSettings.brightness.toFixed(2)}</span></div><Slider size="xs" color="felt" min={0} max={5} step={0.05} value={scoreSettings.brightness} onChange={(v) => setScore({ brightness: v })} /></div>
            </Stack>
          </Paper>
        </aside>
      </div>
    </div></div>
  )
}
