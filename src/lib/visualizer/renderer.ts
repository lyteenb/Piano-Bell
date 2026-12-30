import type { MidiNoteEvent, ParsedMidi } from '../types'
import {
  cssColor, parseHexColor, TRIFLE_CHANNEL_COLORS,
  type BackgroundSettings, type KeyboardAppearance, type VisualSettings,
} from './settings.ts'

export interface StageAssets {
  backgroundImage?: HTMLImageElement | null
  backgroundVideo?: HTMLVideoElement | null
  coverImage?: HTMLImageElement | null
}

export interface PetrichorHudOptions {
  showTopHud?: boolean
  title?: string
  currentBar?: number
  totalBars?: number
  progress?: number
}

export interface LiveKeyHighlight {
  /** MIDI pitches currently pressed by the user (MIDI keyboard / computer keyboard). */
  pressed?: ReadonlySet<number>
  /** MIDI pitches currently awaited in interactive Wait Mode. */
  waiting?: ReadonlySet<number>
}

export interface RenderOptions {
  /** Live preview mode uses a bounded particle budget; export keeps full quality. */
  live?: boolean
  maxParticles?: number
  hud?: PetrichorHudOptions
  /** Optional live keyboard overlay highlights for MIDI input & Wait Mode. */
  liveHighlight?: LiveKeyHighlight
}

interface KeyGeometry {
  pitch: number
  black: boolean
  left: number
  width: number
}

interface Rgb {
  r: number
  g: number
  b: number
  a: number
}

const BLACK_PCS = new Set([1, 3, 6, 8, 10])
const WHITE_PCS = [0, 2, 4, 5, 7, 9, 11]
const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
const TAU = Math.PI * 2
// Position is derived from song time so seeks, live playback and frame exports agree.
const RETURN_SECONDS = 0.085
const RIPPLE_SECONDS = 1.55

export function keyTravel(time: number, start: number, end: number): number {
  if (time <= start || time >= end + RETURN_SECONDS || end <= start) return 0
  if (time <= end) {
    const t = Math.min(1, (time - start) / Math.min(0.038, end - start))
    return 1 - (1 - t) ** 2
  }
  // A single damped return to the stop, with no secondary displacement.
  const t = Math.min(1, (time - end) / RETURN_SECONDS)
  return (1 - t) ** 2 * (1 + 2 * t)
}

const DROP_STRIDE = 8
const PARTICLE_ALPHA_STEPS = 12
const PARTICLE_CACHE_LIMIT = 512
const LIVE_PARTICLE_BUDGET = 900
const EXPORT_PARTICLE_BUDGET = 3000

export function buildKeyboardLayout(firstPitch: number, lastPitch: number): KeyGeometry[] {
  const raw: Array<{ pitch: number; black: boolean; left: number; width: number }> = []
  for (let pitch = firstPitch; pitch <= lastPitch; pitch++) {
    const black = BLACK_PCS.has(((pitch % 12) + 12) % 12)
    const octave = Math.floor(pitch / 12)
    const pc = ((pitch % 12) + 12) % 12
    const before = octave * 7 + WHITE_PCS.filter((p) => p < pc).length
    raw.push({ pitch, black, left: black ? before - 0.295 : before, width: black ? 0.59 : 1 })
  }
  if (!raw.length) return []
  const min = Math.min(...raw.map((k) => k.left))
  const max = Math.max(...raw.map((k) => k.left + k.width))
  const span = Math.max(1e-9, max - min)
  return raw.map((k) => ({ pitch: k.pitch, black: k.black, left: (k.left - min) / span, width: k.width / span }))
}

export function pitchName(pitch: number): string {
  return `${PITCH_NAMES[((pitch % 12) + 12) % 12]}${Math.floor(pitch / 12) - 1}`
}

function hash01(a: number, b: number, c: number): number {
  let x = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b + 0x7f4a7c15, 0xc2b2ae35) ^ Math.imul(c + 0x165667b1, 0x27d4eb2f)
  x ^= x >>> 15
  x = Math.imul(x, 0x2c1b3c6d)
  x ^= x >>> 12
  return (x >>> 0) / 4294967296
}

function lowerBoundStart(notes: MidiNoteEvent[], target: number): number {
  let low = 0
  let high = notes.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (notes[middle].start < target) low = middle + 1
    else high = middle
  }
  return low
}

function rgbaCss(color: Rgb, alpha = 1): string {
  const a = Math.max(0, Math.min(1, color.a * alpha))
  return `rgba(${color.r}, ${color.g}, ${color.b}, ${a})`
}

function rgbCss(color: Rgb): string {
  return `rgb(${color.r}, ${color.g}, ${color.b})`
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.max(0, Math.min(1, t))
  return {
    r: Math.round(a.r + (b.r - a.r) * k),
    g: Math.round(a.g + (b.g - a.g) * k),
    b: Math.round(a.b + (b.b - a.b) * k),
    a: a.a + (b.a - a.a) * k,
  }
}

const TRIFLE_CHANNEL_RGB = TRIFLE_CHANNEL_COLORS.map((color) => parseHexColor(color))
const WHITE_RGB: Rgb = { r: 255, g: 255, b: 255, a: 1 }
const BLACK_RGB: Rgb = { r: 0, g: 0, b: 0, a: 1 }

