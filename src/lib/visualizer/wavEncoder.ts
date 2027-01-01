/** Encode stereo Float32Array PCM chunks into a 16-bit little-endian RIFF WAVE Blob. */
export function encodeStereoWav16(
  chunks: Array<{ left: Float32Array; right: Float32Array }>,
  sampleRate = 48_000,
): Blob {
  let totalFrames = 0
  for (const chunk of chunks) totalFrames += Math.min(chunk.left.length, chunk.right.length)
  return new Blob([wavHeader(totalFrames, sampleRate), ...chunks.map(encodeWavChunk)], { type: 'audio/wav' })
}

export function wavHeader(totalFrames: number, sampleRate: number) {
  if (totalFrames > (0xffffffff - 36) / 4) throw new Error('音频超过标准 WAV 的 4 GB 上限，请缩短区间。')
  const numChannels = 2
  const bitsPerSample = 16
  const blockAlign = (numChannels * bitsPerSample) >> 3
  const byteRate = sampleRate * blockAlign
  const dataSize = totalFrames * blockAlign
  const header = new ArrayBuffer(44)
  const view = new DataView(header)
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  writeStr(36, 'data')
  view.setUint32(40, dataSize, true)

  return header
}

export function encodeWavPcm16(chunk: { left: Float32Array; right: Float32Array }): Int16Array {
  const frames = Math.min(chunk.left.length, chunk.right.length)
  const pcm = new Int16Array(frames * 2)
  for (let i = 0; i < frames; i++) {
    const l = Math.max(-1, Math.min(1, chunk.left[i]))
    const r = Math.max(-1, Math.min(1, chunk.right[i]))
    pcm[i * 2] = l < 0 ? Math.round(l * 32768) : Math.round(l * 32767)
    pcm[i * 2 + 1] = r < 0 ? Math.round(r * 32768) : Math.round(r * 32767)
  }
  return pcm
}

export function encodeWavChunk(chunk: { left: Float32Array; right: Float32Array }) {
  const pcm = encodeWavPcm16(chunk)
  return new Blob([pcm.buffer as ArrayBuffer])
}
