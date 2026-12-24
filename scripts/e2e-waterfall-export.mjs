import { chromium } from '@playwright/test'

async function checkExport() {
  const { exportFrameCount, exportWaterfallVideo, encoderSupport } = await import('/src/lib/visualizer/export.ts')
  const { DEFAULT_EXPORT_SETTINGS, DEFAULT_VISUAL_SETTINGS } = await import('/src/lib/visualizer/settings.ts')
  const { TrifleRenderer } = await import('/src/lib/visualizer/renderer.ts')
  const media = await import('/node_modules/mediabunny/dist/bundles/mediabunny.mjs')
  function check(ok, message) {
    if (!ok) throw new Error(message)
  }
  const cfg = { ...DEFAULT_EXPORT_SETTINGS, width: 640, height: 360, startSeconds: 0.25, endSeconds: 0.75, fps: 24 }
  const settings = { ...DEFAULT_VISUAL_SETTINGS, practiceMode: true, introEnabled: false }
  const song = { notes: [{ id: 'n1', track: 0, channel: 0, pitch: 60, velocity: 80, start: 0.3, end: 1 }], duration: 2, pedal: [] }
  const canvas = document.createElement('canvas')
  canvas.width = 640
  canvas.height = 360
  const renderer = new TrifleRenderer()
  const drawn = []
  for (const key of ['drawParticles', 'drawRainBackdrop', 'drawContactLine']) {
    renderer[key] = () => drawn.push(key)
  }
  renderer.drawWaterfall(canvas.getContext('2d'), 640, 360, song, 0.5, settings)
  check(!drawn.length, 'practice effects must be off')
  renderer.drawWaterfall(canvas.getContext('2d'), 640, 360, song, 0.5, { ...settings, practiceMode: false })
  check(drawn.length === 3, 'normal effects should return')
  // Isolate one active note and compare the pixels beside it with the bare backdrop.
  const practice = new TrifleRenderer()
  practice.drawKeyboard = () => {}
  const ctx = canvas.getContext('2d')
  const bright = { ...settings, glow: { ...settings.glow, enabled: true, intensity: 1 } }
  const pixels = notes => {
    practice.drawWaterfall(ctx, 640, 360, { ...song, notes }, 0.5, bright)
    return ctx.getImageData(0, 0, 640, 360).data
  }
  let bounds
  const roundRect = ctx.roundRect.bind(ctx)
  ctx.roundRect = (...args) => {
    bounds ??= args
    roundRect(...args)
  }
  const bare = pixels([])
  bounds = undefined
  const hit = pixels(song.notes)
  delete ctx.roundRect
  const [left, top, width, height] = bounds
  const red = (x, y) => hit[(Math.floor(y) * 640 + Math.floor(x)) * 4]
  const center = left + width / 2
  const [tip, middle, tail, body] = [2, 5, 8, 14].map(d => red(center, top + height - d))
  check(tip > middle && middle > tail && tail > body, 'practice highlight fades away from keys')
  for (let y = Math.floor(top); y < top + height; y++) {
    for (const x of [Math.floor(left) - 2, Math.ceil(left + width) + 1]) {
      const i = (y * 640 + x) * 4
      check(bare[i] === hit[i] && bare[i+1] === hit[i+1] && bare[i+2] === hit[i+2], 'practice light spill')
    }
  }
  check(exportFrameCount({ ...cfg, startSeconds: 0.1, endSeconds: 0.4, fps: 30 }) === 9, 'frame rounding')

  const buffer = new AudioBuffer({ numberOfChannels: 2, sampleRate: 48000, length: 24000 })
  for (let i = 0; i < buffer.length; i++) {
    buffer.getChannelData(0)[i] = 0.25 * Math.sin(i / 20)
    buffer.getChannelData(1)[i] = 0.15 * Math.cos(i / 8)
  }
  const base = { song, settings, exportSettings: cfg, audioBuffer: buffer }
  const read = blob => new media.Input({ formats: media.ALL_FORMATS, source: new media.BlobSource(blob) })
  const supported = []
  for (const encoder of ['h264', 'h265', 'vp9', 'av1']) {
    if (await encoderSupport({ ...cfg, encoder })) supported.push(encoder)
  }
  check(supported.length > 0, 'no video encoders')
  cfg.encoder = supported[0]
  const cancelled = new AbortController()
  try {
    await exportWaterfallVideo({ ...base, signal: cancelled.signal, onProgress(p) {
      if (p.stage === 'rendering') cancelled.abort()
    } })
    throw new Error('cancelled export returned a file')
  } catch (error) {
    check(error.name === 'AbortError', error.message)
  }

  for (const audioQuality of ['320', 'lossless']) {
    const blob = await exportWaterfallVideo({ ...base, exportSettings: { ...cfg, audioQuality } })
    check(blob.type === 'video/x-matroska', 'wrong container')
    const input = read(blob)
    const audio = await input.getPrimaryAudioTrack()
    const video = await input.getPrimaryVideoTrack()
    check(await audio.getCodec() === (audioQuality === '320' ? 'opus' : 'pcm-f32'), 'wrong audio codec')
    check(await audio.getNumberOfChannels() === 2 && await audio.getSampleRate() === 48000, 'audio layout')
    const packets = []
    for await (const packet of new media.EncodedPacketSink(video).packets()) packets.push(packet)
    check(packets.length === 12 && Math.abs(packets[0].timestamp) < 0.002, 'wrong frame count or time origin')
    const frame = await new media.CanvasSink(video).getCanvas(0.2)
    check(frame.canvas.width === 640 && frame.canvas.height === 360, 'video size')
    const sourcePackets = []
    for await (const packet of new media.EncodedPacketSink(audio).packets()) sourcePackets.push(packet)
    const copy = await exportWaterfallVideo({
      song, settings, exportSettings: { ...cfg, startSeconds: 0.1, endSeconds: 0.35 },
      audio: { kind: 'original', file: blob, clipStart: 0.15, clipEnd: 0.5, offset: 0.05 },
    })
    const trimmed = read(copy)
    const track = await trimmed.getPrimaryAudioTrack()
    check(await track.getCodec() === await audio.getCodec(), 'original codec changed')
    const cuts = []
    for await (const packet of new media.EncodedPacketSink(track).packets()) cuts.push(packet)
    check(cuts.length > 0, 'missing original audio')
    if (audioQuality === '320') {
      for (const packet of cuts) {
        check(sourcePackets.some(src => src.data.length === packet.data.length &&
          src.data.every((value, i) => packet.data[i] === value)), 'original audio was transcoded')
      }
    } else {
      const floats = new Float32Array(cuts[0].data.slice().buffer)
      check(floats[0] === buffer.getChannelData(0)[9600] && floats[1] === buffer.getChannelData(1)[9600], 'PCM trim offset')
      check(cuts.reduce((sum, p) => sum + p.data.length, 0) === 12000 * 8, 'lossless length')
    }
    trimmed.dispose()
    input.dispose()
  }
  return supported
}

const browser = await chromium.launch({ channel: process.env.PIANO_BELL_CHANNEL || 'msedge' })
try {
  const page = await browser.newPage()
  await page.goto(process.env.PIANO_BELL_URL || 'http://localhost:3000/', { waitUntil: 'domcontentloaded' })
  console.log('Waterfall MKV tests passed. Available video encoders', await page.evaluate(checkExport))
} finally {
  await browser.close()
}
