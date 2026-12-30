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
const memory = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { deviceMemory?: number }).deviceMemory
export const AUDIO_BUDGET = (memory && memory >= 8 ? 192 : 64) * 1024 * 1024
export const SAMPLE_BUDGET = AUDIO_BUDGET * 2
let used = 0
let generation = 0
export function pianoCacheGeneration() { return generation }
function bytes(entry: CachedSynthesizedPiano) {
  return entry.chunks.reduce((sum, c) => sum + c.left.byteLength + c.right.byteLength, entry.wavBlob.size)
}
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
  const number = new Float64Array(1)
  const bits = new Uint32Array(number.buffer)
  const mix = (v: number) => {
    number[0] = v
    for (let i = 0; i < 2; i++) {
      const x = bits[i]
      h1 = Math.imul(h1 ^ x, 16777619) >>> 0
      h2 = Math.imul(h2 ^ (x >>> 16) ^ (x & 0xffff), 2246822519) >>> 0
    }
  }
  mix(song.duration)
  mix(song.endTime ?? song.duration)
  mix(notes.length)
  mix(pedals.length)
  for (const note of notes) {
    mix(note.pitch)
    mix(note.start)
    mix(note.end)
    mix(note.velocity)
  }
  for (const pedal of pedals) {
    mix(pedal.time)
    mix(pedal.value)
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
  const size = bytes(full)
  if (size > AUDIO_BUDGET) return full
  const old = cache.get(key)
  if (old) {
    used -= bytes(old)
    cache.delete(key)
  }
  used += size
  cache.set(key, full)
  while (cache.size > MAX_CACHED_SONGS || used > AUDIO_BUDGET) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) {
      used -= bytes(cache.get(oldest)!)
      cache.delete(oldest)
    }
    else break
  }
  notify()
  return full
}

export function clearCachedPianoAudio(): void {
  generation++
  used = 0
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
