import { useEffect, useId, useRef, useState, type PointerEvent, type ReactNode } from 'react'

export interface LiquidGlassBarProps {
  tone: 'light' | 'dark'
  className?: string
  fullWidth?: boolean
  children: ReactNode
}

// Only the curved shoulders bend the view. Trace rays from air into the
// elliptical rim, storing the inward sampling vector in the red/green pair.
function makeLens(width: number, height: number) {
  const canvas = document.createElement('canvas')
  const w = canvas.width = width * 2
  const h = canvas.height = height * 2
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const pixels = ctx.createImageData(w, h)
  const reflection = ctx.createImageData(w, h)
  const radius = Math.min(w, h) / 2
  const rim = radius * 0.56
  const span = w / 2 - radius
  const depth = radius * 1.42
  const scale = depth * 1.12 // twice the maximum offset in CSS pixels
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = x + 0.5 - w / 2
      const dx = px - Math.max(-span, Math.min(span, px))
      const dy = y + 0.5 - h / 2
      const distance = Math.hypot(dx, dy)
      const u = Math.min(1, Math.max(0, 1 - (radius - distance) / rim))
      const angle = Math.asin(u)
      const bend = angle - Math.asin(u / 1.48)
      const travel = depth * (0.7 + 0.3 * Math.cos(angle)) * Math.tan(bend)
      const gain = 255 * travel / (2 * scale * Math.max(distance, 1))
      const i = (y * w + x) * 4
      pixels.data[i] = 127.5 - dx * gain
      pixels.data[i + 1] = 127.5 - dy * gain
      // Blue masks the sharper rim over a diffuse center.
      pixels.data[i + 2] = 255 * Math.min(1, u * 1.45)
      pixels.data[i + 3] = 255

      // Grazing light catches the two rounded ends at different angles.
      // Keep this pass independent from the moving background and the text.
      if (u > 0) {
        const incidence = (dx * 0.68 + dy * 0.73) / distance
        const key = Math.max(0, -incidence) ** 6
        const bounce = Math.max(0, incidence) ** 8
        const glint = (0.87 * key + 0.66 * bounce) * u ** 8
        const caustic = Math.exp(-(((u - 0.78) / 0.13) ** 2)) * (key + bounce)
        reflection.data[i] = 240 + 15 * key
        reflection.data[i + 1] = 250
        reflection.data[i + 2] = 255
        reflection.data[i + 3] = 255 * (glint + 0.29 * caustic)
      }
    }
  }
  ctx.putImageData(pixels, 0, 0)
  const url = canvas.toDataURL()
  ctx.putImageData(reflection, 0, 0)
  return { url, light: canvas.toDataURL(), width, height, scale }
}

export function LiquidGlassBar({ tone, className = '', fullWidth, children }: LiquidGlassBarProps) {
  const host = useRef<HTMLDivElement>(null)
  const id = 'lens-' + useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const [lens, setLens] = useState<ReturnType<typeof makeLens>>()

  // Animate just the highlight. With reduced motion CSS skips the
  // transform transition, so there is no transitionrun event either.
  useEffect(() => {
    const el = host.current
    if (!el || typeof KeyframeEffect === 'undefined' || !('pseudoElement' in KeyframeEffect.prototype)) return
    let stretch: Animation | undefined
    const onSlide = (event: TransitionEvent) => {
      const tabs = event.target
      if (event.propertyName !== 'transform' || event.pseudoElement !== '::before'
        || !(tabs instanceof HTMLElement) || !tabs.matches('.floating-mode-tabs')) return
      stretch?.cancel()
      stretch = tabs.animate([
        { scale: '1 1' },
        { scale: '1.18 0.96', offset: 0.3 },
        { scale: '1 1' },
      ], { duration: 350, easing: 'ease-out', pseudoElement: '::before' })
    }
    el.addEventListener('transitionrun', onSlide)
    return () => {
      el.removeEventListener('transitionrun', onSlide)
      stretch?.cancel()
    }
  }, [])

  const trackLight = (event: PointerEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    const rect = el.getBoundingClientRect()
    el.style.setProperty('--lg-x', (event.clientX - rect.left) + 'px')
    el.style.setProperty('--lg-y', (event.clientY - rect.top) + 'px')
  }

  useEffect(() => {
    const el = host.current
    if (!el || !window.ResizeObserver || !/Chrom(e|ium)\//.test(navigator.userAgent)
      || !CSS.supports('backdrop-filter', 'url(#lens)')) return
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const { offsetWidth: w, offsetHeight: h } = el
        if (w && h) setLens(makeLens(w, h))
      })
    })
    observer.observe(el)
    return () => { observer.disconnect(); cancelAnimationFrame(frame) }
  }, [])

  return (
    <div ref={host} className={`lg-bar-host lg-tone-${tone} ${fullWidth ? 'is-full' : ''} ${className}`}
      onPointerLeave={(event) => {
        event.currentTarget.style.removeProperty('--lg-x')
        event.currentTarget.style.removeProperty('--lg-y')
      }}
      onPointerDown={trackLight}
      onPointerMove={trackLight}>
      {lens && (
        <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute', pointerEvents: 'none' }}>
          <defs>
            <filter id={id} x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
              <feGaussianBlur in="SourceGraphic" stdDeviation="5.5" edgeMode="duplicate" result="center" />
              <feGaussianBlur in="SourceGraphic" stdDeviation="1.25" edgeMode="duplicate" result="soft" />
              <feImage href={lens.url} width={lens.width} height={lens.height} preserveAspectRatio="none" result="offset" />
              <feDisplacementMap in="soft" in2="offset" scale={lens.scale} xChannelSelector="R" yChannelSelector="G" result="warped" />
              <feColorMatrix in="offset" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 1 0 0" result="rim" />
              <feComposite in="warped" in2="rim" operator="in" result="edge" />
              <feComposite in="edge" in2="center" operator="over" />
            </filter>
          </defs>
        </svg>
      )}
      <div className="lg-lens" aria-hidden="true"
        style={lens ? {
          backdropFilter: `url(#${id}) saturate(158%)`,
          backgroundImage: `url("${lens.light}"), var(--glass-wash)`,
        } : undefined} />
      <div className="lg-bar-content">{children}</div>
    </div>
  )
}
