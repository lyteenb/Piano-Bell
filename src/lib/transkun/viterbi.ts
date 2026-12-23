/**
 * The Transkun semi-CRF Viterbi decode (port of AudioClaudio's SemiCrfViterbi.cs): the
 * exported score matrix S -> per-track note intervals. S[e,b,k] scores a note on track k
 * spanning closed frame interval [b,e] (diagonal e==b is a single-frame note); a positive
 * score means "include it". The "no event" (skip) score is provably zero for this model, so
 * it is baked in as zero. Decode returns, per track, the decoded closed intervals in time order.
 */
export interface Interval {
  begin: number
  end: number
}

/**
 * Decode `score` — a flat [T,T,nBatch] row-major matrix where
 * score[e,b,k] = score[(e*T+b)*nBatch+k] — into one interval list per track.
 * `forcedStartPos` (per track, used by segment stitching) forces decoding to resume at a
 * frame; null starts every track at 0.
 */
export function semiCrfDecode(
  score: Float32Array,
  t: number,
  nBatch: number,
  forcedStartPos: Int32Array | null = null
): Interval[][] {
  if (t <= 0) throw new Error(`T must be positive, got ${t}.`)
  if (score.length !== t * t * nBatch) {
    throw new Error(`score has ${score.length} elements, expected ${t * t * nBatch} for [${t},${t},${nBatch}].`)
  }

  const at = (e: number, b: number, k: number) => score[(e * t + b) * nBatch + k]

  const q = new Float32Array(t * nBatch)
  const ptrLen = (t - 1) * nBatch < 0 ? 0 : (t - 1) * nBatch
  const ptr = new Int32Array(ptrLen)

  for (let k = 0; k < nBatch; k++) {
    const d = at(t - 1, t - 1, k)
    q[(t - 1) * nBatch + k] = d > 0 ? d : 0
  }

  const bestRow = new Float32Array(nBatch)
  const selRow = new Int32Array(nBatch)
  for (let i = 1; i < t; i++) {
    const begin = t - i - 1
    const nextRowOffset = (t - i) * nBatch
    for (let k = 0; k < nBatch; k++) {
      bestRow[k] = q[nextRowOffset + k] // skip (selection 0 -> ptr -1); noiseScore === 0
      selRow[k] = 0
    }
    // Cache-friendly loop order: inner loop sweeps k contiguously across score[(e*t+begin)*nBatch+k]
    for (let e = t - i; e < t; e++) {
      const qBase = e * nBatch
      const sBase = (e * t + begin) * nBatch
      const sVal = e - (t - i) + 1 // 1..i
      for (let k = 0; k < nBatch; k++) {
        const cand = q[qBase + k] + score[sBase + k]
        if (cand > bestRow[k]) {
          bestRow[k] = cand
          selRow[k] = sVal
        }
      }
    }
    const ptrBase = (i - 1) * nBatch
    const diagBase = (begin * t + begin) * nBatch
    const qBeginBase = begin * nBatch
    for (let k = 0; k < nBatch; k++) {
      ptr[ptrBase + k] = selRow[k] - 1
      const diag = score[diagBase + k]
      q[qBeginBase + k] = bestRow[k] + (diag > 0 ? diag : 0)
    }
  }

  const result: Interval[][] = []
  for (let k = 0; k < nBatch; k++) {
    let j = forcedStartPos === null ? 0 : forcedStartPos[k]
    const intervals: Interval[] = []
    while (j < t - 1) {
      const curSel = ptr[(t - j - 2) * nBatch + k] // ptr for frame j
      if (at(j, j, k) > 0) {
        intervals.push({ begin: j, end: j }) // a singleton at j
      }
      if (curSel < 0) {
        j += 1 // skip
      } else {
        const e = curSel + j + 1
        intervals.push({ begin: j, end: e })
        j = e
      }
    }

    if (at(t - 1, t - 1, k) > 0) {
      intervals.push({ begin: t - 1, end: t - 1 })
    }

    result.push(intervals)
  }

  return result
}
