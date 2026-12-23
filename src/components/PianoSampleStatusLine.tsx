import { Group, Loader, Progress, Stack, Text } from '@mantine/core'
import { usePianoSampleStatus } from '../lib/visualizer/pianoSamples'

export function PianoSampleStatusLine({ compact = false }: { compact?: boolean }) {
  const status = usePianoSampleStatus()
  if (status.state === 'idle') return null
  if (status.state === 'loading') {
    const qualityLabel = status.quality === 'high' ? '高质量 · 16 层' : '快速 · 8 层'
    const percent = status.bytesTotal > 0
      ? Math.min(100, Math.round((status.bytesLoaded / status.bytesTotal) * 100))
      : status.total > 0 ? Math.round((status.loaded / status.total) * 100) : 0
    return (
      <Stack gap={4} className="piano-sample-status" aria-label="钢琴采样加载状态">
        <Group gap={6} wrap="nowrap">
          <Loader size={12} color="teal" />
          <Text size="xs" c="dimmed">正在加载 Salamander 采样钢琴（{qualityLabel}）· {percent}%</Text>
        </Group>
        <Progress value={percent} size={4} color="teal" aria-label="钢琴采样加载进度" />
      </Stack>
    )
  }
  if (status.state === 'ready') {
    const qualityLabel = status.quality === 'high' ? '16 层' : '8 层'
    return (
      <Text size="xs" c="dimmed" className="piano-sample-status" aria-label="钢琴采样已就绪">
        {compact ? `Salamander Grand Piano V3 · ${qualityLabel}已就绪` : `MIDI 合成 · Salamander Grand Piano V3 ${qualityLabel}力度采样已就绪`}
      </Text>
    )
  }
  return (
    <Stack gap={2} className="piano-sample-status" aria-label="钢琴采样加载失败">
      <Text size="xs" c="orange">采样钢琴加载失败，已回退内置合成</Text>
      {status.error && <Text size="xs" c="dimmed" className="piano-sample-error">{status.error}</Text>}
    </Stack>
  )
}
