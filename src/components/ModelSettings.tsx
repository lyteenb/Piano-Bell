import { useEffect, useState } from 'react'
import { Accordion, Alert, Anchor, Badge, Button, FileButton, Drawer, Group, Modal, Paper, Progress, Stack, Text, TextInput } from '@mantine/core'
import { IconArrowRight, IconBrandGithub, IconCheck, IconDownload, IconPlayerPause, IconTrash } from '@tabler/icons-react'
import { InfoTip } from './InfoTip'
import { packs, type Pack } from '../lib/modelAssets'
import { changePack, pauseDownload, refreshLibrary, saveSources, type useModelLibrary } from '../lib/modelLibrary'
import { manualFiles } from '../lib/manualFiles'
import { formatBytes, getDefaultModelSources, DEFAULT_MODEL_SOURCES, FALLBACK_MODEL_SOURCES } from '../lib/modelSource'
import type { BrowserSupport } from '../lib/browserSupport'

const welcomeKey = 'piano-bell.welcome.v1'
let welcomed = false
const details = {
  transkunBase: { name: 'Transkun', size: '57 MB', action: '音视频转写', description: '从钢琴音频或视频中识别音高、力度和踏板，生成演奏 MIDI。已有 MIDI 可跳过。' },
  duetBase: { name: 'DuET', size: '437 MB', action: '生成五线谱', description: '将演奏 MIDI 整理成节拍、小节和声部，生成可跟随播放的乐谱。只看瀑布流可跳过。' },
  pianoBase: { name: 'Salamander', size: '77 MB', action: '钢琴音源', description: '用三角钢琴采样播放 MIDI 和合成导出音轨，包含力度层、离键、踏板和共鸣。' },
}
type Props = {
  opened: boolean
  setOpened: (open: boolean) => void
  support?: BrowserSupport
  busy: boolean
  library: ReturnType<typeof useModelLibrary>
}

const checks: [keyof BrowserSupport, string, string][] = [
  ['wasm', 'WASM SIMD', '音视频转写、生成乐谱'],
  ['audio', 'Web Audio', '音频解码、MIDI 播放与合成'],
  ['encoder', 'WebCodecs 视频编码', '导出 MKV，具体编码按设置检测'],
  ['secure', '安全上下文', '模型下载、视频导出，需 HTTPS 或 localhost'],
  ['cache', 'Cache Storage', '保存模型和复用钢琴采样'],
  ['projects', 'IndexedDB', '保存和恢复本地项目'],
]

