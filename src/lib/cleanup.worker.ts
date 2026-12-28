import { resolvePreview, type PreviewInput } from './cleanup'

let source: PreviewInput | undefined
self.onmessage = ({ data }) => {
  if (data.source) source = data.source
  if (!source) throw new Error('缺少整理输入')
  const { playback, cleaned } = resolvePreview(data.options, source.performance, source.duet, source.skipDuet)
  self.postMessage({ playback, cleaned })
}