export class TrifleRenderer {
  private readonly softwareCanvas: boolean
  constructor(options?: { softwareCanvas?: boolean }) {
    this.softwareCanvas = !!options?.softwareCanvas
  }
  private get2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
    return this.softwareCanvas ? canvas.getContext('2d', { willReadFrequently: true }) : canvas.getContext('2d')
  }

  private layout: KeyGeometry[] = []
  private layoutFirstPitch = Number.NaN
  private layoutLastPitch = Number.NaN
  private keyByPitch = new Map<number, KeyGeometry>()

  private styleSettings: VisualSettings | null = null
  private channelRgb: Rgb[] = []
  private trackRgb = new Map<number, Rgb>()
  private whiteKeyRgb: Rgb = { r: 232, g: 233, b: 230, a: 1 }
  private blackKeyRgb: Rgb = { r: 32, g: 35, b: 41, a: 1 }
  private colorRevision = 0

  private whiteKeyCache: HTMLCanvasElement | null = null
  private blackKeyCache: HTMLCanvasElement | null = null
  private keyboardCacheW = -1
  private keyboardCacheH = -1
  private keyboardCacheScale = -1
  private keyboardCachePixelRatio = -1
  private keyboardCacheRevision = -1
  private keyboardCacheFirstPitch = Number.NaN
  private keyboardCacheLastPitch = Number.NaN

  private bgCache: HTMLCanvasElement | null = null
  private bgCacheKey = ''
  private previewFrame?: { video: HTMLVideoElement; canvas: HTMLCanvasElement; time: number }
  private bloomTinyCanvas: HTMLCanvasElement | null = null

  private songSource: ParsedMidi | null = null
  private sortedNotes: MidiNoteEvent[] = []
  private noteSeedMap = new WeakMap<MidiNoteEvent, number>()
  private prefixEnds = new Float64Array(0)
  private blockEnds = new Float64Array(0)
  private particleSeedCache = new Map<number, Float32Array>()
  private particleSeedCount = -1
  private frameActive: MidiNoteEvent[] = []
  private frameRecent: MidiNoteEvent[] = []
  private frameMoving: MidiNoteEvent[] = []
  private frameVisible: MidiNoteEvent[] = []
  private reusedCoreBuckets: Array<Map<string, number[]>> | null = null
  private reusedGlowBuckets: Array<Array<Map<string, number[]>>> | null = null

  private clearBuckets(buckets: Array<Map<string, number[]>>): void {
    for (let i = 0; i < buckets.length; i++) {
      for (const arr of buckets[i].values()) arr.length = 0
    }
  }

  private getLayout(settings: VisualSettings): KeyGeometry[] {
    const first = Math.max(0, Math.min(126, Math.round(settings.firstPitch)))
    const last = Math.max(first + 1, Math.min(127, Math.round(settings.lastPitch)))
    if (this.layout.length === 0 || this.layoutFirstPitch !== first || this.layoutLastPitch !== last) {
      this.layout = buildKeyboardLayout(first, last)
      this.keyByPitch = new Map(this.layout.map((key) => [key.pitch, key]))
      this.layoutFirstPitch = first
      this.layoutLastPitch = last
    }
    return this.layout
  }

  private ensureColorCache(settings: VisualSettings): void {
    if (this.styleSettings === settings) return
    this.styleSettings = settings
    const defaultChannelColors = settings.channelColors ?? {}
    this.channelRgb = Array.from({ length: 16 }, (_, index) => parseHexColor(defaultChannelColors[index] ?? TRIFLE_CHANNEL_COLORS[index]))
    this.trackRgb.clear()
    for (const [key, value] of Object.entries(settings.trackColors ?? {})) {
      const rgb = parseHexColor(value)
      this.trackRgb.set(Number(key), rgb)
    }
    const nextWhite = parseHexColor(settings.keyboard.whiteColor)
    const nextBlack = parseHexColor(settings.keyboard.blackColor)
    if (
      nextWhite.r !== this.whiteKeyRgb.r || nextWhite.g !== this.whiteKeyRgb.g || nextWhite.b !== this.whiteKeyRgb.b || nextWhite.a !== this.whiteKeyRgb.a
      || nextBlack.r !== this.blackKeyRgb.r || nextBlack.g !== this.blackKeyRgb.g || nextBlack.b !== this.blackKeyRgb.b || nextBlack.a !== this.blackKeyRgb.a
    ) this.colorRevision += 1
    this.whiteKeyRgb = nextWhite
    this.blackKeyRgb = nextBlack
  }

  private noteRgb(note: MidiNoteEvent, settings: VisualSettings): Rgb {
    this.ensureColorCache(settings)
    const length = TRIFLE_CHANNEL_RGB.length
    if (settings.colorMode === 'track') {
      const cached = this.trackRgb.get(note.track)
      if (cached) return cached
      const index = ((note.track % length) + length) % length
      return TRIFLE_CHANNEL_RGB[index]
    }
    const cached = this.channelRgb[note.channel]
    if (cached) return cached
    const index = ((note.channel % length) + length) % length
    return TRIFLE_CHANNEL_RGB[index]
  }

  private noteColorSlot(note: MidiNoteEvent, settings: VisualSettings): number {
    if (settings.colorMode === 'track') return 1024 + (((note.track % 100000) + 100000) % 100000)
    const length = TRIFLE_CHANNEL_RGB.length
    return ((note.channel % length) + length) % length
  }

  noteColor(note: MidiNoteEvent, settings: VisualSettings, alpha = 1): string {
    return rgbaCss(this.noteRgb(note, settings), alpha)
  }

  private ensureSongIndex(song: ParsedMidi): MidiNoteEvent[] {
    if (this.songSource === song) return this.sortedNotes
    this.songSource = song
    const notes = song.notes ?? []
    let sorted = true
    for (let index = 1; index < notes.length; index += 1) {
      if (notes[index].start < notes[index - 1].start) { sorted = false; break }
    }
    this.sortedNotes = sorted ? notes : [...notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch)
    this.blockEnds = new Float64Array(Math.ceil(this.sortedNotes.length / 64))
    for (let i = 0; i < this.sortedNotes.length; i++) {
      const n = this.sortedNotes[i]
      this.blockEnds[i >> 6] = Math.max(this.blockEnds[i >> 6], n.end)
      this.noteSeedMap.set(n, n.sourceId ?? (parseInt(n.id.replace(/\D/g, ''), 10) || i))
    }
    this.prefixEnds = this.blockEnds.slice()
    for (let i = 1; i < this.prefixEnds.length; i++) {
      this.prefixEnds[i] = Math.max(this.prefixEnds[i], this.prefixEnds[i - 1])
    }
    this.particleSeedCache.clear()
    return this.sortedNotes
  }

  private getParticleSeeds(seed: number, count: number): Float32Array {
    if (this.particleSeedCount !== count) {
      this.particleSeedCache.clear()
      this.particleSeedCount = count
    }
    const cached = this.particleSeedCache.get(seed)
    if (cached) return cached
    const table = new Float32Array(count * DROP_STRIDE)
    for (let i = 0; i < count; i++) {
      for (let j = 0; j < DROP_STRIDE; j++) table[i * DROP_STRIDE + j] = hash01(seed, i, j + 1)
    }
    this.particleSeedCache.set(seed, table)
    if (this.particleSeedCache.size > PARTICLE_CACHE_LIMIT) {
      const oldest = this.particleSeedCache.keys().next().value
      if (oldest !== undefined) this.particleSeedCache.delete(oldest)
    }
    return table
  }

  private keyboardRect(appearance: KeyboardAppearance, width: number, height: number) {
    // The performance stage anchors an edge-to-edge keyboard flush to the bottom edge.
    const h = Math.max(1, appearance.height * height)
    return {
      x: 0, y: height - h,
      w: width, h,
    }
  }

  private keyX(key: KeyGeometry, rect: { x: number; w: number }): number {
    return rect.x + key.left * rect.w
  }

  drawBackground(
    ctx: CanvasRenderingContext2D, width: number, height: number, bg: BackgroundSettings, assets: StageAssets, live = false,
  ): void {
    if (this.previewFrame && (bg.type !== 'video' || this.previewFrame.video !== assets.backgroundVideo)) this.previewFrame = undefined
    const needsBgFilter = bg.blur > 0 || Math.abs(bg.brightness - 1) > 1e-3
    if (bg.type === 'solid' && !needsBgFilter && bg.opacity >= 0.999) {
      ctx.fillStyle = cssColor(bg.color)
      ctx.fillRect(0, 0, width, height)
      return
    }
    const canCache = bg.type !== 'video' && typeof document !== 'undefined'
    const imgSrc = bg.type === 'image' ? (assets.backgroundImage?.currentSrc || assets.backgroundImage?.src || '') : ''
    const imgReady = bg.type === 'image' && !!assets.backgroundImage && assets.backgroundImage.naturalWidth > 0
    if (canCache) {
      const cacheKey = `${width}x${height}|${bg.type}|${bg.gradient}|${bg.color}|${bg.endColor}|${bg.opacity}|${bg.brightness}|${bg.blur}|${bg.fit}|${imgSrc}|${imgReady ? 1 : 0}`
      if (!this.bgCache || this.bgCacheKey !== cacheKey) {
        const canvas = this.bgCache ?? document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(width))
        canvas.height = Math.max(1, Math.round(height))
        const bctx = this.get2dContext(canvas)
        if (bctx) {
          bctx.clearRect(0, 0, canvas.width, canvas.height)
          bctx.save()
          bctx.globalAlpha = Math.max(0, Math.min(1, bg.opacity))
          const needsFilter = bg.blur > 0 || Math.abs(bg.brightness - 1) > 1e-3
          if (needsFilter) bctx.filter = bg.blur > 0 ? `blur(${Math.max(0, bg.blur) * (height / 1080)}px) brightness(${bg.brightness})` : `brightness(${bg.brightness})`
          if (bg.type === 'solid') {
            bctx.fillStyle = cssColor(bg.color)
            bctx.fillRect(0, 0, canvas.width, canvas.height)
          } else if (bg.type === 'gradient') {
            const g = bg.gradient === 'horizontal' ? bctx.createLinearGradient(0, 0, canvas.width, 0) : bctx.createLinearGradient(0, 0, 0, canvas.height)
            g.addColorStop(0, cssColor(bg.color))
            g.addColorStop(1, cssColor(bg.endColor))
            bctx.fillStyle = g
            bctx.fillRect(0, 0, canvas.width, canvas.height)
            if (bg.gradient === 'vertical') {
              const cx = canvas.width * 0.5
              const cy = canvas.height * 0.72
              const glow = bctx.createRadialGradient(cx, cy, canvas.height * 0.04, cx, cy, canvas.width * 0.62)
              glow.addColorStop(0, 'rgba(26, 72, 130, 0.12)')
              glow.addColorStop(0.55, 'rgba(12, 38, 72, 0.08)')
              glow.addColorStop(1, 'rgba(2, 5, 12, 0.34)')
              bctx.fillStyle = glow
              bctx.fillRect(0, 0, canvas.width, canvas.height)
              const vig = bctx.createRadialGradient(cx, canvas.height * 0.52, canvas.height * 0.22, cx, canvas.height * 0.5, canvas.width * 0.74)
              vig.addColorStop(0, 'rgba(0, 0, 0, 0)')
              vig.addColorStop(1, 'rgba(1, 3, 8, 0.42)')
              bctx.fillStyle = vig
              bctx.fillRect(0, 0, canvas.width, canvas.height)
            }
          } else {
            bctx.fillStyle = cssColor(bg.color)
            bctx.fillRect(0, 0, canvas.width, canvas.height)
            if (imgReady && assets.backgroundImage) {
              const sw = assets.backgroundImage.naturalWidth
              const sh = assets.backgroundImage.naturalHeight
              const scale = bg.fit === 'cover' ? Math.max(canvas.width / sw, canvas.height / sh) : Math.min(canvas.width / sw, canvas.height / sh)
              const dw = sw * scale
              const dh = sh * scale
              bctx.drawImage(assets.backgroundImage, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh)
            }
          }
          bctx.restore()
        }
        this.bgCache = canvas
        this.bgCacheKey = cacheKey
      }
      if (this.bgCache) {
        if (bg.opacity < 0.999) ctx.clearRect(0, 0, width, height)
        ctx.drawImage(this.bgCache, 0, 0, width, height)
        return
      }
    }
    ctx.save()
    ctx.fillStyle = cssColor(bg.color)
    ctx.fillRect(0, 0, width, height)
    const video = assets.backgroundVideo
    if (video && video.videoWidth && video.videoHeight && bg.opacity > 0) {
      const scale = bg.fit === 'cover' ? Math.max(width / video.videoWidth, height / video.videoHeight) : Math.min(width / video.videoWidth, height / video.videoHeight)
      const dw = video.videoWidth * scale
      const dh = video.videoHeight * scale
      const ready = video.readyState >= 2 && !video.seeking
      let frame: CanvasImageSource | undefined = ready ? video : undefined
      if (live) {
        // Preserve the last decoded frame during a seek. Cap preview work only,
        // leaving the export renderer at native resolution for every timestamp.
        const h = Math.min(video.videoHeight, bg.video.previewHeight || 720, Math.ceil(dh * ctx.getTransform().d))
        const w = Math.max(1, Math.round(h * video.videoWidth / video.videoHeight))
        if (ready && (!this.previewFrame || this.previewFrame.canvas.width !== w || this.previewFrame.canvas.height !== h)) {
          const canvas = document.createElement('canvas')
          canvas.width = w
          canvas.height = h
          this.previewFrame = { canvas, video, time: -Infinity }
        }
        const cached = this.previewFrame
        if (ready && cached && (video.paused || Math.abs(cached.time - video.currentTime) >= video.playbackRate / (bg.video.previewFps || 30) - 0.003)) {
          this.get2dContext(cached.canvas)?.drawImage(video, 0, 0, w, h)
          cached.time = video.currentTime
        }
        frame = cached?.canvas
      }
      if (frame) {
        ctx.globalAlpha = Math.max(0, Math.min(1, bg.opacity))
        if (needsBgFilter) ctx.filter = bg.blur > 0 ? `blur(${bg.blur * height / 1080}px) brightness(${bg.brightness})` : `brightness(${bg.brightness})`
        ctx.drawImage(frame, (width - dw) / 2, (height - dh) / 2, dw, dh)
      }
    }
    ctx.restore()
  }
  drawWaterfall(
    ctx: CanvasRenderingContext2D, width: number, height: number, song: ParsedMidi,
    time: number, settings: VisualSettings, assets: StageAssets = {}, options: RenderOptions = {},
  ): void {
    const keys = this.getLayout(settings)
    const kb = this.keyboardRect(settings.keyboard, width, height)
    const contactY = kb.y
    const topY = 0
    const range = Math.max(1, contactY - topY)
    const look = Math.max(0.1, settings.lookAheadSeconds)
    const scale = height / 1080
    this.ensureColorCache(settings)
    const particleLife = Math.max(0, settings.particles.lifetime)

    const notes = this.ensureSongIndex(song)
    const lookback = Math.max(RETURN_SECONDS, particleLife, RIPPLE_SECONDS)
    const horizon = time + look
    const active = this.frameActive
    const recent = this.frameRecent
    const moving = this.frameMoving
    const visible = this.frameVisible
    active.length = 0
    recent.length = 0
    moving.length = 0
    visible.length = 0
    const first = lowerBoundStart(notes, time - lookback - 1e-6)
    let block = 0, hi = first >> 6
    while (block < hi) {
      const mid = (block + hi) >>> 1
      if (this.prefixEnds[mid] + RETURN_SECONDS <= time) block = mid + 1
      else hi = mid
    }
    for (let index = block * 64; index < notes.length; index += 1) {
      if ((index & 63) === 0 && index + 64 <= first && this.blockEnds[index >> 6] + RETURN_SECONDS <= time) {
        index += 63
        continue
      }
      const note = notes[index]
      if (note.start > horizon) break
      if (note.start <= time) {
        if (time - note.start < Math.max(particleLife, RIPPLE_SECONDS)) recent.push(note)
        if (time < note.end + RETURN_SECONDS) moving.push(note)
        if (note.end > time) {
          active.push(note)
          visible.push(note)
        }
      } else {
        visible.push(note)
      }
    }

    this.drawBackground(ctx, width, height, settings.background, assets, !!options.live)
    const hud = options.hud
    const intro = (!options.live || time > 0) && hud?.showTopHud && hud.title && settings.introEnabled !== false && time < 2.5
    const reveal = intro ? Math.min(1, Math.max(0, (time - 1.75) / 0.75)) : 1
    this.drawNotesLayer(ctx, visible, time, look, contactY, topY, range, kb, settings, scale, width, !!options.live)
    // Keep early attacks visible on songs without a lead-in.
    if (reveal < 1 && settings.background.type === 'gradient' && this.bgCache) {
      ctx.save()
      const leadIn = Math.min(1, Math.max(0, ((notes[0]?.start ?? Infinity) - time) / 0.4))
      ctx.globalAlpha = (1 - reveal) * (0.38 + 0.62 * leadIn)
      ctx.drawImage(this.bgCache, 0, 0, width, height)
      ctx.restore()
    }
    if (!settings.practiceMode && settings.background.rainEnabled !== false && settings.background.type !== 'video') {
      this.drawRainBackdrop(ctx, width, contactY, time, scale)
    }
    if (!settings.practiceMode) this.drawContactLine(ctx, width, contactY, kb, active, recent, time, settings, scale)
    if (!settings.practiceMode && settings.particles.enabled) {
      this.drawParticles(ctx, width, height, kb, contactY, recent, settings, scale, time, options)
    }
    const progress = typeof options.hud?.progress === 'number' && Number.isFinite(options.hud.progress)
      ? Math.max(0, Math.min(1, options.hud.progress))
      : (song.duration > 0 ? Math.max(0, Math.min(1, time / song.duration)) : 0)
    this.drawKeyboard(ctx, width, height, kb, keys, moving, time, settings, scale, progress, options.liveHighlight)
    if (hud?.showTopHud) {
      ctx.save()
      ctx.globalAlpha = reveal
      this.drawPetrichorHud(ctx, width, scale, hud, settings.introSubtitle ?? '')
      if (intro && hud.title) {
        ctx.globalAlpha = (1 - reveal) * Math.min(1, time / 0.7)
        this.drawIntro(ctx, width, contactY, scale, hud.title, settings.introSubtitle ?? '', settings.introCredits ?? '')
        ctx.globalAlpha = Math.max(0, 1 - time / 0.55)
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, width, height)
      }
      ctx.restore()
    }
  }

  private drawRainBackdrop(
    ctx: CanvasRenderingContext2D, width: number, contactY: number, time: number, scale: number,
  ): void {
    if (contactY <= 12) return
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, width, contactY)
    ctx.clip()

    const streakCount = 145
    const slope = -0.085
    const drawBand = (startIdx: number, endIdx: number, alpha: number, lineWidth: number) => {
      ctx.strokeStyle = `rgba(176, 224, 255, ${alpha})`
      ctx.lineWidth = lineWidth
      ctx.lineCap = 'round'
      ctx.beginPath()
      for (let i = startIdx; i < endIdx; i++) {
        const rx = hash01(i, 11, 3)
        const ry = hash01(i, 23, 7)
        const rv = hash01(i, 37, 13)
        const len = (10 + rv * 25) * scale
        const speed = (150 + rv * 220) * scale
        const spanY = contactY + len * 2
        const y = ((ry * spanY + time * speed) % spanY) - len
        const x = ((rx * (width + 120 * scale) + y * slope) % (width + 120 * scale) + (width + 120 * scale)) % (width + 120 * scale) - 60 * scale
        ctx.moveTo(x, y)
        ctx.lineTo(x + len * slope, y + len)
      }
      ctx.stroke()
    }
    drawBand(0, 38, 0.045, Math.max(0.55, 0.75 * scale))
    drawBand(38, streakCount, 0.10, Math.max(0.65, 0.95 * scale))

    // Out-of-focus droplets behind the fine sparks.
    for (let i = 0; i < 54; i++) {
      const phase = time * 0.7 + i
      const x = hash01(i, 32, 4) * width + 12 * scale * Math.sin(phase)
      const y = contactY * (0.2 + hash01(i, 9, 22) * 0.77) + 9 * scale * Math.cos(phase)
      const radius = (5 + 17 * hash01(i, 12, 17)) * scale
      const haze = ctx.createRadialGradient(x, y, 0, x, y, radius)
      haze.addColorStop(0, 'rgba(69,159,255,0.055)')
      haze.addColorStop(1, 'rgba(44,128,240,0)')
      ctx.fillStyle = haze
      ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2)
    }

    // Ambient floating mist dust near the lower midnight sky
    ctx.fillStyle = 'rgba(170, 222, 255, 0.085)'
    ctx.beginPath()
    for (let i = 0; i < 36; i++) {
      const rx = hash01(i, 53, 19)
      const ry = hash01(i, 71, 29)
      const rs = hash01(i, 89, 31)
      const r = (0.7 + rs * 1.4) * scale
      const x = rx * width + Math.sin(time * (0.28 + rs * 0.35) + i * 1.7) * 14 * scale
      const bandTop = contactY * 0.38
      const bandH = Math.max(1, contactY - bandTop)
      const y = bandTop + ((ry * bandH - time * (6 + rs * 9) * scale) % bandH + bandH) % bandH
      ctx.moveTo(x + r, y)
      ctx.arc(x, y, r, 0, TAU)
    }
    ctx.fill()
    ctx.restore()
  }

  private drawNotesLayer(
    ctx: CanvasRenderingContext2D, notes: MidiNoteEvent[], time: number, look: number,
    contactY: number, topY: number, range: number, kb: { x: number; y: number; w: number; h: number },
    settings: VisualSettings, scale: number, stageWidth: number, live: boolean,
  ): void {
    if (!notes.length) return
    interface NoteGroup { color: Rgb; active: boolean; brightness: number; rects: number[] }
    const groups = new Map<number, NoteGroup>()
    const invLook = 1 / look
    for (const note of notes) {
      const key = this.keyByPitch.get(note.pitch)
      if (!key) continue
      const x = this.keyX(key, kb)
      const keyW = key.width * kb.w
      const bottom = Math.min(contactY, contactY - ((note.start - time) * invLook) * range)
      const top = Math.max(-12 * scale, contactY - ((note.end - time) * invLook) * range)
      const noteH = bottom - top
      if (noteH <= 0.5 || bottom <= topY) continue
      const pad = key.black ? keyW * 0.08 : keyW * 0.075
      const nx = x + pad
      const nw = Math.max(1, keyW - pad * 2)
      const activeNow = note.start <= time && note.end > time
      const color = this.noteRgb(note, settings)
      const groupKey = (this.noteColorSlot(note, settings) << 1) | (activeNow ? 1 : 0)
      let group = groups.get(groupKey)
      if (!group) {
        group = { color, active: activeNow, brightness: settings.note.brightness * (activeNow ? 1.35 : 1), rects: [] }
        groups.set(groupKey, group)
      }
      const radius = Math.min(Math.max(settings.note.cornerRadius * scale, nw * 0.32), nw / 2, noteH / 2)
      group.rects.push(nx, top, nw, noteH, radius)
    }
    if (!groups.size) return

    const glowStrength = !settings.practiceMode && settings.glow.enabled && settings.glow.intensity > 0
      ? Math.min(1, settings.glow.intensity * 0.42 + (settings.note.emissionEnabled ? settings.note.emission * 0.08 : 0))
      : 0
    const glowSpread = settings.glow.enabled && settings.glow.intensity > 0
      ? (settings.glow.intensity * 14 + (settings.note.emissionEnabled ? settings.note.emission * 2.2 : 0)) * scale
      : 0

    // Smooth rounded Gaussian glow on 1/4-res offscreen buffer with full clear (no boxy halo or stale smear)
    if (glowStrength > 0.01 && typeof document !== 'undefined') {
      const bloomScale = 0.25
      const invScale = 1 / bloomScale
      const stageW = Math.max(64, Math.ceil(stageWidth))
      const stageH = Math.max(64, Math.ceil(contactY))
      const tw = Math.max(32, Math.ceil(stageW * bloomScale))
      const th = Math.max(24, Math.ceil(stageH * bloomScale))
      const tCanvas = this.bloomTinyCanvas ?? document.createElement('canvas')
      if (tCanvas.width !== tw || tCanvas.height !== th) { tCanvas.width = tw; tCanvas.height = th }
      this.bloomTinyCanvas = tCanvas
      const tctx = this.get2dContext(tCanvas)
      if (tctx && 'filter' in tctx) {
        tctx.filter = 'none'
        tctx.clearRect(0, 0, tw, th)
        tctx.save()
        const blurPx = Math.max(2.0, Math.min(16, glowSpread * bloomScale * 1.15))
        tctx.filter = `blur(${blurPx.toFixed(2)}px)`
        let left = stageW, right = 0
        tctx.scale(bloomScale, bloomScale)
        for (const group of groups.values()) {
          tctx.fillStyle = rgbCss(group.color)
          tctx.globalAlpha = group.active ? 0.95 : 0.72
          tctx.beginPath()
          const r = group.rects
          for (let index = 0; index < r.length; index += 5) {
            left = Math.min(left, r[index])
            right = Math.max(right, r[index] + r[index + 2])
            tctx.roundRect(r[index], r[index + 1], r[index + 2], r[index + 3], r[index + 4])
          }
          tctx.fill()
        }
        tctx.restore()
        tctx.filter = 'none'

        ctx.save()
        ctx.beginPath()
        ctx.rect(0, 0, stageW, contactY)
        ctx.clip()
        ctx.globalCompositeOperation = 'screen'
        ctx.globalAlpha = Math.min(0.84, glowStrength * settings.note.opacity * 1.46)
        ctx.imageSmoothingEnabled = true
        // The blur already smooths the bloom. Bilinear interpolation avoids an
        // expensive full-stage resample in software-rendered live previews.
        ctx.imageSmoothingQuality = live ? 'low' : 'high'
        const margin = Math.ceil(blurPx * 4) + 2
        const sx = live ? Math.max(0, Math.floor(left * bloomScale) - margin) : 0
        const end = live ? Math.min(tw, Math.ceil(right * bloomScale) + margin) : tw
        const sw = end - sx
        if (sw > 0) ctx.drawImage(tCanvas, sx, 0, sw, th, sx * invScale, 0, sw * invScale, th * invScale)
        ctx.restore()
      } else {
        // Fallback soft concentric rounded glow layers if ctx.filter is unavailable
        const layers: Array<[number, number]> = [
          [glowSpread * 0.45, 0.14],
          [glowSpread * 0.85, 0.08],
          [glowSpread * 1.35, 0.04],
        ]
        ctx.save()
        ctx.beginPath()
        ctx.rect(0, 0, stageW, contactY)
        ctx.clip()
        ctx.globalCompositeOperation = 'screen'
        const baseAlpha = Math.min(1, glowStrength * settings.note.opacity)
        for (const [expand, layerAlpha] of layers) {
          for (const group of groups.values()) {
            ctx.fillStyle = rgbCss(group.color)
            ctx.globalAlpha = baseAlpha * layerAlpha * (group.active ? 1.2 : 0.9)
            ctx.beginPath()
            const r = group.rects
            for (let index = 0; index < r.length; index += 5) {
              ctx.roundRect(
                r[index] - expand,
                r[index + 1] - expand,
                r[index + 2] + expand * 2,
                r[index + 3] + expand * 2,
                r[index + 4] + expand,
              )
            }
            ctx.fill()
          }
        }
        ctx.restore()
      }
    }

    // Translucent neon glass pill notes with crisp glowing inner rim & active bottom flare
    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, stageWidth, contactY)
    ctx.clip()
    const rimLineW = Math.max(0.9, 1.35 * scale)
    for (const group of groups.values()) {
      const r = group.rects
      const blue = group.color.b - group.color.g > 85
      const bodyRgb = blue
        ? { ...group.color, r: group.color.r * 0.44, g: group.color.g * 0.92 }
        : mixRgb(group.color, BLACK_RGB, 0.02)
      const rimRgb = mixRgb(group.color, WHITE_RGB, blue ? 0.29 : 0.69)
      const sheenRgb = mixRgb(group.color, WHITE_RGB, 0.52)

      // 1) Saturated translucent glass fill
      ctx.globalCompositeOperation = 'source-over'
      ctx.beginPath()
      for (let index = 0; index < r.length; index += 5) {
        ctx.roundRect(r[index], r[index + 1], r[index + 2], r[index + 3], r[index + 4])
      }
      ctx.fillStyle = rgbCss(bodyRgb)
      ctx.globalAlpha = Math.max(0, Math.min(1, settings.note.opacity * (group.active ? 0.95 : 0.86)))
      ctx.fill()

      // 2) Luminous center glass core sheen
      ctx.globalCompositeOperation = 'screen'
      ctx.beginPath()
      for (let index = 0; index < r.length; index += 5) {
        const x0 = r[index], y0 = r[index + 1], w0 = r[index + 2], h0 = r[index + 3], rad = r[index + 4]
        const inset = Math.min(w0 * 0.18, 2.2 * scale)
        if (w0 - inset * 2 > 1 && h0 - inset * 2 > 1) {
          ctx.roundRect(x0 + inset, y0 + inset, w0 - inset * 2, h0 - inset * 2, Math.max(0.5, rad - inset * 0.5))
        }
      }
      ctx.fillStyle = rgbCss(sheenRgb)
      ctx.globalAlpha = Math.max(0, Math.min(0.45, settings.note.opacity * (blue ? 0.045 : 0.18)))
      ctx.fill()

      // Narrow reflections along the glass edges, with a darker cobalt core.
      ctx.globalAlpha = settings.note.opacity
      for (let i = 0; i < r.length; i += 5) {
        const x = r[i], y = r[i + 1], w = r[i + 2], h = r[i + 3], radius = r[i + 4]
        const glass = ctx.createLinearGradient(x, 0, x + w, 0)
        glass.addColorStop(0, rgbaCss(rimRgb, 0.6))
        glass.addColorStop(0.22, rgbaCss(group.color, 0.06))
        glass.addColorStop(0.68, rgbaCss(group.color, 0))
        glass.addColorStop(1, rgbaCss(rimRgb, 0.46))
        ctx.fillStyle = glass
        ctx.beginPath()
        ctx.roundRect(x, y, w, h, radius)
        ctx.fill()
      }

      // 3) Crisp neon glass-tube inner rim border
      ctx.beginPath()
      for (let index = 0; index < r.length; index += 5) {
        const x0 = r[index], y0 = r[index + 1], w0 = r[index + 2], h0 = r[index + 3], rad = r[index + 4]
        const hr = rimLineW * 0.5
        if (w0 > rimLineW && h0 > rimLineW) {
          ctx.roundRect(x0 + hr, y0 + hr, w0 - rimLineW, h0 - rimLineW, Math.max(0.5, rad - hr))
        }
      }
      ctx.strokeStyle = rgbCss(rimRgb)
      ctx.lineWidth = rimLineW
      ctx.globalAlpha = Math.max(0, Math.min(1, settings.note.opacity * (group.active ? 0.98 : 0.86)))
      ctx.stroke()

      // 4) Hot bottom flare where active notes meet the water horizon
      if (group.active) {
        ctx.globalCompositeOperation = 'lighter'
        for (let index = 0; index < r.length; index += 5) {
          const x0 = r[index], y0 = r[index + 1], w0 = r[index + 2], h0 = r[index + 3], rad = r[index + 4]
          const flareH = Math.min(h0, (settings.practiceMode ? 36 : 12) * scale)
          const fy = y0 + h0 - flareH
          const fg = ctx.createLinearGradient(0, fy, 0, y0 + h0)
          if (settings.practiceMode) {
            // Ease in from the glass color, concentrating the white core at the key.
            fg.addColorStop(0, rgbaCss(rimRgb, 0))
            fg.addColorStop(0.25, rgbaCss(rimRgb, 0.025))
            fg.addColorStop(0.5, rgbaCss(rimRgb, 0.10))
            fg.addColorStop(0.75, rgbaCss(rimRgb, 0.23))
            fg.addColorStop(0.9, 'rgba(255, 255, 255, 0.34)')
            fg.addColorStop(1, 'rgba(255, 255, 255, 0.41)')
          } else {
            fg.addColorStop(0, rgbaCss(group.color, 0))
            fg.addColorStop(0.55, rgbaCss(rimRgb, 0.26))
            fg.addColorStop(1, 'rgba(255, 255, 255, 0.38)')
          }
          ctx.fillStyle = fg
          ctx.globalAlpha = settings.note.opacity * Math.min(1, h0 / (38 * scale))
          ctx.beginPath()
          // The gradient is transparent above fy. Use the note outline to contain the highlight.
          if (settings.practiceMode) ctx.roundRect(x0, y0, w0, h0, rad)
          else ctx.roundRect(x0, fy, w0, flareH, rad)
          ctx.fill()
        }
      }
    }
    ctx.restore()
  }

  private createParticleBuckets(): Array<Map<string, number[]>> {
    return Array.from({ length: PARTICLE_ALPHA_STEPS + 1 }, () => new Map<string, number[]>())
  }

  private pushParticleCircle(buckets: Array<Map<string, number[]>>, alpha: number, color: string, x: number, y: number, radius: number): void {
    if (!(alpha > 0) || !(radius > 0)) return
    const bucket = Math.min(PARTICLE_ALPHA_STEPS, Math.round(alpha * PARTICLE_ALPHA_STEPS))
    if (bucket < 1) return
    let data = buckets[bucket].get(color)
    if (!data) { data = []; buckets[bucket].set(color, data) }
    data.push(x, y, radius)
  }

  private drawParticleCircles(ctx: CanvasRenderingContext2D, buckets: Array<Map<string, number[]>>): void {
    for (let bucket = 1; bucket <= PARTICLE_ALPHA_STEPS; bucket += 1) {
      const entries = buckets[bucket]
      if (!entries.size) continue
      ctx.globalAlpha = bucket / PARTICLE_ALPHA_STEPS
      for (const [color, data] of entries) {
        ctx.fillStyle = color
        ctx.beginPath()
        for (let index = 0; index < data.length; index += 3) {
          const x = data[index], y = data[index + 1], radius = Math.max(0.2, data[index + 2])
          ctx.moveTo(x + radius, y)
          ctx.arc(x, y, radius, 0, TAU)
        }
        ctx.fill()
      }
    }
  }

  private drawParticles(
    ctx: CanvasRenderingContext2D, width: number, height: number,
    kb: { x: number; y: number; w: number; h: number }, contactY: number,
    recent: MidiNoteEvent[], settings: VisualSettings, scale: number, time: number,
    options: RenderOptions = {},
  ): void {
    const p = settings.particles
    const countPerNote = Math.max(10, Math.min(128, Math.round(p.amount * 1.6)))
    const dpr = Math.abs(ctx.getTransform().a) || 1
    const pixelArea = width * height * dpr * dpr
    const liveBudget = pixelArea > 4_200_000 ? 760 : LIVE_PARTICLE_BUDGET
    const budget = Math.max(1, options.maxParticles ?? (options.live ? liveBudget : EXPORT_PARTICLE_BUDGET))
    const maxNotes = Math.max(1, Math.floor(budget / countPerNote))
    const selected = recent.slice(-maxNotes)
    if (!selected.length) return

    if (!this.reusedCoreBuckets) this.reusedCoreBuckets = this.createParticleBuckets()
    else this.clearBuckets(this.reusedCoreBuckets)
    const core = this.reusedCoreBuckets
    if (!this.reusedGlowBuckets) {
      this.reusedGlowBuckets = [this.createParticleBuckets(), this.createParticleBuckets(), this.createParticleBuckets()]
    } else {
      this.clearBuckets(this.reusedGlowBuckets[0])
      this.clearBuckets(this.reusedGlowBuckets[1])
      this.clearBuckets(this.reusedGlowBuckets[2])
    }
    const glow = this.reusedGlowBuckets
    const glowStrength = Math.max(0.2, p.glow)

    ctx.save()
    ctx.beginPath()
    ctx.rect(0, 0, width, contactY + 1)
    ctx.clip()
    ctx.globalCompositeOperation = 'lighter'
    ctx.lineCap = 'round'
    for (let noteIndex = 0; noteIndex < selected.length; noteIndex += 1) {
      const note = selected[noteIndex]
      const key = this.keyByPitch.get(note.pitch)
      if (!key) continue
      const age = time - note.start
      if (age < 0) continue
      const baseRgb = this.noteRgb(note, settings)
      const hotColor = rgbCss(mixRgb(baseRgb, WHITE_RGB, 0.72))
      const coreWhite = rgbCss(mixRgb(baseRgb, WHITE_RGB, 0.88))
      const auraColor = rgbCss(mixRgb(baseRgb, WHITE_RGB, 0.18))
      const keyW = key.width * kb.w
      const baseX = kb.x + (key.left + key.width * 0.5) * kb.w
      const seed = this.noteSeedMap.get(note) ?? note.sourceId ?? noteIndex
      const seeds = this.getParticleSeeds(seed, countPerNote)

      for (let index = 0, offset = 0; index < countPerNote; index++, offset += DROP_STRIDE) {
        const kind = seeds[offset]
        const speed = seeds[offset + 1]
        const direction = seeds[offset + 2] * 2 - 1
        const size = seeds[offset + 3]
        const delay = seeds[offset + 4]
        const phase = seeds[offset + 5] * TAU
        const mist = kind < 0.17
        const low = !mist && kind < 0.46
        const high = kind > 0.90
        const elapsed = age - 0.045 - delay * (mist ? 0.22 : low ? 0.17 : 0.103)
        const life = p.lifetime * ((mist ? 0.62 : high ? 0.51 : 0.35) + seeds[offset + 6] * 0.32)
        if (elapsed <= 0 || elapsed >= life) continue

        // Low jets fan outward. A few faster drops break above the main crown.
        const lift = mist ? 0.23 + speed * 0.65
          : low ? 0.52 + speed * 1.31
          : high ? 3.03 + speed * 1.12
          : 1.27 + speed * 1.97
        const vy = p.speed * lift * (1 - 0.18 * direction ** 2)
        const vx = p.speed * p.lateralSpread * direction * (mist ? 0.56 : low ? 2.18 : 1.78)

        // Closed-form motion under gravity and linear drag. Smaller drops lose
        // horizontal speed sooner. Seeking does not depend on previous frames.
        const drag = mist ? 1.85 : 0.36 + 1.32 * (1 - size) ** 2
        const gravity = mist ? 140 : 1180
        const decay = Math.exp(-drag * elapsed)
        const travel = (1 - decay) / drag
        const rise = vy * travel - gravity * (elapsed - travel) / drag
        if (rise <= 0) continue
        const x = baseX + (seeds[offset + 7] - 0.5) * keyW * 0.78 + vx * travel * scale
        const y = contactY - rise * scale

        const u = elapsed / life
        const glint = 0.5 + 0.5 * Math.sin(phase + elapsed * (19 + 21 * size))
        const fade = Math.min(1, elapsed * 28, rise / 5) * (1 - u ** 3)
        const alpha = fade * p.emission * (mist ? 0.18 + 0.45 * glint : 0.23 + 0.72 * glint)
        const radius = Math.max(0.35, (mist ? 0.81 : 0.51 + 0.7 * size + 0.16 * glint) * p.size / 2.2 * scale)
        if (!mist && alpha > 0.42) {
          // The highlight shortens at the apex and reverses with the drop.
          const trail = Math.min(elapsed, 0.009) * scale
          ctx.globalAlpha = Math.min(1, alpha * 0.64)
          ctx.strokeStyle = coreWhite
          ctx.lineWidth = Math.max(0.6, radius * 0.94)
          ctx.beginPath()
          ctx.moveTo(x, y)
          ctx.lineTo(x - vx * decay * trail, y + (vy * decay - gravity * travel) * trail)
          ctx.stroke()
        }

        if (alpha <= 0.015) continue
        this.pushParticleCircle(core, Math.min(1, alpha), mist ? hotColor : coreWhite, x, y, radius)
        this.pushParticleCircle(glow[0], Math.min(0.45, alpha * 0.36 * glowStrength), hotColor, x, y, radius * 2.1)
        this.pushParticleCircle(glow[1], Math.min(0.22, alpha * 0.14 * glowStrength), auraColor, x, y, radius * 3.6)
      }
    }

    this.drawParticleCircles(ctx, glow[1])
    this.drawParticleCircles(ctx, glow[0])
    this.drawParticleCircles(ctx, core)
    ctx.restore()
  }

  private drawContactLine(
    ctx: CanvasRenderingContext2D, width: number, contactY: number,
    kb: { x: number; w: number }, active: MidiNoteEvent[], recent: MidiNoteEvent[], time: number,
    settings: VisualSettings, scale: number,
  ): void {
    const line = settings.contactLine
    if (!line.lineEnabled && !line.haloEnabled) return
    const x0 = kb.x
    const x1 = kb.x + kb.w
    const activeCount = active.length
    const boost = Math.min(1, activeCount / 4) * line.lineContactBoost

    ctx.save()
    ctx.beginPath()
    ctx.rect(0, Math.max(0, contactY - 96 * scale), width, 102 * scale)
    ctx.clip()
    ctx.globalCompositeOperation = 'lighter'

    // 1) Cool midnight horizon mist rising gently above the water line
    if (line.haloEnabled) {
      const mistH = Math.max(38 * scale, 54 * scale)
      const grad = ctx.createLinearGradient(0, contactY - mistH, 0, contactY + 2 * scale)
      grad.addColorStop(0, 'rgba(30, 110, 190, 0)')
      grad.addColorStop(0.58, 'rgba(42, 138, 224, 0.08)')
      grad.addColorStop(0.88, 'rgba(110, 204, 255, 0.24)')
      grad.addColorStop(1, 'rgba(170, 232, 255, 0.42)')
      ctx.globalAlpha = Math.min(1, line.haloEmission * 0.9 + boost * 0.2)
      ctx.fillStyle = grad
      ctx.fillRect(x0, contactY - mistH, x1 - x0, mistH + 2 * scale)
    }

    // Perspective compresses distant wave crests into a thin band. Intersecting
    // waves vary the slope, so highlights travel across the water in fragments.
    const segments = Math.min(240, Math.max(48, Math.ceil(kb.w / (10 * scale))))
    const phase = time * 1.85
    ctx.lineCap = 'round'
    for (let row = 0; row < 12; row++) {
      const z = row / 12
      const offset = 3 + (2 * z - z * z) * 36
      const drift = phase * (1.3 - z * 0.6) + row * 1.22
      ctx.beginPath()
      for (let i = 0; i <= segments; i++) {
        const x = kb.w * i / segments
        const d = x / scale
        const swell = Math.sin(d * 0.011 + drift) + 0.6 * Math.sin(d * 0.022 - phase + 0.7 * row)
        const ripple = Math.sin(d * 0.051 - 2 * drift + swell) + 0.35 * Math.cos(d * 0.11 + drift)
        const y = contactY - (offset + (swell * 2.2 + ripple * 0.64) * (1 - 0.45 * z)) * scale
        if (!i) ctx.moveTo(x0 + x, y)
        else ctx.lineTo(x0 + x, y)
      }
      const light = ctx.createLinearGradient(x0, 0, x1, 0)
      for (let j = 0; j <= 24; j++) {
        const shine = 0.5 + 0.5 * Math.sin(j * 1.7 + drift + Math.sin(j * 2.8 - phase))
        light.addColorStop(j / 24, `rgba(85,191,255,${0.09 + 0.85 * shine * shine})`)
      }
      ctx.strokeStyle = light
      ctx.globalAlpha = (0.17 - z * 0.105) * (1 + 0.2 * Math.sin(drift))
      ctx.lineWidth = Math.max(0.55, (1.42 - z * 0.72) * scale)
      ctx.stroke()
      ctx.globalAlpha *= 0.26
      ctx.lineWidth = Math.max(1, 5 * scale)
      ctx.stroke()
    }

    // 3) Crisp glowing horizon core line
    if (line.lineEnabled) {
      ctx.strokeStyle = 'rgba(84, 198, 255, 0.55)'
      ctx.lineWidth = Math.max(3, 6.5 * scale)
      ctx.globalAlpha = Math.min(0.52, (line.lineEmission + boost * 0.25) * 0.5)
      ctx.beginPath()
      ctx.moveTo(x0, contactY)
      ctx.lineTo(x1, contactY)
      ctx.stroke()

      ctx.strokeStyle = '#c8f4ff'
      ctx.lineWidth = Math.max(1, 1.8 * scale)
      ctx.globalAlpha = Math.min(0.95, 0.65 + boost * 0.3)
      ctx.beginPath()
      ctx.moveTo(x0, contactY)
      ctx.lineTo(x1, contactY)
      ctx.stroke()
    }

    // A train of receding arcs survives note-off and same-pitch retriggers.
    for (let i = recent.length - 1; i >= Math.max(0, recent.length - 48); i--) {
      const note = recent[i]
      const age = time - note.start
      const key = this.keyByPitch.get(note.pitch)
      if (!key || age < 0 || age >= RIPPLE_SECONDS) continue
      const cx = kb.x + (key.left + key.width / 2) * kb.w
      const color = this.noteRgb(note, settings)
      for (let ring = 0; ring < 3; ring++) {
        const t = age - ring * 0.115
        if (t < 0) break
        const rx = (10 + 128 * Math.log1p(t * 1.78)) * scale
        const ry = (2 + 25 * (1 - Math.exp(-t * 2.45))) * scale
        const fade = (1 - age / RIPPLE_SECONDS) ** 2 * Math.min(1, t * 18) / (1 + ring * 1.1)
        const crest = ctx.createLinearGradient(cx - rx, 0, cx + rx, 0)
        crest.addColorStop(0, rgbaCss(color, 0))
        crest.addColorStop(0.24, rgbaCss(color, 0.8))
        crest.addColorStop(0.5, rgbaCss(mixRgb(color, WHITE_RGB, 0.58), 0.9))
        crest.addColorStop(0.76, rgbaCss(color, 0.8))
        crest.addColorStop(1, rgbaCss(color, 0))
        ctx.strokeStyle = crest
        ctx.beginPath()
        ctx.ellipse(cx, contactY + scale, rx, ry, 0, Math.PI, TAU)
        ctx.lineWidth = Math.max(0.8, 1.6 * scale)
        ctx.globalAlpha = fade * 0.70
        ctx.stroke()
        ctx.lineWidth = Math.max(2, 6 * scale)
        ctx.globalAlpha = fade * 0.18
        ctx.stroke()
      }
    }

    // 5) Hot white-cyan starburst impact flare + anamorphic horizontal streak at each hit/active key
    const flareByPitch = new Map<number, { note: MidiNoteEvent; power: number }>()
    for (const note of active) {
      const age = Math.max(0, time - note.start)
      const attack = 0.28 + 0.52 * Math.exp(-age / 0.19)
      const prev = flareByPitch.get(note.pitch)
      if (!prev || attack > prev.power) flareByPitch.set(note.pitch, { note, power: attack })
    }
    for (const note of recent) {
      const age = time - note.start
      if (age >= 0 && age < 0.38) {
        const burst = Math.exp(-age / 0.115) * 0.75
        const prev = flareByPitch.get(note.pitch)
        if (!prev || burst > prev.power) flareByPitch.set(note.pitch, { note, power: burst })
      }
    }

    for (const { note, power } of flareByPitch.values()) {
      const key = this.keyByPitch.get(note.pitch)
      if (!key) continue
      const cx = kb.x + (key.left + key.width * 0.5) * kb.w
      const nRgb = this.noteRgb(note, settings)
      const rGlow = (30 + power * 29) * scale
      const rg = ctx.createRadialGradient(cx, contactY, 0, cx, contactY, rGlow)
      rg.addColorStop(0, `rgba(255, 255, 255, ${Math.min(1, 0.43 * power)})`)
      rg.addColorStop(0.24, rgbaCss(mixRgb(nRgb, WHITE_RGB, 0.55), Math.min(1, 0.28 * power)))
      rg.addColorStop(0.58, rgbaCss(nRgb, Math.min(1, 0.24 * power)))
      rg.addColorStop(1, rgbaCss(nRgb, 0))
      ctx.globalAlpha = 1
      ctx.save()
      ctx.translate(0, contactY * 0.28)
      ctx.scale(1, 0.72)
      ctx.fillStyle = rg
      ctx.fillRect(cx - rGlow, contactY - rGlow, rGlow * 2, rGlow)
      ctx.restore()

      // Short tapered glints fade while the sustained reflection stays on the water.
      const flash = 0.38 * Math.exp(-(time - note.start) / 0.085)
      if (flash > 0.03) {
        ctx.save()
        ctx.translate(cx, contactY)
        ctx.fillStyle = rgbaCss(WHITE_RGB, flash)
        for (const angle of [-0.65, 0, 0.65]) {
          ctx.save()
          ctx.rotate(angle)
          ctx.beginPath()
          ctx.moveTo(-3 * scale, 0)
          ctx.lineTo(0, -(angle ? 23 : 35) * scale)
          ctx.lineTo(3 * scale, 0)
          ctx.fill()
          ctx.restore()
        }
        ctx.restore()
      }

      // Anamorphic horizontal lens flare hugging the horizon
      const streakRx = (36 + power * 34) * scale
      const streakRy = (2.4 + power * 1.8) * scale
      const streak = ctx.createLinearGradient(cx - streakRx, 0, cx + streakRx, 0)
      streak.addColorStop(0, rgbaCss(nRgb, 0))
      streak.addColorStop(0.5, rgbaCss(mixRgb(nRgb, WHITE_RGB, 0.78), Math.min(0.85, 0.52 * power)))
      streak.addColorStop(1, rgbaCss(nRgb, 0))
      ctx.fillStyle = streak
      ctx.beginPath()
      ctx.ellipse(cx, contactY, streakRx, streakRy, 0, 0, TAU)
      ctx.fill()

      // Subtle vertical luminous contact pillar rising into the falling note
      const pillarW = Math.max(2, key.width * kb.w * 0.22)
      const pillarH = (26 + power * 18) * scale
      const pg = ctx.createLinearGradient(0, contactY - pillarH, 0, contactY)
      pg.addColorStop(0, rgbaCss(nRgb, 0))
      pg.addColorStop(0.75, rgbaCss(mixRgb(nRgb, WHITE_RGB, 0.45), 0.14 * power))
      pg.addColorStop(1, `rgba(255, 255, 255, ${Math.min(0.5, 0.35 * power)})`)
      ctx.fillStyle = pg
      ctx.fillRect(cx - pillarW / 2, contactY - pillarH, pillarW, pillarH)
    }

    ctx.restore()
  }

  private ensureKeyboardCaches(keys: KeyGeometry[], kb: { x: number; y: number; w: number; h: number }, scale: number, pixelRatio: number): void {
    if (typeof document === 'undefined') return
    if (
      this.whiteKeyCache && this.blackKeyCache
      && this.keyboardCacheW === kb.w && this.keyboardCacheH === kb.h
      && this.keyboardCacheScale === scale && this.keyboardCachePixelRatio === pixelRatio
      && this.keyboardCacheRevision === this.colorRevision
      && this.keyboardCacheFirstPitch === this.layoutFirstPitch
      && this.keyboardCacheLastPitch === this.layoutLastPitch
    ) return

    const makeLayer = (black: boolean) => {
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.ceil(kb.w * pixelRatio))
      canvas.height = Math.max(1, Math.ceil(kb.h * pixelRatio))
      const layer = this.get2dContext(canvas)
      if (!layer) return null
      layer.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0)

      if (!black) {
        // Photorealistic ivory white keys with 3D front bevel lip & top keybed shadow (no text labels)
        const keyHeight = kb.h
        const lipH = Math.min(keyHeight * 0.08, 6 * scale)
        const bodyFill = layer.createLinearGradient(0, 0, 0, keyHeight - lipH)
        bodyFill.addColorStop(0, '#cfd6df')
        bodyFill.addColorStop(0.08, '#d2d7dd')
        bodyFill.addColorStop(0.55, '#e3e7ec')
        bodyFill.addColorStop(1, '#dce1e8')

        const lipFill = layer.createLinearGradient(0, keyHeight - lipH, 0, keyHeight)
        lipFill.addColorStop(0, '#afb6c0')
        lipFill.addColorStop(0.28, '#808894')
        lipFill.addColorStop(1, '#515965')

        for (const key of keys) {
          if (key.black) continue
          const x = key.left * kb.w
          const kw = Math.max(1, key.width * kb.w)
          const rad = Math.min(scale * 2.2, kw * 0.09)
          const onLeft = key.left <= 1e-4
          const onRight = key.left + key.width >= 1 - 1e-4

          layer.beginPath()
          layer.roundRect(x, 0, kw, keyHeight, [0, 0, onLeft ? 0 : rad, onRight ? 0 : rad])
          layer.fillStyle = bodyFill
          layer.fill()

          // Front 3D bevel lip
          layer.fillStyle = lipFill
          layer.fillRect(x, keyHeight - lipH, kw, lipH)
          layer.fillStyle = 'rgba(255, 255, 255, 0.72)'
          layer.fillRect(x + 0.5, keyHeight - lipH, Math.max(0, kw - 1), Math.max(0.8, 1.1 * scale))

          // Subtle crisp side seam
          layer.strokeStyle = 'rgba(5, 9, 16, 0.91)'
          layer.lineWidth = Math.max(1, 2.1 * scale)
          layer.beginPath()
          layer.moveTo(x, 0)
          layer.lineTo(x, keyHeight)
          layer.stroke()
        }

        // Top keybed drop shadow across all white keys
        const shadowH = Math.max(8, 16 * scale)
        const topShadow = layer.createLinearGradient(0, 0, 0, shadowH)
        topShadow.addColorStop(0, 'rgba(6, 12, 22, 0.42)')
        topShadow.addColorStop(0.45, 'rgba(10, 18, 30, 0.14)')
        topShadow.addColorStop(1, 'rgba(10, 18, 30, 0)')
        layer.fillStyle = topShadow
        layer.fillRect(0, 0, kb.w, shadowH)
      } else {
        // Sculpted satin-obsidian 3D black keys with cast drop shadow & top bevel highlight
        const keyHeight = kb.h * 0.615
        for (const key of keys) {
          if (!key.black) continue
          const x = key.left * kb.w
          const kw = Math.max(1, key.width * kb.w)
          const radius = Math.min(scale * 2.6, kw * 0.16, keyHeight * 0.10)

          // Soft cast drop shadow onto neighboring white keys
          layer.fillStyle = 'rgba(4, 9, 18, 0.30)'
          layer.beginPath()
          layer.roundRect(x + 2.5 * scale, 1.5 * scale, kw + 2.2 * scale, keyHeight + 4.2 * scale, radius + 1.5 * scale)
          layer.fill()

          // Outer dark body casing
          const outerFill = layer.createLinearGradient(0, 0, 0, keyHeight)
          outerFill.addColorStop(0, '#090c12')
          outerFill.addColorStop(0.84, '#131822')
          outerFill.addColorStop(1, '#262e3d')
          layer.beginPath()
          layer.roundRect(x, 0, kw, keyHeight, [0, 0, radius, radius])
          layer.fillStyle = outerFill
          layer.fill()

          // Raised satin inner key top surface
          const insetX = Math.max(1.2, kw * 0.13)
          const bevelBot = Math.max(7, keyHeight * 0.10)
          const innerW = Math.max(1, kw - insetX * 2)
          const innerH = Math.max(4, keyHeight - bevelBot - 1.5 * scale)
          const innerFill = layer.createLinearGradient(0, 0, 0, innerH)
          innerFill.addColorStop(0, '#1f2530')
          innerFill.addColorStop(0.18, '#24252a')
          innerFill.addColorStop(0.88, '#15151a')
          innerFill.addColorStop(1, '#10151d')
          layer.beginPath()
          layer.roundRect(x + insetX, 0, innerW, innerH, [0, 0, Math.max(1, radius * 0.65), Math.max(1, radius * 0.65)])
          layer.fillStyle = innerFill
          layer.fill()

          // Angled bottom front bevel facet
          const facetFill = layer.createLinearGradient(0, innerH, 0, keyHeight)
          facetFill.addColorStop(0, '#28282e')
          facetFill.addColorStop(0.32, '#222936')
          facetFill.addColorStop(1, '#0b0e14')
          layer.beginPath()
          layer.moveTo(x + insetX, innerH)
          layer.lineTo(x + kw - insetX, innerH)
          layer.lineTo(x + kw - radius * 0.25, keyHeight - radius * 0.25)
          layer.lineTo(x + radius * 0.25, keyHeight - radius * 0.25)
          layer.closePath()
          layer.fillStyle = facetFill
          layer.fill()

          // Crisp specular highlight line across upper edge of bevel facet
          layer.strokeStyle = 'rgba(186, 212, 238, 0.28)'
          layer.lineWidth = Math.max(0.6, 0.9 * scale)
          layer.beginPath()
          layer.moveTo(x + insetX + 0.5, innerH)
          layer.lineTo(x + kw - insetX - 0.5, innerH)
          layer.stroke()
        }
      }
      return canvas
    }

    this.whiteKeyCache = makeLayer(false)
    this.blackKeyCache = makeLayer(true)
    this.keyboardCacheW = kb.w
    this.keyboardCacheH = kb.h
    this.keyboardCacheScale = scale
    this.keyboardCachePixelRatio = pixelRatio
    this.keyboardCacheRevision = this.colorRevision
    this.keyboardCacheFirstPitch = this.layoutFirstPitch
    this.keyboardCacheLastPitch = this.layoutLastPitch
  }

  private drawKeyboard(
    ctx: CanvasRenderingContext2D, width: number, height: number,
    kb: { x: number; y: number; w: number; h: number }, keys: KeyGeometry[],
    moving: MidiNoteEvent[], time: number,
    settings: VisualSettings, scale: number, progress: number,
    liveHighlight?: LiveKeyHighlight,
  ): void {
    const lights = settings.keyboardLights
    const travel = new Map<number, number>()
    const sounding = new Map<number, MidiNoteEvent>()
    for (const note of moving) {
      const depth = keyTravel(time, note.start, note.end)
      const previous = sounding.get(note.pitch)
      if (!previous || note.end > time || (previous.end <= time && note.end > previous.end)) {
        sounding.set(note.pitch, note)
      }
      // A retrigger catches a returning key at its current depth.
      travel.set(note.pitch, Math.max(depth, travel.get(note.pitch) ?? 0))
    }

    const pixelRatio = Math.abs(ctx.getTransform().a) || 1
    this.ensureKeyboardCaches(keys, kb, scale, pixelRatio)
    ctx.save()
    ctx.fillStyle = '#05080f'
    ctx.fillRect(0, kb.y, width, Math.max(0, height - kb.y))
    if (this.whiteKeyCache) ctx.drawImage(this.whiteKeyCache, kb.x, kb.y, kb.w, kb.h)

    const drawMovingKey = (key: KeyGeometry, note: MidiNoteEvent) => {
      const depth = travel.get(key.pitch) ?? 0
      const x = this.keyX(key, kb)
      const kw = Math.max(1, key.width * kb.w)
      // The keybed masks the bottom of the front face. The leading edge moves
      // within this fixed silhouette, never into the rail or the next key.
      const kh = key.black ? kb.h * 0.615 : kb.h
      const bevel = key.black
        ? Math.min(kh, Math.max(7, kh * 0.10) + 1.5 * scale)
        : Math.min(kh * 0.08, 6 * scale)
      const stroke = Math.min(bevel * 0.72, (key.black ? 3.4 : 4.5) * scale) * depth
      const lipH = bevel - stroke
      const rad = Math.min(scale * 2.2, kw * 0.09)
      const hit = lights.hitEnabled ? 0.17 * Math.exp(-(time - note.start) / 0.042) : 0
      const strength = lights.keyboardEnabled ? Math.min(1, depth * (settings.practiceMode ? 0.72 : 0.94 + hit)) : 0
      const color = this.noteRgb(note, settings)
      const cRgb = color.b - color.g > 85 ? { ...color, g: Math.min(255, color.g * 1.22) } : color
      const topRgb = mixRgb(cRgb, WHITE_RGB, key.black ? 0.42 : 0.62)
      const midRgb = mixRgb(cRgb, WHITE_RGB, key.black ? 0.14 : 0.25)
      const botRgb = mixRgb(cRgb, BLACK_RGB, key.black ? 0.28 : 0.04)

      const fillGrad = ctx.createLinearGradient(0, kb.y, 0, kb.y + kh)
      fillGrad.addColorStop(0, rgbaCss(topRgb, Math.min(1, strength * 0.96)))
      fillGrad.addColorStop(0.18, rgbaCss(midRgb, Math.min(1, strength * 0.88)))
      fillGrad.addColorStop(1, rgbaCss(botRgb, Math.min(1, strength * 0.92)))

      ctx.save()
      ctx.beginPath()
      ctx.roundRect(x, kb.y, kw, kh, [0, 0, rad, rad])
      ctx.fillStyle = fillGrad
      ctx.fill()

      ctx.clip()
      // Hide the resting highlight as the key sinks and expose less front face.
      const front = kb.y + kh - lipH
      const inset = key.black ? kw * 0.13 : Math.min(kw * 0.06, scale)
      ctx.fillStyle = lights.keyboardEnabled ? rgbCss(botRgb) : key.black ? '#171922' : '#dce1e8'
      ctx.globalAlpha = depth
      ctx.fillRect(x + inset, front - stroke - 1.4 * scale, kw - inset * 2, stroke + 1.4 * scale)
      ctx.fillStyle = key.black ? '#080c14' : '#172436'
      ctx.globalAlpha = depth * (key.black ? 0.56 : 0.4)
      ctx.fillRect(x, front, kw, lipH)
      ctx.fillStyle = '#e9f6ff'
      ctx.globalAlpha = depth * (key.black ? 0.15 : 0.32)
      ctx.fillRect(x + inset, front - scale, kw - inset * 2, scale)
      ctx.globalAlpha = 1

      // Side walls darken as the front descends below adjacent keys.
      const edge = Math.min(kw * 0.22, 4 * scale)
      const shade = ctx.createLinearGradient(x, 0, x + kw, 0)
      shade.addColorStop(0, `rgba(0,9,25,${depth * 0.54})`)
      shade.addColorStop(edge / kw, 'rgba(0,9,25,0)')
      shade.addColorStop(1 - edge / kw, 'rgba(0,9,25,0)')
      shade.addColorStop(1, `rgba(0,9,25,${depth * 0.35})`)
      ctx.fillStyle = shade
      ctx.fillRect(x, kb.y, kw, kh)

      // Subtle dark inner border to keep key crisp against neighboring keys
      ctx.globalAlpha = depth
      ctx.strokeStyle = key.black ? 'rgba(0, 0, 0, 0.65)' : 'rgba(15, 28, 45, 0.42)'
      ctx.lineWidth = Math.max(0.7, 1.0 * scale)
      ctx.stroke()
      ctx.globalAlpha = 1

      // Subtle soft cyan/blue glow spill at top contact edge
      const spillH = Math.min(kh * 0.35, 36 * scale)
      const sg = ctx.createLinearGradient(0, kb.y, 0, kb.y + spillH)
      sg.addColorStop(0, `rgba(255, 255, 255, ${(strength * (settings.practiceMode ? 0.36 : 0.55)).toFixed(2)})`)
      sg.addColorStop(1, 'rgba(255, 255, 255, 0)')
      ctx.fillStyle = sg
      ctx.fillRect(x, kb.y, kw, spillH)
      ctx.restore()
    }

    // Reflections fall on the ivory underneath the black keys.
    if (!settings.practiceMode && lights.keyboardEnabled && lights.keyLightEnabled) {
      for (const note of sounding.values()) {
        const key = this.keyByPitch.get(note.pitch)
        if (!key) continue
        const x = this.keyX(key, kb) + key.width * kb.w / 2
        const radius = Math.min(kb.h, key.width * kb.w * lights.keyLightRadius)
        if (radius <= 0) continue
        const halo = ctx.createRadialGradient(x, kb.y, 0, x, kb.y, radius)
        const color = this.noteRgb(note, settings)
        halo.addColorStop(0, rgbaCss(color, 0.45 * (travel.get(note.pitch) ?? 0)))
        halo.addColorStop(1, rgbaCss(color, 0))
        ctx.fillStyle = halo
        ctx.fillRect(x - radius, kb.y, radius * 2, radius)
      }
    }
    const drawLiveOverlay = (key: KeyGeometry, kind: 'waiting' | 'pressed') => {
      const x = this.keyX(key, kb)
      const kw = Math.max(1, key.width * kb.w)
      const kh = key.black ? kb.h * 0.615 : kb.h
      const rad = Math.min(scale * 2.2, kw * 0.09)
      ctx.save()
      ctx.beginPath()
      ctx.roundRect(x + 0.5, kb.y, Math.max(1, kw - 1), kh, [0, 0, rad, rad])
      if (kind === 'waiting') {
        const grad = ctx.createLinearGradient(0, kb.y, 0, kb.y + kh)
        grad.addColorStop(0, 'rgba(255, 196, 77, 0.92)')
        grad.addColorStop(0.55, 'rgba(245, 158, 11, 0.62)')
        grad.addColorStop(1, 'rgba(217, 119, 6, 0.78)')
        ctx.fillStyle = grad
        ctx.fill()
        ctx.strokeStyle = 'rgba(255, 244, 214, 0.92)'
        ctx.lineWidth = Math.max(1, 1.5 * scale)
        ctx.stroke()
      } else {
        const grad = ctx.createLinearGradient(0, kb.y, 0, kb.y + kh)
        grad.addColorStop(0, 'rgba(110, 231, 183, 0.95)')
        grad.addColorStop(0.55, 'rgba(16, 185, 129, 0.78)')
        grad.addColorStop(1, 'rgba(5, 150, 105, 0.88)')
        ctx.fillStyle = grad
        ctx.fill()
      }
      ctx.restore()
    }
    for (const black of [false, true]) {
      if (black && this.blackKeyCache) ctx.drawImage(this.blackKeyCache, kb.x, kb.y, kb.w, kb.h)
      for (const [pitch, note] of sounding) {
        const key = this.keyByPitch.get(pitch)
        if (key && key.black === black) drawMovingKey(key, note)
      }
      if (liveHighlight?.waiting?.size) {
        for (const pitch of liveHighlight.waiting) {
          const key = this.keyByPitch.get(pitch)
          if (key && key.black === black) drawLiveOverlay(key, 'waiting')
        }
      }
      if (liveHighlight?.pressed?.size) {
        for (const pitch of liveHighlight.pressed) {
          const key = this.keyByPitch.get(pitch)
          if (key && key.black === black) drawLiveOverlay(key, 'pressed')
        }
      }
    }

    // The key cache otherwise covers the lower half of the contact line.
    if (settings.contactLine.lineEnabled) {
      ctx.fillStyle = settings.practiceMode ? 'rgba(131,221,255,0.88)' : '#83ddff'
      ctx.fillRect(kb.x, kb.y - 2 * scale, kb.w, 4 * scale)
    }

    // Bottom dark rail + sleek glowing cyan progress bar (matches reference video)
    const railTop = kb.y + kb.h
    const railH = height - railTop
    if (railH >= 2) {
      const barH = Math.max(2, Math.min(railH * 0.58, 4.5 * scale))
      const barY = height - barH
      ctx.fillStyle = 'rgba(255, 255, 255, 0.08)'
      ctx.fillRect(0, barY, width, barH)

      const pw = Math.max(0, Math.min(width, width * progress))
      if (pw > 0.5) {
        const pg = ctx.createLinearGradient(0, 0, pw, 0)
        pg.addColorStop(0, '#3a8cff')
        pg.addColorStop(1, '#7ae6ff')
        ctx.fillStyle = pg
        ctx.fillRect(0, barY, pw, barH)
        ctx.save()
        ctx.globalCompositeOperation = 'lighter'
        ctx.fillStyle = 'rgba(130, 230, 255, 0.55)'
        ctx.beginPath()
        ctx.arc(pw, barY + barH * 0.5, barH * 0.5, 0, TAU)
        ctx.fill()
        ctx.restore()
      }
    }

    ctx.restore()
  }

  private drawDrop(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(size, size)
    ctx.lineWidth = 0.085
    ctx.strokeStyle = '#a8dbff'
    ctx.fillStyle = 'rgba(40,124,191,.38)'
    ctx.beginPath()
    ctx.moveTo(0, -1.75)
    ctx.bezierCurveTo(-0.2, -1.15, -1, -0.63, -1, 0.45)
    ctx.bezierCurveTo(-1, 1.95, 1, 1.95, 1, 0.45)
    ctx.bezierCurveTo(1, -0.63, 0.2, -1.15, 0, -1.75)
    ctx.fill()
    ctx.stroke()
    ctx.beginPath()
    ctx.arc(0, 0.4, 0.65, 1.95, 3.1)
    ctx.stroke()
    for (const radius of [2, 3]) {
      ctx.globalAlpha *= 0.6
      ctx.beginPath()
      ctx.ellipse(0, 1.8, radius, radius * 0.18, 0, -0.5, Math.PI + 0.5)
      ctx.stroke()
    }
    ctx.restore()
  }

  private drawIntro(
    ctx: CanvasRenderingContext2D, width: number, contactY: number, scale: number,
    title: string, subtitle: string, credits: string,
  ): void {
    const x = width / 2
    const y = contactY * 0.48
    const unit = Math.min(scale, width / 1050, contactY / 804)
    if (unit <= 0) return
    ctx.save()
    ctx.translate(x, y)
    ctx.scale(unit, unit)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.shadowColor = 'rgba(90,180,255,.28)'
    ctx.shadowBlur = 22 * unit
    this.drawDrop(ctx, 0, -151, 15)
    const maxWidth = width * 0.82 / unit
    ctx.fillStyle = '#e4f3ff'
    ctx.font = '148px "Times New Roman", SimSun, serif'
    ctx.letterSpacing = '4px'
    ctx.fillText(title, 0, 0, maxWidth)
    ctx.shadowBlur = 0
    ctx.font = '36px SimSun, serif'
    ctx.letterSpacing = '18px'
    ctx.fillStyle = '#cedeef'
    const subWidth = Math.min(maxWidth - 300, ctx.measureText(subtitle).width)
    if (subtitle) ctx.fillText(subtitle, 9, 106, subWidth)
    ctx.fillStyle = 'rgba(180,215,245,.55)'
    for (const side of [-1, 1]) ctx.fillRect(side * (subWidth / 2 + 30), 105, side * 98, 1.2)
    ctx.font = '22px "Microsoft YaHei", sans-serif'
    ctx.letterSpacing = '1px'
    ctx.fillStyle = '#b7ccdf'
    if (credits) ctx.fillText(credits, 0, 196, maxWidth)
    ctx.restore()
  }

  private drawPetrichorHud(
    ctx: CanvasRenderingContext2D, width: number, scale: number, hud: PetrichorHudOptions, subtitle: string,
  ): void {
    const unit = Math.min(scale, width / 1280)
    const padX = 64 * unit
    const padY = 68 * unit
    ctx.save()
    if (hud.title) {
      this.drawDrop(ctx, padX + 14 * unit, padY, 8.5 * unit)
      ctx.font = `${38 * unit}px "Times New Roman", SimSun, serif`
      ctx.fillStyle = '#e2effc'
      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'
      const start = padX + 54 * unit
      const titleWidth = Math.min(width * 0.46, ctx.measureText(hud.title).width)
      ctx.fillText(hud.title, start, padY, titleWidth)
      ctx.font = `${20 * unit}px SimSun, serif`
      ctx.letterSpacing = `${4 * unit}px`
      ctx.fillStyle = '#9aacbf'
      if (subtitle) ctx.fillText(subtitle, start + titleWidth + 23 * unit, padY, width * 0.21)
      ctx.letterSpacing = '0px'
    }

    // Top-right BAR xx / yy counter
    if (typeof hud.currentBar === 'number' && typeof hud.totalBars === 'number' && hud.totalBars > 0) {
      const curStr = String(Math.max(1, Math.round(hud.currentBar))).padStart(2, '0')
      const totStr = String(Math.max(1, Math.round(hud.totalBars))).padStart(2, '0')
      const rx = width - padX
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'right'
      ctx.font = `500 ${18 * unit}px "IBM Plex Mono", monospace`
      ctx.fillStyle = 'rgba(176, 198, 222, 0.58)'
      const suffix = ` / ${totStr}`
      ctx.fillText(suffix, rx, padY)
      const suffixW = ctx.measureText(suffix).width
      ctx.font = `400 ${28 * unit}px "IBM Plex Mono", monospace`
      ctx.fillStyle = 'rgba(232, 244, 255, 0.88)'
      ctx.fillText(curStr, rx - suffixW, padY)
      const curW = ctx.measureText(curStr).width
      ctx.font = `500 ${15 * unit}px "IBM Plex Mono", monospace`
      ctx.fillStyle = 'rgba(160, 186, 212, 0.52)'
      ctx.fillText('BAR ─ ', rx - suffixW - curW, padY)
    }
    ctx.restore()
  }
}
