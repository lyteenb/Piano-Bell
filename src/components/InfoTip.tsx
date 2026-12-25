import { useState, type KeyboardEvent, type ReactNode } from 'react'
import { ActionIcon, Popover, Text } from '@mantine/core'
import { IconHelpCircle } from '@tabler/icons-react'

interface InfoTipProps {
  children: ReactNode
  label?: string
  width?: number
}

export function InfoTip({ children, label = '查看说明', width = 340 }: InfoTipProps) {
  const [opened, setOpened] = useState(false)
  const closeOnEscape = (event: KeyboardEvent) => {
    if (!opened || event.key !== 'Escape') return
    event.stopPropagation()
    setOpened(false)
  }

  return (
    <Popover opened={opened} onChange={setOpened} width={width} position="bottom-start" withArrow shadow="md" withinPortal zIndex={400} arrowSize={10} offset={8}>
      <Popover.Target>
        <ActionIcon
          type="button"
          className="info-tip-trigger"
          variant="subtle"
          color="gray"
          size={24}
          radius="xl"
          aria-label={label}
          onClick={(event) => { event.stopPropagation(); setOpened((value) => !value) }}
          onKeyDown={closeOnEscape}
        >
          <IconHelpCircle size={17} stroke={1.8} />
        </ActionIcon>
      </Popover.Target>
      <Popover.Dropdown className="info-tip-panel" tabIndex={-1} onKeyDown={closeOnEscape}>
        {typeof children === 'string' ? <Text size="xs" lh={1.65}>{children}</Text> : children}
      </Popover.Dropdown>
    </Popover>
  )
}