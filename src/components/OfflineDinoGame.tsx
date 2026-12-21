import { useEffect, useRef } from 'react'

const WORLD_W = 720
const WORLD_H = 220
const GROUND_Y = 178
const CELL = 2.15
const DINO_X = 58
const DINO_H = 22 * CELL
const DINO_GROUND_Y = GROUND_Y - DINO_H
const GRAVITY = 1350
const JUMP_VELOCITY = -500
const BASE_SPEED = 260
const MAX_SPEED = 460
const HIGH_SCORE_KEY = 'piano-bell-offline-dino-high-score'

const COLORS = {
  background: '#edf2f0',
  ink: '#16232d',
  muted: '#61727c',
  ground: '#8da0a6',
  groundDash: '#c4d0d2',
  cloud: '#d6e1e2',
  cactus: '#2d7c78',
  cactusLight: '#73c4bc',
  felt: '#9c3f4a',
}

// Original pixel silhouette inspired by classic offline browser runners.
const DINO_BODY = [
  '................#####...',
  '...............#######..',
  '...............##o####..',
  '...............#######..',
  '...............######...',
  '...............#####....',
  '#..............######...',
  '##.............#####....',
  '###...........######....',
  '####.........########...',
  '.####################...',
  '..###################...',
  '...##################...',
  '....#################...',
  '.....###############....',
  '.....##############.....',
  '......############......',
  '......##########........',
]

type GameMode = 'idle' | 'running' | 'over'
type ObstacleKind = 'small' | 'tall' | 'cluster'

interface Obstacle { kind: ObstacleKind; x: number; w: number; h: number }
interface Cloud { x: number; y: number; scale: number }

interface GameState {
  mode: GameMode
  dinoY: number
  vy: number
  grounded: boolean
  distance: number
  score: number
  highScore: number
  speed: number
  obstacles: Obstacle[]
  clouds: Cloud[]
  nextSpawn: number
  groundOffset: number
}

function initialClouds(): Cloud[] {
  return [
    { x: 92, y: 38, scale: 1 },
    { x: 326, y: 68, scale: 0.8 },
    { x: 560, y: 34, scale: 1.08 },
  ]
}

function createState(highScore: number): GameState {
  return {
    mode: 'idle',
    dinoY: DINO_GROUND_Y,
    vy: 0,
    grounded: true,
    distance: 0,
    score: 0,
    highScore,
    speed: BASE_SPEED,
    obstacles: [],
    clouds: initialClouds(),
    nextSpawn: 1.05,
    groundOffset: 0,
  }
}

function padScore(value: number): string {
  return String(Math.max(0, Math.floor(value))).padStart(5, '0')
}

