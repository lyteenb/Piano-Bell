import { useEffect, useMemo, useRef, useState } from 'react'
import type { ParsedMidi, HandSplitOptions } from './types'
import type { MeasureQualityReport } from './pmc/measureQuality'
import type { RoutedQualityIssue } from './pmc/repairStrategy'

interface Input { midi: ParsedMidi; hands: HandSplitOptions; xml?: string }
interface Result {
  input: Input
  report: MeasureQualityReport
  routedByMeasure: Map<number, RoutedQualityIssue[]>
}

// Keep one report while moving between review tabs. Only expand a repair plan on demand.
export function useQuality(enabled: boolean, midi: ParsedMidi | null, hands: HandSplitOptions, xml: string | undefined, measure: number | null) {
  const handKey = JSON.stringify(hands)
  const input = useMemo(() => midi?.notes.length
    ? { midi, hands: JSON.parse(handKey) as HandSplitOptions, xml } : null, [midi, handKey, xml])
  const [requested, request] = useState<Input | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [failed, setFailed] = useState(false)
  const worker = useRef<Worker | null>(null)
  const localRoute = useRef<((bar: number) => RoutedQualityIssue[]) | null>(null)
  const active = input && (enabled || input === requested) ? input : null
  useEffect(() => {
    setResult(null)
    setFailed(false)
    request(active)
    if (!active) return
    let task: Worker | undefined
    let cancelled = false
    let recovering = false
    const fail = async () => {
      if (cancelled || recovering) return
      recovering = true
      task?.terminate()
      worker.current = null
      try {
        const [{ analyzeMeasureQuality }, { createRepairRouter }] = await Promise.all([
          import('./pmc/measureQuality'), import('./pmc/repairStrategy'),
        ])
        if (cancelled) return
        const { midi, hands, xml } = active
        const report = analyzeMeasureQuality(midi, midi.notes, hands, xml)
        let route: ReturnType<typeof createRepairRouter> | undefined
        localRoute.current = bar => {
          route ??= createRepairRouter(midi, midi.notes, hands, report)
          return route(report.measures.filter(m => m.measure === bar))
        }
        setResult({ input: active, report, routedByMeasure: new Map() })
      } catch { if (!cancelled) setFailed(true) }
    }
    try {
      task = new Worker(new URL('./quality.worker.ts', import.meta.url), { type: 'module' })
      worker.current = task
      task.onerror = task.onmessageerror = fail
      task.onmessage = ({ data }) => {
        if (worker.current !== task) return
        if (data.report) setResult({ input: active, report: data.report, routedByMeasure: new Map() })
        else setResult(old => old?.input === active ? {
          ...old, routedByMeasure: new Map(old.routedByMeasure).set(data.measure, data.repairs),
        } : old)
      }
      task.postMessage(active)
    } catch { fail() }
    return () => { cancelled = true; task?.terminate(); worker.current = null; localRoute.current = null }
  }, [active])
  const current = result && result.input === input ? result : null
  useEffect(() => {
    if (!enabled || !current || measure === null || current.routedByMeasure.has(measure)) return
    if (worker.current) worker.current.postMessage(measure)
    else if (localRoute.current) {
      try {
        const repairs = localRoute.current(measure)
        setResult({ ...current, routedByMeasure: new Map(current.routedByMeasure).set(measure, repairs) })
      } catch { setFailed(true) }
    }
  }, [current, measure, enabled])
  const flagged = useMemo(() => current?.report.measures.filter(m => m.issues.length > 0)
    .sort((a, b) => b.riskScore - a.riskScore || a.measure - b.measure) ?? [], [current?.report])
  return { bundle: current && { ...current, flagged }, failed }
}
