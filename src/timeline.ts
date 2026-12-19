import type { Changes, HistoryEvent, Revision, Source } from './browserModel'
import {
  contentKinds,
  fileTokens,
  identity,
  indexOf,
  isEdit,
  matchesPath,
  normalize,
  observation,
  order,
} from './timelineIndex'
export { treeAt, type TreeEntry } from './timelineIndex'

export interface TimelineOptions {
  sources?: Source[]
  kinds?: string[]
  intents?: string[]
  path?: string
  granularity?: 'edit' | 'burst' | 'save'
  merged?: boolean
  query?: string
  regex?: boolean
  search?: 'path' | 'content' | 'inserted' | 'deleted' | 'all'
}
export interface TimelinePoint {
  event: HistoryEvent
  members: HistoryEvent[]
}
export interface TimelineAdapter {
  revision(event: HistoryEvent): Revision
  changes(event: HistoryEvent): Changes
}

const groups: Record<string, ReadonlySet<string>> = {
  '@content': contentKinds,
  '@edits': new Set(['edit', 'binary_delta']),
  '@files': new Set([
    'baseline',
    'open',
    'close',
    'create',
    'delete',
    'rename',
    'link',
    'metadata',
    'filesystem',
    'document_state',
  ]),
  '@saves': new Set(['save', 'will_save']),
  '@cursor': new Set(['selection', 'visible_ranges']),
  '@focus': new Set(['active_editor', 'visible_editor', 'window_focus', 'tab', 'editor_options']),
  '@notebook': new Set(['notebook']),
  '@diagnostics': new Set(['diagnostics', 'configuration']),
  '@terminal': new Set([
    'terminal_open',
    'terminal_close',
    'terminal_focus',
    'terminal_start',
    'terminal_end',
    'terminal_output',
  ]),
  '@debug': new Set(['debug_start', 'debug_stop', 'debug_focus', 'debug_protocol', 'breakpoint']),
  '@tasks': new Set(['task_start', 'task_end', 'task_process_end']),
  '@commands': new Set(['editor_command']),
  '@ai': new Set(['extension_inventory']),
}
const nonSystem = new Set(Object.values(groups).flatMap((s) => [...s]))
function matchesKind(e: HistoryEvent, kind: string) {
  if (kind === e.kind) return true
  switch (kind) {
    case '@system':
      return !nonSystem.has(e.kind)
    case '@speculative':
      return !!e.speculative || e.kind === 'superseded'
    case '@ai':
      return (
        groups[kind].has(e.kind) ||
        ['ai_suggestion', 'inline_accept', 'ai_inline_accept', 'multi_file_edit'].includes(e.intent ?? '')
      )
    case '@saves':
      return groups[kind].has(e.kind) || (e.source !== 'vscode' && !e.speculative && observation(e))
    default:
      return Object.hasOwn(groups, kind) && groups[kind].has(e.kind)
  }
}

function decode(bytes: Buffer | null): string | undefined {
  if (!bytes) return
  const bom = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0
  const format = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : 'utf-8'
  if (format === 'utf-8' && bytes.subarray(0, 8192).includes(0)) return
  try {
    return new TextDecoder(format, { fatal: true }).decode(bytes)
  } catch {
    return
  }
}

