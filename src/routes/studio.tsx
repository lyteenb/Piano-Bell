import { createFileRoute } from '@tanstack/react-router'
import { PianoBellApp } from '../components/PianoBellApp'
import type { AppMode } from '../lib/types'

export const Route = createFileRoute('/studio')({
  validateSearch: (search: Record<string, unknown>): { mode?: AppMode } => {
    const modes: AppMode[] = ['input', 'transcribe', 'review', 'score', 'perform']
    return modes.includes(search.mode as AppMode) ? { mode: search.mode as AppMode } : {}
  },
  component: Studio,
})

function Studio() {
  const { mode } = Route.useSearch()
  return <PianoBellApp routeMode={mode} />
}
