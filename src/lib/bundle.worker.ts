import { alignForExport } from './midiOperations'
import { resolvePlaybackMidi } from './cleanup'
import { buildProjectBundleWithSource, parseProjectBundle, type BundleInput } from './projectStore'

self.onmessage = async ({ data }: MessageEvent<File | BundleInput>) => {
  try {
    if (data instanceof File) {
      const bytes = new Uint8Array(await data.arrayBuffer())
      self.postMessage({ progress: 0.35, message: '解压并校验项目' })
      const result = parseProjectBundle(bytes)
      const transfer = [...new Set(Object.values(result.files).map(file => file.buffer as ArrayBuffer))]
      self.postMessage({ result }, { transfer })
    } else {
      self.postMessage({ progress: 0.4, message: '生成 MIDI 并压缩项目' })
      const options = data.project.cleanupOptions
      if (data.performance && alignForExport(options) && !(options.useDuetMidi && data.duet?.scoreMidi.byteLength)) {
        const resolved = resolvePlaybackMidi(data.performance, null, options, true)
        data.processed = resolved.playback ?? undefined
        data.cleaned = resolved.cleaned ?? undefined
      }
      const result = await buildProjectBundleWithSource(data)
      self.postMessage({ result }, { transfer: [result.buffer as ArrayBuffer] })
    }
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) })
  }
}
