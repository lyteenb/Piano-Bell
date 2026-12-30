import type { CleanupOptions, ParsedMidi } from './types'
import type { PreviewInput } from './cleanup'
import { resolvePlaybackMidi, resolvePreview } from './cleanup'
import { encodePerformance, parseMidiFile, parseDuetScoreMidiForPlayback, writeCleanedDuetScoreMidi } from './midi'

export type MidiTask =
  | { kind: 'parse'; file: File }
  | { kind: 'preview'; options: CleanupOptions; source: PreviewInput }
  | { kind: 'encode'; song: ParsedMidi; score?: Uint8Array; align?: CleanupOptions }

export function alignForExport(options: CleanupOptions) {
  return options.enabled && options.bpmFix.enabled && options.bpmFix.exportOnly && options.bpmFix.firstBeatMode !== 'off'
}

export async function executeMidiTask(task: MidiTask) {
  if (task.kind === 'parse') return parseMidiFile(await task.file.arrayBuffer(), task.file.name)
  if (task.kind === 'preview') {
    const { performance, duet, skipDuet } = task.source
    const { playback, cleaned } = resolvePreview(task.options, performance, duet, skipDuet)
    return { playback, cleaned }
  }
  const { song, score, align } = task
  if (score) return writeCleanedDuetScoreMidi(parseDuetScoreMidiForPlayback(score), song.notes, song.keySignatures)
  return encodePerformance(align ? resolvePlaybackMidi(song, null, align, true).playback ?? song : song)
}
