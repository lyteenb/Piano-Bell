import princessIcon from '../assets/princess-bubblegum.svg?inline'
import { HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MantineProvider, createTheme, type MantineColorsTuple } from '@mantine/core'
import { Notifications } from '@mantine/notifications'
import { useEffect, useState } from 'react'
import '@mantine/core/styles.css'
import '@mantine/dropzone/styles.css'
import '@mantine/notifications/styles.css'
import '../styles.css'

const felt: MantineColorsTuple = ['#fff0f1', '#ffe0e3', '#f7bec4', '#ef969f', '#e87783', '#df5666', '#c94758', '#a93847', '#8a2f3b', '#6d2630']
const brass: MantineColorsTuple = ['#fbf7ed', '#f4ecd5', '#e9d6a8', '#dcbd75', '#d0a54f', '#bd9140', '#a97d34', '#8f682c', '#765526', '#604521']

const theme = createTheme({
  primaryColor: 'felt',
  primaryShade: 6,
  colors: { felt, brass },
  defaultRadius: 'sm',
  fontFamily: '"Noto Sans SC", "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif',
  headings: { fontFamily: '"Noto Sans SC", "Microsoft YaHei UI", "PingFang SC", sans-serif', fontWeight: '700' },
  cursorType: 'pointer',
})

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' },
      { name: 'theme-color', content: '#16232d' },
      { name: 'apple-mobile-web-app-capable', content: 'yes' },
      { name: 'apple-mobile-web-app-title', content: 'Piano Bell' },
      { title: 'Piano Bell' },
      { name: 'description', content: '浏览器端钢琴转 MIDI、DuET 乐谱规范化、MusicXML 排版与 Trifle 瀑布流。' },
    ],
    links: [
      { rel: 'icon', type: 'image/svg+xml', sizes: 'any', href: princessIcon },
      { rel: 'manifest', href: '/manifest.webmanifest' },
      { rel: 'apple-touch-icon', href: '/icon-512.png' },
    ],
  }),
  shellComponent: RootDocument,
})

function RootDocument({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, refetchOnWindowFocus: false } } }))
  useEffect(() => {
    if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !import.meta.env.PROD) return
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined)
  }, [])
  return (
    <html lang="zh-CN">
      <head><HeadContent /></head>
      <body>
        <MantineProvider theme={theme} defaultColorScheme="light">
          <QueryClientProvider client={queryClient}>
            <Notifications position="bottom-left" limit={3} autoClose={3500} />
            {children}
          </QueryClientProvider>
        </MantineProvider>
        <Scripts />
      </body>
    </html>
  )
}
