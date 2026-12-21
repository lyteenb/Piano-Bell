import { Switch } from '@mantine/core'
import type { EngravingConfig } from '../lib/types'

type BooleanEngravingKey = 'auto_keys' | 'auto_spelling' | 'auto_runs' | 'auto_chords' | 'auto_gliss'

const OPTIONS: Array<{ key: BooleanEngravingKey; label: string }> = [
  { key: 'auto_keys', label: '自动调号拟合' },
  { key: 'auto_spelling', label: '调外音拼写' },
  { key: 'auto_runs', label: '快音与装饰音' },
  { key: 'auto_chords', label: '同奏和弦合并' },
  { key: 'auto_gliss', label: '滑音线' },
]

export function DuetOptionsPanel({ value, onChange }: { value: EngravingConfig; onChange: (next: EngravingConfig) => void }) {
  return (
    <div className="clip-duet-readable">
      <div className="clip-duet-readable-head"><strong>DuET 可读化</strong></div>
      <div className="clip-duet-switches">
        {OPTIONS.map((option) => (
          <Switch
            key={option.key}
            size="sm"
            color="felt"
            label={option.label}
            checked={Boolean(value[option.key])}
            onChange={(event) => onChange({ ...value, [option.key]: event.currentTarget.checked })}
          />
        ))}
      </div>
    </div>
  )
}