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
  /** Legacy float32 chunks (kept optional for tests/compat). */
  chunks: PcmStereoChunk[]
  /** Compact interleaved 16-bit stereo PCM chunks (4 bytes/frame, 3x smaller than float32+WAV). */
  pcm16Chunks?: Int16Array[]
  wavBlob: Blob
  createdAt: number
}

const MAX_CACHED_SONGS = 4
const memory = typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { deviceMemory?: number }).deviceMemory
// 4 bytes/frame compact PCM16: 256 MiB holds ~22 min of 48kHz stereo WAV (both 8-layer & 16-layer of two songs).
export const AUDIO_BUDGET = (memory === undefined ? 192 : memory >= 8 ? 256 : 96) * 1024 * 1024
// Decoded AudioBuffers: 16-layer (~800 MiB) + 8-layer (~200 MiB) must coexist on desktop without evicting each other.
export const SAMPLE_BUDGET = (memory === undefined ? 1024 : memory >= 8 ? 1400 : 384) * 1024 * 1024
let used = 0
let generation = 0
export function pianoCacheGeneration() { return generation }
function bytes(entry: CachedSynthesizedPiano) {
  if (entry.pcm16Chunks && entry.pcm16Chunks.length > 0 && entry.chunks.length === 0) {
    return entry.pcm16Chunks.reduce((sum, c) => sum + c.byteLength, 44)
  }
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

/** Extract a time window [startSeconds, endSeconds] from cached PCM (pcm16 or float32) into stereo Float32Arrays. */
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
  if (cached.pcm16Chunks && cached.pcm16Chunks.length > 0 && cached.chunks.length === 0) {
    let chunkOffset = 0
    for (const pcm of cached.pcm16Chunks) {
      const chunkLen = pcm.length >> 1
      const chunkEnd = chunkOffset + chunkLen
      if (chunkEnd > startFrame && chunkOffset < endFrame) {
        const srcStart = Math.max(0, startFrame - chunkOffset)
        const srcEnd = Math.min(chunkLen, endFrame - chunkOffset)
        const dstStart = Math.max(0, chunkOffset - startFrame)
        for (let i = srcStart, d = dstStart; i < srcEnd; i++, d++) {
          const l = pcm[i * 2]
          const r = pcm[i * 2 + 1]
          left[d] = l < 0 ? l / 32768 : l / 32767
          right[d] = r < 0 ? r / 32768 : r / 32767
        }
      }
      chunkOffset = chunkEnd
      if (chunkOffset >= endFrame) break
    }
    return { left, right }
  }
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
