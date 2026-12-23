/// <reference lib="webworker" />
import * as ort from 'onnxruntime-web/webgpu'
import vocabulary from '../lib/duet/vocabulary.json'
import {
  buildWindow,
  dataFromNotes,
  DUET_CORE_SECONDS,
  DUET_MAX_NOTES,
  type DuetWindowBatch,
} from '../lib/duet/features'
import { fetchRangeFile, fetchWithProgress, RangeNotSupportedError, withTrailingSlash } from '../lib/modelSource'
import type { DuetFrame, DuetRecord, MidiNoteEvent } from '../lib/types'

declare const self: DedicatedWorkerGlobalScope

ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/'
ort.env.wasm.simd = true
ort.env.wasm.numThreads = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated ? 4 : 1

const SIZES = [512, 64, 166, 345, 2, 155, 64, 7, 15, 16, 2] as const
const BAR_OFFSET = 256
const TAU = 0.02
const FRACTIONS = vocabulary.fraction_ticks
const BAR_LENGTH_TICKS = vocabulary.bar_length_ticks

interface Sessions {
  encoder: ort.InferenceSession
  step: ort.InferenceSession
  base: string
}
let cached: Sessions | null = null

function argmax(values: ArrayLike<number>, length: number, offset = 0): number {
  let best = 0
  let bestValue = values[offset]
  for (let i = 1; i < length; i++) {
    const v = values[offset + i]
    if (v > bestValue) {
      bestValue = v
      best = i
    }
  }
  return best
}

function constrain(logits: Float32Array[], anchor: number): number[] {
  const row = new Array<number>(11).fill(0)
  // Head 0: bar index >= 0 (scan without cloning)
  const h0 = logits[0]
  let best0 = -Infinity, idx0 = 0
  for (let i = 0; i < SIZES[0]; i++) {
    if (i - BAR_OFFSET + anchor < 0) continue
    if (h0[i] > best0) { best0 = h0[i]; idx0 = i }
  }
  row[0] = idx0
  // Head 5: bar length > 0
  const h5 = logits[5]
  let best5 = -Infinity, idx5 = 0
  for (let i = 0; i < SIZES[5]; i++) {
    if (BAR_LENGTH_TICKS[i] <= 0) continue
    if (h5[i] > best5) { best5 = h5[i]; idx5 = i }
  }
  row[5] = idx5
  const lengthTicks = BAR_LENGTH_TICKS[idx5]
  const h1 = logits[1], h2 = logits[2]
  let bestOnset = -Infinity, bestIndex = 0
  const nFractions = FRACTIONS.length
  for (let quarter = 0; quarter < 64; quarter++) {
    const baseTick = quarter * 480
    if (baseTick >= lengthTicks) break
    const qScore = h1[quarter]
    for (let f = 0; f < nFractions; f++) {
      if (baseTick + FRACTIONS[f] >= lengthTicks) break
      const score = qScore + h2[f]
      if (score > bestOnset) {
        bestOnset = score
        bestIndex = quarter * nFractions + f
      }
    }
  }
  row[1] = Math.floor(bestIndex / nFractions)
  row[2] = bestIndex % nFractions
  row[10] = argmax(logits[10], SIZES[10])
  if (row[10]) {
    row[3] = 0
  } else {
    const h3 = logits[3]
    let best3 = h3[1], idx3 = 1
    for (let i = 2; i < SIZES[3]; i++) {
      if (h3[i] > best3) { best3 = h3[i]; idx3 = i }
    }
    row[3] = idx3
  }
  row[4] = argmax(logits[4], SIZES[4])
  row[6] = argmax(logits[6], SIZES[6])
  row[7] = argmax(logits[7], SIZES[7])
  row[8] = argmax(logits[8], SIZES[8])
  row[9] = argmax(logits[9], SIZES[9])
  return row
}

function tensor(name: string, value: Float32Array | BigInt64Array | Uint8Array, dims: number[]): ort.Tensor {
  if (name === 'int64') return new ort.Tensor('int64', value as BigInt64Array, dims)
  if (name === 'bool') return new ort.Tensor('bool', value as Uint8Array, dims)
  return new ort.Tensor('float32', value as Float32Array, dims)
}

