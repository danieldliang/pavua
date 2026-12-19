import type { HistoryEvent, Source } from './browserModel'

export const normalize = (path: string) => path.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase()
export const contentKinds = new Set([
  'baseline',
  'create',
  'edit',
  'binary_delta',
  'delete',
  'rename',
  'link',
  'save',
])
export const isEdit = (event: HistoryEvent) => event.kind === 'edit' || event.kind === 'binary_delta'
export const observation = (event: HistoryEvent) =>
  event.source === 'vscode'
    ? event.kind === 'save'
    : ['edit', 'create', 'binary_delta', 'baseline'].includes(event.kind)
export const identity = (event: HistoryEvent) =>
  event.store + '\0' + event.source + '\0' + (event.fileId ?? normalize(event.path ?? ''))
export const order = (a: HistoryEvent, b: HistoryEvent) =>
  a.time - b.time ||
  (a.store < b.store ? -1 : a.store > b.store ? 1 : a.seq - b.seq) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

// A chain's file ID is local to that chain. Carry an identity across sources
// only where their evidence overlaps the same path during that name's lifetime.
function fileIndex(events: HistoryEvent[]) {
  const owners = new Map<string, number>()
  const active = new Map<string, number>()
  const names = new Map<string, Set<number>>()
  const tokens = new Map<HistoryEvent, number>()
  let next = 0
  const remember = (path: string, token: number) => {
    let set = names.get(path)
    if (!set) names.set(path, (set = new Set()))
    set.add(token)
  }
  for (const e of events) {
    if (!e.path) continue
    const name = normalize(e.path)
    const old = e.kind === 'rename' && e.from ? normalize(e.from) : undefined
    const owner = e.fileId ? identity(e) : undefined
    const token =
      (owner ? owners.get(owner) : undefined) ??
      (old ? active.get(old) : undefined) ??
      active.get(name) ??
      ++next
    tokens.set(e, token)
    remember(name, token)
    if (old) remember(old, token)
    if (e.speculative) continue
    if (owner) owners.set(owner, token)
    if (!contentKinds.has(e.kind) && e.kind !== 'doc_checkpoint') continue
    if (old && active.get(old) === token) active.delete(old)
    if (e.kind === 'delete') {
      if (active.get(name) === token) active.delete(name)
    } else active.set(name, token)
  }
  return { tokens, names }
}

export interface TreeEntry {
  path: string
  event: HistoryEvent
  deleted: boolean
  previous?: HistoryEvent
}
type PathHistory = { positions: number[]; states: TreeEntry[] }
type Files = ReturnType<typeof fileIndex>
interface EventIndex {
  first?: HistoryEvent
  last?: HistoryEvent
  chronological: HistoryEvent[]
  files?: Files
  tree?: { mask: string; paths: PathHistory[] }
}

