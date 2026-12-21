export type PipelineStepId =
  | 'container'
  | 'decode'
  | 'resample'
  | 'transkun-model'
  | 'transkun-infer'
  | 'hygiene'
  | 'duet-model'
  | 'duet-decode'
  | 'pyodide'
  | 'engrave'
  | 'complete'

export type PipelineStepState = 'done' | 'active' | 'pending' | 'skipped'

export interface PipelineStepDefinition {
  id: Exclude<PipelineStepId, 'complete'>
  title: string
  detail: string
}

export const AUDIO_PIPELINE_STEPS: PipelineStepDefinition[] = [
  { id: 'container', title: '媒体容器解析', detail: 'MediaBunny 读取容器并定位主音轨。' },
  { id: 'decode', title: '音轨解码与混音', detail: 'WebCodecs 解码音轨并合并为单声道 PCM。' },
  { id: 'resample', title: '44.1 kHz 重采样', detail: '重采样到 44.1 kHz，并生成波形预览。' },
  { id: 'transkun-model', title: 'Transkun 模型准备', detail: '加载参数、主模型、属性头并初始化 ONNX Runtime。' },
  { id: 'transkun-infer', title: 'Transkun 分段转写', detail: '16 秒窗口 / 8 秒步进，完成 Mel、ONNX、Viterbi 与段合并。' },
  { id: 'hygiene', title: 'MIDI 输入卫生', detail: '整理演奏 MIDI，记录非法事件、未闭合 note-off、音域与时值。' },
  { id: 'duet-model', title: 'DuET 模型准备', detail: '加载 epoch83 FP32 权重，初始化 WebGPU 编码器与解码器。' },
  { id: 'duet-decode', title: 'DuET 编码与解码', detail: '8 秒历史 + 32 秒窗口，逐音约束解码拍点与音符记录。' },
  { id: 'pyodide', title: 'Python 排版环境', detail: 'Pyodide 加载 NumPy / SciPy / Pandas 与 DuET 1.3.2 原版模块。' },
  { id: 'engrave', title: '可读化与 MusicXML', detail: '生成 MusicXML、review、乐谱 MIDI 与曲谱同步映射。' },
]

// Used only when a restored project has a percentage but no explicit step id.
const FALLBACK_STEP_BOUNDS = [0.025, 0.135, 0.17, 0.39, 0.477, 0.505, 0.596, 0.755, 0.935, 1]

const PRE_DUET_COUNT = AUDIO_PIPELINE_STEPS.findIndex((step) => step.id === 'duet-model')

function resolveKnownStepIndex(stepId: string | undefined, progress: number): number {
  if (stepId === 'complete') return AUDIO_PIPELINE_STEPS.length
  if (stepId) {
    const index = AUDIO_PIPELINE_STEPS.findIndex((step) => step.id === stepId)
    if (index >= 0) return index
  }
  if (!Number.isFinite(progress) || progress <= 0) return -1
  if (progress >= 1) return AUDIO_PIPELINE_STEPS.length
  return FALLBACK_STEP_BOUNDS.findIndex((upper) => progress < upper)
}

export function resolvePipelineStepState(
  stepId: string | undefined,
  busy: boolean,
  hasTranskun: boolean,
  hasDuet: boolean,
  progress: number,
  skipDuet = false,
): PipelineStepState[] {
  if (hasDuet) {
    return AUDIO_PIPELINE_STEPS.map(() => 'done')
  }
  if (!busy && skipDuet && hasTranskun) {
    return AUDIO_PIPELINE_STEPS.map((_, index) => index < PRE_DUET_COUNT ? 'done' : 'skipped')
  }
  if (stepId === 'complete' || (!busy && progress >= 1)) {
    return AUDIO_PIPELINE_STEPS.map(() => 'done')
  }

  const knownIndex = resolveKnownStepIndex(stepId, progress)
  if (busy) {
    return AUDIO_PIPELINE_STEPS.map((_, index) => {
      if (knownIndex >= AUDIO_PIPELINE_STEPS.length) return 'done'
      if (knownIndex < 0) return 'pending'
      if (index < knownIndex) return 'done'
      if (index === knownIndex) return 'active'
      return 'pending'
    })
  }

  if (hasTranskun) {
    return AUDIO_PIPELINE_STEPS.map((_, index) => index < PRE_DUET_COUNT ? 'done' : 'pending')
  }

  if (knownIndex > 0) {
    return AUDIO_PIPELINE_STEPS.map((_, index) => index < knownIndex ? 'done' : 'pending')
  }
  return AUDIO_PIPELINE_STEPS.map(() => 'pending')
}