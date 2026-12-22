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

interface KeyGeometry {
  pitch: number
  black: boolean
  left: number
  width: number
}

const BLACK_PCS = new Set([1, 3, 6, 8, 10])
const WHITE_PCS = [0, 2, 4, 5, 7, 9, 11]
const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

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

export class TrifleRenderer {
  private layout: KeyGeometry[] = []
  private lastSettings: VisualSettings | null = null

  private getLayout(settings: VisualSettings): KeyGeometry[] {
    if (!this.lastSettings || this.lastSettings.firstPitch !== settings.firstPitch || this.lastSettings.lastPitch !== settings.lastPitch || this.layout.length === 0) {
      this.layout = buildKeyboardLayout(settings.firstPitch, settings.lastPitch)
      this.lastSettings = settings
    }
    return this.layout
  }

  noteColor(note: MidiNoteEvent, settings: VisualSettings, alpha = 1): string {
    const raw = settings.colorMode === 'track'
      ? (settings.trackColors[note.track] ?? TRIFLE_CHANNEL_COLORS[note.track % TRIFLE_CHANNEL_COLORS.length])
      : (settings.channelColors[note.channel] ?? TRIFLE_CHANNEL_COLORS[note.channel % TRIFLE_CHANNEL_COLORS.length])
    return cssColor(raw, alpha)
  }

