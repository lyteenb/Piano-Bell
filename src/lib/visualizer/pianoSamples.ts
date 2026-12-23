import { useSyncExternalStore } from 'react'
import { getPianoSampleSources } from '../modelSource'
import { DEFAULT_PIANO_QUALITY, type ParsedMidi, type PianoQuality } from '../types'
import {
  chooseVelocityLayer,
  nearestHarmonicRoot,
  nearestPianoRoot,
  nearestReleaseNote,
  normalizePedal,
  pianoHarmonicSampleKey,
  pianoPedalSampleKey,
  pianoReleaseSampleKey,
  pianoVelocitySampleKey,
} from './pianoTimeline'

const PIANO_CACHE_NAME = 'piano-bell-piano-samples-v3'
const PIANO_FAST_SAMPLE_RATE = 32000
const PIANO_HIGH_SAMPLE_RATE = 44100
const PIANO_LOAD_CONCURRENCY = 4
const MANIFEST_FILE = 'manifest.json'

export interface PianoSampleFile {
  file: string
  bytes?: number
}

export interface PianoSampleManifest {
  format: string
  schemaVersion?: number
  instrument?: string
  author?: string
  license?: string
  layers?: number[]
  qualities?: Record<string, number[]>
  velocity: Record<string, Record<string, PianoSampleFile>>
  release: Record<string, PianoSampleFile>
  pedals: Record<string, PianoSampleFile>
  harmonics: Record<string, PianoSampleFile>
}

export type PianoSampleState = 'idle' | 'loading' | 'ready' | 'error'

export interface PianoSampleStatus {
  state: PianoSampleState
  quality: PianoQuality
  loaded: number
  total: number
  bytesLoaded: number
  bytesTotal: number
  cached: number
  signature: string
  error: string | null
  updatedAt: number
}

export interface PianoSampleLoadResult {
  buffer: AudioBuffer
  fromCache: boolean
}

interface PlannedSample {
  key: string
  kind: 'velocity' | 'release' | 'pedal' | 'harmonic'
  file: string
  bytes: number
  root?: number
  layer?: number
}

interface PianoSongPlan {
  signature: string
  quality: PianoQuality
  specs: PlannedSample[]
  keys: string[]
  totalBytes: number
}

interface CachedBytes {
  bytes: ArrayBuffer
  fromCache: boolean
}

const INITIAL_STATUS: PianoSampleStatus = {
  state: 'idle',
  quality: DEFAULT_PIANO_QUALITY,
  loaded: 0,
  total: 0,
  bytesLoaded: 0,
  bytesTotal: 0,
  cached: 0,
  signature: '',
  error: null,
  updatedAt: 0,
}


function isPianoManifest(value: unknown): value is PianoSampleManifest {
  if (!value || typeof value !== 'object') return false
  const manifest = value as Partial<PianoSampleManifest>
  return typeof manifest.format === 'string' && manifest.format.startsWith('piano-bell-salamander-')
    && !!manifest.velocity && typeof manifest.velocity === 'object'
    && !!manifest.release && typeof manifest.release === 'object'
    && !!manifest.pedals && typeof manifest.pedals === 'object'
    && !!manifest.harmonics && typeof manifest.harmonics === 'object'
}

function sampleEntryBytes(entry: PianoSampleFile): number {
  return Number.isFinite(entry.bytes) ? Math.max(0, Number(entry.bytes)) : 0
}

function joinSampleUrl(base: string, file: string): string {
  const safePath = file.split('/').filter(Boolean).map((part) => encodeURIComponent(part)).join('/')
  return `${base}${safePath}`
}

