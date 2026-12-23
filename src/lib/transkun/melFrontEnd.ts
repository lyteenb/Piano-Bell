import type { TranskunBuffers } from './buffers'
import { Radix2Fft } from './fft.ts'

/**
 * The Transkun mel front end (port of AudioClaudio's TranskunMelFrontEnd.cs): mono audio ->
 * featuresBatch [nFrame, nMels, nWindows], the exact input the exported ONNX expects.
 * Reproduces transkun's makeFrame -> per-segment gain-normalize -> six analysis windows ->
 * rfft(norm="ortho") -> power -> mel filterbank -> log-normalize.
 */
export class TranskunMelFrontEnd {
  private readonly buffers: TranskunBuffers
  private readonly fft: Radix2Fft
  private readonly win: number
  private readonly hop: number
  private readonly nMels: number
  private readonly nWindows: number
  private readonly rfftBins: number
  private readonly eps: number
  private readonly logEps: number

  constructor(buffers: TranskunBuffers) {
    this.buffers = buffers
    const p = buffers.params
    this.win = p.windowSize
    this.hop = p.hopSize
    this.nMels = p.nMels
    this.nWindows = p.nWindows
    this.rfftBins = p.rfftBins
    this.eps = p.eps
    this.logEps = Math.log(this.eps)
    this.fft = new Radix2Fft(this.win)
  }

  /**
   * Compute featuresBatch [nFrame, nMels, nWindows] (row-major flat) for one segment.
   * Accepts mono Float32Array or per-channel Float32Array[] matching upstream Transkun v2:
   * global mean/unbiased std across all channels/frames/window, then mean of per-channel
   * power spectra (MelSpectrum(toMono=True)) so stereo bass tails never phase-cancel.
   */
  compute(audio: Float32Array | Float32Array[]): { features: Float32Array; nFrame: number } {
    const { win, hop, nMels, nWindows, rfftBins } = this
    const channelList = Array.isArray(audio) && audio.length > 0 ? audio : [audio as Float32Array]
    const nCh = channelList.length
    const n = channelList[0].length

    // (1) makeFrame: nFrame = ceil(n/hop)+1, half-window left pad, right pad to the last full frame.
    const nFrame = Math.ceil(n / hop) + 1
    const lPad = win >> 1
    const rPad = (nFrame - 1) * hop + (win >> 1) - n
    const paddedLen = lPad + n + rPad
    const paddedChannels: Float64Array[] = new Array(nCh)
    for (let c = 0; c < nCh; c++) {
      const src = channelList[c]
      const dst = new Float64Array(paddedLen)
      const copyLen = Math.min(n, src.length)
      for (let i = 0; i < copyLen; i++) dst[lPad + i] = src[i]
      paddedChannels[c] = dst
    }

    // (2) gain normalization over ALL channels & framed samples (dim=[1,2,3]), unbiased std.
    const count = nCh * nFrame * win
    let sum = 0.0
    for (let c = 0; c < nCh; c++) {
      const padded = paddedChannels[c]
      for (let f = 0; f < nFrame; f++) {
        const b = f * hop
        for (let j = 0; j < win; j++) sum += padded[b + j]
      }
    }
    const mean = sum / count
    let sqSum = 0.0
    for (let c = 0; c < nCh; c++) {
      const padded = paddedChannels[c]
      for (let f = 0; f < nFrame; f++) {
        const b = f * hop
        for (let j = 0; j < win; j++) {
          const d = padded[b + j] - mean
          sqSum += d * d
        }
      }
    }
    const std = Math.sqrt(sqSum / (count - 1)) // torch.std is unbiased by default
    const invStd = 1.0 / (std + 1e-8)

    // (3)-(5) per frame, per window: per-channel ortho rfft -> mean power -> mel -> log-normalize.
    const features = new Float32Array(nFrame * nMels * nWindows)
    const orthoScale = 1.0 / (nCh * win) // mean(|rfft(norm="ortho")|^2) across channels
    const invNegLogEps = 1.0 / -this.logEps
    const melWeights = this.buffers.melWeights
    const melOffsets = this.buffers.melOffsets
    const melFirst = this.buffers.melFirst
    const melLast = this.buffers.melLast
    const buf = new Float64Array(win)
    const power = new Float64Array(rfftBins)

    for (let f = 0; f < nFrame; f++) {
      const b = f * hop
      for (let w = 0; w < nWindows; w++) {
        const window = this.buffers.windows[w]
        power.fill(0)
        for (let c = 0; c < nCh; c++) {
          const padded = paddedChannels[c]
          for (let j = 0; j < win; j++) {
            buf[j] = (padded[b + j] - mean) * invStd * window[j]
          }
          this.fft.forwardReal(buf)
          const re = this.fft.re
          const im = this.fft.im
          for (let k = 0; k < rfftBins; k++) {
            power[k] += re[k] * re[k] + im[k] * im[k]
          }
        }
        for (let k = 0; k < rfftBins; k++) power[k] *= orthoScale

        const rowBase = (f * nMels) * nWindows + w
        for (let m = 0; m < nMels; m++) {
          let acc = 0.0
          const last = melLast[m]
          const firstBin = melFirst[m]
          const wBase = melOffsets[m] - firstBin
          for (let k = firstBin; k <= last; k++) {
            acc += power[k] * melWeights[wBase + k]
          }
          features[rowBase + m * nWindows] = (Math.log(acc + this.eps) - this.logEps) * invNegLogEps
        }
      }
    }

    return { features, nFrame }
  }
}
