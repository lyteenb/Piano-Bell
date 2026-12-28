import type { DuetFrame } from './types'

export function framesToCsv(frames: DuetFrame[]): string {
  const head = 'performance_time_sec,p_background,p_ordinary_beat,p_downbeat,p_any_beat,phase_cos_raw,phase_sin_raw,bar_phase_0_1'
  return head + '\n' + frames.map((f) => [
    f.time, f.p_background, f.p_ordinary_beat, f.p_downbeat, f.p_any_beat, f.phase_cos_raw, f.phase_sin_raw, f.bar_phase_0_1,
  ].join(',')).join('\n')
}