  drawBackground(
    ctx: CanvasRenderingContext2D, width: number, height: number, bg: BackgroundSettings, assets: StageAssets,
  ): void {
    ctx.save()
    ctx.globalAlpha = Math.max(0, Math.min(1, bg.opacity))
    ctx.filter = bg.blur > 0 ? `blur(${Math.max(0, bg.blur) * (height / 1080)}px) brightness(${bg.brightness})` : `brightness(${bg.brightness})`
    if (bg.type === 'solid') {
      ctx.fillStyle = cssColor(bg.color)
      ctx.fillRect(0, 0, width, height)
    } else if (bg.type === 'gradient') {
      if (bg.gradient === 'horizontal') {
        const g = ctx.createLinearGradient(0, 0, width, 0)
        g.addColorStop(0, cssColor(bg.color)); g.addColorStop(1, cssColor(bg.endColor))
        ctx.fillStyle = g
      } else {
        const g = ctx.createLinearGradient(0, 0, 0, height)
        g.addColorStop(0, cssColor(bg.color)); g.addColorStop(1, cssColor(bg.endColor))
        ctx.fillStyle = g
      }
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
          const dw = sw * scale, dh = sh * scale
          ctx.drawImage(source as CanvasImageSource, (width - dw) / 2, (height - dh) / 2, dw, dh)
        }
      }
    }
    ctx.restore()
  }

  private keyboardRect(appearance: KeyboardAppearance, width: number, height: number) {
    return {
      x: appearance.x * width, y: appearance.y * height,
      w: appearance.width * width, h: appearance.height * height,
    }
  }

  private keyX(key: KeyGeometry, rect: { x: number; w: number }): number {
    return rect.x + key.left * rect.w
  }

  drawWaterfall(
    ctx: CanvasRenderingContext2D, width: number, height: number, song: ParsedMidi,
    time: number, settings: VisualSettings, assets: StageAssets = {},
  ): void {
    const keys = this.getLayout(settings)
    const keyByPitch = new Map(keys.map((k) => [k.pitch, k]))
    const kb = this.keyboardRect(settings.keyboard, width, height)
    const contactY = kb.y
    const topY = Math.max(height * 0.015, contactY * 0.02)
    const range = Math.max(1, contactY - topY)
    const look = Math.max(0.1, settings.lookAheadSeconds)
    const scale = height / 1080

    this.drawBackground(ctx, width, height, settings.background, assets)

    // Active and hit notes feed the keyboard / contact lighting.
    const active: MidiNoteEvent[] = []
    const recent: MidiNoteEvent[] = []
    const upcoming: MidiNoteEvent[] = []
    const particleLife = settings.particles.lifetime
    for (const note of song.notes) {
      if (note.start <= time && note.end > time) active.push(note)
      if (note.start <= time && time - note.start < particleLife) recent.push(note)
      if (note.start > time && note.start <= time + look) upcoming.push(note)
      if (note.start > time + look) break
    }

    // Waterfall layer. Additive drawing reproduces Trifle's HDR glow feel without needing float textures.
    ctx.save()
    ctx.globalCompositeOperation = settings.glow.enabled ? 'screen' : 'source-over'
    ctx.globalAlpha = settings.note.opacity
    for (const note of song.notes) {
      if (note.end <= time) continue
      if (note.start > time + look) break
      if (note.start < time - Math.max(0, look) && note.end <= time) continue
      const key = keyByPitch.get(note.pitch)
      if (!key) continue
      const x = this.keyX(key, kb)
      const keyW = key.width * kb.w
      const yForTime = (t: number) => contactY - ((t - time) / look) * range
      const bottom = Math.min(contactY, yForTime(note.start))
      const top = Math.max(topY, yForTime(note.end))
      const noteH = bottom - top
      if (noteH <= 0.5 || bottom <= topY) continue
      const pad = key.black ? keyW * 0.12 : keyW * 0.14
      const nx = x + pad
      const nw = Math.max(1, keyW - pad * 2)
      const activeNow = note.start <= time && note.end > time
      const brightness = settings.note.brightness * (activeNow ? 1.35 : 1)
      const color = this.noteColor(note, settings, 1)
      ctx.save()
      ctx.fillStyle = color
      ctx.globalAlpha = Math.max(0, Math.min(1, settings.note.opacity * (activeNow ? 1 : 0.94)))
      if (settings.glow.enabled && settings.glow.intensity > 0) {
        ctx.shadowColor = color
        ctx.shadowBlur = (settings.glow.intensity * 26 + (settings.note.emissionEnabled ? settings.note.emission * 4 : 0)) * scale
      }
      const radius = settings.note.shape === 'rounded'
        ? Math.min(settings.note.cornerRadius * scale, nw / 2, noteH / 2)
        : Math.min(3 * scale, nw / 2, noteH / 2)
      ctx.beginPath()
      ctx.roundRect(nx, top, nw, noteH, radius)
      ctx.fill()
      if (brightness > 1.01) {
        ctx.globalAlpha = Math.min(0.5, (brightness - 1) * 0.5)
        ctx.fillStyle = '#ffffff'
        ctx.fill()
      }
      ctx.restore()
    }
    ctx.restore()

    if (settings.particles.enabled) {
      this.drawParticles(ctx, width, height, kb, contactY, recent, keyByPitch, settings, scale, time)
    }

    this.drawContactLine(ctx, width, contactY, kb, active, settings, scale)
    this.drawKeyboard(ctx, width, height, kb, keys, active, recent, upcoming, upcoming.length ? time : time, settings, scale)
  }

  private drawParticles(
    ctx: CanvasRenderingContext2D, _width: number, _height: number,
    kb: { x: number; y: number; w: number; h: number }, contactY: number,
    recent: MidiNoteEvent[], keyByPitch: Map<number, KeyGeometry>,
    settings: VisualSettings, scale: number, time: number,
  ): void {
    const p = settings.particles
    const countPerNote = Math.max(8, Math.min(128, Math.round(p.amount)))
    const maxNotes = Math.min(recent.length, Math.max(1, Math.floor(3000 / countPerNote)))
    const selected = recent.slice(-maxNotes)
    ctx.save()
    ctx.globalCompositeOperation = p.beam || p.curves ? 'screen' : 'source-over'
    for (let ni = 0; ni < selected.length; ni++) {
      const note = selected[ni]
      const key = keyByPitch.get(note.pitch)
      if (!key) continue
      const age = Math.max(0, Math.min(p.lifetime, time - note.start))
      const baseX = kb.x + (key.left + key.width * 0.5) * kb.w
      const color = this.noteColor(note, settings, 1)
      const seed = note.sourceId ?? (parseInt(note.id.replace(/\D/g, ''), 10) || ni)
      for (let i = 0; i < countPerNote; i++) {
        const r1 = hash01(seed, i, 1), r2 = hash01(seed, i, 2), r3 = hash01(seed, i, 3)
        const life = p.lifetime * (0.55 + r3 * 0.45)
        const t = Math.min(life, age + r1 * 0.02)
        const spread = (r2 - 0.5) * p.lateralSpread * (40 + t * p.speed * 0.3) * scale
        const up = t * p.speed * (1 - p.densityVariation * 0.2) * (0.65 + r1 * 0.65) + Math.sin(t * (2 + p.turbulence * 3) + i) * p.turbulence * 16 * scale
        const x = baseX + spread
        const y = contactY - up * scale * 0.65
        const fade = Math.max(0, 1 - t / life) * p.emission
        const size = p.size * scale * (0.6 + r1 * 0.7)
        ctx.globalAlpha = Math.max(0, Math.min(0.85, fade))
        ctx.fillStyle = color
        if (p.glow > 0) {
          ctx.shadowColor = color
          ctx.shadowBlur = p.glow * p.glowRadius * 4 * scale
        }
        ctx.beginPath()
        ctx.arc(x, y, size * 0.5, 0, Math.PI * 2)
        ctx.fill()
        if (p.curves && r3 < p.curveChance) {
          ctx.globalAlpha *= 0.4 * p.curveStrength
          ctx.lineWidth = Math.max(1, p.curveWidth * p.curveStrength * scale * 0.35)
          ctx.strokeStyle = color
          ctx.beginPath()
          ctx.moveTo(baseX + (r2 - 0.5) * 20 * scale, contactY - (p.curveLength * 20 + r3 * 40) * scale)
          ctx.quadraticCurveTo(x + Math.sin(t * 6 + i) * p.curveDeformation * 18 * scale, y + 26 * scale, x, y)
          ctx.stroke()
        }
      }
    }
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
      const baseHalo = cssColor(line.haloColor, 1)
      const halo = line.haloFollowsLine && line.tintWithNotes && noteColor ? noteColor : baseHalo
      const grad = ctx.createLinearGradient(0, contactY - line.lineWidth * scale * 1.7, 0, contactY + line.lineWidth * scale * 0.7)
      grad.addColorStop(0, 'rgba(0,0,0,0)')
      grad.addColorStop(0.55, halo)
      grad.addColorStop(1, 'rgba(0,0,0,0)')
      ctx.globalAlpha = Math.min(1, (line.haloEmission + boost * 0.35))
      ctx.fillStyle = grad
      ctx.filter = `blur(${Math.max(1, line.lineWidth * 0.22 * scale)}px)`
      ctx.fillRect(x0, contactY - line.lineWidth * scale * 1.7, x1 - x0, line.lineWidth * scale * 2.4)
      ctx.filter = 'none'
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

  private drawKeyboard(
    ctx: CanvasRenderingContext2D, _width: number, _height: number,
    kb: { x: number; y: number; w: number; h: number }, keys: KeyGeometry[],
    active: MidiNoteEvent[], recent: MidiNoteEvent[], upcoming: MidiNoteEvent[], time: number,
    settings: VisualSettings, scale: number,
  ): void {
    const app = settings.keyboard
    const lights = settings.keyboardLights
    const activeByPitch = new Map<number, MidiNoteEvent[]>()
    for (const n of active) activeByPitch.set(n.pitch, [...(activeByPitch.get(n.pitch) ?? []), n])
    const hitByPitch = new Map<number, { note: MidiNoteEvent; age: number }>()
    for (const n of recent) {
      const age = time - n.start
      if (age >= 0 && age < Math.max(lights.hitDecay, lights.releaseDecay) * 4) hitByPitch.set(n.pitch, { note: n, age })
    }
    const nearPitch = new Set<number>()
    for (const n of upcoming) {
      if (n.start - time <= Math.max(0.1, settings.lookAheadSeconds * 0.25)) nearPitch.add(n.pitch)
    }

    const drawKey = (key: KeyGeometry) => {
      const x = this.keyX(key, kb)
      const kw = Math.max(1, key.width * kb.w)
      const base = key.black ? app.blackColor : app.whiteColor
      const c = parseHexColor(base)
      const isActive = activeByPitch.has(key.pitch)
      const hit = hitByPitch.get(key.pitch)
      const lightNote = activeByPitch.get(key.pitch)?.[0] ?? hit?.note
      const hitDecay = hit ? Math.exp(-hit.age / Math.max(0.05, lights.hitDecay)) : 0
      const near = lights.nearEnabled && nearPitch.has(key.pitch) ? 1 : 0
      const activeBoost = isActive && lights.activeNoteEnabled ? lights.activeNoteStrength : 0
      const lightStrength = lights.keyboardEnabled
        ? Math.min(1.8, (isActive && lights.keyLightEnabled ? lights.keyLightStrength : 0) + activeBoost + (lights.hitEnabled ? hitDecay * 0.9 : 0) + near * (lights.nearStrength * 0.3))
        : 0
      let fill = `rgb(${c.r},${c.g},${c.b})`
      if (lightStrength > 0 && lightNote) {
        const lc = parseHexColor(settings.colorMode === 'track'
          ? (settings.trackColors[lightNote.track] ?? TRIFLE_CHANNEL_COLORS[lightNote.track % TRIFLE_CHANNEL_COLORS.length])
          : (settings.channelColors[lightNote.channel] ?? TRIFLE_CHANNEL_COLORS[lightNote.channel % TRIFLE_CHANNEL_COLORS.length]))
        const t = Math.min(0.86, lightStrength * 0.7)
        const mix = (a: number, b: number) => Math.round(a * (1 - t) + b * t)
        fill = `rgb(${mix(c.r, lc.r)},${mix(c.g, lc.g)},${mix(c.b, lc.b)})`
      }
      ctx.save()
      ctx.fillStyle = fill
      ctx.strokeStyle = key.black ? 'rgba(0,0,0,0.65)' : 'rgba(20,30,40,0.45)'
      ctx.lineWidth = Math.max(0.7, 1.1 * scale)
      if (lightStrength > 0.02) {
        ctx.shadowColor = lightNote ? this.noteColor(lightNote, settings, 1) : '#9ad9ff'
        ctx.shadowBlur = (lights.keyboardEmission * 3 + lightStrength * 16) * scale
      }
      const kh = key.black ? kb.h * 0.62 : kb.h
      ctx.beginPath()
      ctx.roundRect(x, kb.y, kw, kh, key.black ? Math.min(3 * scale, kw * 0.18) : Math.min(2 * scale, kw * 0.1))
      ctx.fill()
      ctx.shadowBlur = 0
      ctx.stroke()
      ctx.restore()
    }

    ctx.save()
    for (const key of keys) if (!key.black) drawKey(key)
    for (const key of keys) if (key.black) drawKey(key)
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

