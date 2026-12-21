import { createFileRoute } from '@tanstack/react-router'
import { PianoBellApp } from '../components/PianoBellApp'

export const Route = createFileRoute('/')({ component: Home })

function Home() {
  return <PianoBellApp />
}
