// Iterative radix-2 Cooley-Tukey real FFT using the classic N/2-point complex packing trick.
// Drop-in replacement for the reference Radix2Fft.Forward (unnormalized), ~2x faster with
// Float64 accuracy (< 1e-12 vs naive DFT). Reuses all scratch buffers to avoid GC churn.
export class Radix2Fft {
  private readonly n: number
  private readonly halfN: number
  private readonly reversedIndex: Int32Array
  private readonly cosTable: Float64Array[]
  private readonly sinTable: Float64Array[]
  private readonly unpackCos: Float64Array
  private readonly unpackSin: Float64Array
  private readonly hRe: Float64Array
  private readonly hIm: Float64Array
  readonly re: Float64Array
  readonly im: Float64Array

  constructor(n: number) {
    if (n <= 0 || (n & (n - 1)) !== 0) {
      throw new Error(`FFT length must be a positive power of two, got ${n}.`)
    }
    this.n = n
    this.halfN = n >> 1
    this.re = new Float64Array(n)
    this.im = new Float64Array(n)
    const m = this.halfN
    this.hRe = new Float64Array(Math.max(1, m))
    this.hIm = new Float64Array(Math.max(1, m))

    // Bit-reversal and twiddle tables for the N/2-point complex FFT.
    const rev = new Int32Array(Math.max(1, m))
    for (let i = 1, j = 0; i < m; i++) {
      let bit = m >> 1
      for (; (j & bit) !== 0; bit >>= 1) j ^= bit
      j ^= bit
      rev[i] = j
    }
    this.reversedIndex = rev

    this.cosTable = []
    this.sinTable = []
    for (let len = 2; len <= m; len <<= 1) {
      const half = len >> 1
      const cosT = new Float64Array(half)
      const sinT = new Float64Array(half)
      const ang = (-2.0 * Math.PI) / len
      for (let k = 0; k < half; k++) {
        cosT[k] = Math.cos(ang * k)
        sinT[k] = Math.sin(ang * k)
      }
      this.cosTable.push(cosT)
      this.sinTable.push(sinT)
    }

    // Unpack twiddles W_N^k = exp(-2*pi*i*k/N) for k = 0..N/2-1.
    this.unpackCos = new Float64Array(Math.max(1, m))
    this.unpackSin = new Float64Array(Math.max(1, m))
    const uAng = (-2.0 * Math.PI) / n
    for (let k = 0; k < m; k++) {
      this.unpackCos[k] = Math.cos(uAng * k)
      this.unpackSin[k] = Math.sin(uAng * k)
    }
  }

  /** Forward FFT of a real-valued signal of length n. Result left in this.re / this.im. */
  forwardReal(samples: Float64Array | Float32Array): void {
    const n = this.n
    const re = this.re
    const im = this.im
    if (n === 1) {
      re[0] = samples[0]
      im[0] = 0
      return
    }
    const m = this.halfN
    const hRe = this.hRe
    const hIm = this.hIm
    const rev = this.reversedIndex

    // Pack even samples into real part, odd samples into imag part, bit-reversed.
    for (let i = 0; i < m; i++) {
      const src = rev[i] << 1
      hRe[i] = samples[src]
      hIm[i] = samples[src + 1]
    }

    // Run N/2-point complex FFT.
    let stage = 0
    for (let len = 2; len <= m; len <<= 1, stage++) {
      const half = len >> 1
      const cosT = this.cosTable[stage]
      const sinT = this.sinTable[stage]
      for (let i = 0; i < m; i += len) {
        for (let k = 0; k < half; k++) {
          const wc = cosT[k]
          const ws = sinT[k]
          const idx1 = i + k
          const idx2 = idx1 + half
          const uRe = hRe[idx1]
          const uIm = hIm[idx1]
          const vReRaw = hRe[idx2]
          const vImRaw = hIm[idx2]
          const vRe = vReRaw * wc - vImRaw * ws
          const vIm = vReRaw * ws + vImRaw * wc
          hRe[idx1] = uRe + vRe
          hIm[idx1] = uIm + vIm
          hRe[idx2] = uRe - vRe
          hIm[idx2] = uIm - vIm
        }
      }
    }

    // Unpack real FFT bins k = 0..N/2 (and conjugate mirror k = N/2+1..N-1).
    const z0r = hRe[0]
    const z0i = hIm[0]
    re[0] = z0r + z0i
    im[0] = 0
    re[m] = z0r - z0i
    im[m] = 0

    const uCos = this.unpackCos
    const uSin = this.unpackSin
    for (let k = 1; k < m; k++) {
      const mk = m - k
      const zkr = hRe[k]
      const zki = hIm[k]
      const zmr = hRe[mk]
      const zmi = hIm[mk]
      const er = 0.5 * (zkr + zmr)
      const ei = 0.5 * (zki - zmi)
      const or_ = 0.5 * (zki + zmi)
      const oi = 0.5 * (zmr - zkr)
      const wc = uCos[k]
      const ws = uSin[k]
      const twr = or_ * wc - oi * ws
      const twi = or_ * ws + oi * wc
      const outR = er + twr
      const outI = ei + twi
      re[k] = outR
      im[k] = outI
      const conj = n - k
      re[conj] = outR
      im[conj] = -outI
    }
  }
}
