import { analyzeMeasureQuality, type MeasureQualityReport } from './pmc/measureQuality'
import { createRepairRouter } from './pmc/repairStrategy'
import type { ParsedMidi, HandSplitOptions } from './types'

interface Input { midi: ParsedMidi; hands: HandSplitOptions; xml?: string }
let input: Input
let report: MeasureQualityReport
let route: ReturnType<typeof createRepairRouter> | undefined
self.onmessage = ({ data }: MessageEvent<Input | number>) => {
  if (typeof data !== 'number') {
    input = data
    const { midi, hands, xml } = input
    report = analyzeMeasureQuality(midi, midi.notes, hands, xml)
    route = undefined
    self.postMessage({ report })
    return
  }
  route ??= createRepairRouter(input.midi, input.midi.notes, input.hands, report)
  self.postMessage({ measure: data, repairs: route(report.measures.filter(m => m.measure === data)) })
}
