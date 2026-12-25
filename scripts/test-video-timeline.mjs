import assert from 'node:assert/strict'
import { VideoFollower, videoPosition } from '../src/lib/visualizer/videoTimeline.ts'

const clip = { start: 12, end: 16, offset: 1 }
const source = t => videoPosition(t, 30, 2, true, clip)
assert.deepEqual(source(0), { position: 12, active: false, wrap: false })
assert.deepEqual(source(2), { position: 13, active: true, wrap: false })
assert.equal(source(6).active, false)
assert.ok(source(6).position < clip.end)
assert.equal(videoPosition(1, 4, -2, true).active, false)
assert.equal(videoPosition(5, 4, 1, true).position, 2)
assert.equal(videoPosition(5, 4, 1, false).active, false)
assert.equal(videoPosition(1, Infinity, 0, true).position, 1)

let time = 0, seeks = 0, starts = 0
const video = {
  duration: 12, readyState: 4, paused: true, muted: false, playbackRate: 1,
  get currentTime() { return time },
  set currentTime(t) { time = t; seeks++ },
  async play() { starts++; this.paused = false },
  pause() { this.paused = true },
}
const follower = new VideoFollower()
const sync = (t, play, jump = false) => follower.sync(video, t, play, 1, 0, false, jump, assert.fail)
sync(3, false)
assert.equal(time, 3)
sync(3, true)
assert.ok(video.muted)
assert.equal(starts, 1)
video.seeking = true
for (let i = 0; i < 60; i++) sync(3 + i / 60, true)
assert.equal(seeks, 1, 'Do not interrupt an unfinished seek on every animation frame')
video.seeking = false
sync(6, true, true)
assert.equal(time, 6)
assert.equal(starts, 1)
sync(6.1, true)
assert.ok(video.playbackRate > 1)
assert.equal(seeks, 2)
sync(13, true)
assert.ok(video.paused)
follower.release()
assert.equal(video.playbackRate, 1)
console.log('Video timeline, clip bounds, looping, seeking and drift checks passed')