// Called only by the browser worker. The host can terminate that worker when
// a user-supplied regular expression or an unusually large replay exceeds its budget.
function predicate(options: TimelineOptions, adapter?: TimelineAdapter) {
  const kinds = options.kinds?.filter(Boolean)
  const intents = new Set(options.intents?.filter(Boolean))
  const mode = options.search ?? 'all'
  const query = options.query ?? ''
  const literal = query.toLowerCase()
  const regex = query && options.regex ? new RegExp(query, 'imu') : undefined
  const test = (s: string | undefined) =>
    s !== undefined && (regex ? regex.test(s) : s.toLowerCase().includes(literal))
  if (query && !adapter && !['path', 'all'].includes(mode)) throw Error('Text search needs a history reader.')
  return (e: HistoryEvent) => {
    if (kinds?.length && !kinds.some((k) => matchesKind(e, k))) return false
    if (intents.size && (!e.intent || !intents.has(e.intent))) return false
    if (!query) return true
    if ((mode === 'all' || mode === 'path') && (test(e.path) || test(e.from))) return true
    if (mode === 'all' && (test(e.intent) || test(e.kind) || test(e.source))) return true
    if (!adapter || !e.path || mode === 'path') return false
    // Only text edits have hunks. Full-file versions, including creates and
    // binary deltas, are searched through revision() below.
    if ((mode === 'all' || mode === 'deleted' || mode === 'inserted') && e.kind === 'edit') {
      const changes = adapter.changes(e)
      if (mode !== 'deleted' && changes.inserted && test(changes.inserted)) return true
      if (mode !== 'inserted' && changes.deleted && test(changes.deleted)) return true
    }
    if (
      (mode === 'all' || mode === 'content') &&
      (contentKinds.has(e.kind) || e.kind === 'doc_checkpoint') &&
      e.kind !== 'delete'
    )
      return test(decode(adapter.revision(e).data))
    return false
  }
}

const interval = 1500

const observationWindow = 16_000
const cleanReload = (e: HistoryEvent) =>
  e.source === 'vscode' && e.kind === 'edit' && e.meta?.dirty === false && !!e.after

interface Candidate {
  event: HistoryEvent
  point: TimelinePoint
  digest?: string | null
}

// One editor observation can corroborate exactly one disk observation. A
// matching digest may arrive during the next disk scan. Any intervening
// version, removal or session boundary invalidates the candidate.
function corroborates(a: Candidate, b: HistoryEvent, after: HistoryEvent['after']) {
  const e = a.event
  // A disk reconciliation can arrive long after the save it observed.
  // An editor save well after an external write cannot explain that write.
  const delay = e.store === b.store && e.source === 'vscode' ? observationWindow : interval
  if (e.source === b.source || b.time - e.time > delay) return false
  if (e.kind === 'rename' || b.kind === 'rename')
    return (
      e.kind === b.kind &&
      !!b.from &&
      !!e.from &&
      normalize(e.from) === normalize(b.from) &&
      b.time - e.time <= interval &&
      (!a.digest || !after || a.digest === after)
    )
  if (e.kind === 'delete' || b.kind === 'delete') return e.kind === b.kind && b.time - e.time <= interval
  const editor = e.source === 'vscode' ? e : b
  const disk = e.source === 'watch' ? e : b
  if (editor.kind === 'create')
    return (
      disk.kind === 'create' && b.time - e.time <= interval && (!a.digest || !after || a.digest === after)
    )
  if (editor.kind === 'baseline' && (editor.meta?.dirty || disk.kind !== 'baseline')) return false
  if (cleanReload(editor) && !['edit', 'binary_delta'].includes(disk.kind)) return false
  return !!a.digest && a.digest === after
}
const barrier = new Set(['gap', 'pause', 'resume', 'tool_start', 'tool_stop', 'chain_restart'])
function evidence(events: HistoryEvent[]): TimelinePoint[] {
  const points: TimelinePoint[] = []
  const checkpoints = new Map<string, TimelinePoint>()
  const recent = new Map<string, Candidate>()
  const absorbed = new Set<TimelinePoint>()
  for (const e of events) {
    if (barrier.has(e.kind)) {
      recent.clear()
      checkpoints.clear()
    }
    const key = identity(e)
    let digest = e.after
    let saved: TimelinePoint | undefined
    if (e.source === 'vscode' && e.path) {
      const prior = checkpoints.get(key)
      if (
        e.kind === 'save' &&
        prior &&
        e.time - prior.event.time <= interval &&
        (!digest || prior.event.after === digest)
      ) {
        digest = prior.event.after
        saved = prior
        absorbed.add(prior)
      }
      if (contentKinds.has(e.kind) || e.kind === 'close' || e.kind === 'doc_checkpoint')
        checkpoints.delete(key)
    }
    let point: TimelinePoint | undefined
    if (
      e.path &&
      !e.speculative &&
      (observation(e) || cleanReload(e) || ['create', 'baseline', 'delete', 'rename'].includes(e.kind))
    ) {
      const path = normalize(e.path)
      if (e.from && normalize(e.from) !== path) recent.delete(normalize(e.from))
      const prior = recent.get(path)
      if (prior && corroborates(prior, e, digest)) {
        point = prior.point
        // A save carries editor intent. Otherwise use recorded bytes from disk,
        // especially for editor notifications with no contents of their own.
        if (e.kind === 'save' || (e.source === 'watch' && prior.event.kind !== 'save')) point.event = e
        recent.delete(path)
      } else {
        point = { event: e, members: [] }
        points.push(point)
        // Simply opening a file does not explain its creation, or supersede
        // a pending notification of an earlier create or save of these bytes.
        const opened = e.source === 'vscode' && e.kind === 'baseline' && !e.meta?.dirty
        if (
          !opened ||
          !prior ||
          (prior.digest && prior.digest !== digest) ||
          !['create', 'save', 'edit', 'binary_delta'].includes(prior.event.kind)
        )
          recent.set(path, { event: e, point, digest })
      }
    }
    if (!point) {
      point = { event: e, members: [] }
      points.push(point)
    }
    if (saved) point.members.push(...saved.members)
    point.members.push(e)
    if (e.source === 'vscode' && e.kind === 'doc_checkpoint' && e.after && e.meta?.reason === 'save')
      checkpoints.set(key, point)
  }
  const result = points.filter((p) => !absorbed.has(p))
  for (const p of result) if (p.members.length > 1) p.members.sort(order)
  return result.sort((a, b) => order(a.event, b.event))
}

