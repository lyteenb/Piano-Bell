/// <reference lib="webworker" />
import { loadPyodide, type PyodideInterface } from 'pyodide'

declare const self: DedicatedWorkerGlobalScope

const PYODIDE_INDEX = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/'
// Include the sources only in the on-demand engraving worker.
const pythonSources = import.meta.glob<string>('/public/python/**/*.{py,json}', {
  eager: true, query: '?raw', import: 'default',
})

let pyodide: PyodideInterface | null = null
let pyodidePromise: Promise<PyodideInterface> | null = null

function mountPythonFiles(py: PyodideInterface): void {
  for (const [path, content] of Object.entries(pythonSources)) {
    const target = path.slice('/public/python'.length)
    const dir = target.slice(0, target.lastIndexOf('/'))
    if (dir) py.FS.mkdirTree(dir)
    py.FS.writeFile(target, content, { encoding: 'utf8' })
  }
}

async function ensurePyodide(emit: (progress: Record<string, unknown>) => void): Promise<PyodideInterface> {
  if (pyodide) return pyodide
  if (pyodidePromise) return pyodidePromise
  pyodidePromise = (async () => {
    emit({ stage: 'pyodide', progress: 0.02, message: '启动浏览器内 Python 排版环境' })
    const py = await loadPyodide({ indexURL: PYODIDE_INDEX })
    emit({ stage: 'pyodide', progress: 0.28, message: '加载 NumPy（已内置轻量排版兼容壳）' })
    await py.loadPackage(['numpy'])
    emit({ stage: 'pyodide', progress: 0.72, message: '挂载 DuET 可读化引擎（1:1 原版）' })
    mountPythonFiles(py)
    py.runPython("import sys; sys.path.insert(0, '/'); import duet_bridge")
    pyodide = py
    return py
  })().catch((err) => {
    pyodidePromise = null
    throw err
  })
  return pyodidePromise
}

self.onmessage = async (event: MessageEvent) => {
  const data = event.data as any
  const emit = (progress: Record<string, unknown>) => self.postMessage({ type: 'progress', id: data.id, progress })
  if (data.type === 'clear-cache') {
    pyodide = null
    pyodidePromise = null
    self.postMessage({ type: 'cleared', id: data.id })
    return
  }
  if (data.type === 'preload') {
    try {
      await ensurePyodide(() => {})
      self.postMessage({ type: 'result', id: data.id, result: { ready: true } })
    } catch (error) {
      self.postMessage({ type: 'error', id: data.id, error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (data.type !== 'engrave') return
  try {
    const py = await ensurePyodide(emit)
    emit({ stage: 'engrave', progress: 0.8, message: '执行 DuET 原版可读化排版' })
    py.globals.set('duet_payload_json', JSON.stringify(data.payload))
    const resultJson = await py.runPythonAsync('duet_bridge.run_engraving_safe(duet_payload_json)')
    const result = JSON.parse(String(resultJson))
    emit({ stage: 'done', progress: 1, message: 'MusicXML 与 review 生成完成' })
    self.postMessage({ type: 'result', id: data.id, result })
  } catch (error) {
    self.postMessage({ type: 'error', id: data.id, error: error instanceof Error ? error.message : String(error) })
  }
}

export {}
