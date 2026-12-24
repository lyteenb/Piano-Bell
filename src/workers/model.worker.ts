import type { Pack, Part } from '../lib/modelAssets'
import { downloadFile } from '../lib/modelTransfer'

self.onmessage = async ({ data }: MessageEvent<{ pack: Pack; base: string; jobs: Part[][] }>) => {
  try {
    for (const group of data.jobs) {
      await downloadFile(data.pack, data.base, group, bytes => self.postMessage({ bytes }))
    }
    self.postMessage({ done: true })
  } catch (error) {
    self.postMessage({ error: error instanceof DOMException && error.name === 'QuotaExceededError'
      ? '浏览器存储空间不足，请释放空间后继续下载'
      : error instanceof Error ? error.message : String(error) })
  }
}