export interface ExternalBatch {
  id: string
  start: number
  end: number
  files: Set<string>
  events: HistoryEvent[]
  reason: 'change' | 'reconcile'
}
export type Divergence = { editor: HistoryEvent; disk: HistoryEvent }
const diskChange = new Set(['create', 'edit', 'delete', 'rename', 'binary_delta'])
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const grouped = new WeakMap<HistoryEvent[], ReturnType<typeof correlate>>()

// Match observations before filtering by source or filename so that a paired
// save cannot become a candidate for external batch undo in a filtered view.
function correlate(chronological: HistoryEvent[]) {
  const points = evidence(chronological)
  const paired = new Set<string>()
  for (const p of points) {
    // A reload corroborates contents but is not evidence of an editor write.
    if (p.members.length > 1 && p.members.some((m) => m.source === 'vscode' && !cleanReload(m))) {
      for (const e of p.members) if (e.source === 'watch') paired.add(e.id)
    }
  }
  const external: ExternalBatch[] = []
  const byRecord = new Map<string, ExternalBatch>()
  const drafts = new Map<string, HistoryEvent>()
  const conflicts = new Map<string, Divergence>()
  const pending = new Map<string, HistoryEvent>()
  const batches = new Map<string, ExternalBatch>()
  let prior: ExternalBatch | undefined
  for (const e of chronological) {
    if (e.speculative) continue
    if (barrier.has(e.kind)) {
      prior = undefined
      drafts.clear()
      pending.clear()
      batches.clear()
      continue
    }
    if (!e.path) continue
    const key = normalize(e.path)
    if (e.source === 'vscode') {
      if (e.kind === 'rename' && e.from) {
        const from = normalize(e.from)
        const dirty = drafts.get(from)
        const disk = pending.get(from)
        drafts.delete(from)
        pending.delete(from)
        if (dirty) drafts.set(key, e)
        if (disk) pending.set(key, disk)
      }
      if (
        ['save', 'close', 'delete', 'open'].includes(e.kind) ||
        (['edit', 'baseline', 'doc_checkpoint'].includes(e.kind) &&
          (e.meta?.dirty === false || e.meta?.reason === 'save'))
      ) {
        drafts.delete(key)
        pending.delete(key)
      } else if (
        e.kind === 'edit' ||
        (['baseline', 'doc_checkpoint'].includes(e.kind) && e.meta?.dirty === true)
      )
        drafts.set(key, e)
      const editor = drafts.get(key),
        disk = pending.get(key)
      if (editor && disk) conflicts.set(e.id, { editor, disk })
      if (e.kind === 'save') prior = undefined
      continue
    }
    if (!diskChange.has(e.kind) || paired.has(e.id)) continue
    const original = e.kind === 'rename' && e.from ? normalize(e.from) : key
    const editor = drafts.get(original) ?? drafts.get(key)
    if (editor) {
      const name = normalize(editor.path!)
      if (editor.after && editor.after === e.after && e.kind !== 'rename') pending.delete(name)
      else {
        pending.set(name, e)
        conflicts.set(e.id, { editor, disk: e })
      }
    }
    // An explicit worker batch is authoritative. Legacy journals may only
    // have observation times, so accept adjacent changes in the same folder
    // and short bursts spanning several folders, with an upper time bound.
    const reason = ['startup', 'resume', 'pause', 'rescan', 'shutdown'].includes(String(e.meta?.reason))
      ? 'reconcile'
      : 'change'
    const batchKey = e.meta?.batch_id ? [e.store, reason, e.meta.batch_id].join('\0') : undefined
    const previous = prior?.events.at(-1)
    if (batchKey) prior = batches.get(batchKey)
    else if (
      prior &&
      previous &&
      (previous.meta?.batch_id ||
        e.store !== previous.store ||
        reason !== prior.reason ||
        e.time - prior.start > 15_000 ||
        e.time - prior.end > (parent(key) === parent(normalize(previous.path!)) ? 1500 : 400))
    )
      prior = undefined
    if (!prior) {
      prior = { id: e.id, start: e.time, end: e.time, files: new Set<string>(), events: [], reason }
      external.push(prior)
      if (batchKey) batches.set(batchKey, prior)
    }
    prior.events.push(e)
    prior.files.add(key)
    prior.end = e.time
    byRecord.set(e.id, prior)
  }
  return { points, external, byRecord, conflicts }
}