// The reader hands the worker immutable batches. Reuse their time index across
// scrubs. Array append, replacement at either end and a new batch invalidate it.
const cache = new WeakMap<HistoryEvent[], EventIndex>()
export function indexOf(events: HistoryEvent[]) {
  const prior = cache.get(events)
  if (
    prior &&
    prior.chronological.length === events.length &&
    prior.first === events[0] &&
    prior.last === events.at(-1)
  )
    return prior
  const result: EventIndex = {
    first: events[0],
    last: events.at(-1),
    chronological: events.every((e, i) => i === 0 || order(events[i - 1], e) <= 0)
      ? events.slice()
      : events.slice().sort(order),
  }
  cache.set(events, result)
  return result
}
export function fileTokens(index: EventIndex) {
  return (index.files ??= fileIndex(index.chronological))
}
export function matchesPath(index: EventIndex, path?: string) {
  if (!path) return () => true
  const request = normalize(path)
  const { tokens, names } = fileTokens(index)
  const family = names.get(request)
  return (e: HistoryEvent) => {
    if (!e.path) return false
    if (request.endsWith('/')) return normalize(e.path).startsWith(request)
    return !!family?.has(tokens.get(e)!)
  }
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
function historyByPath(events: HistoryEvent[], selected: Set<Source>) {
  const paths = new Map<string, PathHistory>()
  const dirty = new Map<string, string>()
  const disk = new Map<string, TreeEntry>()
  const current = (name: string) => paths.get(name)?.states.at(-1)
  const put = (name: string, pos: number, entry: TreeEntry) => {
    let history = paths.get(name)
    if (!history) paths.set(name, (history = { positions: [], states: [] }))
    history.positions.push(pos)
    history.states.push(entry)
  }
  const remove = (file: string, pos: number, e: HistoryEvent) => {
    const name = normalize(file)
    const last = current(name)
    const tombstone = {
      path: file,
      event: e,
      deleted: true,
      previous: last?.deleted ? last.previous : last?.event,
    }
    disk.set(name, tombstone)
    if (e.source !== 'vscode' && dirty.has(name)) return
    dirty.delete(name)
    put(name, pos, tombstone)
  }
  events.forEach((e, pos) => {
    if (e.speculative || (selected.size && !selected.has(e.source))) return
    const editor = e.source === 'vscode'
    if (editor && (e.kind === 'tool_start' || e.kind === 'resume')) {
      // A draft remains recoverable at the end of its session. In the new
      // session, an open/checkpoint must confirm that the draft still exists.
      for (const name of dirty.keys()) {
        const saved = disk.get(name)
        if (saved) put(name, pos, saved)
      }
      dirty.clear()
    }
    if (!e.path) return
    const name = normalize(e.path)
    if (e.kind === 'close' && editor && dirty.get(name) === e.store) {
      dirty.delete(name)
      const saved = disk.get(name)
      if (saved) put(name, pos, saved)
      return
    }
    if (!contentKinds.has(e.kind) && e.kind !== 'doc_checkpoint' && e.kind !== 'metadata') return
    // Explorer can report a create before a buffer is opened. Links and
    // these create notifications have no replayable bytes of their own.
    if (e.kind === 'link' || (editor && e.kind === 'create' && !e.after)) return
    if (e.kind === 'delete') {
      remove(e.path, pos, e)
      return
    }
    if (e.kind === 'metadata' && (current(name) || !e.after)) return
    if (e.kind === 'doc_checkpoint' && !e.after) return
    let movedDirty = false
    if (e.kind === 'rename' && e.from && normalize(e.from) !== name) {
      movedDirty = editor && dirty.has(normalize(e.from))
      remove(e.from, pos, e)
    }
    const next = { path: e.path, event: e, deleted: false }
    if (editor) {
      const unsaved =
        movedDirty ||
        ((e.kind === 'edit' || e.kind === 'doc_checkpoint' || e.kind === 'baseline') &&
          e.meta?.reason !== 'save' &&
          e.meta?.dirty !== false &&
          (e.kind === 'edit' || e.meta?.dirty === true || dirty.has(name)))
      if (unsaved) dirty.set(name, e.store)
      else {
        dirty.delete(name)
        disk.set(name, next)
      }
    } else {
      disk.set(name, next)
      if (dirty.has(name)) return
    }
    put(name, pos, next)
  })
  return [...paths.entries()].sort(([a], [b]) => collator.compare(a, b)).map(([, history]) => history)
}

function upperBound(n: number, within: (i: number) => boolean) {
  let lo = 0,
    hi = n
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    if (within(mid)) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Inclusive as-of view. A selected event cuts off later same-millisecond observations. */
export function treeAt(
  events: HistoryEvent[],
  time: number,
  sources?: Source[],
  event?: HistoryEvent
): TreeEntry[] {
  if (!events.length || time === 0 || Number.isNaN(time)) return []
  const index = indexOf(events)
  const mask = [...new Set(sources)].sort().join(',')
  if (index.tree?.mask !== mask)
    index.tree = { mask, paths: historyByPath(index.chronological, new Set(sources)) }
  const cutoff = upperBound(index.chronological.length, (i) => {
    const row = index.chronological[i]
    return row.time < time || (row.time === time && (!event || event.time !== time || order(row, event) <= 0))
  })
  const entries: TreeEntry[] = []
  for (const { positions, states } of index.tree.paths) {
    if (positions[0] >= cutoff) continue
    const i =
      positions.at(-1)! < cutoff
        ? positions.length
        : upperBound(positions.length, (k) => positions[k] < cutoff)
    entries.push(states[i - 1])
  }
  return entries
}