function Device({ support, library }: Pick<Props, 'support' | 'library'>) {
  const [offlineReady, setOfflineReady] = useState(false)
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const sw = navigator.serviceWorker
    const check = () => sw.controller?.postMessage('shell-status')
    const receive = (event: MessageEvent) => {
      if (event.source === sw.controller && event.data?.type === 'shell-status') setOfflineReady(event.data.available)
    }
    sw.addEventListener('message', receive)
    sw.addEventListener('controllerchange', check)
    window.addEventListener('focus', check)
    check()
    return () => {
      sw.removeEventListener('message', receive)
      sw.removeEventListener('controllerchange', check)
      window.removeEventListener('focus', check)
    }
  }, [])
  const { storage, inventory } = library
  const available = storage?.quota === undefined ? undefined : Math.max(0, storage.quota - (storage.usage ?? 0))
  const need = packs.reduce((sum, pack, i) => {
    const item = inventory[pack]
    return sum + (item?.ready ? 0 : Math.max(0, (item?.total || [58790000, 457725733, 81175264][i]) - (item?.loaded || 0)))
  }, 0)
  const checking = !support || (!library.checked && !library.error)
  const complete = support && checks.every(([key]) => support[key] === true) && available !== undefined && available >= need
  return <Accordion variant="separated" radius="md">
    <Accordion.Item value="browser-support">
      <Accordion.Control>
        <Group justify="space-between" gap="xs" wrap="nowrap">
          <Text span fw={600} size="sm">浏览器功能支持</Text>
          <Badge color={checking ? 'gray' : complete ? 'teal' : 'orange'} variant="light" aria-live="polite">
            {checking ? '检测中' : complete ? '完全支持' : '部分支持'}
          </Badge>
        </Group>
      </Accordion.Control>
      <Accordion.Panel>
        <Stack gap="xs">
          <Text size="xs" c="dimmed">{offlineReady ? '首页已可离线打开。未加载的功能、模型和音源仍需联网。' : '首页离线资源尚未就绪，请保持联网。'}</Text>
          {checks.map(([key, name, feature]) => {
            const result = support?.[key]
            return <Group justify="space-between" key={key} gap={6} wrap="nowrap">
              <div>
                <Text size="sm" fw={500}>{name}</Text>
                <Text size="xs" c={result === false ? 'red.8' : 'dimmed'}>{result === false && '受影响的功能 · '}{feature}</Text>
              </div>
              <Badge style={{ flexShrink: 0 }} variant="light" color={result ? 'teal' : result === false ? 'orange' : 'gray'}>
                {!support ? '检测中' : result === undefined ? '未确认' : result ? '支持' : '不可用'}
              </Badge>
            </Group>
          })}
          <Group justify="space-between" gap={6} wrap="nowrap">
            <div>
              <Text size="sm" fw={500}>可用存储空间</Text>
              <Text size="xs" c="dimmed">{need ? '完整下载还需约 ' + formatBytes(need) : '三套资源均已下载'}
                {available !== undefined && available < need && '，空间不足，请按需选择'}</Text>
            </div>
            <Text size="sm" fw={600} c={available !== undefined && available < need ? 'orange.9' : 'dimmed'} style={{ flexShrink: 0 }}>
              {available === undefined ? '无法估算' : '约 ' + formatBytes(available)}
            </Text>
          </Group>
        </Stack>
      </Accordion.Panel>
    </Accordion.Item>
  </Accordion>
}

function SourceLink({ href, children }: { href: string; children: string }) {
  return <Anchor href={href} target="_blank" rel="noopener noreferrer" c="felt.8" size="sm" underline="hover">{children}</Anchor>
}

function ProjectCredits() {
  return <section className="project-credits" aria-label="模型与项目来源">
    <Text fw={600} size="sm">模型与项目来源</Text>
    <Paper withBorder radius="md" mt="xs">
      <div className="credit-line">
        <div><SourceLink href="https://github.com/Yujia-Yan/Transkun">Transkun</SourceLink>
          <Text size="xs" c="dimmed">音频转写 · MIT</Text></div>
        <SourceLink href="https://huggingface.co/TuesdayCrowd/transkun-onnx">ONNX 模型</SourceLink>
        <Text size="xs" c="dimmed">浏览器端移植参考</Text>
        <SourceLink href="https://github.com/manh9011/TranskunWeb">TranskunWeb</SourceLink>
      </div>
      <div className="credit-line">
        <div><SourceLink href="https://github.com/wei-zeng98/DuET">DuET</SourceLink>
          <Text size="xs" c="dimmed">制谱 · MIT</Text></div>
        <SourceLink href="https://huggingface.co/ioprlef/Piano-Bell-DuET-ONNX">ONNX 模型</SourceLink>
        <Text size="xs" c="dimmed">权重 · CC BY-NC 4.0</Text>
        <SourceLink href="https://huggingface.co/Wayne42/DuET">epoch83</SourceLink>
      </div>
      <div className="credit-line">
        <div><SourceLink href="https://huggingface.co/ioprlef/Piano-Bell-Salamander-Piano">Salamander Grand Piano V3</SourceLink>
          <Text size="xs" c="dimmed">钢琴采样 · Alexander Holm</Text></div>
        <SourceLink href="https://creativecommons.org/licenses/by/3.0/">CC BY 3.0</SourceLink>
      </div>
    </Paper>
    <Text size="xs" c="dimmed" mt="md" mb={5}>参考项目</Text>
    <Paper withBorder radius="md">
      <div className="credit-line">
        <SourceLink href="https://github.com/hibikiwtnb/piano-midi-cleanup">piano-midi-cleanup</SourceLink>
        <Text size="xs" c="dimmed">AGPL-3.0-only</Text>
      </div>
      <div className="credit-line">
        <SourceLink href="https://github.com/luoyily/Trifle">Trifle</SourceLink>
        <Text size="xs" c="dimmed">AGPL-3.0</Text>
      </div>
    </Paper>
    <Group gap="xs" wrap="nowrap" mt="md">
      <IconBrandGithub size={22} aria-hidden />
      <div>
        <SourceLink href="https://github.com/lyteenb/Piano-Bell">github.com/lyteenb/Piano-Bell</SourceLink>
        <Text size="xs" c="dimmed">Piano Bell · 非商业开源项目</Text>
      </div>
    </Group>
  </section>
}