export function correlations(events: HistoryEvent[]) {
  const { chronological } = indexOf(events)
  let result = grouped.get(chronological)
  if (!result) {
    result = correlate(chronological)
    grouped.set(chronological, result)
  }
  return result
}

function bursts(points: TimelinePoint[]): TimelinePoint[] {
  const result: TimelinePoint[] = []
  let prior: TimelinePoint | undefined
  for (const point of points) {
    const e = point.event
    if (isEdit(e) && e.path && !e.speculative) {
      if (
        prior &&
        e.time - prior.event.time <= interval &&
        identity(e) === identity(prior.event) &&
        normalize(e.path) === normalize(prior.event.path!)
      ) {
        prior.members.push(...point.members)
        prior.event = e
        continue
      }
      prior = point
    } else if (
      contentKinds.has(e.kind) ||
      ['gap', 'tool_start', 'tool_stop', 'pause', 'resume', 'close'].includes(e.kind)
    ) {
      prior = undefined
    }
    result.push(point)
  }
  return result.sort((a, b) => order(a.event, b.event))
}

function saveBoundary(e: HistoryEvent) {
  return (
    !e.speculative && (observation(e) || ['baseline', 'create', 'rename', 'delete', 'link'].includes(e.kind))
  )
}

export function buildTimeline(
  events: HistoryEvent[],
  options: TimelineOptions = {},
  adapter?: TimelineAdapter
): TimelinePoint[] {
  const index = indexOf(events)
  const path = matchesPath(index, options.path)
  const sources = new Set(options.sources?.filter(Boolean))
  const selected = () =>
    index.chronological.filter((e) => (!sources.size || sources.has(e.source)) && path(e))
  const match = predicate(options, adapter)
  let points =
    options.merged === false
      ? selected().map((event) => ({ event, members: [event] }))
      : sources.size === 1
        ? evidence(selected())
        : correlations(events).points.filter((p) => path(p.event))
  if (options.granularity === 'save') points = points.filter((point) => saveBoundary(point.event))
  else if (options.granularity === 'burst')
    points = bursts(points.map((p) => ({ event: p.event, members: [...p.members] })))
  return points.filter((point) => point.members.some(match))
}

