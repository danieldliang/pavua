import { inspect } from './chain'
import type { OpenOptions } from './model'

export type Frame = { seq: number; t: string; path: string; kind: string; hash: string }
export type Timeline = { seq: number; anchored: number; gaps: number; frames: Frame[] }

// Called inside the writer queue when active. Never return previews from a
// partial walk or expose the editor's private payloads through this endpoint.
export function timeline(options: OpenOptions): Timeline {
  const frames: Frame[] = []
  let gaps = 0
  const { seq, anchored } = inspect(options, false, undefined, (row) => {
    if (row.kind === 'gap') gaps++
    if (row.channel === 'watch' && row.path?.data && row.kind !== 'metadata') {
      frames.push({ seq: row.seq, t: row.t, path: row.path.data, kind: row.kind, hash: row.hash })
    }
  })
  return { seq, anchored, gaps, frames }
}