async function loadSessions(base: string, emit: (progress: Record<string, unknown>) => void): Promise<Sessions> {
  const root = withTrailingSlash(base)
  if (cached && cached.base === root) return cached
  emit({ stage: 'models', progress: 0.01, message: '读取 DuET 模型清单' })
  const manifestRes = await fetch(root + 'manifest.json', { cache: 'no-cache' })
  if (!manifestRes.ok) throw new Error(`DuET 模型清单下载失败（HTTP ${manifestRes.status}）`)
  const manifest = (await manifestRes.json()) as {
    weights_sha256?: string
    files?: Array<{ file: string; bytes?: number; sha256?: string; chunks?: Array<{ file: string; bytes: number }> }>
  }
  const files = manifest.files
  if (!files?.length) throw new Error('DuET 模型清单为空。')
  const cacheVersion = manifest.weights_sha256 || 'duet-epoch83-v1'
  const totalBytes = Math.max(1, files.reduce((sum, f) => sum + Number(f.bytes ?? 0), 0))
  let completed = 0
  const buffers: Uint8Array[] = []
  const warn = (message: string) => emit({ stage: 'models', progress: 0.02 + (completed / totalBytes) * 0.28, message })
  const report = (file: string, extra = '') => (loaded: number, total: number | null | undefined) => {
    const chunkTotal = total ?? Number(files.find((f) => f.file === file)?.bytes ?? totalBytes)
    const p = (completed + Math.min(loaded, Number(chunkTotal))) / totalBytes
    emit({
      stage: 'models', progress: 0.02 + p * 0.28,
      message: `模型 ${file}${extra} · ${(p * 100).toFixed(0)}%`,
    })
  }
  for (const file of files) {
    const fileVersion = file.sha256 ? file.sha256.slice(0, 16) : cacheVersion
    const chunks = file.chunks
    if (chunks?.length) {
      const target = new Uint8Array(Number(file.bytes ?? chunks.reduce((n, c) => n + c.bytes, 0)))
      const offsets = new Array<number>(chunks.length)
      let running = 0
      for (let ci = 0; ci < chunks.length; ci++) {
        offsets[ci] = running
        running += Number(chunks[ci].bytes ?? 0)
      }
      let nextChunk = 0
      const workers = Array.from({ length: Math.min(4, chunks.length) }, async () => {
        while (true) {
          const ci = nextChunk++
          if (ci >= chunks.length) return
          const chunk = chunks[ci]
          const data = await fetchWithProgress(
            root + chunk.file, report(file.file, ` · 分片 ${ci + 1}/${chunks.length}`), undefined, true,
            `duet/${fileVersion}/${file.file}/${chunk.file}`, warn,
          )
          target.set(new Uint8Array(data), offsets[ci])
          completed += data.byteLength
        }
      })
      await Promise.all(workers)
      buffers.push(target)
    } else {
      const bytes = Number(file.bytes ?? 0)
      if (bytes > 0) {
        try {
          const ranged = await fetchRangeFile(root + file.file, bytes, {
            cacheKeyBase: `duet/${fileVersion}/${file.file}`,
            onProgress: report(file.file),
            onCacheWarning: warn,
          })
          buffers.push(ranged.buffer)
          completed += bytes
        } catch (error) {
          if (!(error instanceof RangeNotSupportedError)) throw error
          const data = await fetchWithProgress(root + file.file, report(file.file), undefined, true, `duet/${fileVersion}/${file.file}`, warn)
          buffers.push(new Uint8Array(data))
          completed += data.byteLength
        }
      } else {
        const data = await fetchWithProgress(root + file.file, report(file.file), undefined, true, `duet/${fileVersion}/${file.file}`, warn)
        buffers.push(new Uint8Array(data))
        completed += data.byteLength
      }
    }
  }
  const [encoderBytes, stepBytes] = buffers
  if (!encoderBytes || !stepBytes) throw new Error('DuET 模型包不完整。')
  // ORT WebGPU currently introduces severe FP32 numerical drift in duet-encoder.onnx
  // (up to ~4.0 on memory_frame / ~0.96 on beat_probs), causing wrong durations and bar drift.
  // WASM SIMD FP32 is bit-accurate with PyTorch / author's Space and runs duet-step ~5.6x faster.
  const wasmOpts: ort.InferenceSession.SessionOptions = {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
    enableMemPattern: true,
  }
  emit({ stage: 'models', progress: 0.31, message: '初始化 DuET FP32 编码器（WASM SIMD）' })
  const encoder = await ort.InferenceSession.create(encoderBytes, wasmOpts)
  emit({ stage: 'models', progress: 0.34, message: '初始化 DuET FP32 推理器（WASM SIMD）' })
  const step = await ort.InferenceSession.create(stepBytes, wasmOpts)
  cached = { encoder, step, base: root }
  return cached
}