function intersects(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

function spawnObstacle(state: GameState): void {
  const roll = Math.random()
  let obstacle: Obstacle
  if (state.score >= 35 && roll < 0.24) {
    obstacle = { kind: 'cluster', x: WORLD_W + 18, w: 56, h: 34 + Math.random() * 12 }
  } else if (roll > 0.55) {
    obstacle = { kind: 'tall', x: WORLD_W + 18, w: 28, h: 44 + Math.random() * 10 }
  } else {
    obstacle = { kind: 'small', x: WORLD_W + 18, w: 26, h: 30 + Math.random() * 10 }
  }
  state.obstacles.push(obstacle)
  const gap = 300 + Math.random() * 180 + obstacle.w
  state.nextSpawn = Math.max(0.66, gap / state.speed)
}

function drawCloud(ctx: CanvasRenderingContext2D, cloud: Cloud): void {
  const s = cloud.scale
  ctx.fillStyle = COLORS.cloud
  ctx.fillRect(cloud.x, cloud.y + 6 * s, 36 * s, 6 * s)
  ctx.fillRect(cloud.x + 8 * s, cloud.y, 18 * s, 6 * s)
  ctx.fillRect(cloud.x + 24 * s, cloud.y + 3 * s, 10 * s, 3 * s)
}

function drawGround(ctx: CanvasRenderingContext2D, offset: number): void {
  ctx.fillStyle = COLORS.ground
  ctx.fillRect(0, GROUND_Y, WORLD_W, 2)
  ctx.fillStyle = COLORS.groundDash
  const shift = offset % 48
  for (let i = -1; i < Math.ceil(WORLD_W / 48) + 2; i++) {
    const x = i * 48 - shift
    ctx.fillRect(x, GROUND_Y + 8, 14, 2)
    if (i % 2 === 0) ctx.fillRect(x + 25, GROUND_Y + 17, 5, 2)
  }
}

function drawCactusStem(ctx: CanvasRenderingContext2D, cx: number, height: number): void {
  const top = GROUND_Y - height
  ctx.fillStyle = COLORS.cactus
  ctx.fillRect(cx - 4, top, 8, height)
  const leftY = top + height * 0.38
  ctx.fillRect(cx - 12, leftY, 5, height * 0.28)
  ctx.fillRect(cx - 12, leftY, 9, 5)
  const rightY = top + height * 0.22
  ctx.fillRect(cx + 7, rightY, 5, height * 0.32)
  ctx.fillRect(cx + 3, rightY, 9, 5)
  ctx.fillStyle = COLORS.cactusLight
  ctx.fillRect(cx - 2, top + 4, 2, Math.max(6, height - 10))
}

function drawObstacle(ctx: CanvasRenderingContext2D, obstacle: Obstacle): void {
  if (obstacle.kind === 'cluster') {
    drawCactusStem(ctx, obstacle.x + 14, obstacle.h * 0.78)
    drawCactusStem(ctx, obstacle.x + 28, obstacle.h)
    drawCactusStem(ctx, obstacle.x + 43, obstacle.h * 0.72)
  } else {
    drawCactusStem(ctx, obstacle.x + obstacle.w / 2, obstacle.h)
  }
}

function drawDino(ctx: CanvasRenderingContext2D, state: GameState): void {
  const c = CELL
  const airborne = Math.max(0, DINO_GROUND_Y - state.dinoY)
  if (airborne > 1) {
    ctx.save()
    ctx.globalAlpha = Math.max(0.06, 0.18 - airborne / 700)
    ctx.fillStyle = COLORS.ink
    ctx.beginPath()
    ctx.ellipse(DINO_X + 25, GROUND_Y + 2, 22, 4, 0, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  ctx.save()
  ctx.translate(DINO_X, state.dinoY)
  ctx.fillStyle = COLORS.ink
  for (let row = 0; row < DINO_BODY.length; row++) {
    const pixels = DINO_BODY[row]
    for (let col = 0; col < pixels.length; col++) {
      const pixel = pixels[col]
      if (pixel === '#') {
        ctx.fillStyle = COLORS.ink
        ctx.fillRect(col * c, row * c, c + 0.2, c + 0.2)
      } else if (pixel === 'o') {
        ctx.fillStyle = COLORS.background
        ctx.fillRect(col * c, row * c, c + 0.2, c + 0.2)
      }
    }
  }

  ctx.fillStyle = COLORS.ink
  ctx.fillRect(19 * c, 13 * c, 4 * c, 1.5 * c)
  ctx.fillRect(22 * c, 14 * c, 1.3 * c, 2.2 * c)

  if (state.mode === 'running' && !state.grounded) {
    ctx.fillRect(7 * c, 18 * c, 3 * c, 2.2 * c)
    ctx.fillRect(11 * c, 18 * c, 3 * c, 2.2 * c)
    ctx.fillRect(8 * c, 20 * c, 3.6 * c, c)
    ctx.fillRect(12 * c, 20 * c, 3.6 * c, c)
  } else if (state.mode === 'idle') {
    ctx.fillRect(6 * c, 18 * c, 3 * c, 4 * c)
    ctx.fillRect(11 * c, 18 * c, 3 * c, 4 * c)
  } else {
    const frame = Math.floor(state.distance / 26) % 2
    if (frame === 0) {
      ctx.fillRect(6 * c, 18 * c, 3 * c, 3.2 * c)
      ctx.fillRect(5 * c, 21 * c, 4 * c, c)
      ctx.fillRect(11 * c, 18 * c, 3 * c, 2.2 * c)
      ctx.fillRect(12 * c, 20 * c, 4 * c, c)
    } else {
      ctx.fillRect(6 * c, 18 * c, 3 * c, 2.2 * c)
      ctx.fillRect(5 * c, 20 * c, 4 * c, c)
      ctx.fillRect(11 * c, 18 * c, 3 * c, 3.2 * c)
      ctx.fillRect(12 * c, 21 * c, 4 * c, c)
    }
  }
  ctx.restore()
}

function drawHud(ctx: CanvasRenderingContext2D, state: GameState): void {
  ctx.fillStyle = COLORS.muted
  ctx.font = '600 12px "IBM Plex Mono", ui-monospace, monospace'
  ctx.textAlign = 'right'
  ctx.textBaseline = 'alphabetic'
  ctx.fillText(`HI ${padScore(state.highScore)}   ${padScore(state.score)}`, WORLD_W - 18, 26)

  if (state.mode === 'idle') {
    ctx.textAlign = 'left'
    ctx.font = '500 12px "Noto Sans SC", "Microsoft YaHei UI", sans-serif'
    ctx.fillText('点击 / 空格开始', 18, 26)
  } else if (state.mode === 'over') {
    ctx.textAlign = 'center'
    ctx.fillStyle = COLORS.felt
    ctx.font = '700 20px "IBM Plex Mono", ui-monospace, monospace'
    ctx.fillText('GAME OVER', WORLD_W / 2, 76)
    ctx.fillStyle = COLORS.muted
    ctx.font = '500 12px "Noto Sans SC", "Microsoft YaHei UI", sans-serif'
    ctx.fillText('点击 / 空格重开', WORLD_W / 2, 100)
  }
}

export function OfflineDinoGame() {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const actionRef = useRef<() => void>(() => undefined)

  useEffect(() => {
    const canvas = canvasRef.current
    const wrap = wrapRef.current
    if (!canvas || !wrap) return
    let highScore = 0
    try { highScore = Math.max(0, Number(localStorage.getItem(HIGH_SCORE_KEY)) || 0) } catch { /* storage unavailable */ }
    const state = createState(highScore)

    const syncMode = () => { wrap.dataset.gameState = state.mode }
    const resetRun = () => {
      state.mode = 'running'
      state.dinoY = DINO_GROUND_Y
      state.vy = 0
      state.grounded = true
      state.distance = 0
      state.score = 0
      state.speed = BASE_SPEED
      state.obstacles = []
      state.nextSpawn = 1.05
      state.groundOffset = 0
      syncMode()
    }

    const triggerAction = () => {
      if (state.mode === 'over') { resetRun(); return }
      if (state.mode === 'idle') resetRun()
      if (state.grounded) {
        state.vy = JUMP_VELOCITY
        state.grounded = false
      }
    }
    actionRef.current = triggerAction
    syncMode()

    const update = (dt: number) => {
      if (state.mode !== 'over') {
        const drift = state.mode === 'running' ? Math.max(10, state.speed * 0.08) : 10
        for (const cloud of state.clouds) {
          cloud.x -= drift * dt
          if (cloud.x < -64) {
            cloud.x = WORLD_W + 24 + Math.random() * 90
            cloud.y = 28 + Math.random() * 50
            cloud.scale = 0.75 + Math.random() * 0.45
          }
        }
      }

      if (state.mode === 'idle') {
        state.groundOffset = (state.groundOffset + 14 * dt) % 48
        return
      }
      if (state.mode !== 'running') return

      state.distance += state.speed * dt
      state.score = Math.floor(state.distance / 14)
      state.speed = Math.min(MAX_SPEED, BASE_SPEED + state.score * 0.9)
      state.groundOffset = (state.groundOffset + state.speed * dt) % 48

      if (!state.grounded) {
        state.vy += GRAVITY * dt
        state.dinoY += state.vy * dt
        if (state.dinoY >= DINO_GROUND_Y) {
          state.dinoY = DINO_GROUND_Y
          state.vy = 0
          state.grounded = true
        }
      }

      state.nextSpawn -= dt
      if (state.nextSpawn <= 0) spawnObstacle(state)
      for (const obstacle of state.obstacles) obstacle.x -= state.speed * dt
      state.obstacles = state.obstacles.filter((obstacle) => obstacle.x + obstacle.w > -20)

      const dinoBox = { x: DINO_X + 6 * CELL, y: state.dinoY + 2 * CELL, w: 16 * CELL, h: 19 * CELL }
      const hit = state.obstacles.some((obstacle) => intersects(dinoBox, {
        x: obstacle.x + 3,
        y: GROUND_Y - obstacle.h,
        w: obstacle.w - 6,
        h: obstacle.h,
      }))
      if (hit) {
        state.mode = 'over'
        state.dinoY = DINO_GROUND_Y
        state.vy = 0
        state.grounded = true
        if (state.score > state.highScore) {
          state.highScore = state.score
          try { localStorage.setItem(HIGH_SCORE_KEY, String(state.highScore)) } catch { /* storage unavailable */ }
        }
        syncMode()
      }
    }

    const draw = () => {
      const cssWidth = canvas.clientWidth
      const cssHeight = canvas.clientHeight
      if (cssWidth < 10 || cssHeight < 10) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const pixelWidth = Math.max(1, Math.round(cssWidth * dpr))
      const pixelHeight = Math.max(1, Math.round(cssHeight * dpr))
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth
        canvas.height = pixelHeight
      }

      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.fillStyle = COLORS.background
      ctx.fillRect(0, 0, pixelWidth, pixelHeight)

      const scale = Math.min(cssWidth / WORLD_W, cssHeight / WORLD_H)
      const offsetX = (cssWidth - WORLD_W * scale) / 2
      const offsetY = (cssHeight - WORLD_H * scale) / 2
      ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * offsetX, dpr * offsetY)

      ctx.fillStyle = COLORS.background
      ctx.fillRect(0, 0, WORLD_W, WORLD_H)
      for (const cloud of state.clouds) drawCloud(ctx, cloud)
      drawGround(ctx, state.groundOffset)
      for (const obstacle of state.obstacles) drawObstacle(ctx, obstacle)
      drawDino(ctx, state)
      drawHud(ctx, state)
      ctx.setTransform(1, 0, 0, 1, 0, 0)
    }

    let raf = 0
    let last = performance.now()
    const frame = (now: number) => {
      const dt = Math.min(0.04, Math.max(0, (now - last) / 1000))
      last = now
      update(dt)
      draw()
      raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)

    return () => {
      cancelAnimationFrame(raf)
      actionRef.current = () => undefined
    }
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || (event.code !== 'Space' && event.code !== 'ArrowUp')) return
      const target = event.target as HTMLElement | null
      if (target?.closest('button, a, input, textarea, select, [contenteditable="true"]')) return
      const wrap = wrapRef.current
      if (!wrap) return
      const active = document.activeElement
      if (active !== wrap && !wrap.contains(active) && !wrap.matches(':hover')) return
      event.preventDefault()
      actionRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div
      ref={wrapRef}
      className="offline-game"
      tabIndex={0}
      role="application"
      aria-label="离线小恐龙：点击或按空格跳跃"
      onPointerDown={(event) => {
        event.preventDefault()
        event.currentTarget.focus()
        actionRef.current()
      }}
    >
      <canvas ref={canvasRef} aria-hidden="true" />
    </div>
  )
}