function buildSongPlan(song: ParsedMidi, manifest: PianoSampleManifest, quality: PianoQuality): PianoSongPlan {
  const specs = new Map<string, PlannedSample>()
  const add = (spec: PlannedSample) => { if (!specs.has(spec.key)) specs.set(spec.key, spec) }

  for (const note of song.notes ?? []) {
    if (!Number.isFinite(note.start) || !Number.isFinite(note.end) || note.end <= note.start) continue
    const pitch = Number(note.pitch)
    if (!Number.isFinite(pitch)) continue
    const rounded = Math.round(pitch)
    const root = nearestPianoRoot(rounded)
    const availLayers = Object.keys(manifest.velocity).map(Number).filter(Number.isFinite)
    const choice = chooseVelocityLayer(Number(note.velocity), quality, availLayers)
    const layerInfo = manifest.velocity[String(choice.layer)]?.[String(root)]
    if (!layerInfo) throw new Error(`采样清单缺少力度层 v${choice.layer} 的根音 ${root}`)
    add({ key: pianoVelocitySampleKey(choice.layer, root), kind: 'velocity', file: layerInfo.file, bytes: sampleEntryBytes(layerInfo), root, layer: choice.layer })

    const release = nearestReleaseNote(rounded)
    const releaseInfo = manifest.release[String(release)]
    if (!releaseInfo) throw new Error(`采样清单缺少 MIDI ${release} 的离键采样`)
    add({ key: pianoReleaseSampleKey(release), kind: 'release', file: releaseInfo.file, bytes: sampleEntryBytes(releaseInfo), root: release })

    const harmonicRoot = nearestHarmonicRoot(rounded)
    if (harmonicRoot !== null) {
      const harmonicInfo = manifest.harmonics[String(harmonicRoot)]
      if (!harmonicInfo) throw new Error(`采样清单缺少 MIDI ${harmonicRoot} 的共鸣采样`)
      add({ key: pianoHarmonicSampleKey(harmonicRoot), kind: 'harmonic', file: harmonicInfo.file, bytes: sampleEntryBytes(harmonicInfo), root: harmonicRoot })
    }
  }

  if (normalizePedal(song).length) {
    for (const name of ['down1', 'down2', 'up1', 'up2']) {
      const info = manifest.pedals[name]
      if (!info) throw new Error(`采样清单缺少踏板采样 ${name}`)
      add({ key: pianoPedalSampleKey(name), kind: 'pedal', file: info.file, bytes: sampleEntryBytes(info), root: name.startsWith('down') ? 1 : 0 })
    }
  }

  const ordered = [...specs.values()]
  const keys = ordered.map((spec) => spec.key)
  const packId = `${manifest.format}:${manifest.schemaVersion ?? 1}:${manifest.instrument ?? ''}:${quality}`
  const signature = `${packId}#${[...keys].sort().join('|')}`
  const totalBytes = ordered.reduce((sum, spec) => sum + spec.bytes, 0)
  return { signature, quality, specs: ordered, keys, totalBytes }
}

function limitsForSample(spec: PlannedSample, quality: PianoQuality = 'fast'): { maxSeconds: number; fadeSeconds: number } {
  if (spec.kind === 'velocity') {
    const root = spec.root ?? 60
    if (quality === 'high') {
      if (root <= 45) return { maxSeconds: 18, fadeSeconds: 1.8 }
      if (root <= 69) return { maxSeconds: 14, fadeSeconds: 1.4 }
      return { maxSeconds: 12, fadeSeconds: 1.0 }
    }
    if (root <= 45) return { maxSeconds: 10, fadeSeconds: 1.2 }
    if (root <= 69) return { maxSeconds: 8, fadeSeconds: 0.9 }
    return { maxSeconds: 6, fadeSeconds: 0.6 }
  }
  if (spec.kind === 'release') return { maxSeconds: 1.2, fadeSeconds: 0.02 }
  if (spec.kind === 'harmonic') return { maxSeconds: 2.5, fadeSeconds: 0.1 }
  return spec.key.startsWith('p:down')
    ? { maxSeconds: 3, fadeSeconds: 0.5 }
    : { maxSeconds: 1.2, fadeSeconds: 0.1 }
}

function truncateDecodedBuffer(ctx: OfflineAudioContext, decoded: AudioBuffer, spec: PlannedSample, quality: PianoQuality): AudioBuffer {
  const sampleRate = decoded.sampleRate
  const { maxSeconds, fadeSeconds } = limitsForSample(spec, quality)
  const limitFrames = Math.ceil(maxSeconds * sampleRate)
  const frames = Math.max(1, Math.min(decoded.length, limitFrames))
  const wasTruncated = decoded.length > limitFrames
  const channels = Math.max(1, Math.min(2, decoded.numberOfChannels))
  const output = ctx.createBuffer(channels, frames, sampleRate)
  for (let channel = 0; channel < channels; channel += 1) {
    output.getChannelData(channel).set(decoded.getChannelData(channel).subarray(0, frames))
  }
  const fadeFrames = Math.min(frames, Math.max(2, Math.floor((wasTruncated ? fadeSeconds : Math.min(0.05, fadeSeconds)) * sampleRate)))
  for (let channel = 0; channel < channels; channel += 1) {
    const data = output.getChannelData(channel)
    for (let index = 0; index < fadeFrames; index += 1) {
      const position = frames - fadeFrames + index
      const progress = fadeFrames > 1 ? index / (fadeFrames - 1) : 1
      data[position] *= 0.5 * (1 + Math.cos(Math.PI * progress))
    }
  }
  return output
}