function makeConstants(batch: DuetWindowBatch) {
  const ln = batch.ids.length
  const nm = ln + 1
  const fm = batch.numFrames + 1
  const kNote = new Float32Array(nm * 3)
  const qNote = new Float32Array(ln * 3)
  for (let i = 0; i < ln; i++) {
    const time = batch.note_onset_rel[i]
    const pitchCoord = Number(batch.note_pitch[i]) - 60
    const visible = batch.note_mask[i] ? 1 : 0
    const row = i * 3
    qNote[row] = time
    qNote[row + 1] = visible ? pitchCoord : 0
    qNote[row + 2] = visible
    kNote[row] = time
    kNote[row + 1] = visible ? pitchCoord : 0
    kNote[row + 2] = visible
  }
  // Null memory row at the end is [0, 0, 0] (already zero-initialized).
  const kFrame = new Float32Array(fm)
  for (let i = 0; i < batch.numFrames; i++) kFrame[i] = batch.frame_times_rel[i] / TAU
  return { qNote, kNote, kFrame, nm, fm }
}

async function decodeWindow(
  sessions: Sessions,
  batch: DuetWindowBatch,
  prefixRows: number[][],
  anchor: number,
  onNote: (done: number, total: number) => void,
): Promise<{ rows: number[][]; beat: Float32Array; phase: Float32Array }> {
  const encFeeds: Record<string, ort.Tensor> = {
    roll: tensor('float32', batch.roll, [1, 354, batch.numFrames]),
    frame_times_rel: tensor('float32', batch.frame_times_rel, [1, batch.numFrames]),
    note_pitch: tensor('int64', batch.note_pitch, [1, batch.ids.length]),
    note_onset_rel: tensor('float32', batch.note_onset_rel, [1, batch.ids.length]),
    note_duration_sec: tensor('float32', batch.note_duration_sec, [1, batch.ids.length]),
    note_velocity: tensor('float32', batch.note_velocity, [1, batch.ids.length]),
    frame_valid: tensor('bool', batch.frame_valid, [1, batch.numFrames]),
    note_mask: tensor('bool', batch.note_mask, [1, batch.ids.length]),
    note_masked: tensor('bool', batch.note_masked, [1, batch.ids.length]),
    note_is_context: tensor('int64', batch.note_is_context, [1, batch.ids.length]),
    frame_is_context: tensor('int64', batch.frame_is_context, [1, batch.numFrames]),
  }
  const disposeTensor = (t: ort.Tensor | undefined) => {
    try { (t as any)?.dispose?.() } catch { /* noop */ }
  }
  const encOut = await sessions.encoder.run(encFeeds)
  // Encoder inputs are no longer needed once encoder finishes
  for (const t of Object.values(encFeeds)) disposeTensor(t)
  const beat = new Float32Array(encOut.beat_probs.data as Float32Array)
  const phase = new Float32Array(encOut.phase.data as Float32Array)
  disposeTensor(encOut.beat_probs)
  disposeTensor(encOut.phase)

  const c = makeConstants(batch)
  const memoryNote = encOut.memory_note
  const memoryFrame = encOut.memory_frame
  const validNote = encOut.valid_note
  const validFrame = encOut.valid_frame
  const crossCache: Record<string, ort.Tensor> = {}
  for (let i = 0; i < 8; i++) {
    crossCache[`cross_k${i}`] = encOut[`cross_k${i}`]
    crossCache[`cross_v${i}`] = encOut[`cross_v${i}`]
  }
  const kNote = tensor('float32', c.kNote, [1, c.nm, 3])
  const kFrame = tensor('float32', c.kFrame, [1, c.fm])
  const selfCache: Record<string, ort.Tensor> = {}
  for (let i = 0; i < 8; i++) {
    selfCache[`self_k${i}`] = tensor('float32', new Float32Array(0), [1, 8, 0, 64])
    selfCache[`self_v${i}`] = tensor('float32', new Float32Array(0), [1, 8, 0, 64])
  }
  const idsBuf = new BigInt64Array(11)
  const tokKnownBuf = new Uint8Array(11)
  const ctxNoteBuf = new Uint8Array(1)
  const firstStepBuf = new Uint8Array(1)
  const pitchIdBuf = new BigInt64Array(1)
  const pitchValidBuf = new Uint8Array(1)
  const qFrameBuf = new Float32Array(1)
  const selfPosBuf = new Float32Array(1)
  const rows: number[][] = []
  const known: boolean[][] = []
  const n = batch.ids.length
  const prefixLen = prefixRows.length
  let lastProgressAt = 0
  const feeds: Record<string, ort.Tensor> = {
    memory_note: memoryNote, memory_frame: memoryFrame,
    valid_note: validNote, valid_frame: validFrame,
    k_note: kNote, k_frame: kFrame,
    ...selfCache, ...crossCache,
  }
  const logitsBuf = new Array<Float32Array>(11)
  const readFloat32 = async (t: ort.Tensor): Promise<Float32Array> => {
    if (t.location === 'cpu') return t.data as Float32Array
    return (await t.getData()) as Float32Array
  }
  try {
    for (let i = 0; i < n; i++) {
      const previous = i === 0 ? null : rows[i - 1]
      const prevKnown = i === 0 ? null : known[i - 1]
      for (let k = 0; k < 11; k++) {
        idsBuf[k] = BigInt(previous ? (previous[k] ?? 0) : 0)
        tokKnownBuf[k] = prevKnown && prevKnown[k] ? 1 : 0
      }
      const pitchRaw = Number(batch.note_pitch[i])
      const masked = batch.note_masked[i] !== 0
      const valid = batch.note_mask[i] !== 0
      const pitchId = masked ? 128 : (valid ? Math.max(0, Math.min(127, pitchRaw)) : 0)
      const isPrefix = i < prefixLen
      ctxNoteBuf[0] = isPrefix ? 1 : 0
      firstStepBuf[0] = i === 0 ? 1 : 0
      pitchIdBuf[0] = BigInt(pitchId)
      pitchValidBuf[0] = valid ? 1 : 0
      qFrameBuf[0] = batch.note_onset_rel[i] / TAU
      selfPosBuf[0] = i
      const tokenIdsT = tensor('int64', idsBuf, [1, 11])
      const tokenKnownT = tensor('bool', tokKnownBuf, [1, 11])
      const ctxNoteT = tensor('bool', ctxNoteBuf, [1, 1])
      const firstStepT = tensor('bool', firstStepBuf, [1, 1])
      const pitchIdT = tensor('int64', pitchIdBuf, [1, 1])
      const pitchValidT = tensor('bool', pitchValidBuf, [1, 1])
      const qNoteT = tensor('float32', c.qNote.subarray(i * 3, i * 3 + 3), [1, 1, 3])
      const qFrameT = tensor('float32', qFrameBuf, [1, 1])
      const selfPosT = tensor('float32', selfPosBuf, [1, 1])
      feeds.token_ids = tokenIdsT
      feeds.token_known = tokenKnownT
      feeds.context_note = ctxNoteT
      feeds.first_step = firstStepT
      feeds.pitch_id = pitchIdT
      feeds.pitch_valid = pitchValidT
      feeds.q_note = qNoteT
      feeds.q_frame = qFrameT
      feeds.self_pos = selfPosT
      const out = await sessions.step.run(feeds)
      disposeTensor(tokenIdsT); disposeTensor(tokenKnownT); disposeTensor(ctxNoteT); disposeTensor(firstStepT)
      disposeTensor(pitchIdT); disposeTensor(pitchValidT); disposeTensor(qNoteT); disposeTensor(qFrameT); disposeTensor(selfPosT)
      let row: number[]
      if (isPrefix) {
        row = [...prefixRows[i]]
      } else {
        for (let k = 0; k < 11; k++) logitsBuf[k] = await readFloat32(out[`logits${k}`])
        row = constrain(logitsBuf, anchor)
      }
      for (let k = 0; k < 11; k++) disposeTensor(out[`logits${k}`])
      for (let k = 0; k < 8; k++) {
        const oldK = selfCache[`self_k${k}`]
        const oldV = selfCache[`self_v${k}`]
        const nextK = out[`new_self_k${k}`]
        const nextV = out[`new_self_v${k}`]
        selfCache[`self_k${k}`] = nextK
        selfCache[`self_v${k}`] = nextV
        feeds[`self_k${k}`] = nextK
        feeds[`self_v${k}`] = nextV
        disposeTensor(oldK)
        disposeTensor(oldV)
      }
      rows.push(row)
      known.push(new Array(11).fill(true))
      const now = performance.now()
      if (i === 0 || i === n - 1 || now - lastProgressAt >= 100) {
        lastProgressAt = now
        onNote(i + 1, n)
      }
    }
  } finally {
    disposeTensor(memoryNote); disposeTensor(memoryFrame); disposeTensor(validNote); disposeTensor(validFrame)
    disposeTensor(kNote); disposeTensor(kFrame)
    for (let k = 0; k < 8; k++) {
      disposeTensor(selfCache[`self_k${k}`]); disposeTensor(selfCache[`self_v${k}`])
      disposeTensor(crossCache[`cross_k${k}`]); disposeTensor(crossCache[`cross_v${k}`])
    }
  }
  return { rows, beat, phase }
}

