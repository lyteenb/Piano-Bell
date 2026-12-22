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

export interface RenderOptions {
  /** Live preview mode uses a bounded particle budget; export keeps full quality. */
  live?: boolean
  maxParticles?: number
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
    raw.push({ pitch, black, left: black ? before - 0.31 : before, width: black ? 0.62 : 1 })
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
const TRIFLE_CHANNEL_CSS = TRIFLE_CHANNEL_RGB.map((color) => rgbCss(color))
const WHITE_RGB: Rgb = { r: 255, g: 255, b: 255, a: 1 }
const BLACK_RGB: Rgb = { r: 0, g: 0, b: 0, a: 1 }

export class TrifleRenderer {
  private layout: KeyGeometry[] = []
  private layoutFirstPitch = Number.NaN
  private layoutLastPitch = Number.NaN
  private keyByPitch = new Map<number, KeyGeometry>()

  private styleSettings: VisualSettings | null = null
  private channelRgb: Rgb[] = []
  private channelCss: string[] = []
  private trackRgb = new Map<number, Rgb>()
  private trackCss = new Map<number, string>()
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

  private songSource: ParsedMidi | null = null
  private sortedNotes: MidiNoteEvent[] = []
  private maxNoteDuration = 0
  private particleSeedCache = new Map<string, Float32Array>()
  private particleSeedCount = -1
  private frameActive: MidiNoteEvent[] = []
  private frameRecent: MidiNoteEvent[] = []
  private frameUpcoming: MidiNoteEvent[] = []
  private frameVisible: MidiNoteEvent[] = []

  private getLayout(settings: VisualSettings): KeyGeometry[] {
    if (this.layout.length === 0 || this.layoutFirstPitch !== settings.firstPitch || this.layoutLastPitch !== settings.lastPitch) {
      this.layout = buildKeyboardLayout(settings.firstPitch, settings.lastPitch)
      this.keyByPitch = new Map(this.layout.map((key) => [key.pitch, key]))
      this.layoutFirstPitch = settings.firstPitch
      this.layoutLastPitch = settings.lastPitch
    }
    return this.layout
  }

