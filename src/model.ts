import { privatePart, keyFile } from './compat'
export type SelectionFrame = {
  anchor: [number, number]
  active: [number, number]
}

export type ContentChange = {
  line: number
  column: number
  end_line: number
  end_column: number
  rangeOffset: number
  rangeLength: number
  text: string
}

export interface Activity {
  kind: string
  time: number
  path?: string
  from?: string
  fields?: Record<string, unknown>
  text?: string
  changes?: ContentChange[]
}

export interface StoragePlan {
  kind: 'project' | 'external' | 'fallback'
  projectId: string
  base?: string
  baseIdentity?: string
  automaticFallback?: boolean
  previousDirectory?: string
  requestedDirectory?: string
}

export type CaptureMode = 'both' | 'editor' | 'disk'
export interface OpenOptions {
  capture?: CaptureMode
  storage?: StoragePlan
  requireAnchors?: boolean
  directory: string
  checkpoints: string
  project?: string
}

// A durable endpoint of the signed publication chain. No editor contents,
// paths, key material or local storage details belong in this message.
export interface WitnessFeed {
  journalId: string
  seq: number
  receipt: string
  edits: number
  reason: 'activity' | 'start' | 'pause' | 'resume' | 'stop' | 'recovery'
  prior?: { seq: number; receipt: string }
}

export type Message =
  | { type: 'begin'; options: OpenOptions; witness?: boolean }
  | { type: 'read'; options: OpenOptions; full: boolean; target?: { path: string; through: number | string } }
  | { type: 'receipts'; options: OpenOptions }
  | { type: 'batch'; items: Activity[] }
  | { type: 'verify'; timeline?: boolean; full: boolean; target?: { path: string; through: number | string } }
  | { type: 'close' }
  | { type: 'tick' }

export interface Answer {
  id: number
  witness?: WitnessFeed[]
  error?: string
  warning?: string
  result?: unknown
}

export function exclude(relative: string): boolean {
  return (
    !relative ||
    /^(?:[a-z]:|[\\/])/i.test(relative) ||
    relative.split(/[\\/]/).some((p) => {
      const name = p.replace(/[ .]+$/, '').toLowerCase()
      return !name || privatePart(name) || keyFile(name)
    })
  )
}

export function describeIntent(
  changes: ContentChange[],
  hints: {
    reason?: number
    command?: string
    external?: boolean
    formatting?: boolean
    recentTyping?: boolean
    selections?: SelectionFrame[]
    multiFile?: boolean
  }
) {
  const guessed = (intent: string, evidence: string, confidence = 'guess') => ({
    intent,
    evidence,
    intent_source: 'heuristic',
    confidence,
  })
  if (hints.reason === 1 || hints.reason === 2)
    return guessed(hints.reason === 1 ? 'undo' : 'redo', 'document change reason', 'certain')
  if (hints.command)
    return {
      intent: hints.command,
      intent_source: 'command',
      confidence: 'likely',
      evidence: 'next document version during a command or directly after it',
    }
  if (hints.external) return guessed('external_reload', 'clean buffer after file system event', 'likely')
  if (hints.multiFile)
    return guessed('multi_file_edit', 'several documents changed in the same turn', 'likely')
  if (hints.formatting || (changes.length > 2 && changes.every((c) => /^\s*$/.test(c.text))))
    return guessed('format', 'save participant or whitespace edits')
  if (changes.length > 1 && changes.length === hints.selections?.length)
    return guessed('multi_cursor', 'one change per selection', 'likely')
  const c = changes[0]
  if (changes.length === 1) {
    const active = hints.selections?.[0]?.active
    const atCursor = active && c.line === active[0] && c.column === active[1]
    if (!c.text && c.rangeLength && active) {
      if (c.line !== c.end_line && c.column === 0 && c.end_column === 0)
        return guessed('delete_lines', 'replacement removes complete lines')
      const back = c.end_line === active[0] && c.end_column === active[1]
      if (atCursor || back)
        return guessed(
          (c.rangeLength > 1 ? 'word_' : '') + (back ? 'backspace' : 'delete_forward'),
          'removed range relative to caret'
        )
    }
    if (atCursor && !c.rangeLength) {
      if (c.text.length === 2 && ['()', '[]', '{}', "''", '""', '``'].includes(c.text))
        return guessed('bracket_pair', 'matching delimiters')
      if (Array.from(c.text.slice(0, 3)).length === 1) return guessed('typed', 'one character at caret')
      if (hints.recentTyping) return guessed('autocomplete', 'insert follows single-character edit')
    }
  }
  return guessed('programmatic', 'no matching command or reliable attribution')
}
