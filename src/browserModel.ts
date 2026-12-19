import type { SelectionFrame } from './model'
export type Source = 'watch' | 'vscode'
export interface Store {
  id: string
  source: Source
  directory: string // resolved actual journal (including recovery epoch if active)
  origin?: string // original path bound to a migrated journal
  project: string // actual canonical absolute workspace folder
  checkpoints: string // <LOCALAPPDATA>/naimov/checkpoints/<source>
  label: string
}
export interface HistoryEvent {
  id: string // stable unique id, e.g. storeId:seq
  store: string // Store.id
  source: Source
  recordHash?: string
  seq: number
  time: number // observation UTC milliseconds
  kind: string
  path?: string // normalized slash, project relative
  from?: string
  fileId?: string
  after?: string | null
  before?: string | null
  speculative?: boolean
  intent?: string
  confidence?: string
  evidence?: string
  added?: number
  removed?: number
  selections?: SelectionFrame[]
  visible?: { start: number; end: number }[] // zero based lines
  meta?: Record<string, string | number | boolean> // small display properties, including dirty, batch_id and reason
}
export interface Report {
  store: Store
  count: number
  anchored: number
  issue?: string
  brokenAt?: number
}
export interface Revision {
  data: Buffer | null // deleted or missing
  path: string
  event: HistoryEvent
}
export interface Changes {
  inserted: string
  deleted: string
}