export class PianoSampleBank {
  private manifest: PianoSampleManifest | null = null
  private manifestPromise: Promise<PianoSampleManifest> | null = null
  private cachePromise: Promise<Cache | null> | null = null
  private decodeContext: OfflineAudioContext | null = null
  private decodeSampleRate = PIANO_FAST_SAMPLE_RATE
  private decodedQuality: PianoQuality = DEFAULT_PIANO_QUALITY
  private decoded = new Map<string, AudioBuffer>()
  private inFlight = new Map<string, Promise<PianoSampleLoadResult>>()
  private activeKeys = new Set<string>()
  private listeners = new Set<() => void>()
  private status: PianoSampleStatus = INITIAL_STATUS
  private generation = 0
  private lastPlanSong: ParsedMidi | null = null
  private lastPlanQuality: PianoQuality = DEFAULT_PIANO_QUALITY
  private lastPlan: PianoSongPlan | null = null
  private preparePromise: Promise<PianoSampleStatus> | null = null
  private prepareSongRef: { song: ParsedMidi; quality: PianoQuality } | null = null

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  getStatus = (): PianoSampleStatus => this.status
  getServerStatus = (): PianoSampleStatus => INITIAL_STATUS

  private notify(): void {
    for (const listener of [...this.listeners]) listener()
  }

  private updateStatus(patch: Partial<PianoSampleStatus>): void {
    this.status = { ...this.status, ...patch, updatedAt: Date.now() }
    this.notify()
  }

  private async openCache(): Promise<Cache | null> {
    if (typeof caches === 'undefined') return null
    if (!this.cachePromise) {
      this.cachePromise = caches.open(PIANO_CACHE_NAME).catch(() => null)
    }
    return this.cachePromise
  }

  private getDecodeContext(quality: PianoQuality = this.decodedQuality): OfflineAudioContext {
    if (typeof OfflineAudioContext === 'undefined') throw new Error('当前浏览器不支持离线音频处理')
    const targetRate = quality === 'high' ? PIANO_HIGH_SAMPLE_RATE : PIANO_FAST_SAMPLE_RATE
    if (!this.decodeContext || this.decodeSampleRate !== targetRate) {
      this.decodeSampleRate = targetRate
      this.decodeContext = new OfflineAudioContext(2, 1, targetRate)
    }
    return this.decodeContext
  }

  getAvailableLayers(): number[] | undefined {
    if (!this.manifest?.velocity) return undefined
    const layers = Object.keys(this.manifest.velocity).map(Number).filter(Number.isFinite).sort((a, b) => a - b)
    return layers.length ? layers : undefined
  }

  private async fetchCachedBytes(file: string, contentType: string, preferNetwork = false): Promise<CachedBytes> {
    const sources = getPianoSampleSources()
    const primaryUrl = joinSampleUrl(sources.primary, file)
    const fallbackUrl = joinSampleUrl(sources.fallback, file)
    const cache = await this.openCache()
    const cacheKey = typeof location !== 'undefined' ? new URL(primaryUrl, location.href).href : primaryUrl
    if (cache && !preferNetwork) {
      const cached = await cache.match(cacheKey).catch(() => null)
      if (cached) return { bytes: await cached.arrayBuffer(), fromCache: true }
    }

    let lastError: unknown = null
    const candidates = primaryUrl === fallbackUrl ? [primaryUrl] : [primaryUrl, fallbackUrl]
    for (const candidate of candidates) {
      try {
        // Do not add cache:'no-store' or query-busters here: hf-mirror's redirect/CDN omits CORS headers
        // for those requests. Cache Storage is bypassed above and the Hub's no-store/ETag handles revalidation.
        const response = await fetch(candidate, { mode: 'cors' })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const bytes = await response.arrayBuffer()
        if (cache) {
          try {
            await cache.put(cacheKey, new Response(bytes.slice(0), {
              headers: { 'Content-Type': contentType, 'Content-Length': String(bytes.byteLength) },
            }))
          } catch { /* cache quota / privacy mode: keep decoded result in memory */ }
        }
        return { bytes, fromCache: false }
      } catch (error) {
        lastError = error
      }
    }
    if (cache && preferNetwork) {
      const cached = await cache.match(cacheKey).catch(() => null)
      if (cached) return { bytes: await cached.arrayBuffer(), fromCache: true }
    }
    throw new Error(`钢琴采样加载失败（${file}）：${lastError instanceof Error ? lastError.message : String(lastError)}`)
  }

