import type { MidiNoteEvent } from '../types'

export const DUET_FPS = 50
export const DUET_PITCH_MIN = 21
export const DUET_NUM_PITCHES = 88
export const DUET_ROLL_FEATURES = 354
export const DUET_CORE_SECONDS = 32
export const DUET_HISTORY_SECONDS = 8
export const DUET_MAX_NOTES = 4096

export interface DuetData {
  pitch: number[]
  onset: number[]
  offset: number[]
  vel: number[]
  pedalTime: number[]
  pedalValue: number[]
  duration: number
}

export function dataFromNotes(notes: MidiNoteEvent[], pedal: Array<{ time: number; value: number }>, duration: number): DuetData {
  const order = notes.map((_, i) => i).sort((a, b) => notes[a].start - notes[b].start || a - b)
  const pedalOrder = pedal.map((_, i) => i).sort((a, b) => pedal[a].time - pedal[b].time || a - b)
  return {
    pitch: order.map((i) => notes[i].pitch),
    onset: order.map((i) => notes[i].start),
    offset: order.map((i) => notes[i].end),
    vel: order.map((i) => notes[i].velocity),
    pedalTime: pedalOrder.map((i) => pedal[i].time),
    pedalValue: pedalOrder.map((i) => (pedal[i].value >= 64 ? 1 : 0)),
    duration: Math.max(duration, ...notes.map((n) => n.end), ...pedal.map((p) => p.time), 0),
  }
}

