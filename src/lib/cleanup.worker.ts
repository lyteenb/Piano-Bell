import { executeMidiTask } from './midiOperations'
import { resolvePreview, type PreviewInput } from './cleanup'

let source: PreviewInput | undefined
self.onmessage = async ({ data }) => {
  if (data.kind) {
    try {
      const result = await executeMidiTask(data)
      self.postMessage({ result }, { transfer: result instanceof Uint8Array ? [result.buffer] : [] })
    } catch (error) {
      self.postMessage({ error: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (data.source) source = data.source
  if (!source) throw new Error('缺少整理输入')
  const { playback, cleaned } = resolvePreview(data.options, source.performance, source.duet, source.skipDuet)
  self.postMessage({ playback, cleaned })
}
