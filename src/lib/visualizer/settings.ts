export type NoteColorMode = 'channel' | 'track'
export type NoteShape = 'rectangle' | 'rounded'
export type BackgroundType = 'solid' | 'gradient' | 'image' | 'video'
export type BackgroundGradient = 'solid' | 'vertical' | 'horizontal'
export type BackgroundFit = 'contain' | 'cover'
export type ScoreDisplayEffect = 'cursorLine'

export interface KeyboardAppearance {
  x: number
  y: number
  width: number
  height: number
  whiteColor: string
  blackColor: string
}

export interface BackgroundSettings {
  type: BackgroundType
  opacity: number
  brightness: number
  blur: number
  color: string
  imageName: string
  video: {
    name: string
    previewHeight: number
    previewFps: number
    loop: boolean
    offsetSeconds: number
  }
  fit: BackgroundFit
  gradient: BackgroundGradient
  endColor: string
}

export interface NoteAppearance {
  shape: NoteShape
  cornerRadius: number
  opacity: number
  brightness: number
  emission: number
  emissionEnabled: boolean
}

export interface GlowSettings {
  enabled: boolean
  intensity: number
}

export interface KeyboardLightSettings {
  keyboardEnabled: boolean
  hitEnabled: boolean
  nearEnabled: boolean
  keyLightEnabled: boolean
  keyboardEmission: number
  hitEmission: number
  hitDecay: number
  releaseDecay: number
  nearStrength: number
  nearDistance: number
  activeNoteEnabled: boolean
  activeNoteStrength: number
  keyLightStrength: number
  keyLightRadius: number
}

export interface ContactLineSettings {
  lineEnabled: boolean
  haloEnabled: boolean
  haloEmission: number
  lineColor: string
  haloColor: string
  haloFollowsLine: boolean
  tintWithNotes: boolean
  lineContactBoost: number
  lineEmission: number
  lineWidth: number
  lineWave: number
  lineCoreWidth: number
}

export interface ParticleSettings {
  enabled: boolean
  amount: number
  lifetime: number
  speed: number
  size: number
  emission: number
  turbulence: number
  beam: boolean
  curves: boolean
  glow: number
  glowRadius: number
  flowStrength: number
  densityVariation: number
  curveLength: number
  curveStrength: number
  curveWidth: number
  lateralSpread: number
  curveDeformation: number
  curveChance: number
  curveEmission: number
  curveGlow: number
}

export interface ScoreSettings {
  enabled: boolean
  displayEffect: ScoreDisplayEffect
  width: number
  y: number
  removeBackground: boolean
  mainColor: string
  brightness: number
  cursorColor: string
  cursorBrightness: number
  measuresPerPage?: number
  zoom?: number
  showMeasureNumbers?: boolean
  autoPageTurn?: boolean
}

export interface AudioSettings {
  /** Legacy mirror of `audioSource === 'original'`; playback uses the project-level `audioSource` field. */
  enabled: boolean
  offsetSeconds: number
}

export interface VisualSettings {
  effectControlsVersion: 2
  firstPitch: number
  lastPitch: number
  lookAheadSeconds: number
  colorMode: NoteColorMode
  channelColors: Record<number, string>
  trackColors: Record<number, string>
  keyboard: KeyboardAppearance
  background: BackgroundSettings
  note: NoteAppearance
  glow: GlowSettings
  keyboardLights: KeyboardLightSettings
  contactLine: ContactLineSettings
  particles: ParticleSettings
  score: ScoreSettings
  audio: AudioSettings
  scoreMeasureOffset: number
}

export interface ExportSettings {
  startSeconds: number
  endSeconds: number
  width: number
  height: number
  fps: number
  encoder: 'h264' | 'h265' | 'vp9' | 'av1'
  crf: number
  preset: 'ultrafast' | 'superfast' | 'veryfast' | 'faster' | 'fast' | 'medium' | 'slow' | 'slower' | 'veryslow'
  audioBitrateKbps: 128 | 192 | 256 | 320
}

export const TRIFLE_CHANNEL_COLORS: string[] = [
  '69d2ffff', 'ff89b7ff', 'ffc76bff', '8ce1b0ff', 'b99dffff', '66e2dcff', 'ffa38cff', 'd6e58bff',
  '92b8ffff', 'ed9ae5ff', 'deb987ff', '9ed1a3ff', '9c9ae9ff', '78cbd6ff', 'e5a19bff', 'bdd7a8ff',
]