  private ensureColorCache(settings: VisualSettings): void {
    if (this.styleSettings === settings) return
    this.styleSettings = settings
    const defaultChannelColors = settings.channelColors ?? {}
    this.channelRgb = Array.from({ length: 16 }, (_, index) => parseHexColor(defaultChannelColors[index] ?? TRIFLE_CHANNEL_COLORS[index]))
    this.channelCss = this.channelRgb.map(rgbCss)
    this.trackRgb.clear()
    this.trackCss.clear()
    for (const [key, value] of Object.entries(settings.trackColors ?? {})) {
      const rgb = parseHexColor(value)
      this.trackRgb.set(Number(key), rgb)
      this.trackCss.set(Number(key), rgbCss(rgb))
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

  private noteCss(note: MidiNoteEvent, settings: VisualSettings): string {
    this.ensureColorCache(settings)
    const length = TRIFLE_CHANNEL_CSS.length
    if (settings.colorMode === 'track') {
      const cached = this.trackCss.get(note.track)
      if (cached) return cached
      const index = ((note.track % length) + length) % length
      return TRIFLE_CHANNEL_CSS[index]
    }
    const cached = this.channelCss[note.channel]
    if (cached) return cached
    const index = ((note.channel % length) + length) % length
    return TRIFLE_CHANNEL_CSS[index]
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
    let maxDuration = 0
    for (const note of this.sortedNotes) {
      const duration = note.end - note.start
      if (duration > maxDuration) maxDuration = duration
    }
    this.maxNoteDuration = Math.max(0, maxDuration)
    if (this.particleSeedCache.size > 2048) this.particleSeedCache.clear()
    return this.sortedNotes
  }

  private getParticleSeeds(seed: number, count: number): Float32Array {
    if (this.particleSeedCount !== count) {
      this.particleSeedCache.clear()
      this.particleSeedCount = count
    }
    const key = String(seed)
    const cached = this.particleSeedCache.get(key)
    if (cached) return cached
    const table = new Float32Array(count * 3)
    for (let index = 0, offset = 0; index < count; index += 1, offset += 3) {
      table[offset] = hash01(seed, index, 1)
      table[offset + 1] = hash01(seed, index, 2)
      table[offset + 2] = hash01(seed, index, 3)
    }
    this.particleSeedCache.set(key, table)
    if (this.particleSeedCache.size > PARTICLE_CACHE_LIMIT) {
      const oldest = this.particleSeedCache.keys().next().value
      if (oldest !== undefined) this.particleSeedCache.delete(oldest)
    }
    return table
  }

  private keyboardRect(appearance: KeyboardAppearance, width: number, height: number) {
    // The performance stage uses an edge-to-edge keyboard; x/width stay in the saved schema for compatibility.
    return {
      x: 0, y: appearance.y * height,
      w: width, h: appearance.height * height,
    }
  }

  private keyX(key: KeyGeometry, rect: { x: number; w: number }): number {
    return rect.x + key.left * rect.w
  }

  drawBackground(
    ctx: CanvasRenderingContext2D, width: number, height: number, bg: BackgroundSettings, assets: StageAssets,
  ): void {
    ctx.save()
    ctx.globalAlpha = Math.max(0, Math.min(1, bg.opacity))
    const needsFilter = bg.blur > 0 || Math.abs(bg.brightness - 1) > 1e-3
    if (needsFilter) ctx.filter = bg.blur > 0 ? `blur(${Math.max(0, bg.blur) * (height / 1080)}px) brightness(${bg.brightness})` : `brightness(${bg.brightness})`
    if (bg.type === 'solid') {
      ctx.fillStyle = cssColor(bg.color)
      ctx.fillRect(0, 0, width, height)
    } else if (bg.type === 'gradient') {
      const g = bg.gradient === 'horizontal' ? ctx.createLinearGradient(0, 0, width, 0) : ctx.createLinearGradient(0, 0, 0, height)
      g.addColorStop(0, cssColor(bg.color))
      g.addColorStop(1, cssColor(bg.endColor))
      ctx.fillStyle = g
      ctx.fillRect(0, 0, width, height)
    } else {
      ctx.fillStyle = cssColor(bg.color)
      ctx.fillRect(0, 0, width, height)
      const source = bg.type === 'image' ? assets.backgroundImage : assets.backgroundVideo
      if (source && (bg.type === 'image' || (source as HTMLVideoElement).readyState >= 2)) {
        const sw = bg.type === 'image' ? (source as HTMLImageElement).naturalWidth : (source as HTMLVideoElement).videoWidth
        const sh = bg.type === 'image' ? (source as HTMLImageElement).naturalHeight : (source as HTMLVideoElement).videoHeight
        if (sw > 0 && sh > 0) {
          const scale = bg.fit === 'cover' ? Math.max(width / sw, height / sh) : Math.min(width / sw, height / sh)
          const dw = sw * scale
          const dh = sh * scale
          ctx.drawImage(source as CanvasImageSource, (width - dw) / 2, (height - dh) / 2, dw, dh)
        }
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
    const topY = Math.max(height * 0.015, contactY * 0.02)
    const range = Math.max(1, contactY - topY)
    const look = Math.max(0.1, settings.lookAheadSeconds)
    const scale = height / 1080
    this.ensureColorCache(settings)
    const particleLife = Math.max(0, settings.particles.lifetime)

    const notes = this.ensureSongIndex(song)
    const lookback = Math.max(this.maxNoteDuration, particleLife)
    const horizon = time + look
    const active = this.frameActive
    const recent = this.frameRecent
    const upcoming = this.frameUpcoming
    const visible = this.frameVisible
    active.length = 0
    recent.length = 0
    upcoming.length = 0
    visible.length = 0
    const first = lowerBoundStart(notes, time - lookback - 1e-6)
    for (let index = first; index < notes.length; index += 1) {
      const note = notes[index]
      if (note.start > horizon) break
      if (note.start <= time) {
        if (time - note.start < particleLife) recent.push(note)
        if (note.end > time) {
          active.push(note)
          visible.push(note)
        }
      } else {
        upcoming.push(note)
        visible.push(note)
      }
    }

    this.drawBackground(ctx, width, height, settings.background, assets)
    this.drawNotesLayer(ctx, visible, time, look, contactY, topY, range, kb, settings, scale)
    if (settings.particles.enabled) {
      this.drawParticles(ctx, width, height, kb, contactY, recent, settings, scale, time, options)
    }
    this.drawContactLine(ctx, width, contactY, kb, active, settings, scale)
    this.drawKeyboard(ctx, kb, keys, active, recent, upcoming, time, settings, scale)
  }

  private drawNotesLayer(
    ctx: CanvasRenderingContext2D, notes: MidiNoteEvent[], time: number, look: number,
    contactY: number, topY: number, range: number, kb: { x: number; y: number; w: number; h: number },
    settings: VisualSettings, scale: number,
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
      const top = Math.max(topY, contactY - ((note.end - time) * invLook) * range)
      const noteH = bottom - top
      if (noteH <= 0.5 || bottom <= topY) continue
      const pad = key.black ? keyW * 0.12 : keyW * 0.14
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
      const radius = settings.note.shape === 'rounded'
        ? Math.min(settings.note.cornerRadius * scale, nw / 2, noteH / 2)
        : Math.min(3 * scale, nw / 2, noteH / 2)
      group.rects.push(nx, top, nw, noteH, radius)
    }
    if (!groups.size) return

    const glowBlur = settings.glow.enabled && settings.glow.intensity > 0
      ? (settings.glow.intensity * 26 + (settings.note.emissionEnabled ? settings.note.emission * 4 : 0)) * scale
      : 0
    ctx.save()
    ctx.globalCompositeOperation = settings.glow.enabled ? 'screen' : 'source-over'
    ctx.shadowBlur = 0
    for (const group of groups.values()) {
      ctx.beginPath()
      for (let index = 0; index < group.rects.length; index += 5) {
        ctx.roundRect(group.rects[index], group.rects[index + 1], group.rects[index + 2], group.rects[index + 3], group.rects[index + 4])
      }
      const fill = rgbCss(group.color)
      ctx.fillStyle = fill
      ctx.globalAlpha = Math.max(0, Math.min(1, settings.note.opacity * (group.active ? 1 : 0.94)))
      if (glowBlur > 0) {
        ctx.shadowColor = fill
        ctx.shadowBlur = glowBlur
      } else {
        ctx.shadowBlur = 0
      }
      ctx.fill()
      if (group.brightness > 1.01) {
        ctx.globalAlpha = Math.min(0.5, (group.brightness - 1) * 0.5)
        ctx.fillStyle = '#ffffff'
        ctx.shadowBlur = 0
        ctx.fill()
      }
    }
    ctx.restore()
  }

  private createParticleBuckets(): Array<Map<string, number[]>> {
    return Array.from({ length: PARTICLE_ALPHA_STEPS + 1 }, () => new Map<string, number[]>())
  }

  private pushParticleCircle(buckets: Array<Map<string, number[]>>, alpha: number, color: string, x: number, y: number, radius: number): void {
    if (!(alpha > 0) || !(radius > 0)) return
    const bucket = Math.max(1, Math.min(PARTICLE_ALPHA_STEPS, Math.round(alpha * PARTICLE_ALPHA_STEPS)))
    let data = buckets[bucket].get(color)
    if (!data) { data = []; buckets[bucket].set(color, data) }
    data.push(x, y, radius)
  }

  private pushParticleCurve(buckets: Array<Map<string, number[]>>, alpha: number, color: string, sx: number, sy: number, cx: number, cy: number, x: number, y: number): void {
    if (!(alpha > 0)) return
    const bucket = Math.max(1, Math.min(PARTICLE_ALPHA_STEPS, Math.round(alpha * PARTICLE_ALPHA_STEPS)))
    let data = buckets[bucket].get(color)
    if (!data) { data = []; buckets[bucket].set(color, data) }
    data.push(sx, sy, cx, cy, x, y)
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

  private drawParticleCurves(ctx: CanvasRenderingContext2D, buckets: Array<Map<string, number[]>>, width: number, alphaScale = 1): void {
    ctx.lineWidth = width
    for (let bucket = 1; bucket <= PARTICLE_ALPHA_STEPS; bucket += 1) {
      const entries = buckets[bucket]
      if (!entries.size) continue
      ctx.globalAlpha = Math.min(1, (bucket / PARTICLE_ALPHA_STEPS) * alphaScale)
      for (const [color, data] of entries) {
        ctx.strokeStyle = color
        ctx.beginPath()
        for (let index = 0; index < data.length; index += 6) {
          ctx.moveTo(data[index], data[index + 1])
          ctx.quadraticCurveTo(data[index + 2], data[index + 3], data[index + 4], data[index + 5])
        }
        ctx.stroke()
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
    const countPerNote = Math.max(8, Math.min(128, Math.round(p.amount)))
    const dpr = Math.abs(ctx.getTransform().a) || 1
    const pixelArea = width * height * dpr * dpr
    const liveBudget = pixelArea > 4_200_000 ? 700 : LIVE_PARTICLE_BUDGET
    const budget = Math.max(1, options.maxParticles ?? (options.live ? liveBudget : EXPORT_PARTICLE_BUDGET))
    const maxNotes = Math.max(1, Math.floor(budget / countPerNote))
    const selected = recent.slice(-maxNotes)
    if (!selected.length) return

    const core = this.createParticleBuckets()
    const glow = p.glow > 0 ? [this.createParticleBuckets(), this.createParticleBuckets(), this.createParticleBuckets()] : null
    const curves = p.curves ? this.createParticleBuckets() : null
    const blurRadius = p.glow * p.glowRadius * 4 * scale
    const curveLength = p.curveLength * 20 * scale

    for (let noteIndex = 0; noteIndex < selected.length; noteIndex += 1) {
      const note = selected[noteIndex]
      const key = this.keyByPitch.get(note.pitch)
      if (!key) continue
      const age = Math.max(0, Math.min(p.lifetime, time - note.start))
      const baseX = kb.x + (key.left + key.width * 0.5) * kb.w
      const color = this.noteCss(note, settings)
      const seed = note.sourceId ?? (parseInt(note.id.replace(/\D/g, ''), 10) || noteIndex)
      const seeds = this.getParticleSeeds(seed, countPerNote)
      for (let index = 0, offset = 0; index < countPerNote; index += 1, offset += 3) {
        const r1 = seeds[offset], r2 = seeds[offset + 1], r3 = seeds[offset + 2]
        const life = p.lifetime * (0.55 + r3 * 0.45)
        if (!(life > 0)) continue
        const t = Math.min(life, age + r1 * 0.02)
        const spread = (r2 - 0.5) * p.lateralSpread * (40 + t * p.speed * 0.3) * scale
        const up = t * p.speed * (1 - p.densityVariation * 0.2) * (0.65 + r1 * 0.65) + Math.sin(t * (2 + p.turbulence * 3) + index) * p.turbulence * 16 * scale
        const x = baseX + spread
        const y = contactY - up * scale * 0.65
        const fade = Math.max(0, 1 - t / life) * p.emission
        if (fade <= 0.002) continue
        const size = Math.max(0.25, p.size * scale * (0.6 + r1 * 0.7))
        const radius = size * 0.5
        this.pushParticleCircle(core, Math.min(0.85, fade), color, x, y, radius)
        if (glow) {
          this.pushParticleCircle(glow[0], Math.min(0.18, fade * 0.08 * p.glow), color, x, y, radius + blurRadius)
          this.pushParticleCircle(glow[1], Math.min(0.26, fade * 0.14 * p.glow), color, x, y, radius + blurRadius * 0.5)
          this.pushParticleCircle(glow[2], Math.min(0.36, fade * 0.22 * p.glow), color, x, y, radius * 1.45)
        }
        if (curves && r3 < p.curveChance) {
          const curveAlpha = Math.min(0.9, fade * 0.4 * p.curveStrength)
          const sx = baseX + (r2 - 0.5) * 20 * scale
          const sy = contactY - (curveLength + r3 * 40 * scale)
          const cx = x + Math.sin(t * 6 + index) * p.curveDeformation * 18 * scale
          const cy = y + 26 * scale
          this.pushParticleCurve(curves, curveAlpha, color, sx, sy, cx, cy, x, y)
        }
      }
    }

    ctx.save()
    ctx.globalCompositeOperation = p.beam || p.curves ? 'screen' : 'source-over'
    ctx.lineCap = 'round'
    if (curves) {
      const curveWidth = Math.max(1, p.curveWidth * p.curveStrength * scale * 0.35)
      if (p.curveGlow > 0) this.drawParticleCurves(ctx, curves, curveWidth * (1 + p.curveGlow * 1.6), Math.min(0.4, 0.22 * p.curveGlow))
      this.drawParticleCurves(ctx, curves, curveWidth)
    }
    if (glow) {
      this.drawParticleCircles(ctx, glow[0])
      this.drawParticleCircles(ctx, glow[1])
      this.drawParticleCircles(ctx, glow[2])
    }
    this.drawParticleCircles(ctx, core)
    ctx.restore()
  }
  private drawContactLine(
    ctx: CanvasRenderingContext2D, _width: number, contactY: number,
    kb: { x: number; w: number }, active: MidiNoteEvent[], settings: VisualSettings, scale: number,
  ): void {
    const line = settings.contactLine
    if (!line.lineEnabled && !line.haloEnabled) return
    const activeCount = active.length
    const boost = Math.min(1, activeCount / 4) * line.lineContactBoost
    const x0 = kb.x, x1 = kb.x + kb.w
    const noteColor = activeCount ? this.noteColor(active[0], settings, 1) : null
    ctx.save()
    ctx.globalCompositeOperation = 'lighter'
    if (line.haloEnabled) {
      const haloRgb = line.haloFollowsLine && line.tintWithNotes && activeCount
        ? this.noteRgb(active[0], settings)
        : parseHexColor(line.haloColor)
      const haloHeight = Math.max(48 * scale, line.lineWidth * scale * 5.2)
      const haloBottom = contactY + haloHeight * 0.12
      const haloTop = haloBottom - haloHeight
      const contactStop = Math.max(0.55, Math.min(0.94, (contactY - haloTop) / haloHeight))
      const grad = ctx.createLinearGradient(0, haloTop, 0, haloBottom)
      const addFade = (position: number, alpha: number) => {
        grad.addColorStop(Math.max(0, Math.min(1, position)), rgbaCss(haloRgb, alpha))
      }
      addFade(0, 0)
      addFade(contactStop * 0.26, 0.015)
      addFade(contactStop * 0.48, 0.045)
      addFade(contactStop * 0.68, 0.11)
      addFade(contactStop * 0.84, 0.25)
      addFade(contactStop * 0.94, 0.52)
      addFade(contactStop, 0.88)
      addFade(Math.min(1, contactStop + 0.035), 1)
      addFade(1, 0.5)
      ctx.globalAlpha = Math.min(1, line.haloEmission + boost * 0.35)
      ctx.fillStyle = grad
      ctx.fillRect(x0, haloTop, x1 - x0, haloHeight)
    }
    const core = line.tintWithNotes && noteColor ? noteColor : cssColor(line.lineColor, 1)
    ctx.globalAlpha = Math.min(1, line.lineEmission + boost * 0.45)
    ctx.strokeStyle = core
    ctx.lineWidth = Math.max(0.5, line.lineCoreWidth * scale)
    ctx.shadowColor = core
    ctx.shadowBlur = (6 + line.lineContactBoost * 10 + boost * 8) * scale
    ctx.beginPath()
    const segments = 80
    for (let i = 0; i <= segments; i++) {
      const x = x0 + ((x1 - x0) * i) / segments
      const y = contactY + Math.sin((i / segments) * Math.PI * 6 + activeCount * 0.7) * line.lineWave * scale * (0.35 + boost * 0.6)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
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
      const layer = canvas.getContext('2d')
      if (!layer) return null
      layer.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0)

      const keyHeight = black ? kb.h * 0.62 : kb.h
      const base = black ? this.blackKeyRgb : this.whiteKeyRgb
      const keyFill = layer.createLinearGradient(0, 0, 0, keyHeight)
      keyFill.addColorStop(0, rgbCss(mixRgb(base, WHITE_RGB, black ? 0.14 : 0.09)))
      keyFill.addColorStop(0.18, rgbCss(mixRgb(base, WHITE_RGB, black ? 0.03 : 0.02)))
      keyFill.addColorStop(1, rgbCss(mixRgb(base, BLACK_RGB, black ? 0.28 : 0.11)))
      const outline = black ? 'rgba(0,0,0,0.72)' : 'rgba(18,28,38,0.46)'
      layer.lineWidth = Math.max(0.7, 1.1 * scale)

      for (const key of keys) {
        if (key.black !== black) continue
        const x = key.left * kb.w
        const kw = Math.max(1, key.width * kb.w)
        const radius = black
          ? Math.min(scale * 2.4, kw * 0.18, keyHeight * 0.22)
          : Math.min(scale * 2, kw * 0.1, keyHeight * 0.08)
        const onLeftEdge = key.left <= 1e-4
        const onRightEdge = key.left + key.width >= 1 - 1e-4

        layer.beginPath()
        if (black) layer.roundRect(x, 0, kw, keyHeight, radius)
        else layer.roundRect(x, 0, kw, keyHeight, [onLeftEdge ? 0 : radius, onRightEdge ? 0 : radius, 0, 0])
        layer.fillStyle = keyFill
        layer.fill()
        layer.strokeStyle = outline
        layer.stroke()

        if (black) {
          const inset = Math.min(kw * 0.22, radius * 1.15)
          layer.strokeStyle = 'rgba(255,255,255,0.14)'
          layer.lineWidth = Math.max(0.55, 0.8 * scale)
          layer.beginPath()
          layer.moveTo(x + inset, Math.max(1, 1.5 * scale))
          layer.lineTo(x + kw - inset, Math.max(1, 1.5 * scale))
          layer.stroke()
        } else {
          const inset = onLeftEdge ? 0 : Math.max(1, 1.4 * scale)
          const rightInset = onRightEdge ? 0 : Math.max(1, 1.4 * scale)
          layer.fillStyle = 'rgba(255,255,255,0.24)'
          layer.fillRect(x + inset, Math.max(1, 1.2 * scale), Math.max(0, kw - inset - rightInset), Math.max(0.8, scale))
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
    ctx: CanvasRenderingContext2D,
    kb: { x: number; y: number; w: number; h: number }, keys: KeyGeometry[],
    active: MidiNoteEvent[], recent: MidiNoteEvent[], upcoming: MidiNoteEvent[], time: number,
    settings: VisualSettings, scale: number,
  ): void {
    const lights = settings.keyboardLights
    const activeByPitch = new Map<number, MidiNoteEvent>()
    for (const note of active) if (!activeByPitch.has(note.pitch)) activeByPitch.set(note.pitch, note)
    const hitByPitch = new Map<number, { note: MidiNoteEvent; age: number }>()
    const hitWindow = Math.max(lights.hitDecay, lights.releaseDecay) * 4
    for (const note of recent) {
      const age = time - note.start
      if (age >= 0 && age < hitWindow) hitByPitch.set(note.pitch, { note, age })
    }
    const nearPitch = new Set<number>()
    const nearWindow = Math.max(0.1, settings.lookAheadSeconds * 0.25)
    for (const note of upcoming) if (note.start - time <= nearWindow) nearPitch.add(note.pitch)

    const pixelRatio = Math.abs(ctx.getTransform().a) || 1
    this.ensureKeyboardCaches(keys, kb, scale, pixelRatio)

    ctx.save()
    if (this.whiteKeyCache) ctx.drawImage(this.whiteKeyCache, kb.x, kb.y, kb.w, kb.h)

    const litKeys: KeyGeometry[] = []
    if (lights.keyboardEnabled) {
      const seen = new Set<number>()
      const addPitch = (pitch: number) => {
        if (seen.has(pitch)) return
        const key = this.keyByPitch.get(pitch)
        if (key) { seen.add(pitch); litKeys.push(key) }
      }
      for (const pitch of activeByPitch.keys()) addPitch(pitch)
      if (lights.hitEnabled) for (const pitch of hitByPitch.keys()) addPitch(pitch)
      if (lights.nearEnabled) for (const pitch of nearPitch) addPitch(pitch)
    }

    const drawLitKey = (key: KeyGeometry) => {
      const isActive = activeByPitch.has(key.pitch)
      const hit = hitByPitch.get(key.pitch)
      const lightNote = activeByPitch.get(key.pitch) ?? hit?.note
      const hitDecay = hit ? Math.exp(-hit.age / Math.max(0.05, lights.hitDecay)) : 0
      const near = lights.nearEnabled && nearPitch.has(key.pitch) ? 1 : 0
      const activeBoost = isActive && lights.activeNoteEnabled ? lights.activeNoteStrength : 0
      const lightStrength = Math.min(1.8, (isActive && lights.keyLightEnabled ? lights.keyLightStrength : 0) + activeBoost + (lights.hitEnabled ? hitDecay * 0.9 : 0) + near * (lights.nearStrength * 0.3))
      if (lightStrength <= 0.02) return
      const base = key.black ? this.blackKeyRgb : this.whiteKeyRgb
      let fill = rgbCss(base)
      let shadowColor = '#9ad9ff'
      if (lightNote) {
        const lightColor = this.noteRgb(lightNote, settings)
        const t = Math.min(0.86, lightStrength * 0.7)
        const mix = (a: number, b: number) => Math.round(a * (1 - t) + b * t)
        fill = `rgb(${mix(base.r, lightColor.r)},${mix(base.g, lightColor.g)},${mix(base.b, lightColor.b)})`
        shadowColor = rgbaCss(lightColor, 1)
      }
      const x = this.keyX(key, kb)
      const kw = Math.max(1, key.width * kb.w)
      const kh = key.black ? kb.h * 0.62 : kb.h
      ctx.save()
      ctx.fillStyle = fill
      ctx.strokeStyle = key.black ? 'rgba(0,0,0,0.65)' : 'rgba(20,30,40,0.45)'
      ctx.lineWidth = Math.max(0.7, 1.1 * scale)
      ctx.shadowColor = shadowColor
      ctx.shadowBlur = (lights.keyboardEmission * 3 + lightStrength * 16) * scale
      ctx.beginPath()
      ctx.roundRect(x, kb.y, kw, kh, key.black ? Math.min(3 * scale, kw * 0.18) : Math.min(2 * scale, kw * 0.1))
      ctx.fill()
      ctx.shadowBlur = 0
      ctx.stroke()
      ctx.restore()
    }

    for (const key of litKeys) if (!key.black) drawLitKey(key)
    if (this.blackKeyCache) ctx.drawImage(this.blackKeyCache, kb.x, kb.y, kb.w, kb.h)
    for (const key of litKeys) if (key.black) drawLitKey(key)

    // C labels, matching Trifle's KeyboardLayout.PitchName labels.
    ctx.fillStyle = 'rgba(30,42,52,0.62)'
    ctx.font = `${Math.max(9, 11 * scale)}px "IBM Plex Mono", monospace`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'bottom'
    for (const key of keys) {
      if (key.black || key.pitch % 12 !== 0) continue
      const x = this.keyX(key, kb) + key.width * kb.w / 2
      ctx.fillText(pitchName(key.pitch), x, kb.y + kb.h - 7 * scale)
    }
    ctx.restore()
  }
}