export function ModelSettings({ opened, setOpened, support, busy, library }: Props) {
  const { sources, inventory, job, error, storage, persisted } = library
  const [welcome, setWelcome] = useState(false)
  const [confirm, setConfirm] = useState<Pack>()
  const [draft, setDraft] = useState(sources)
  useEffect(() => {
    if (welcomed) return
    try { setWelcome(!localStorage.getItem(welcomeKey)) } catch { setWelcome(true) }
  }, [])
  useEffect(() => {
    if (opened) {
      setDraft(sources)
      setConfirm(undefined)
      void refreshLibrary()
    }
  }, [opened])
  function entered() {
    if (!welcome) return
    welcomed = true
    try { localStorage.setItem(welcomeKey, '1') } catch { /* only remember this session */ }
    setWelcome(false)
  }
  const dirty = packs.some(key => draft[key] !== sources[key])
  const blocked = !!job || busy
  return <>
    <Modal opened={welcome} onClose={() => {}} withCloseButton={false} closeOnEscape={false} closeOnClickOutside={false}
      centered size="lg" title={<Text span fw={700} size="xl">欢迎使用 Piano Bell</Text>} overlayProps={{ blur: 4 }}>
      <Stack gap="md">
        <Text size="sm">把钢琴演奏转为 MIDI、五线谱和瀑布流视频。文件在浏览器内处理，首次使用按需下载模型。</Text>
        <Group gap={6} wrap="nowrap">
          <Text size="sm" fw={600}>推荐使用配备 16 GB 或更大内存的电脑</Text>
          <InfoTip label="查看内存建议详情" width={300}>
            <Text size="sm">在手机、平板或内存低于 16 GB 的电脑上，界面可能显示不完整，DuET 也可能无法加载或完成制谱。建议在运行 DuET 前确保可用内存大于 6 GB。</Text>
          </InfoTip>
        </Group>
        <Device support={support} library={library} />
        <Stack gap={7}>
          <Text fw={600} size="sm">从哪一步开始？</Text>
          <Text size="sm">① 有音频或视频，先下载 Transkun。已有 MIDI 可直接导入。</Text>
          <Text size="sm">② 想生成五线谱，再下载 DuET。跳过 DuET 仍可跟弹，也可在「乐谱」页导出演奏 MIDI 和项目包。</Text>
          <Text size="sm">③ 钢琴音源默认按曲目加载。网络不稳定时，建议提前下载完整采样。</Text>
        </Stack>
        <Text size="xs" c="dimmed">建议使用桌面版 Chrome 或 Edge。模型保存在当前浏览器，清除站点数据会移除模型和本地项目，请定期导出项目包备份。</Text>
        <Group justify="flex-end">
          <Button color="felt" rightSection={<IconArrowRight size={16} />} onClick={() => { entered(); setOpened(true) }}>打开模型设置</Button>
        </Group>
      </Stack>
    </Modal>
    <Drawer opened={opened} onClose={() => setOpened(false)} onEnterTransitionEnd={entered}
      position="right" size={480} title={<Text span fw={700} size="lg">模型源设置</Text>} zIndex={240} overlayProps={{ backgroundOpacity: 0.35, blur: 2 }}>
      <Stack gap="md">
        <div>
          <Text size="sm">可直接下载，也可手动导入。完成后对应功能自动开启。关闭设置可继续下载，请保留此页面。</Text>
          <Text size="xs" mt={5} c="dimmed">{storage?.quota ? '本站已用 ' + formatBytes(storage.usage ?? 0) + ' · 可用约 ' + formatBytes(storage.quota - (storage.usage ?? 0)) + ' · ' : ''}
            {persisted ? '已获持久存储权限' : '空间不足时浏览器可能清理缓存'}</Text>
        </div>
        {error && <Alert color="red" title="模型存储与下载">{error}</Alert>}
        {dirty && <Alert color="yellow" p="xs">
          <Group justify="space-between" gap="xs" wrap="wrap">
            <Text size="xs">自定义模型源有未保存修改，已暂停下载与导入。请先保存或放弃修改。</Text>
            <Button size="compact-xs" variant="default" onClick={() => setDraft(sources)}>恢复并解锁</Button>
          </Group>
        </Alert>}
        {packs.map(pack => {
          const meta = details[pack]
          const stat = inventory[pack]
          const current = job?.pack === pack ? job : undefined
          const piano = pack === 'pianoBase'
          const saved = stat?.ready ? manualFiles[pack] : stat?.complete ?? []
          const total = current?.total || stat?.total || 0
          const loaded = current?.loaded ?? stat?.loaded ?? 0
          const hasPartial = !!stat?.partial && (loaded > 0 || saved.length > 0)
          const label = current ? current.deleting ? '删除中' : current.importing ? '导入中' : '下载中' : stat?.ready ? '已下载' : hasPartial ? '部分缓存' : piano ? '按需加载' : '未下载'
          return <Paper key={pack} data-pack={pack} withBorder radius="md" p="md">
            <Stack gap="xs">
              <Group justify="space-between" gap={6}>
                <Text fw={650}>{meta.name} · {meta.action}</Text>
                <Badge variant="light" color={stat?.ready ? 'teal' : current || hasPartial ? 'blue' : 'gray'}>{label}</Badge>
              </Group>
              <Text size="sm">{meta.description}</Text>
              {piano && !stat?.ready && <Text size="xs" c="dimmed">可暂不下载完整音源。MIDI 合成时只加载本曲需要的采样，之后复用。首次播放、换曲或提高音质可能需要等待。离线缺少采样时可能回退到内置音色。</Text>}
              {total > 0 && !stat?.ready && <Progress value={100 * loaded / total} size="sm" color="teal" animated={!!current} />}
              <Group justify="space-between" gap={6}>
                <Text size="xs" c="dimmed">{total ? (stat?.ready ? '' : formatBytes(loaded) + ' / ') + formatBytes(total) : '约 ' + meta.size}</Text>
                <Group gap={6}>
                  {current && !current.deleting && <Button variant="light" size="xs" color="gray" onClick={pauseDownload} leftSection={<IconPlayerPause size={14}/>}>{current.importing ? '取消' : '暂停'}</Button>}
                  {!current && hasPartial && <Button size="xs" color="red" variant="subtle" disabled={blocked} onClick={() => setConfirm(pack)} leftSection={<IconTrash size={14} />}>删除</Button>}
                  {!current && !stat?.ready && <Button color="felt" size="xs" disabled={blocked || dirty || !stat || support?.cache === false || (!piano && support?.wasm === false)} onClick={() => void changePack(pack)} leftSection={<IconDownload size={14} />}>
                    {piano ? '完整下载' : hasPartial ? '继续下载' : '下载模型'}
                  </Button>}
                </Group>
              </Group>
              {current && !current.deleting && !current.importing && <Alert color="blue" p="xs" role="status">
                <Text size="xs">若浏览器询问是否允许「访问此设备上的其他应用和服务」，请选择「允许」。若已阻止，请在地址栏左侧的「此网站的权限」中开启「设备上的应用」，刷新后重试。</Text>
              </Alert>}
              <Accordion variant="contained" radius="sm" className="manual-model-accordion">
                <Accordion.Item value="manual">
                  <Accordion.Control py={4}>
                    <Text size="xs" fw={600} c="felt.7">手动下载与导入 · {saved.length}/{manualFiles[pack].length}</Text>
                  </Accordion.Control>
                  <Accordion.Panel>
                    <Stack gap={8}>
                      <Text size="xs" c="dimmed">{piano ? '任选一个地址下载音源 ZIP，保持原样，无需解压。' : '每行任选一个地址下载，可逐个或批量导入，顺序不限。打勾表示已保存。'}文件仅在本机校验和保存。</Text>
                      {manualFiles[pack].map(name => <Group key={name} gap={6} justify="space-between" wrap="wrap">
                        <Group gap={4} wrap="nowrap" style={{ minWidth: 0, flex: '1 1 160px' }}>
                          <Text size="xs" style={{ overflowWrap: 'anywhere' }}>{name}</Text>
                          {saved.includes(name) && <IconCheck size={15} stroke={3} color="var(--mantine-color-teal-7)" role="img" aria-label={name + ' 已保存'} />}
                        </Group>
                        <Group gap={6} wrap="nowrap">
                          <Anchor size="xs" className="manual-model-link" href={FALLBACK_MODEL_SOURCES[pack] + name + '?download=true'} target="_blank" rel="noreferrer">原站</Anchor>
                          <Anchor size="xs" className="manual-model-link" href={DEFAULT_MODEL_SOURCES[pack] + name + '?download=true'} target="_blank" rel="noreferrer">镜像</Anchor>
                        </Group>
                      </Group>)}
                      {!stat?.ready && <FileButton multiple onChange={files => { if (files.length) void changePack(pack, false, files) }}>
                        {props => <Button {...props} variant="default" size="sm" disabled={blocked || dirty || !stat || support?.cache === false}>
                          {piano ? '导入音源 ZIP' : '导入一个或多个文件'}
                        </Button>}
                      </FileButton>}
                    </Stack>
                  </Accordion.Panel>
                </Accordion.Item>
              </Accordion>
              {confirm === pack && <Alert color="red">
                <Text size="sm">删除 {meta.name} 的本地缓存？{piano ? '之后将按曲目重新加载。' : '重新下载前无法使用该功能。'}已保存项目不受影响。</Text>
                <Group justify="flex-end" mt="xs">
                  <Button size="xs" variant="default" onClick={() => setConfirm(undefined)}>取消</Button>
                  <Button size="xs" color="red" disabled={blocked} onClick={() => { setConfirm(undefined); void changePack(pack, true) }}>确认删除</Button>
                </Group>
              </Alert>}
            </Stack>
          </Paper>
        })}
        <Accordion variant="separated">
          <Accordion.Item value="sources">
            <Accordion.Control>自定义模型源</Accordion.Control>
            <Accordion.Panel><Stack gap="sm">
              <Text size="xs" c="dimmed">保存后使用新目录。旧目录的缓存会保留，切回后可继续使用或删除。请仅使用可信的模型源。</Text>
              {packs.map(pack => <TextInput key={pack} id={'model-source-' + pack.replace('Base', '')} disabled={blocked} label={details[pack].name + ' 模型目录 URL'} value={draft[pack]}
                onChange={event => setDraft({ ...draft, [pack]: event.currentTarget.value })} />)}
              <Group justify="space-between">
                <Button variant="default" size="xs" disabled={blocked} onClick={() => setDraft(getDefaultModelSources())}>恢复默认</Button>
                <Button size="xs" color="felt" disabled={blocked || !dirty} leftSection={<IconCheck size={14}/>} onClick={() => {
                  const saved = saveSources(draft)
                  if (saved) setDraft(saved)
                }}>保存模型源</Button>
              </Group>
            </Stack></Accordion.Panel>
          </Accordion.Item>
        </Accordion>
        <Device support={support} library={library} />
        <ProjectCredits />
      </Stack>
    </Drawer>
  </>
}
