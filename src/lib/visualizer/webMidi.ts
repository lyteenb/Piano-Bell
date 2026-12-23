import type { ParsedMidi } from '../types'

export class WebMidiOut {
  private access: MIDIAccess | null = null
  private output: MIDIOutput | null = null
  private nextIndex = 0
  private pedalIndex = 0
  private lastTime = 0
  private enabled = false
  private activeChannels: number[] = [0]
  private timers = new Set<ReturnType<typeof setTimeout>>()
  outputName = ''

  async enable(): Promise<boolean> {
    if (typeof navigator === 'undefined' || !('requestMIDIAccess' in navigator)) {
      throw new Error('当前浏览器不支持 Web MIDI API。')
    }
    this.access = await navigator.requestMIDIAccess()
    const outputs = [...this.access.outputs.values()]
    if (!outputs.length) throw new Error('没有检测到可用的 MIDI 输出端口。')
    this.output = outputs[0]
    this.outputName = this.output.name || 'MIDI Output'
    this.enabled = true
    return true
  }

  disable(): void {
    this.allNotesOff()
    this.enabled = false
    this.output = null
    this.access = null
    this.outputName = ''
  }

  private updateActiveChannels(song: ParsedMidi | null): void {
    if (!song?.notes.length) { this.activeChannels = [0]; return }
    const set = new Set<number>()
    for (const n of song.notes) set.add(Math.max(0, Math.min(15, n.channel)))
    this.activeChannels = [...set].sort((a, b) => a - b)
  }

  private clearTimers(): void {
    for (const id of this.timers) clearTimeout(id)
    this.timers.clear()
  }

  setSong(song: ParsedMidi): void {
    this.allNotesOff()
    this.updateActiveChannels(song)
    this.nextIndex = 0
    this.pedalIndex = 0
    this.lastTime = 0
  }

  reset(song: ParsedMidi | null, time: number): void {
    this.allNotesOff()
    this.updateActiveChannels(song)
    this.lastTime = time
    if (!song) { this.nextIndex = 0; this.pedalIndex = 0; return }
    this.nextIndex = song.notes.findIndex((n) => n.start > time)
    if (this.nextIndex < 0) this.nextIndex = song.notes.length
    const pedal = song.pedal ?? []
    this.pedalIndex = pedal.findIndex((p) => p.time > time)
    if (this.pedalIndex < 0) this.pedalIndex = pedal.length
    if (this.enabled && this.output && this.pedalIndex > 0) {
      const val = Math.max(0, Math.min(127, Math.round(pedal[this.pedalIndex - 1].value)))
      if (val >= 64) {
        for (const ch of this.activeChannels) {
          try { this.output.send([0xb0 | ch, 64, val]) } catch { /* noop */ }
        }
      }
    }
  }

  tick(song: ParsedMidi | null, time: number, playing: boolean): void {
    if (!this.enabled || !this.output || !song) { this.lastTime = time; return }
    if (!playing) { this.lastTime = time; return }
    if (time < this.lastTime || time - this.lastTime > 0.5) {
      this.reset(song, time)
      return
    }
    const pedal = song.pedal ?? []
    while (this.pedalIndex < pedal.length && pedal[this.pedalIndex].time <= time) {
      const ev = pedal[this.pedalIndex++]
      if (ev.time < this.lastTime - 0.05) continue
      const val = Math.max(0, Math.min(127, Math.round(ev.value)))
      for (const ch of this.activeChannels) {
        try { this.output.send([0xb0 | ch, 64, val]) } catch { /* output closed */ }
      }
    }
    while (this.nextIndex < song.notes.length && song.notes[this.nextIndex].start <= time) {
      const note = song.notes[this.nextIndex++]
      if (note.end <= this.lastTime) continue
      const ch = Math.max(0, Math.min(15, note.channel))
      const pitch = Math.max(0, Math.min(127, note.pitch))
      this.output.send([0x90 | ch, pitch, Math.max(1, Math.min(127, note.velocity))])
      const offMs = Math.max(1, Math.round((Math.max(0.01, note.end - note.start)) * 1000))
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        try { this.output?.send([0x80 | ch, pitch, 0]) } catch { /* output closed */ }
      }, offMs)
      this.timers.add(timer)
    }
    this.lastTime = time
  }

  allNotesOff(): void {
    this.clearTimers()
    if (!this.output) return
    for (let ch = 0; ch < 16; ch++) {
      try {
        this.output.send([0xb0 | ch, 64, 0])
        this.output.send([0xb0 | ch, 123, 0])
        this.output.send([0xb0 | ch, 120, 0])
      } catch { /* noop */ }
    }
  }

  dispose(): void { this.disable() }
}
