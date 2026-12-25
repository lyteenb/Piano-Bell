// A source clip follows the audio offset. A separate muted background has
// its own offset and can loop independently of the performance.
export interface SourceClip { start: number; end: number | null; offset: number }

export function videoPosition(time: number, duration: number, offset: number, loop: boolean, clip?: SourceClip) {
  const limit = Math.min(clip?.end ?? Infinity, Number.isFinite(duration) && duration > 0 ? duration : Infinity)
  const start = Math.min(clip?.start ?? 0, Math.max(0, limit - 0.001))
  const raw = clip ? start + time - clip.offset : time + offset
  const wrap = !clip && loop && Number.isFinite(limit)
  const position = wrap ? Math.max(0, raw) % limit : Math.min(Math.max(start, raw), Math.max(start, limit - 0.001))
  return { position, active: raw >= start && (wrap || raw < limit), wrap }
}

// This controller only owns muted video. Never seek an element providing the
// original soundtrack from the animation loop.
export class VideoFollower {
  private current: HTMLVideoElement | null = null
  private lastJump = -Infinity
  private failed = false
  private pending = false
  private generation = 0
  private rate = 1

  release() {
    if (this.current) {
      this.current.pause()
      this.current.playbackRate = this.rate
    }
    this.current = null
    this.failed = this.pending = false
    this.generation++
    this.lastJump = -Infinity
  }

  sync(video: HTMLVideoElement, time: number, playing: boolean, rate: number, offset: number,
    loop: boolean, jump: boolean, notify: () => void, clip?: SourceClip) {
    if (video !== this.current) {
      this.release()
      this.current = video
      jump = true
    }
    this.rate = rate
    if (!video.muted) video.muted = true
    if (video.error || !video.readyState) return
    const { position, active, wrap } = videoPosition(time, video.duration, offset, loop, clip)
    if (video.loop !== wrap) video.loop = wrap
    const run = playing && active && !this.failed
    if (!run && (!video.paused || this.pending)) {
      video.pause()
      this.pending = false
      this.generation++
    }
    const now = performance.now()
    const drift = position - video.currentTime
    const gap = Math.abs(drift)
    const stable = !video.seeking && video.readyState >= 2 && now - this.lastJump > 1200
    if (gap > 0.003 && (jump || (!run && !video.seeking) || (run && stable && gap > 0.45))) {
      video.currentTime = position
      this.lastJump = now
    }
    const correction = run && !video.seeking && gap > 0.06 && gap < 0.45 ? Math.max(-0.06, Math.min(0.06, drift * 0.25)) : 0
    const next = Math.max(0.25, rate * (1 + correction))
    if (Math.abs(video.playbackRate - next) > 0.005) video.playbackRate = next
    if (run && video.paused && !this.pending) {
      this.pending = true
      const token = ++this.generation
      void video.play().catch(error => {
        if (token === this.generation && error.name !== 'AbortError') {
          this.failed = true
          notify()
        }
      }).finally(() => { if (token === this.generation) this.pending = false })
    }
  }
}