interface SessionStats {
  start: number
  end: number
  events: number
}
interface FileStats {
  path: string
  edits: number
  added: number
  removed: number
}
interface ActivityStats {
  date: string
  events: number
  edits: number
}
export interface Analytics {
  events: number
  edits: number
  saves: number
  files: number
  added: number
  removed: number
  activeMs: number
  sessions: SessionStats[]
  heatmap: number[][]
  byFile: FileStats[]
  byIntent: Record<string, number>
  bySource: Record<Source, number>
  activity: ActivityStats[]
}
const pad2 = (n: number) => String(n).padStart(2, '0')

/** Logical counts use merged evidence. Source totals count the contributing
 * observations. Date buckets and Sunday-first weekday rows use device-local time. */
export function analytics(events: HistoryEvent[]): Analytics {
  const index = indexOf(events)
  const { tokens } = fileTokens(index)
  const stats: Analytics = {
    events: 0,
    edits: 0,
    saves: 0,
    files: 0,
    added: 0,
    removed: 0,
    activeMs: 0,
    sessions: [],
    heatmap: Array.from({ length: 7 }, () => Array<number>(24).fill(0)),
    byFile: [],
    byIntent: Object.create(null),
    bySource: { watch: 0, vscode: 0 },
    activity: [],
  }
  const files = new Map<number, FileStats>()
  const days = new Map<string, ActivityStats>()
  let session: SessionStats | undefined
  for (const point of correlations(events).points) {
    const e = point.event
    for (const raw of point.members) stats.bySource[raw.source]++
    stats.events++
    const time = new Date(e.time)
    const day = time.getFullYear() + '-' + pad2(time.getMonth() + 1) + '-' + pad2(time.getDate())
    const cell = days.get(day) ?? { date: day, events: 0, edits: 0 }
    days.set(day, cell)
    cell.events++
    stats.heatmap[time.getDay()][time.getHours()]++
    if (!session || e.time - session.end > 15 * 60000) {
      session = { start: e.time, end: e.time, events: 0 }
      stats.sessions.push(session)
    }
    const gap = e.time - session.end
    if (gap <= 5 * 60000) stats.activeMs += gap
    session.end = e.time
    session.events++
    if (['gap', 'pause', 'tool_stop'].includes(e.kind)) session = undefined
    if (e.speculative) continue
    if (e.kind === 'save' || (e.source !== 'vscode' && ['edit', 'binary_delta', 'create'].includes(e.kind)))
      stats.saves++
    if (!e.path) continue
    const token = tokens.get(e)!
    const item = files.get(token) ?? { path: e.path, edits: 0, added: 0, removed: 0 }
    item.path = e.path
    files.set(token, item)
    if (!isEdit(e)) continue
    stats.edits++
    cell.edits++
    item.edits++
    const added = e.added ?? 0,
      removed = e.removed ?? 0
    item.added += added
    item.removed += removed
    stats.added += added
    stats.removed += removed
    const intent = e.intent ?? 'unknown'
    stats.byIntent[intent] = (stats.byIntent[intent] ?? 0) + 1
  }
  stats.files = files.size
  stats.byFile = [...files.values()].sort((a, b) => b.edits - a.edits || a.path.localeCompare(b.path))
  stats.activity = [...days.values()]
  return stats
}
