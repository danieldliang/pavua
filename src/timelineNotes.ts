import { randomUUID } from 'node:crypto'
import { HASH } from './chain'
import { validNoteText, type SharedNote } from './publication'
import { hasSecret, isSealedLine, openLine, sealLine } from './secure'

type Label = { id: string; title: string; note: string; time: number; file?: string }
export type Bookmark = Label & { kind?: undefined; event?: string; end?: number }
export type NoteAnchor = { event: string; seq: number; recordHash: string; time: number; file?: string }
export type TimelineNote = Label & NoteAnchor & { kind: 'note' }
export type Marker = Bookmark | TimelineNote
export type NoteTarget = Pick<TimelineNote, 'id' | 'event' | 'recordHash'>
export type NoteCandidate = { seq: number; recordHash: string; path: string; from: string | null }

export const isNote = (m: Marker): m is TimelineNote => m.kind === 'note'

// Read legacy private bookmarks as-is. An unencrypted entry can never opt
// itself in to the note picker. Keep working notes off the recording chain.
export function readMarkers(raw: unknown, domain: string): Marker[] {
  const encrypted = typeof raw === 'string' && isSealedLine(raw)
  const result = typeof raw === 'string' ? JSON.parse(openLine(raw, domain)) : raw
  if (!Array.isArray(result)) throw Error('Invalid bookmark storage.')
  const seen = new Set<string>()
  for (const m of result) {
    if (
      !m ||
      !Number.isFinite(m.time) ||
      typeof m.id !== 'string' ||
      !m.id ||
      seen.has(m.id) ||
      typeof m.title !== 'string' ||
      (m.kind !== undefined &&
        (m.kind !== 'note' ||
          !encrypted ||
          !validNoteText(m.title, m.note) ||
          !Number.isSafeInteger(m.seq) ||
          m.seq < 1 ||
          typeof m.event !== 'string' ||
          !m.event ||
          !HASH.test(m.recordHash)))
    ) {
      throw Error('Invalid bookmark or note.')
    }
    seen.add(m.id)
  }
  return result
}
export function encodeMarkers(data: Marker[], domain: string) {
  if (!hasSecret()) throw Error('Unlock the history profile before saving notes.')
  return sealLine(JSON.stringify(data), domain)
}

export function makeNote(
  anchor: NoteAnchor,
  title: unknown,
  note: unknown,
  id = randomUUID() as string
): TimelineNote {
  if (
    !Number.isSafeInteger(anchor.seq) ||
    anchor.seq < 1 ||
    !HASH.test(anchor.recordHash) ||
    !anchor.event ||
    !Number.isFinite(anchor.time)
  )
    throw Error('Choose a recorded timeline point.')
  const heading = typeof title === 'string' ? title.trim() : ''
  const body = typeof note === 'string' ? note.replace(/\r\n?/g, '\n').trim() : ''
  if (!validNoteText(heading, body))
    throw Error(
      'Enter a title of up to 120 characters and a note of up to 3,000 characters. Remove unsupported control characters.'
    )
  const { event, seq, time, recordHash, file } = anchor
  return { kind: 'note', id, title: heading, note: body, event, seq, time, recordHash, file }
}

// Exact journal digests survive a verified drive migration. Sequence numbers
// and timestamps alone can coincide in unrelated journals.
export function eligibleNotes(
  notes: TimelineNote[],
  candidates: NoteCandidate[],
  paths: string[],
  hidden: [number, number][]
) {
  const allowed = new Set(paths)
  const known = new Map(candidates.map((c) => [c.recordHash, c]))
  return notes
    .filter((m) => {
      const c = known.get(m.recordHash)
      return (
        c &&
        c.seq === m.seq &&
        allowed.has(c.path) &&
        (c.from === null || allowed.has(c.from)) &&
        !hidden.some(([start, end]) => start <= m.seq && m.seq <= end)
      )
    })
    .sort((a, b) => a.seq - b.seq)
}
export function publicNote({ seq, title, note }: TimelineNote): SharedNote {
  return { seq, title, note }
}
