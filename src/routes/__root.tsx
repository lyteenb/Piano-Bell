import { HeadContent, Scripts, createRootRoute } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MantineProvider, createTheme, type MantineColorsTuple } from '@mantine/core'
import { Notifications } from '@mantine/notifications'
import { useState } from 'react'
import '@mantine/core/styles.css'
import '@mantine/dropzone/styles.css'
import '@mantine/notifications/styles.css'
import appCss from '../styles.css?url'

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
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { name: 'theme-color', content: '#16232d' },
      { title: 'Piano Bell · 端侧钢琴工作台' },
      { name: 'description', content: '浏览器端钢琴转 MIDI、DuET 乐谱规范化、MusicXML 排版与 Trifle 瀑布流。' },
    ],
    links: [{ rel: 'stylesheet', href: appCss }, { rel: 'icon', href: 'data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 64 64%22><rect width=%2264%22 height=%2264%22 rx=%2216%22 fill=%22%2316232d%22/><path d=%22M12 36h8V20h4v16h8V26h4v10h8V16h4v20h4%22 stroke=%22%2369d2ff%22 stroke-width=%225%22 fill=%22none%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22/></svg>' }],
  }),
  shellComponent: RootDocument,
})

function RootDocument({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 5_000, refetchOnWindowFocus: false } } }))
  return (
    <html lang="zh-CN">
      <head><HeadContent /></head>
      <body>
        <MantineProvider theme={theme} defaultColorScheme="light">
          <QueryClientProvider client={queryClient}>
            <Notifications position="bottom-right" limit={4} />
            {children}
          </QueryClientProvider>
        </MantineProvider>
        <Scripts />
      </body>
    </html>
  )
}
