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
  const scores = logits.map((x) => new Float32Array(x))
  // Head 0: bar index; negative absolute bar numbers are forbidden.
  for (let i = 0; i < scores[0].length; i++) {
    if (i - BAR_OFFSET + anchor < 0) scores[0][i] = -Infinity
  }
  // Head 5: bar length must be positive.
  for (let i = 0; i < scores[5].length; i++) {
    if (BAR_LENGTH_TICKS[i] <= 0) scores[5][i] = -Infinity
  }
  const row = new Array<number>(11).fill(0)
  row[0] = argmax(scores[0], SIZES[0])
  row[5] = argmax(scores[5], SIZES[5])
  const lengthTicks = BAR_LENGTH_TICKS[row[5]]
  // Onset is the joint argmax of (quarter, fraction), constrained inside the predicted bar.
  let bestOnset = -Infinity
  let bestIndex = 0
  const nFractions = FRACTIONS.length
  for (let quarter = 0; quarter < 64; quarter++) {
    for (let f = 0; f < nFractions; f++) {
      if (quarter * 480 + FRACTIONS[f] >= lengthTicks) continue
      const score = scores[1][quarter] + scores[2][f]
      if (score > bestOnset) {
        bestOnset = score
        bestIndex = quarter * nFractions + f
      }
    }
  }
  row[1] = Math.floor(bestIndex / nFractions)
  row[2] = bestIndex % nFractions
  row[10] = argmax(scores[10], SIZES[10])
  if (row[10]) {
    row[3] = 0
  } else {
    scores[3][0] = -Infinity
    row[3] = argmax(scores[3], SIZES[3])
  }
  row[4] = argmax(scores[4], SIZES[4])
  row[6] = argmax(scores[6], SIZES[6])
  row[7] = argmax(scores[7], SIZES[7])
  row[8] = argmax(scores[8], SIZES[8])
  row[9] = argmax(scores[9], SIZES[9])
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
  const manifestRes = await fetch(root + 'manifest.json')
  if (!manifestRes.ok) throw new Error(`DuET 模型清单下载失败（HTTP ${manifestRes.status}）`)
  const manifest = (await manifestRes.json()) as {
    weights_sha256?: string
    files?: Array<{ file: string; bytes?: number; chunks?: Array<{ file: string; bytes: number }> }>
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
    const chunks = file.chunks
    if (chunks?.length) {
      const target = new Uint8Array(Number(file.bytes ?? chunks.reduce((n, c) => n + c.bytes, 0)))
      let offset = 0
      for (let ci = 0; ci < chunks.length; ci++) {
        const chunk = chunks[ci]
        const data = await fetchWithProgress(
          root + chunk.file, report(file.file, ` · 分片 ${ci + 1}/${chunks.length}`), undefined, true,
          `duet/${cacheVersion}/${file.file}/${chunk.file}`, warn,
        )
        target.set(new Uint8Array(data), offset)
        offset += data.byteLength
        completed += data.byteLength
      }
      buffers.push(target)
    } else {
      const bytes = Number(file.bytes ?? 0)
      if (bytes > 0) {
        try {
          const ranged = await fetchRangeFile(root + file.file, bytes, {
            cacheKeyBase: `duet/${cacheVersion}/${file.file}`,
            onProgress: report(file.file),
            onCacheWarning: warn,
          })
          buffers.push(ranged.buffer)
          completed += bytes
        } catch (error) {
          if (!(error instanceof RangeNotSupportedError)) throw error
          const data = await fetchWithProgress(root + file.file, report(file.file), undefined, true, `duet/${cacheVersion}/${file.file}`, warn)
          buffers.push(new Uint8Array(data))
          completed += data.byteLength
        }
      } else {
        const data = await fetchWithProgress(root + file.file, report(file.file), undefined, true, `duet/${cacheVersion}/${file.file}`, warn)
        buffers.push(new Uint8Array(data))
        completed += data.byteLength
      }
    }
  }
  const [encoderBytes, stepBytes] = buffers
  if (!encoderBytes || !stepBytes) throw new Error('DuET 模型包不完整。')
  emit({ stage: 'models', progress: 0.31, message: '初始化 DuET WebGPU 编码器' })
  const sessionOptions: ort.InferenceSession.SessionOptions = {
    executionProviders: ['webgpu', 'wasm'],
    graphOptimizationLevel: 'all',
    enableMemPattern: false,
  }
  const encoder = await ort.InferenceSession.create(encoderBytes, sessionOptions)
  emit({ stage: 'models', progress: 0.34, message: '初始化 DuET WebGPU 推理器' })
  const step = await ort.InferenceSession.create(stepBytes, sessionOptions)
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
  const encOut = await sessions.encoder.run(encFeeds)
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
  let selfCache: Record<string, ort.Tensor> = {}
  for (let i = 0; i < 8; i++) {
    selfCache[`self_k${i}`] = tensor('float32', new Float32Array(0), [1, 8, 0, 64])
    selfCache[`self_v${i}`] = tensor('float32', new Float32Array(0), [1, 8, 0, 64])
  }
  const rows: number[][] = []
  const known: boolean[][] = []
  const n = batch.ids.length
  const prefixLen = prefixRows.length
  for (let i = 0; i < n; i++) {
    const previous = i === 0 ? new Array(11).fill(0) : rows[i - 1]
    const prevKnown = i === 0 ? new Array(11).fill(false) : known[i - 1]
    const ids = new BigInt64Array(11)
    const tokKnown = new Uint8Array(11)
    for (let k = 0; k < 11; k++) {
      ids[k] = BigInt(previous[k] ?? 0)
      tokKnown[k] = prevKnown[k] ? 1 : 0
    }
    const pitchRaw = Number(batch.note_pitch[i])
    const masked = batch.note_masked[i] !== 0
    const valid = batch.note_mask[i] !== 0
    const pitchId = masked ? 128 : (valid ? Math.max(0, Math.min(127, pitchRaw)) : 0)
    const feeds: Record<string, ort.Tensor> = {
      token_ids: tensor('int64', ids, [1, 11]),
      token_known: tensor('bool', tokKnown, [1, 11]),
      context_note: tensor('bool', new Uint8Array([i < prefixLen ? 1 : 0]), [1, 1]),
      first_step: tensor('bool', new Uint8Array([i === 0 ? 1 : 0]), [1, 1]),
      pitch_id: tensor('int64', new BigInt64Array([BigInt(pitchId)]), [1, 1]),
      pitch_valid: tensor('bool', new Uint8Array([valid ? 1 : 0]), [1, 1]),
      memory_note: memoryNote,
      memory_frame: memoryFrame,
      valid_note: validNote,
      valid_frame: validFrame,
      q_note: tensor('float32', c.qNote.subarray(i * 3, i * 3 + 3), [1, 1, 3]),
      q_frame: tensor('float32', new Float32Array([batch.note_onset_rel[i] / TAU]), [1, 1]),
      k_note: kNote,
      k_frame: kFrame,
      self_pos: tensor('float32', new Float32Array([i]), [1, 1]),
      ...selfCache,
      ...crossCache,
    }
    const out = await sessions.step.run(feeds)
    const logits = Array.from({ length: 11 }, (_, k) => out[`logits${k}`].data as Float32Array)
    for (let k = 0; k < 8; k++) {
      selfCache[`self_k${k}`] = out[`new_self_k${k}`]
      selfCache[`self_v${k}`] = out[`new_self_v${k}`]
    }
    const row = i < prefixLen ? [...prefixRows[i]] : constrain(logits, anchor)
    rows.push(row)
    known.push(new Array(11).fill(true))
    onNote(i + 1, n)
  }
  return {
    rows,
    beat: encOut.beat_probs.data as Float32Array,
    phase: encOut.phase.data as Float32Array,
  }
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
