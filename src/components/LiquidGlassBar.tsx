import { useEffect, useId, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import LiquidGlass from 'liquid-glass-react'

export interface LiquidGlassBarProps {
  tone: 'light' | 'dark'
  className?: string
  padding?: string
  cornerRadius?: number
  fullWidth?: boolean
  mode?: 'standard' | 'polar' | 'prominent' | 'shader'
  children: ReactNode
}

// Cache generated capsule displacement maps by exact pixel dimensions.
const mapCache = new Map<string, string>()

function buildCapsuleDisplacementMap(w: number, h: number, bezel: number): string {
  const key = `${w}x${h}x${bezel}`
  const cached = mapCache.get(key)
  if (cached) return cached

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''

  const img = ctx.createImageData(w, h)
  const data = img.data
  const r = h / 2
  const halfW = w / 2
  const halfH = h / 2
  const straightHalf = Math.max(0, halfW - r)

  // Apple squircle / quartic convex glass bezel height profile.
  const heightAt = (t: number) => Math.pow(1 - Math.pow(1 - t, 4), 0.25)

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const px = x + 0.5 - halfW
      const py = y + 0.5 - halfH
      const qx = Math.max(Math.abs(px) - straightHalf, 0)
      const dist = Math.hypot(qx, py)
      const d = r - dist

      let dx = 0
      let dy = 0
      if (d > 0 && d < bezel) {
        let nx = 0
        let ny = 0
        if (Math.abs(px) > straightHalf) {
          const len = Math.max(1e-5, dist)
          nx = (px > 0 ? qx : -qx) / len
          ny = py / len
        } else {
          ny = py >= 0 ? 1 : -1
        }
        const t = d / bezel
        const eps = 0.01
        const slope = (heightAt(Math.min(1, t + eps)) - heightAt(Math.max(0, t - eps))) / (2 * eps)
        const mag = Math.min(1, slope * 0.28)
        dx = -nx * mag
        dy = -ny * mag
      }

      const idx = (y * w + x) * 4
      data[idx] = Math.round(Math.max(0, Math.min(255, (dx * 0.5 + 0.5) * 255)))
      data[idx + 1] = Math.round(Math.max(0, Math.min(255, (dy * 0.5 + 0.5) * 255)))
      data[idx + 2] = 128
      data[idx + 3] = 255
    }
  }

  ctx.putImageData(img, 0, 0)
  const url = canvas.toDataURL()
  if (mapCache.size > 48) mapCache.clear()
  mapCache.set(key, url)
  return url
}

function supportsSvgBackdrop(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  // Only Chromium engines reliably refract live backdrop pixels through SVG url(#id) filters.
  const isChromium = /Chrome|Edg|Chromium/i.test(ua) && !/Firefox/i.test(ua)
  return isChromium && typeof CSS !== 'undefined' && CSS.supports('backdrop-filter', 'url(#a) blur(2px)')
}

/**
 * Apple Liquid Glass capsule built on top of `liquid-glass-react`.
 * Adds an aspect-exact Snell's-law convex bevel displacement map + RGB dispersion
 * applied via `backdrop-filter: url(#...)` in Chromium, with crisp crystal
 * blur fallback in Safari/Firefox and SSR prerendering.
 */
