import { cacheName, chunkSize, inspectPack, parseManifest, parts, prefix, publishedDuet, type Pack } from './modelAssets'
import { withLock } from './modelTransfer'
import { archiveSize, hashes } from './offlineHashes'

export const pianoZip = 'Salamander-Piano-v3.zip'
export const manualFiles: Record<Pack, string[]> = {
  transkunBase: parseManifest('transkunBase').map(item => item.file),
  duetBase: ['manifest.json', ...publishedDuet.map(item => item.file)],
  pianoBase: [pianoZip],
}

// The published ZIP stores already-compressed Ogg files verbatim. After checking
// the pinned digest, index Blob slices without expanding the whole bank in RAM.
async function indexPiano(zip: Blob, files: Map<string, Blob>) {
  let offset = 0
  const decoder = new TextDecoder()
  while (offset < zip.size) {
    const header = new DataView(await zip.slice(offset, offset + 256).arrayBuffer())
    if (header.getUint32(0, true) !== 0x04034b50) break
    const size = header.getUint32(18, true)
    const length = header.getUint16(26, true)
    const name = decoder.decode(new Uint8Array(header.buffer, 30, length))
    offset += 30 + length + header.getUint16(28, true)
    files.set(name, zip.slice(offset, offset + size))
    offset += size
  }
}

export async function importPack(pack: Pack, base: string, selected: File[], signal: AbortSignal,
  progress: (loaded: number, total: number) => void) {
  const check = () => { if (signal.aborted) throw new DOMException('已取消', 'AbortError') }
  const files = new Map<string, Blob>()
  for (const file of selected) {
    const name = file.name.replace(/ \(\d+\)(?=\.[^.]+$)/, '')
    if (files.has(name)) throw new Error('文件重复，请只选择一份 ' + name)
    files.set(name, file)
  }
  const names = [...files.keys()]
  const unknown = names.find(name => !manualFiles[pack].includes(name))
  if (unknown !== undefined) throw new Error('文件不在当前资源清单中，请检查文件名和模型类型：' + unknown)
  if (!names.length) return
  const total = names.reduce((n, name) => n + files.get(name)!.size, 0)
  let loaded = 0
  progress(0, total * 2)
  for (const name of names) {
    let blob = files.get(name)!
    const expected = hashes[name]
    if (blob.size > expected.length * chunkSize || (name === pianoZip && blob.size !== archiveSize)
      || (name.endsWith('.json') && blob.size > 65536)) throw new Error(name + ' 大小不符，请重新下载')
    if (name.endsWith('.json')) blob = new Blob([(await blob.text()).replaceAll('\r\n', '\n')])
    for (const [i, digest] of expected.entries()) {
      check()
      const block = await blob.slice(i * chunkSize, (i + 1) * chunkSize).arrayBuffer()
      const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', block))
      if (Array.from(actual, v => v.toString(16).padStart(2, '0')).join('') !== digest) {
        throw new Error(name + ' 校验失败，请使用下方链接重新下载原文件')
      }
      progress(loaded += block.byteLength, total * 2)
    }
  }
  if (pack === 'pianoBase') await indexPiano(files.get(pianoZip)!, files)
  const manifest = files.get('manifest.json')
  const assets = pack === 'duetBase' ? publishedDuet : parseManifest(pack, manifest ? JSON.parse(await manifest.text()) : undefined)
  const entries = assets.filter(asset => files.has(asset.file)).flatMap(asset => parts(pack, base, asset))
  if (manifest) entries.push({ file: 'manifest.json', key: prefix(pack, base) + 'manifest.json', start: 0, bytes: 0, total: 0 })
  await withLock(prefix(pack, base), async () => {
    const cache = await caches.open(cacheName(pack))
    for (const part of entries) {
      check()
      const blob = files.get(part.file)
      if (!blob || (part.total && blob.size !== part.total)) throw new Error(part.file + ' 不完整')
      const piece = blob.slice(part.start, part.bytes ? part.start + part.bytes : blob.size)
      await cache.put(part.key, new Response(await piece.arrayBuffer()))
      progress(loaded += piece.size, total * 2)
    }
    const status = await inspectPack(pack, base)
    if (pack === 'pianoBase' ? !status.ready : !names.every(name => status.complete.includes(name))) throw new Error('缓存不完整，请检查浏览器剩余空间')
  })
}