export const DEFAULT_VISUAL_SETTINGS: VisualSettings = {
  effectControlsVersion: 2,
  firstPitch: 21,
  lastPitch: 108,
  lookAheadSeconds: 6,
  colorMode: 'channel',
  channelColors: Object.fromEntries(TRIFLE_CHANNEL_COLORS.map((c, i) => [i, c])),
  trackColors: {},
  keyboard: {
    x: 0,
    y: 900 / 1080,
    width: 1,
    height: 180 / 1080,
    whiteColor: 'e8e9e6ff',
    blackColor: '202329ff',
  },
  background: {
    type: 'gradient',
    opacity: 1,
    brightness: 1,
    blur: 0,
    color: '0b1320ff',
    imageName: '',
    video: { name: '', previewHeight: 720, previewFps: 30, loop: true, offsetSeconds: 0 },
    fit: 'contain',
    gradient: 'vertical',
    endColor: '203551ff',
  },
  note: { shape: 'rectangle', cornerRadius: 6, opacity: 1, brightness: 1, emission: 0, emissionEnabled: true },
  glow: { enabled: true, intensity: 0.9 },
  keyboardLights: {
    keyboardEnabled: true, hitEnabled: true, nearEnabled: true, keyLightEnabled: true,
    keyboardEmission: 0, hitEmission: 0, hitDecay: 0.3, releaseDecay: 0.22,
    nearStrength: 0, nearDistance: 140, activeNoteEnabled: false, activeNoteStrength: 0.8,
    keyLightStrength: 0.9, keyLightRadius: 2.5,
  },
  contactLine: {
    lineEnabled: true, haloEnabled: true, haloEmission: 0.4, lineColor: '769eadff', haloColor: '769eadff',
    haloFollowsLine: true, tintWithNotes: true, lineContactBoost: 0.8, lineEmission: 0.4,
    lineWidth: 18, lineWave: 1.8, lineCoreWidth: 3.5,
  },
  particles: {
    enabled: false, amount: 40, lifetime: 1.6, speed: 180, size: 4.8, emission: 1, turbulence: 0.45,
    beam: false, curves: false, glow: 0.85, glowRadius: 2.4, flowStrength: 1, densityVariation: 0.85,
    curveLength: 0.65, curveStrength: 0.7, curveWidth: 6, lateralSpread: 1, curveDeformation: 0.5,
    curveChance: 0.55, curveEmission: 1, curveGlow: 0.85,
  },
  score: {
    enabled: true, displayEffect: 'cursorLine', width: 1, y: 0.07, removeBackground: false,
    mainColor: 'ffffffff', brightness: 1, cursorColor: '00a8cfff', cursorBrightness: 1,
    measuresPerPage: 16, zoom: 0.9, showMeasureNumbers: true, autoPageTurn: true,
  },
  audio: { enabled: false, offsetSeconds: 0 },
  scoreMeasureOffset: 0,
}

export const DEFAULT_EXPORT_SETTINGS: ExportSettings = {
  startSeconds: 0,
  endSeconds: 10,
  width: 1920,
  height: 1080,
  fps: 30,
  encoder: 'h264',
  crf: 18,
  preset: 'fast',
  audioBitrateKbps: 192,
}

export function cloneSettings<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function mergeSettings(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    const current = target[key]
    if (isRecord(value) && isRecord(current)) mergeSettings(current, value)
    else if (value !== undefined) target[key] = value
  }
}

/** Restore a saved visual profile while enforcing the current full-bleed keyboard layout. */
export function normalizeVisualSettings(saved?: Record<string, unknown> | Partial<VisualSettings> | null): VisualSettings {
  const visual = cloneSettings(DEFAULT_VISUAL_SETTINGS)
  if (isRecord(saved)) mergeSettings(visual as unknown as Record<string, unknown>, saved as Record<string, unknown>)
  visual.effectControlsVersion = 2
  visual.keyboard.x = 0
  visual.keyboard.width = 1
  visual.score.displayEffect = 'cursorLine'
  return visual
}

export function parseHexColor(hex: string): { r: number; g: number; b: number; a: number } {
  const clean = hex.replace('#', '').trim()
  const six = clean.length >= 6 ? clean.slice(0, 6) : 'ffffff'
  const alpha = clean.length === 8 ? parseInt(clean.slice(6, 8), 16) / 255 : 1
  return {
    r: parseInt(six.slice(0, 2), 16) || 0,
    g: parseInt(six.slice(2, 4), 16) || 0,
    b: parseInt(six.slice(4, 6), 16) || 0,
    a: Number.isFinite(alpha) ? alpha : 1,
  }
}

export function cssColor(hex: string, alpha = 1): string {
  const c = parseHexColor(hex)
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${Math.max(0, Math.min(1, c.a * alpha))})`
}

export function toHexInput(hex: string): string {
  const c = parseHexColor(hex)
  const two = (n: number) => Math.round(n).toString(16).padStart(2, '0')
  return `#${two(c.r)}${two(c.g)}${two(c.b)}`
}

export function fromHexInput(value: string, alpha = 255): string {
  const clean = value.replace('#', '').slice(0, 6)
  return `${clean}${alpha.toString(16).padStart(2, '0')}`
}