  private async loadManifest(): Promise<PianoSampleManifest> {
    // Manifests are versioned with the pack and tiny: always revalidate so an old cached v1 manifest
    // cannot permanently hide new layers after an upgrade. Cached bytes are only an offline fallback.
    const cached = await this.fetchCachedBytes(MANIFEST_FILE, 'application/json', true)
    const parsed = JSON.parse(new TextDecoder().decode(cached.bytes)) as unknown
    if (!isPianoManifest(parsed)) throw new Error('钢琴采样 manifest.json 格式无效')
    this.manifest = parsed
    return parsed
  }

  private async getManifest(): Promise<PianoSampleManifest> {
    if (this.manifest) return this.manifest
    if (this.manifestPromise) return this.manifestPromise
    const promise = this.loadManifest()
    this.manifestPromise = promise
    promise.then(
      () => { if (this.manifestPromise === promise) this.manifestPromise = null },
      () => { if (this.manifestPromise === promise) this.manifestPromise = null },
    )
    return promise
  }

  private reloadManifest(): Promise<PianoSampleManifest> {
    this.manifest = null
    this.manifestPromise = null
    return this.getManifest()
  }

  private planForSong(song: ParsedMidi, manifest: PianoSampleManifest, quality: PianoQuality): PianoSongPlan {
    if (this.lastPlanSong === song && this.lastPlanQuality === quality && this.lastPlan) return this.lastPlan
    const plan = buildSongPlan(song, manifest, quality)
    this.lastPlanSong = song
    this.lastPlanQuality = quality
    this.lastPlan = plan
    return plan
  }

  private pruneDecoded(): void {
    for (const key of [...this.decoded.keys()]) {
      if (!this.activeKeys.has(key)) this.decoded.delete(key)
    }
  }

  private async loadOne(spec: PlannedSample, quality: PianoQuality): Promise<PianoSampleLoadResult> {
    const cached = await this.fetchCachedBytes(spec.file, 'audio/ogg')
    const ctx = this.getDecodeContext(quality)
    const decoded = await ctx.decodeAudioData(cached.bytes)
    const buffer = truncateDecodedBuffer(ctx, decoded, spec, quality)
    return { buffer, fromCache: cached.fromCache }
  }

