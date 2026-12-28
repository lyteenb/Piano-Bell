import { analyzeChords } from './pmc/chordAnalysis'
import type { ParsedMidi } from './types'

self.onmessage = ({ data }: MessageEvent<ParsedMidi>) => {
  self.postMessage(analyzeChords(data, data.notes, data.pedal ?? []))
}