export function LiquidGlassBar({
  tone,
  className = '',
  padding = '4px',
  cornerRadius = 999,
  fullWidth = false,
  mode = 'shader',
  children,
}: LiquidGlassBarProps) {
  const [mounted, setMounted] = useState(false)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [canRefract, setCanRefract] = useState(false)
  const hostRef = useRef<HTMLDivElement>(null)
  const rawId = useId()
  const snellId = `pb-snell-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`

  useEffect(() => {
    setMounted(true)
    setCanRefract(supportsSvgBackdrop())
  }, [])

  useEffect(() => {
    if (!mounted) return
    const el = hostRef.current
    if (!el) return
    const measure = () => {
      const r = el.getBoundingClientRect()
      const w = Math.max(0, Math.round(r.width))
      const h = Math.max(0, Math.round(r.height))
      setSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [mounted])

  const bezel = Math.min(14, Math.max(9, Math.round(size.h * 0.32)))
  const mapUrl = useMemo(() => {
    if (!mounted || !canRefract || size.w < 16 || size.h < 16) return ''
    return buildCapsuleDisplacementMap(size.w, size.h, bezel)
  }, [mounted, canRefract, size.w, size.h, bezel])

  const isLight = tone === 'light'
  const maxDisp = isLight ? 24 : 28
  const aberration = isLight ? 0.14 : 0.16

  useEffect(() => {
    if (!mounted) return
    const el = hostRef.current
    if (!el) return
    const warp = el.querySelector<HTMLElement>('.glass__warp')
    if (!warp) return
    if (canRefract && mapUrl) {
      warp.style.filter = 'none'
      warp.style.backdropFilter = isLight
        ? `url(#${snellId}) blur(2px) saturate(185%) brightness(1.04)`
        : `url(#${snellId}) blur(2.2px) saturate(195%) brightness(1.08)`
      ;(warp.style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter = warp.style.backdropFilter
    } else {
      warp.style.filter = 'none'
      const fb = isLight ? 'blur(16px) saturate(180%) brightness(1.03)' : 'blur(16px) saturate(190%) brightness(1.06)'
      warp.style.backdropFilter = fb
      ;(warp.style as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter = fb
    }
  }, [mounted, canRefract, mapUrl, isLight, snellId])

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const el = hostRef.current
    if (!el) return
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) return
    el.style.setProperty('--lg-x', `${(((e.clientX - r.left) / r.width) * 100).toFixed(1)}%`)
    el.style.setProperty('--lg-y', `${(((e.clientY - r.top) / r.height) * 100).toFixed(1)}%`)
  }

  const hostClass = `lg-bar-host lg-tone-${tone}${fullWidth ? ' is-full' : ''}${className ? ` ${className}` : ''}`

  if (!mounted) {
    return (
      <div className={hostClass}>
        <div className="lg-bar-fallback" style={{ padding, borderRadius: `${cornerRadius}px` }}>
          <div className="lg-bar-content">{children}</div>
        </div>
      </div>
    )
  }

  return (
    <div ref={hostRef} className={hostClass} onPointerMove={onPointerMove}>
      {canRefract && mapUrl && (
        <svg className="lg-snell-svg" aria-hidden="true">
          <defs>
            <filter id={snellId} x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
              <feImage href={mapUrl} x="0" y="0" width={size.w} height={size.h} result="map" preserveAspectRatio="none" />
              <feDisplacementMap in="SourceGraphic" in2="map" scale={maxDisp * (1 + aberration)} xChannelSelector="R" yChannelSelector="G" result="dispR" />
              <feColorMatrix in="dispR" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="R" />
              <feDisplacementMap in="SourceGraphic" in2="map" scale={maxDisp} xChannelSelector="R" yChannelSelector="G" result="dispG" />
              <feColorMatrix in="dispG" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="G" />
              <feDisplacementMap in="SourceGraphic" in2="map" scale={maxDisp * (1 - aberration)} xChannelSelector="R" yChannelSelector="G" result="dispB" />
              <feColorMatrix in="dispB" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="B" />
              <feBlend in="R" in2="G" mode="screen" result="RG" />
              <feBlend in="RG" in2="B" mode="screen" />
            </filter>
          </defs>
        </svg>
      )}
      <LiquidGlass
        mode={mode}
        overLight={isLight}
        cornerRadius={cornerRadius}
        padding={padding}
        elasticity={0}
        displacementScale={0}
        blurAmount={0}
        saturation={isLight ? 185 : 195}
        aberrationIntensity={0}
        className={`lg-bar-shell lg-shell-${tone}${fullWidth ? ' is-full' : ''}`}
        style={{ position: 'relative', top: '50%', left: '50%' }}
      >
        <div className="lg-bar-content">{children}</div>
      </LiquidGlass>
    </div>
  )
}
