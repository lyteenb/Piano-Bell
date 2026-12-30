import type { ParsedMidi } from '../types.ts'
import { filterSongByHand, type HandPlayMode } from './practiceTools.ts'

export interface MidiInputDevice {
  id: string
  name: string
}

export interface WaitModeGroup {
  time: number
  pitches: number[]
}

/** Group simultaneous onsets into playable chord targets for Wait Mode. */
export function buildWaitGroups(
  song: ParsedMidi | null,
  handMode: HandPlayMode = 'both',
  windowSeconds = 0.055,
): WaitModeGroup[] {
  if (!song || !song.notes.length) return []
  const filtered = filterSongByHand(song, handMode)
  if (!filtered.notes.length) return []
  const sorted = [...filtered.notes].sort((a, b) => a.start - b.start || a.pitch - b.pitch)
  const groups: WaitModeGroup[] = []
  for (const note of sorted) {
    const last = groups[groups.length - 1]
    if (last && note.start - last.time <= windowSeconds) {
      if (!last.pitches.includes(note.pitch)) last.pitches.push(note.pitch)
    } else {
      groups.push({ time: note.start, pitches: [note.pitch] })
    }
  }
  return groups
}

/** Check if every target pitch in a Wait-Mode group has been satisfied by currently pressed/recently hit pitches. */
export function isWaitGroupSatisfied(targetPitches: readonly number[], hitPitches: ReadonlySet<number>): boolean {
  for (const pitch of targetPitches) {
    if (!hitPitches.has(pitch)) return false
  }
  return targetPitches.length > 0
}

export interface WebMidiInCallbacks {
  onNoteOn?: (pitch: number, velocity: number) => void
  onNoteOff?: (pitch: number) => void
  onDevicesChange?: (devices: MidiInputDevice[], activeId: string) => void
}

/** Browser Web MIDI Input listener supporting hot-plugging and multi-key state tracking. */
export class WebMidiIn {
  private access: MIDIAccess | null = null
  private activeInput: MIDIInput | null = null
  private callbacks: WebMidiInCallbacks = {}
  readonly heldPitches = new Set<number>()
  activeDeviceId = ''
  activeDeviceName = ''
  enabled = false

  setCallbacks(callbacks: WebMidiInCallbacks): void {
    this.callbacks = callbacks
  }

  listDevices(): MidiInputDevice[] {
    if (!this.access) return []
    return [...this.access.inputs.values()].map((inp, idx) => ({
      id: inp.id,
      name: inp.name || `MIDI 输入 ${idx + 1}`,
    }))
  }

  async enable(preferredId?: string): Promise<MidiInputDevice[]> {
    if (typeof navigator === 'undefined' || !('requestMIDIAccess' in navigator)) {
      throw new Error('当前浏览器不支持 Web MIDI API（请使用 Chrome / Edge 桌面版）。')
    }
    this.access = await navigator.requestMIDIAccess()
    this.access.onstatechange = () => {
      const devices = this.listDevices()
      if (this.activeInput && !devices.some((d) => d.id === this.activeInput?.id)) {
        this.detachInput()
        if (devices.length) this.attachById(devices[0].id)
      } else if (!this.activeInput && devices.length && this.enabled) {
        this.attachById(devices[0].id)
      }
      this.callbacks.onDevicesChange?.(devices, this.activeDeviceId)
    }
    const devices = this.listDevices()
    if (!devices.length) throw new Error('没有检测到已连接的 MIDI 键盘输入端口。')
    this.enabled = true
    this.attachById(preferredId && devices.some((d) => d.id === preferredId) ? preferredId : devices[0].id)
    this.callbacks.onDevicesChange?.(devices, this.activeDeviceId)
    return devices
  }

  selectDevice(id: string): void {
    if (!this.access || !this.enabled) return
    this.attachById(id)
    this.callbacks.onDevicesChange?.(this.listDevices(), this.activeDeviceId)
  }

  private detachInput(): void {
    if (this.activeInput) {
      this.activeInput.onmidimessage = null
      this.activeInput = null
    }
    this.activeDeviceId = ''
    this.activeDeviceName = ''
    this.heldPitches.clear()
  }

  private attachById(id: string): void {
    this.detachInput()
    if (!this.access) return
    const found = this.access.inputs.get(id) ?? [...this.access.inputs.values()][0] ?? null
    if (!found) return
    this.activeInput = found
    this.activeDeviceId = found.id
    this.activeDeviceName = found.name || 'MIDI Input'
    found.onmidimessage = (event: MIDIMessageEvent) => {
      const data = event.data
      if (!data || data.length < 2) return
      const status = data[0] & 0xf0
      const pitch = data[1] & 0x7f
      const velocity = data.length >= 3 ? data[2] & 0x7f : 0
      if (status === 0x90 && velocity > 0) {
        this.heldPitches.add(pitch)
        this.callbacks.onNoteOn?.(pitch, velocity)
      } else if (status === 0x80 || (status === 0x90 && velocity === 0)) {
        this.heldPitches.delete(pitch)
        this.callbacks.onNoteOff?.(pitch)
      }
    }
  }

  disable(): void {
    this.enabled = false
    this.detachInput()
    if (this.access) {
      this.access.onstatechange = null
      this.access = null
    }
    this.callbacks.onDevicesChange?.([], '')
  }
}
