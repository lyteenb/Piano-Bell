export interface ModelSources {
  transkunBase: string
  duetBase: string
  pianoBase: string
}

const STORAGE_KEY = 'piano-bell.model-sources.v1'

export const DEFAULT_MODEL_SOURCES: ModelSources = {
  transkunBase: 'https://hf-mirror.com/TuesdayCrowd/transkun-onnx/resolve/main/',
  // DuET has no official ONNX release. This pack is exported verbatim at FP32 by our build script.
  duetBase: 'https://hf-mirror.com/ioprlef/Piano-Bell-DuET-ONNX/resolve/main/',
  // Salamander Grand Piano V3 OGG pack prepared by scripts/models/prepare_salamander_piano.mjs.
  pianoBase: 'https://hf-mirror.com/ioprlef/Piano-Bell-Salamander-Piano/resolve/main/',
}

export const FALLBACK_MODEL_SOURCES: ModelSources = {
  transkunBase: 'https://huggingface.co/TuesdayCrowd/transkun-onnx/resolve/main/',
  duetBase: 'https://huggingface.co/ioprlef/Piano-Bell-DuET-ONNX/resolve/main/',
  pianoBase: 'https://huggingface.co/ioprlef/Piano-Bell-Salamander-Piano/resolve/main/',
}

export const LOCAL_MODEL_SOURCES: ModelSources = {
  transkunBase: '/local-models/transkun/',
  duetBase: '/local-models/duet-onnx-v1/',
  pianoBase: '/local-models/piano/',
}

export function getDefaultModelSources(): ModelSources {
  return import.meta.env.DEV || import.meta.env.VITE_LOCAL_MODELS === '1' ? LOCAL_MODEL_SOURCES : DEFAULT_MODEL_SOURCES
}

export function getModelSources(): ModelSources {
  const fallback = getDefaultModelSources()
  if (typeof localStorage === 'undefined') return fallback
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<ModelSources>
    return {
      transkunBase: parsed.transkunBase?.trim() || fallback.transkunBase,
      duetBase: parsed.duetBase?.trim() || fallback.duetBase,
      pianoBase: parsed.pianoBase?.trim() || fallback.pianoBase,
    }
  } catch {
    return fallback
  }
}

export function setModelSources(sources: ModelSources): void {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(STORAGE_KEY, JSON.stringify(sources))
}

export function withTrailingSlash(base: string): string {
  return base.endsWith('/') ? base : `${base}/`
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 100 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`
}
