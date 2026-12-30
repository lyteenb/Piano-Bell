import type { ParsedMidi, PianoQuality } from '../types.ts'

export interface PcmStereoChunk {
  left: Float32Array
  right: Float32Array
}

export interface CachedSynthesizedPiano {
  key: string
  quality: PianoQuality
  sampleRate: number
  totalFrames: number
  chunks: PcmStereoChunk[]
  wavBlob: Blob
  createdAt: number
}

const MAX_CACHED_SONGS = 4
const cache = new Map<string, CachedSynthesizedPiano>()
const listeners = new Set<() => void>()
let cacheVersion = 0

function notify(): void {
  cacheVersion += 1
  for (const listener of [...listeners]) listener()
}

export function subscribePianoAudioCache(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getPianoAudioCacheVersion(): number {
  return cacheVersion
}

/** Deterministic fast content hash so identical MIDI content shares cache across page transitions. */
export function songAudioFingerprint(song: ParsedMidi): string {
  const notes = song.notes ?? []
  const pedals = song.pedal ?? []
  let h1 = 2166136261 >>> 0
  let h2 = 16777619 >>> 0
  const mix = (v: number) => {
    const x = Math.round(v * 1000) | 0
    h1 = Math.imul(h1 ^ x, 16777619) >>> 0
    h2 = Math.imul(h2 ^ (x >>> 16) ^ (x & 0xffff), 2246822519) >>> 0
  }
  mix(song.duration || 0)
  mix(notes.length)
  mix(pedals.length)
  const stride = notes.length > 400 ? Math.floor(notes.length / 200) : 1
  for (let i = 0; i < notes.length; i += stride) {
    const n = notes[i]
    mix(n.pitch)
    mix(n.start)
    mix(n.end)
    mix(n.velocity)
  }
  if (notes.length > 0) {
    const last = notes[notes.length - 1]
    mix(last.pitch)
    mix(last.start)
    mix(last.end)
  }
  const pStride = pedals.length > 100 ? Math.floor(pedals.length / 50) : 1
  for (let i = 0; i < pedals.length; i += pStride) {
    const p = pedals[i]
    mix(p.time)
    mix(p.value)
  }
  return `${notes.length}_${pedals.length}_${h1.toString(36)}_${h2.toString(36)}`
}

export function pianoAudioCacheKey(song: ParsedMidi, quality: PianoQuality): string {
  return `${songAudioFingerprint(song)}:${quality}`
}

export function getCachedPianoAudio(song: ParsedMidi, quality: PianoQuality): CachedSynthesizedPiano | null {
  const key = pianoAudioCacheKey(song, quality)
  const hit = cache.get(key)
  if (!hit) return null
  // Refresh LRU order
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

export function hasCachedPianoAudio(song: ParsedMidi | null | undefined, quality: PianoQuality): boolean {
  if (!song || !song.notes.length) return false
  return cache.has(pianoAudioCacheKey(song, quality))
}

export function setCachedPianoAudio(song: ParsedMidi, quality: PianoQuality, entry: Omit<CachedSynthesizedPiano, 'key' | 'quality' | 'createdAt'>): CachedSynthesizedPiano {
  const key = pianoAudioCacheKey(song, quality)
  const full: CachedSynthesizedPiano = {
    ...entry,
    key,
    quality,
    createdAt: Date.now(),
  }
  if (cache.has(key)) cache.delete(key)
  cache.set(key, full)
  while (cache.size > MAX_CACHED_SONGS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
    else break
  }
  notify()
  return full
}

export function clearCachedPianoAudio(): void {
  if (cache.size === 0) return
  cache.clear()
  notify()
}

/** Extract a time window [startSeconds, endSeconds] from cached PCM chunks into stereo Float32Arrays. */
export function sliceCachedPcm(
  cached: CachedSynthesizedPiano,
  startSeconds: number,
  endSeconds: number,
): PcmStereoChunk | null {
  const sr = cached.sampleRate
  const startFrame = Math.max(0, Math.round(startSeconds * sr))
  const endFrame = Math.max(startFrame + 1, Math.round(endSeconds * sr))
  if (startFrame >= cached.totalFrames) return null
  const outLen = endFrame - startFrame
  const left = new Float32Array(outLen)
  const right = new Float32Array(outLen)
  let chunkOffset = 0
  for (const chunk of cached.chunks) {
    const chunkLen = Math.min(chunk.left.length, chunk.right.length)
    const chunkEnd = chunkOffset + chunkLen
    if (chunkEnd > startFrame && chunkOffset < endFrame) {
      const srcStart = Math.max(0, startFrame - chunkOffset)
      const srcEnd = Math.min(chunkLen, endFrame - chunkOffset)
      const dstStart = Math.max(0, chunkOffset - startFrame)
      left.set(chunk.left.subarray(srcStart, srcEnd), dstStart)
      right.set(chunk.right.subarray(srcStart, srcEnd), dstStart)
    }
    chunkOffset = chunkEnd
    if (chunkOffset >= endFrame) break
  }
  return { left, right }
}