  private async loadSpecs(specs: PlannedSample[], generation: number, quality: PianoQuality): Promise<void> {
    const pending = specs.filter((spec) => !this.decoded.has(spec.key))
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < pending.length) {
        const spec = pending[cursor]
        cursor += 1
        if (generation !== this.generation) return
        if (this.decoded.has(spec.key)) continue
        let promise = this.inFlight.get(spec.key)
        if (!promise) {
          promise = this.loadOne(spec, quality)
          this.inFlight.set(spec.key, promise)
        }
        try {
          const result = await promise
          if (generation === this.generation && this.activeKeys.has(spec.key) && !this.decoded.has(spec.key)) {
            this.decoded.set(spec.key, result.buffer)
            this.updateStatus({
              loaded: this.status.loaded + 1,
              bytesLoaded: Math.min(this.status.bytesTotal, this.status.bytesLoaded + spec.bytes),
              cached: this.status.cached + (result.fromCache ? 1 : 0),
            })
          }
        } finally {
          if (this.inFlight.get(spec.key) === promise) this.inFlight.delete(spec.key)
        }
      }
    }
    const workers = Array.from({ length: Math.min(PIANO_LOAD_CONCURRENCY, Math.max(1, pending.length)) }, worker)
    await Promise.all(workers)
  }

  private async runPrepare(song: ParsedMidi, quality: PianoQuality): Promise<PianoSampleStatus> {
    const generation = ++this.generation
    let previousKeys: Set<string> | null = null
    try {
      const manifest = await this.getManifest()
      if (generation !== this.generation) return this.status
      let plan: PianoSongPlan
      try {
        plan = this.planForSong(song, manifest, quality)
      } catch {
        // A long-lived page may still hold a pre-upgrade manifest; re-fetch it once before failing.
        const refreshed = await this.reloadManifest()
        if (generation !== this.generation) return this.status
        plan = this.planForSong(song, refreshed, quality)
      }
      if (this.decodedQuality !== plan.quality) {
        this.decoded.clear()
        this.inFlight.clear()
        this.decodedQuality = plan.quality
      }
      const alreadyLoaded = plan.specs.filter((spec) => this.decoded.has(spec.key))
      const alreadyBytes = alreadyLoaded.reduce((sum, spec) => sum + spec.bytes, 0)
      if (this.status.state === 'ready' && this.status.signature === plan.signature && alreadyLoaded.length === plan.specs.length) {
        this.activeKeys = new Set(plan.keys)
        this.pruneDecoded()
        return this.status
      }
      // Keep the previously playable layer set decoded while the new one loads, so a live quality switch
      // never drops the look-ahead voices already being scheduled by the active SampledPiano.
      previousKeys = new Set(this.activeKeys)
      this.activeKeys = new Set([...previousKeys, ...plan.keys])
      this.updateStatus({
        state: 'loading',
        quality: plan.quality,
        loaded: alreadyLoaded.length,
        total: plan.specs.length,
        bytesLoaded: alreadyBytes,
        bytesTotal: plan.totalBytes,
        cached: 0,
        signature: plan.signature,
        error: null,
      })
      await this.loadSpecs(plan.specs, generation, plan.quality)
      if (generation !== this.generation) return this.status
      const missing = plan.specs.filter((spec) => !this.decoded.has(spec.key))
      if (missing.length) throw new Error(`钢琴采样缺少 ${missing.length} 个必需文件`)
      this.activeKeys = new Set(plan.keys)
      this.pruneDecoded()
      this.updateStatus({
        state: 'ready',
        quality: plan.quality,
        loaded: plan.specs.length,
        total: plan.specs.length,
        bytesLoaded: plan.totalBytes,
        bytesTotal: plan.totalBytes,
        cached: 0,
        signature: plan.signature,
        error: null,
      })
      return this.status
    } catch (error) {
      if (generation !== this.generation) return this.status
      if (previousKeys) {
        this.activeKeys = previousKeys
        this.pruneDecoded()
      }
      const message = error instanceof Error ? error.message : String(error)
      this.updateStatus({ state: 'error', error: message })
      return this.status
    }
  }

  prepareSong(song: ParsedMidi, quality: PianoQuality = DEFAULT_PIANO_QUALITY): Promise<PianoSampleStatus> {
    if (this.preparePromise && this.prepareSongRef?.song === song && this.prepareSongRef.quality === quality) return this.preparePromise
    this.prepareSongRef = { song, quality }
    const promise = this.runPrepare(song, quality)
    this.preparePromise = promise
    void promise.finally(() => {
      if (this.preparePromise === promise) {
        this.preparePromise = null
        this.prepareSongRef = null
      }
    })
    return promise
  }

  /** Drop decoded samples that the given project/quality no longer needs, without starting new downloads. */
  retainSong(song: ParsedMidi, quality: PianoQuality = DEFAULT_PIANO_QUALITY): void {
    if (!this.manifest) return
    try {
      const plan = this.planForSong(song, this.manifest, quality)
      this.activeKeys = new Set(plan.keys)
      this.pruneDecoded()
    } catch { /* invalid manifest/song: keep current cache until the next prepare */ }
  }

  isReadyFor(song: ParsedMidi, quality: PianoQuality = DEFAULT_PIANO_QUALITY): boolean {
    if (this.status.state !== 'ready' || !this.manifest) return false
    try {
      const plan = this.planForSong(song, this.manifest, quality)
      return plan.signature === this.status.signature && plan.keys.every((key) => this.decoded.has(key))
    } catch {
      return false
    }
  }

  getSample(key: string): AudioBuffer | null {
    return this.decoded.get(key) ?? null
  }

  getSampleCount(): number {
    return this.decoded.size
  }

  async clear(clearCacheStorage = false): Promise<void> {
    this.generation += 1
    this.decoded.clear()
    this.inFlight.clear()
    this.activeKeys.clear()
    this.manifest = null
    this.manifestPromise = null
    this.lastPlanSong = null
    this.lastPlanQuality = DEFAULT_PIANO_QUALITY
    this.lastPlan = null
    this.preparePromise = null
    this.prepareSongRef = null
    if (clearCacheStorage && typeof caches !== 'undefined') {
      try { await caches.delete(PIANO_CACHE_NAME) } catch { /* noop */ }
      this.cachePromise = null
    }
    this.updateStatus({ ...INITIAL_STATUS, updatedAt: Date.now() })
  }
}

export const pianoSampleBank = new PianoSampleBank()

export function usePianoSampleStatus(): PianoSampleStatus {
  return useSyncExternalStore(pianoSampleBank.subscribe, pianoSampleBank.getStatus, pianoSampleBank.getServerStatus)
}