export function lowerBound(values: ArrayLike<number>, target: number): number {
  let lo = 0, hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (values[mid] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function upperBound(values: ArrayLike<number>, target: number): number {
  let lo = 0, hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (values[mid] <= target) lo = mid + 1
    else hi = mid
  }
  return lo
}

function roundHalfEven(value: number): number {
  const floor = Math.floor(value)
  const diff = value - floor
  if (Math.abs(diff - 0.5) < 1e-12) return floor % 2 === 0 ? floor : floor + 1
  return Math.round(value)
}

export function soundingOffsets(
  pitch: ArrayLike<number>,
  onset: ArrayLike<number>,
  offset: ArrayLike<number>,
  pedalTime: ArrayLike<number>,
  pedalValue: ArrayLike<number>,
  pedalEnabled: boolean,
  endTime: number,
): number[] {
  const release = Array.from(offset, (v) => Number(v))
  if (pedalEnabled && pedalTime.length) {
    const upTimes: number[] = []
    for (let i = 0; i < pedalTime.length; i++) if (pedalValue[i] === 0) upTimes.push(pedalTime[i])
    for (let i = 0; i < release.length; i++) {
      const state = upperBound(pedalTime, offset[i]) - 1
      const down = state >= 0 && pedalValue[Math.max(state, 0)] > 0
      if (down) {
        const nextUp = upperBound(upTimes, offset[i])
        release[i] = Math.max(offset[i], nextUp < upTimes.length ? upTimes[nextUp] : endTime)
      }
    }
    const uniquePitches = [...new Set(Array.from(pitch))].sort((a, b) => a - b)
    for (const p of uniquePitches) {
      const slots: number[] = []
      for (let i = 0; i < pitch.length; i++) if (pitch[i] === p) slots.push(i)
      slots.sort((a, b) => onset[a] - onset[b] || a - b)
      for (let j = 0; j + 1 < slots.length; j++) {
        const i = slots[j], next = slots[j + 1]
        release[i] = Math.max(offset[i], Math.min(release[i], onset[next]))
      }
    }
  }
  return release
}

interface RollInputs {
  frameTimes: Float64Array
  pitch: ArrayLike<number>
  onset: ArrayLike<number>
  offset: ArrayLike<number>
  pedalTime: ArrayLike<number>
  pedalValue: ArrayLike<number>
  velocity: ArrayLike<number>
}

export function renderRoll(input: RollInputs): Float32Array {
  const numFrames = input.frameTimes.length
  const roll = new Float32Array(DUET_ROLL_FEATURES * numFrames)
  const heldOffset = 0
  const sustainedOffset = 88 * numFrames
  const onsetOffset = 176 * numFrames
  const velocityOffset = 264 * numFrames
  const pedalOffset = 352 * numFrames
  const availOffset = 353 * numFrames
  const step = numFrames > 1 ? input.frameTimes[1] - input.frameTimes[0] : 1 / DUET_FPS
  const endTime = input.frameTimes[numFrames - 1] + step
  const release = soundingOffsets(input.pitch, input.onset, input.offset, input.pedalTime, input.pedalValue, true, endTime)
  let maxAbs = 1
  for (const t of input.frameTimes) maxAbs = Math.max(maxAbs, Math.abs(t))
  const tolerance = 8 * Number.EPSILON * maxAbs
  const sampleTimes = new Float64Array(numFrames)
  for (let i = 0; i < numFrames; i++) sampleTimes[i] = input.frameTimes[i] + tolerance
  const frame0 = input.frameTimes[0]
  for (let i = 0; i < input.pitch.length; i++) {
    const row = input.pitch[i] - DUET_PITCH_MIN
    if (row < 0 || row >= DUET_NUM_PITCHES) continue
    const j0 = lowerBound(sampleTimes, input.onset[i])
    const j1 = lowerBound(sampleTimes, input.offset[i])
    const j2 = lowerBound(sampleTimes, release[i])
    for (let f = j0; f < j1; f++) roll[heldOffset + row * numFrames + f] = 1
    for (let f = j0; f < j2; f++) roll[sustainedOffset + row * numFrames + f] = 1
    if (input.onset[i] >= frame0) {
      const event = roundHalfEven((input.onset[i] - frame0) / step)
      if (event >= 0 && event < numFrames) {
        const idx = row * numFrames + event
        roll[onsetOffset + idx] = 1
        const v = input.velocity[i] / 127
        if (v > roll[velocityOffset + idx]) roll[velocityOffset + idx] = v
      }
    }
  }
  if (input.pedalTime.length) {
    for (let f = 0; f < numFrames; f++) {
      const idx = upperBound(input.pedalTime, input.frameTimes[f]) - 1
      roll[pedalOffset + f] = idx >= 0 ? input.pedalValue[idx] : 0
    }
    roll.fill(1, availOffset, availOffset + numFrames)
  }
  return roll
}

export interface DuetWindowBatch {
  roll: Float32Array
  frame_times_rel: Float32Array
  note_pitch: BigInt64Array
  note_onset_rel: Float32Array
  note_duration_sec: Float32Array
  note_velocity: Float32Array
  frame_valid: Uint8Array
  note_mask: Uint8Array
  note_masked: Uint8Array
  note_is_context: BigInt64Array
  frame_is_context: BigInt64Array
  ids: number[]
  left: number
  relative: Float32Array
  valid: Uint8Array
  numFrames: number
}

export function buildWindow(data: DuetData, start: number): DuetWindowBatch {
  const left = Math.max(0, start - DUET_HISTORY_SECONDS)
  const end = start + DUET_CORE_SECONDS
  const numFrames = Math.round((end - left) * DUET_FPS)
  const relative = new Float32Array(numFrames)
  const frameTimes = new Float64Array(numFrames)
  const valid = new Uint8Array(numFrames)
  const frameContext = new BigInt64Array(numFrames)
  for (let i = 0; i < numFrames; i++) {
    const rel = i / DUET_FPS
    const time = left + rel
    relative[i] = rel
    frameTimes[i] = time
    valid[i] = time >= 0 && time < data.duration ? 1 : 0
    const own = rel >= start - left && rel < end - left && valid[i] === 1
    frameContext[i] = own ? 0n : 1n
  }
  const sounding = soundingOffsets(data.pitch, data.onset, data.offset, data.pedalTime, data.pedalValue, true, end)
  const keep: number[] = []
  for (let i = 0; i < data.pitch.length; i++) {
    if (data.onset[i] < end && sounding[i] > left && data.pitch[i] >= 0 && data.pitch[i] <= 127) keep.push(i)
  }
  const pitch = keep.map((i) => data.pitch[i])
  const onset = keep.map((i) => data.onset[i])
  const offset = keep.map((i) => data.offset[i])
  const velocity = keep.map((i) => data.vel[i])
  const roll = renderRoll({
    frameTimes,
    pitch,
    onset,
    offset,
    pedalTime: data.pedalTime,
    pedalValue: data.pedalValue,
    velocity,
  })
  for (let ch = 0; ch < DUET_ROLL_FEATURES; ch++) {
    const base = ch * numFrames
    for (let f = 0; f < numFrames; f++) if (!valid[f]) roll[base + f] = 0
  }
  const ids: number[] = []
  for (let k = 0; k < keep.length; k++) {
    const originalId = keep[k]
    if (data.onset[originalId] >= left) ids.push(originalId)
  }
  ids.sort((a, b) => data.onset[a] - data.onset[b] || a - b)
  const ln = ids.length
  const notePitch = new BigInt64Array(ln)
  const noteOnsetRel = new Float32Array(ln)
  const noteDuration = new Float32Array(ln)
  const noteVelocity = new Float32Array(ln)
  const noteMask = new Uint8Array(ln).fill(1)
  const noteMasked = new Uint8Array(ln)
  const noteContext = new BigInt64Array(ln)
  for (let k = 0; k < ln; k++) {
    const i = ids[k]
    notePitch[k] = BigInt(data.pitch[i])
    noteOnsetRel[k] = data.onset[i] - left
    noteDuration[k] = data.offset[i] - data.onset[i]
    noteVelocity[k] = data.vel[i] / 127
    noteContext[k] = data.onset[i] >= start && data.onset[i] < end ? 0n : 1n
  }
  return {
    roll,
    frame_times_rel: relative,
    note_pitch: notePitch,
    note_onset_rel: noteOnsetRel,
    note_duration_sec: noteDuration,
    note_velocity: noteVelocity,
    frame_valid: valid,
    note_mask: noteMask,
    note_masked: noteMasked,
    note_is_context: noteContext,
    frame_is_context: frameContext,
    ids,
    left,
    relative,
    valid,
    numFrames,
  }
}