async function runDuet(
  sessions: Sessions,
  notes: MidiNoteEvent[],
  pedal: Array<{ time: number; value: number }>,
  duration: number,
  emit: (progress: Record<string, unknown>) => void,
) {
  const ordered = [...notes].sort((a, b) => a.start - b.start || a.track - b.track || a.pitch - b.pitch)
  const data = dataFromNotes(ordered, pedal, duration)
  const records: DuetRecord[] = []
  const committed = new Map<number, DuetRecord>()
  const frames: DuetFrame[] = []
  const endOnset = Math.max(...data.onset)
  const starts: number[] = []
  for (let s = 0; s < endOnset + DUET_CORE_SECONDS; s += DUET_CORE_SECONDS) starts.push(s)
  let totalOwned = 0
  for (const start of starts) {
    for (let i = 0; i < data.onset.length; i++) if (data.onset[i] >= start && data.onset[i] < start + DUET_CORE_SECONDS) totalOwned++
  }
  let notesDone = 0
  for (let index = 0; index < starts.length; index++) {
    const start = starts[index]
    const newIds: number[] = []
    for (let i = 0; i < data.onset.length; i++) if (data.onset[i] >= start && data.onset[i] < start + DUET_CORE_SECONDS) newIds.push(i)
    if (!newIds.length) continue
    const batch = buildWindow(data, start)
    const history = batch.ids.filter((i) => data.onset[i] < start)
    if (history.some((i) => !committed.has(i))) throw new Error('Missing generated history note.')
    const anchor = history.length
      ? Math.min(...history.map((i) => committed.get(i)!.bar))
      : (records.length ? Math.max(...records.map((r) => r.bar)) : 0)
    const owned = batch.ids.filter((i) => data.onset[i] >= start)
    if (owned.length !== newIds.length || owned.some((id) => !newIds.includes(id))) {
      throw new Error('Window lost input note ownership.')
    }
    if (batch.ids.length > DUET_MAX_NOTES) {
      throw new Error(`Window ${index} exceeds the ${DUET_MAX_NOTES}-note limit; no notes were truncated.`)
    }
    const prefix = history.map((i) => {
      const item = committed.get(i)!
      const row = [...item.row]
      row[0] = item.bar - anchor + BAR_OFFSET
      if (row[0] < 0 || row[0] >= SIZES[0]) throw new Error('History exceeds relative bar vocabulary.')
      return row
    })
    emit({
      stage: 'decode', progress: 0.36 + (notesDone / Math.max(1, totalOwned)) * 0.55,
      window: index + 1, windows: starts.length, message: `DuET 窗口 ${index + 1}/${starts.length} · 编码 ${batch.ids.length} 个音符`,
    })
    const decoded = await decodeWindow(sessions, batch, prefix, anchor, (done, total) => {
      emit({
        stage: 'decode', progress: 0.36 + ((notesDone + (done / Math.max(1, total)) * owned.length) / Math.max(1, totalOwned)) * 0.55,
        window: index + 1, windows: starts.length, message: `DuET 推理 · 窗口 ${index + 1}/${starts.length} · ${done}/${total}`,
      })
    })
    const rows = decoded.rows
    const beat = decoded.beat
    const phase = decoded.phase
    for (let i = 0; i < batch.numFrames; i++) {
      const time = Math.round((batch.left + i / 50) * 50) / 50
      if (!(time >= start && time < start + DUET_CORE_SECONDS && time < data.duration && batch.valid[i])) continue
      const cos = phase[i * 2], sin = phase[i * 2 + 1]
      const angle = ((Math.atan2(sin, cos) / (2 * Math.PI)) % 1 + 1) % 1
      frames.push({
        time,
        p_background: beat[i * 3],
        p_ordinary_beat: beat[i * 3 + 1],
        p_downbeat: beat[i * 3 + 2],
        p_any_beat: beat[i * 3 + 1] + beat[i * 3 + 2],
        phase_cos_raw: cos,
        phase_sin_raw: sin,
        bar_phase_0_1: angle,
      })
    }
    for (let j = 0; j < owned.length; j++) {
      const id = owned[j]
      const row = rows[prefix.length + j]
      if (!row || committed.has(id)) throw new Error('Generated note count mismatch.')
      const record: DuetRecord = {
        input_id: id,
        pitch: data.pitch[id],
        bar: row[0] - BAR_OFFSET + anchor,
        row,
      }
      records.push(record)
      committed.set(id, record)
    }
    notesDone += owned.length
  }
  frames.sort((a, b) => a.time - b.time)
  records.sort((a, b) => a.input_id - b.input_id)
  return { records, frames, notesSorted: ordered }
}

self.onmessage = async (event: MessageEvent) => {
  const data = event.data as any
  const emit = (progress: Record<string, unknown>) => self.postMessage({ type: 'progress', id: data.id, progress })
  if (data.type === 'clear-cache') {
    cached = null
    self.postMessage({ type: 'cleared', id: data.id })
    return
  }
  if (data.type !== 'run') return
  try {
    let sessions: Sessions
    try {
      sessions = await loadSessions(data.modelBase, emit)
    } catch (primaryError) {
      if (!data.fallbackBase || data.fallbackBase === data.modelBase) throw primaryError
      cached = null
      emit({ stage: 'models', progress: 0.02, message: `主模型源不可用，切换备用源：${primaryError instanceof Error ? primaryError.message : String(primaryError)}` })
      sessions = await loadSessions(data.fallbackBase, emit)
    }
    const result = await runDuet(sessions, data.notes, data.pedal ?? [], Number(data.duration ?? 0), emit)
    emit({ stage: 'done', progress: 1, message: 'DuET 推理完成' })
    self.postMessage({ type: 'result', id: data.id, result })
  } catch (error) {
    self.postMessage({ type: 'error', id: data.id, error: error instanceof Error ? error.message : String(error) })
  }
}

export {}
