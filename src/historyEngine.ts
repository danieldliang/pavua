import { privatePart } from './compat'
import { shareTag } from './githubWitness'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { hash } from './chain'
import type { RestoreChange } from './restore'
import { canonical, isInside } from './storage'
import type { HistoryEvent as Event, Store, Report, Revision } from './browserModel'
import { fileTokens, indexOf, order } from './timelineIndex'
import { Reader } from './reader'
import { exportPublication, publicationPaths, verifyPublication, type SharedNote } from './publication'
import type { NoteAnchor, NoteTarget, NoteCandidate } from './timelineNotes'
import {
  buildTimeline,
  treeAt,
  analytics,
  correlations,
  type ExternalBatch,
  type TimelinePoint,
  type TimelineOptions,
} from './timeline'

const changes = new Set([
  'baseline',
  'create',
  'edit',
  'delete',
  'rename',
  'binary_delta',
  'snapshot',
  'resync',
])
const normal = (s: string) => s.replaceAll('\\', '/').toLowerCase()
const byTime = order
const validPath = (s: string) =>
  s.length > 0 &&
  !/[\x00-\x1f:]/.test(s) &&
  s.split(/[\\/]/).every((p) => p && p !== '.' && p !== '..' && !privatePart(p))
const eventRef = (e: Event) => ({
  id: e.id,
  seq: e.seq,
  store: e.store,
  source: e.source,
  kind: e.kind,
  intent: e.intent,
  confidence: e.confidence,
  time: e.time,
  meta: e.meta,
})
const limit = 1024 * 1024
const summarize = (group: ExternalBatch) => ({
  id: group.id,
  start: group.start,
  end: group.end,
  count: group.events.length,
  files: group.files.size,
  first: group.events[0].path,
  reason: group.reason,
  confidence:
    group.reason === 'reconcile' ? 'unknown' : group.files.size >= 3 ? 'possible automation' : 'unknown',
})
const batchEvent = (e: Event) => ({ ...eventRef(e), path: e.path, from: e.from })

function describe(revision?: Revision) {
  const data = revision?.data
  const basic = {
    path: revision?.path,
    event: revision && eventRef(revision.event),
    size: data?.length,
    hash: data ? hash(data) : undefined,
  }
  if (!data) return { ...basic, absent: true, text: '' }
  if (data.length > limit) return { ...basic, large: true, text: '' }
  try {
    const codec =
      data[0] === 255 && data[1] === 254
        ? 'utf-16le'
        : data[0] === 254 && data[1] === 255
          ? 'utf-16be'
          : 'utf-8'
    const text = new TextDecoder(codec, { fatal: true }).decode(data)
    if (!text.includes('\0')) return { ...basic, text }
  } catch {
    /* binary */
  }
  return { ...basic, binary: true, text: '' }
}

function lookup(list: Event[], at: number, cut?: Event) {
  let lo = 0,
    hi = list.length
  while (lo < hi) {
    const m = (lo + hi) >>> 1
    const item = list[m]
    if (item.time < at || (item.time === at && (!cut || cut.time !== at || order(item, cut) <= 0))) lo = m + 1
    else hi = m
  }
  return lo - 1
}

export type FrameQuery = {
  index: number
  other?: number
  compare?: 'auto' | 'previous' | 'current' | 'two' | 'disk'
  path?: string
  id?: string
}
export type ChangeQuery = FrameQuery & {
  scope: 'project' | 'selected' | 'file' | 'lines' | 'batch'
  paths?: string[]
  batchId?: string
}
export interface ShareCursor {
  index: number
  id: string
}
export interface ShareChoice extends ShareCursor {
  expectedHash: string
  through: number
  paths: string[]
  hidden: [number, number][]
  notes?: SharedNote[]
}
export class HistoryEngine {
  private readers = new Map<string, Reader>()
  private reports = new Map<string, Report>()
  private all: Event[] = []
  private active: Event[] = []
  private byPath = new Map<string, Event[]>()
  private byIdentity = new Map<number, Event[]>()
  private points: TimelinePoint[] = []
  private byPoint = new Map<string, number>()
  private options: TimelineOptions = {}
  constructor(
    readonly project: string,
    readonly cache: string
  ) {
    if (isInside(project, cache)) throw Error('History index must be outside the project')
  }
  close() {
    for (const r of this.readers.values()) r.close()
    this.readers.clear()
  }
  scan(stores: Store[], force = false) {
    for (const [id, r] of this.readers)
      if (
        !stores.some(
          (s) =>
            s.id === id &&
            s.directory === this.reports.get(id)?.store.directory &&
            s.origin === this.reports.get(id)?.store.origin
        )
      ) {
        r.close()
        this.readers.delete(id)
      }
    this.reports.clear()
    this.all = []
    for (const s of stores) {
      try {
        let r = this.readers.get(s.id)
        if (!r) {
          r = new Reader(s, this.cache)
          this.readers.set(s.id, r)
        }
        const report = r.refresh(force)
        this.reports.set(s.id, report)
        for (const e of r.events) this.all.push(e)
      } catch (err) {
        this.reports.set(s.id, {
          store: s,
          count: 0,
          anchored: 0,
          issue: (err as Error).message,
          brokenAt: 1,
        })
      }
    }
    this.all.sort(byTime)
    const kinds = new Set<string>(),
      intents = new Set<string>(),
      edited = new Set<string>()
    for (const e of this.all) {
      if (e.kind === 'edit' && e.path && !e.speculative && edited.size < 2) edited.add(e.path)
      kinds.add(e.kind)
      if (e.intent) intents.add(e.intent)
    }
    return {
      reports: [...this.reports.values()],
      kinds: [...kinds].sort(),
      intents: [...intents].sort(),
      total: this.all.length,
      suggested: edited.size === 1 ? [...edited][0] : undefined,
    }
  }
  private reader(e: Event) {
    const r = this.readers.get(e.store)
    if (!r) throw Error('Store no longer connected')
    return r
  }
  private revision(e: Event): Revision {
    try {
      return this.reader(e).revision(e)
    } catch (err) {
      const report = this.reports.get(e.store)
      if (report && !report.issue) {
        report.issue = (err as Error).message
        report.brokenAt = e.seq
      }
      throw Error('Cannot reconstruct record ' + e.seq + ' · ' + (err as Error).message)
    }
  }
  timeline(
    options: TimelineOptions = {},
    keep?: string,
    at?: number,
    notes: NoteTarget[] = [],
    pins: string[] = []
  ) {
    this.options = options
    this.active = this.all.filter((e) => !options.sources?.length || options.sources.includes(e.source))
    this.byPath.clear()
    this.byIdentity.clear()
    const { tokens } = fileTokens(indexOf(this.all))
    for (const e of this.active) {
      if (!e.path) continue
      const key = normal(e.path)
      if (!this.byPath.has(key)) this.byPath.set(key, [])
      this.byPath.get(key)!.push(e)
      const token = tokens.get(e)!
      if (!this.byIdentity.has(token)) this.byIdentity.set(token, [])
      this.byIdentity.get(token)!.push(e)
    }
    this.points = buildTimeline(this.all, options, {
      revision: (e: Event) => this.revision(e),
      changes: (e: Event) => this.reader(e).changes(e),
    })
    this.byPoint.clear()
    const requested = new Set(notes.map((n) => n.recordHash))
    const positions = new Map<string, number>()
    const list = this.points.map(({ event: e, members }, i) => {
      this.byPoint.set(e.id, i)
      let mask = 0
      for (const m of members) {
        mask |= { vscode: 1, watch: 2 }[m.source]
        this.byPoint.set(m.id, i)
        if (m.recordHash && requested.has(m.recordHash)) positions.set(m.recordHash, i)
      }
      return [e.time, mask, e.intent || e.kind, members.length, e.kind] as const
    })
    const notePositions: [string, number][] = []
    for (const note of notes) {
      const idx = this.byPoint.get(note.event)
      // A merged save can contain an editor record and a later disk observation.
      // Use the private digest to disambiguate and survive verified store moves.
      const atNote =
        idx !== undefined &&
        this.points[idx].members.some((m) => m.id === note.event && m.recordHash === note.recordHash)
          ? idx
          : positions.get(note.recordHash)
      if (atNote !== undefined) notePositions.push([note.id, atNote])
    }
    let selected = keep !== undefined ? this.byPoint.get(keep) : undefined
    if (selected === undefined && at !== undefined) {
      let i = 0,
        j = list.length
      while (i < j) {
        const m = (i + j) >>> 1
        if (list[m][0] <= at) i = m + 1
        else j = m
      }
      selected = Math.max(0, i - 1)
    }
    return {
      list,
      selected,
      notePositions,
      pinPositions: this.locatePins(pins),
      externalCount: correlations(this.all).external.length,
      reports: [...this.reports.values()],
    }
  }
  private point(index: number, id?: string) {
    const pt = this.points[index]
    if (!pt || (id && pt.event.id !== id)) throw Error('History changed. Reselect the point.')
    return pt
  }
  private preceding(event: Event) {
    let i = lookup(this.active, event.time, event)
    for (; i >= 0; i--) if (this.active[i].path && changes.has(this.active[i].kind)) return this.active[i]
    return undefined
  }
  private content(
    file: string,
    time: number,
    cut: Event,
    mode = 'selected',
    identity?: Event
  ): Event | undefined {
    // Named lookups use the exact path at that time. Only comparisons tied
    // to a known identity may cross a rename or a later reuse of the name.
    const token = identity && fileTokens(indexOf(this.all)).tokens.get(identity)
    const list = (token === undefined ? this.byPath.get(normal(file)) : this.byIdentity.get(token)) ?? []
    let fallback: Event | undefined
    for (let i = lookup(list, time, cut); i >= 0; i--) {
      const e = list[i]
      if (e.speculative || (e.store === cut.store && e.seq > cut.seq && e.time === cut.time)) continue
      if (mode === 'disk') {
        if (e.kind === 'save' && e.source === 'vscode') return e
        if (e.source === 'watch' && changes.has(e.kind)) return e
        if (e.kind === 'baseline' && e.meta?.dirty !== true) fallback ??= e
      } else if (changes.has(e.kind)) {
        if (e.kind === 'create' && e.source === 'vscode' && !e.after) continue
        return e
      }
    }
    return fallback
  }
  private focus(q: FrameQuery) {
    const p = this.point(q.index, q.id),
      e = p.event
    const pathName = q.path || e.path || this.options.path || this.preceding(e)?.path
    const draft = e.source === 'vscode' && correlations(this.all).conflicts.get(e.id)?.editor
    const target =
      pathName && pathName === e.path && (changes.has(e.kind) || (e.kind === 'save' && e.source === 'vscode'))
        ? e
        : pathName
          ? draft && draft.path === pathName
            ? draft
            : this.content(pathName, e.time, e)
          : undefined
    return { p, e, pathName, target }
  }
  private previous(e: Event, skip: Event[]) {
    const file = e.path
    if (!file) return
    const skipIds = new Set(skip.map((i) => i.id))
    const token = fileTokens(indexOf(this.all)).tokens.get(e)
    const list = (token === undefined ? this.byPath.get(normal(file)) : this.byIdentity.get(token)) ?? []
    for (let i = lookup(list, e.time, e); i >= 0; i--) {
      const item = list[i]
      if (
        item.store === e.store &&
        item.source === e.source &&
        item.seq < e.seq &&
        !skipIds.has(item.id) &&
        changes.has(item.kind) &&
        (!e.fileId || !item.fileId || item.fileId === e.fileId) &&
        !item.speculative
      )
        return item
    }
    return
  }
  private readCurrent(file: string, e: Event): Revision | { large: true; size: number } | undefined {
    if (!validPath(file)) throw Error('Invalid document path')
    const f = path.resolve(this.project, file)
    if (!isInside(this.project, f)) throw Error('File outside project')
    try {
      const real = fs.realpathSync.native(f)
      const st = fs.lstatSync(f)
      if (!st.isFile() || st.nlink !== 1 || st.isSymbolicLink() || canonical(real) !== canonical(f))
        throw Error('Current file is a link or a directory')
      if (st.size > limit) return { large: true, size: st.size }
      return { data: fs.readFileSync(f), event: e, path: file }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
  }
  frame(q: FrameQuery) {
    const { p, e, pathName, target } = this.focus(q)
    const revision = target ? this.revision(target) : undefined
    const { conflicts, byRecord } = correlations(this.all)
    const group = byRecord.get(e.id)
    const collision = conflicts.get(e.id)
    let diverged = false
    let paired: Revision | undefined
    if (collision && target && pathName === e.path) {
      const counterpart = e.source === 'watch' ? collision.editor : collision.disk
      paired = this.revision(counterpart)
      diverged = !paired.data || !revision?.data || !paired.data.equals(revision.data)
    }
    // A filesystem observation is itself the latest saved state. Show what
    // changed on disk, or compare against the draft when the versions diverge.
    const compare =
      q.compare === 'auto' ? (diverged || e.source === 'vscode' ? 'disk' : 'previous') : q.compare
    let otherEvent: Event | undefined
    if (pathName) {
      if (compare === 'disk')
        otherEvent = diverged ? paired?.event : this.content(pathName, e.time, e, 'disk')
      else if (compare === 'two' && q.other !== undefined) {
        const c = this.point(q.other).event
        otherEvent = this.content(pathName, c.time, c, 'selected', target)
      } else if (compare !== 'current' && target) otherEvent = this.previous(target, p.members)
    }
    const other =
      pathName && compare === 'current'
        ? this.readCurrent(pathName, e)
        : otherEvent
          ? paired && paired.event.id === otherEvent.id
            ? paired
            : this.revision(otherEvent)
          : undefined
    const list = this.byPath.get(normal(pathName ?? '')) ?? []
    let selections = e.selections,
      visible = e.visible
    for (
      let i = e.source === 'vscode' ? lookup(list, e.time, e) : -1;
      i >= 0 && (!selections || !visible);
      i--
    ) {
      const item = list[i]
      if (item.source !== 'vscode') continue
      selections ??= item.selections
      visible ??= item.visible
      if (item.kind === 'baseline' || item.kind === 'delete') break
    }
    const meta = p.members.slice(0, 80).map(eventRef)
    const report = this.reports.get(e.store)
    const contentReport = target && this.reports.get(target.store)
    return {
      event: e,
      compare,
      batch: group && summarize(group),
      collision:
        diverged && collision
          ? { editor: eventRef(collision.editor), disk: eventRef(collision.disk) }
          : undefined,
      evidence: meta,
      count: p.members.length,
      path: pathName,
      selected: describe(revision),
      other:
        other && 'large' in other
          ? { ...other, path: pathName, text: '' }
          : describe(other as Revision | undefined),
      selections,
      visible,
      trusted:
        !!report &&
        !report.issue &&
        report.anchored >= e.seq &&
        (!target || (!!contentReport && !contentReport.issue && contentReport.anchored >= target.seq)),
      otherTime: otherEvent?.time,
    }
  }
  tree(index: number, expanded: string[], filter: string, all = false) {
    const e = this.points[index]?.event
    const entries = treeAt(
      this.active,
      all || !e ? Number.MAX_SAFE_INTEGER : e.time,
      this.options.sources,
      all ? undefined : e
    )
    const folders = new Set(expanded)
    const rows = new Map<string, { path: string; folder: boolean; deleted: boolean }>()
    let total = 0
    for (const item of entries) {
      if (!validPath(item.path)) continue
      if (filter && !normal(item.path).includes(normal(filter))) continue
      total++
      if (rows.size >= 1800) continue
      let key = ''
      for (const part of item.path.split('/')) {
        key = key ? key + '/' + part : part
        const folder = key !== item.path
        if (!rows.has(key)) rows.set(key, { path: key, folder, deleted: !folder && item.deleted })
        if (!folder || (!filter && !folders.has(key))) break
      }
    }
    const paths = [...rows.values()].sort((a, b) => {
      const x = a.path.split('/'),
        y = b.path.split('/')
      for (let n = 0; n < Math.min(x.length, y.length); n++) {
        if (x[n] === y[n]) continue
        const xf = a.folder || x.length > n + 1,
          yf = b.folder || y.length > n + 1
        return xf !== yf ? (xf ? -1 : 1) : x[n].localeCompare(y[n], undefined, { numeric: true })
      }
      return x.length - y.length
    })
    return { paths, total, capped: rows.size >= 1800 }
  }
  batch({ id, offset = 0 }: { id?: string; offset?: number } = {}) {
    const { external, byRecord } = correlations(this.all)
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error('Invalid page number.')
    if (id) {
      const group = byRecord.get(id)
      if (!group || group.id !== id) throw Error('This group changed. Refresh the list.')
      return { count: group.events.length, events: group.events.slice(offset, offset + 100).map(batchEvent) }
    }
    const end = Math.max(0, external.length - offset)
    return {
      count: external.length,
      groups: external
        .slice(Math.max(0, end - 50), end)
        .reverse()
        .map(summarize),
    }
  }

  // Rebuild the group from verified journal bytes. Never trust the selected
  // webview paths, cached file IDs, or inferred identity to choose a target.
  private undoExternal(e: Event, batchId?: string): RestoreChange[] {
    const selected = correlations(this.all).byRecord.get(e.id)
    if (!selected || batchId !== selected.id) throw Error('Choose a current external change batch.')
    const verified: Event[] = []
    for (const [id, report] of this.reports) {
      const reader = this.readers.get(id)
      if (!reader || report.issue)
        throw Error('Reconnect and verify all stores before undoing external changes.')
      const status = reader.refresh(true)
      this.reports.set(id, status)
      if (status.issue) throw Error('Restore blocked · ' + status.store.label + ' · ' + status.issue)
      for (const event of reader.events) verified.push(event)
    }
    const group = correlations(verified).byRecord.get(e.id)
    if (
      !group ||
      group.id !== selected.id ||
      group.events.length !== selected.events.length ||
      group.events.some(
        (ev, i) =>
          ev.id !== selected.events[i].id || !ev.recordHash || ev.recordHash !== selected.events[i].recordHash
      )
    )
      throw Error('External changes differ from the selection. Refresh and inspect this group again.')
    const anchor = this.reports.get(e.store)?.anchored ?? 0
    if (group.events.some((item) => item.seq > anchor))
      throw Error('Wait for a checkpoint or stop recording before undoing this batch.')
    const first = group.events[0]
    const paths = new Set<string>()
    for (const action of group.events) {
      for (const file of [action.path, action.from]) {
        if (!file) continue
        if (!validPath(file) || /(^|\/)[.](git|jj)(\/|$)/i.test(file)) throw Error('Protected file in batch.')
        paths.add(normal(file))
      }
    }
    const before = new Map<string, Event>()
    const members = new Set(group.events.map((item) => item.id))
    // A later edit on the same path, even one from another store, invalidates
    // batch undo. The restore service also checks the current bytes at preview
    // time and again before applying, covering writes outside the history.
    for (const event of indexOf(verified).chronological) {
      if (!event.path || event.speculative || members.has(event.id)) continue
      const key = normal(event.path)
      const from = event.from && normal(event.from)
      if (!paths.has(key) && !(from && paths.has(from))) continue
      const same = event.store === first.store
      if (same && event.seq < first.seq && event.source === 'watch' && changes.has(event.kind)) {
        if (from) before.delete(from)
        if (event.kind === 'delete') before.delete(key)
        else before.set(key, event)
      }
      const overlaps = same ? event.seq >= first.seq : order(event, first) >= 0
      if (overlaps && (changes.has(event.kind) || event.kind === 'save')) {
        // A clean editor may reload the new disk contents, or simply open a
        // file after the batch. These observations alone are not later writes.
        const clean =
          event.source === 'vscode' &&
          event.meta?.dirty === false &&
          ['baseline', 'edit'].includes(event.kind)
        if (!clean)
          throw Error(
            'Further changes affect ' + event.path + '. Inspect the latest version before restoring.'
          )
      }
    }
    const targets = new Map<string, { path: string; original?: Event; expectedHash: string | null }>()
    function slot(file: string) {
      const key = normal(file)
      let state = targets.get(key)
      if (!state) {
        const original = before.get(key)
        state = { path: file, original, expectedHash: original?.after ?? null }
        targets.set(key, state)
      }
      return state
    }
    let sequence = 0
    for (const action of group.events) {
      if (action.store !== first.store || action.seq <= sequence) throw Error('Ambiguous batch order.')
      sequence = action.seq
      const source = slot(action.from ?? action.path!)
      if (source.expectedHash !== action.before)
        throw Error('Cannot verify the version preceding ' + source.path)
      if (action.kind === 'rename') {
        if (!action.from || normal(action.from) === normal(action.path!))
          throw Error('Case-only rename. Restore the file separately.')
        const destination = slot(action.path!)
        if (destination.expectedHash !== null || action.after !== action.before)
          throw Error('A previous file occupies the rename destination.')
        source.expectedHash = null
        destination.expectedHash = action.after!
      } else {
        if (action.after === undefined) throw Error('Incomplete record for ' + source.path)
        source.expectedHash = action.after
      }
    }
    const result: RestoreChange[] = []
    let bytes = 0
    for (const { path: file, original, expectedHash } of targets.values()) {
      if (original && (!original.after || original.seq >= first.seq || original.seq > anchor))
        throw Error('Cannot verify the earlier file for ' + file)
      const data = original ? this.revision(original).data : null
      if (original && (!data || hash(data) !== original.after))
        throw Error('Original data unavailable for ' + file)
      bytes += data?.byteLength ?? 0
      if (bytes > 256 * 1024 * 1024)
        throw Error('Safety preview exceeds 256 MiB. Restore a smaller selection.')
      result.push({ path: file, data, expectedHash })
    }
    return result
  }
  stats() {
    return analytics(this.active)
  }
  choose(q: ChangeQuery) {
    const { e, target, pathName } = this.focus(q)
    if (e.speculative) throw Error('Choose a confirmed event before restoring.')
    if (q.scope === 'batch') return this.undoExternal(e, q.batchId)
    const rows: { path: string; deleted: boolean; event: Event }[] = []
    if (q.scope === 'project' || q.scope === 'selected') {
      const wanted = q.scope === 'selected' ? new Set(q.paths) : undefined
      for (const item of treeAt(this.active, e.time, this.options.sources, e)) {
        if (wanted && !wanted.has(item.path)) continue
        if (!validPath(item.path) || /(^|\/)\.(git|jj)(\/|$)/i.test(item.path)) continue
        rows.push({ ...item })
      }
      if (wanted && wanted.size !== rows.length)
        throw Error(
          'Some selected paths do not exist at this point or contain protected data. Select the files again.'
        )
    } else if (target && pathName) {
      const prior = target.kind === 'delete' ? this.previous(target, []) : target
      if (prior?.path && normal(prior.path) !== normal(pathName))
        throw Error('Select the historical filename before restoring.')
      if (prior?.path) rows.push({ path: prior.path, event: prior, deleted: false })
    }
    if (!rows.length) throw Error('No confirmed file content at this point.')
    const ids = new Set([e.store, ...rows.map((r) => r.event.store)])
    if (q.scope === 'project' || q.scope === 'selected')
      for (const r of this.reports.values()) {
        if (
          !this.options.sources?.length ||
          r.store.source === 'vscode' ||
          this.options.sources.includes(r.store.source)
        )
          ids.add(r.store.id)
      }
    for (const id of ids) {
      const r = this.readers.get(id)
      if (!r) throw Error('History unavailable.')
      const status = r.refresh(true)
      this.reports.set(id, status)
      if (status.issue) throw Error('Restore blocked · ' + status.store.label + ' · ' + status.issue)
      const latest = new Map(r.events.map((ref) => [ref.id, ref]))
      const validate = (old: Event) => {
        const fresh = latest.get(old.id)
        if (
          !fresh ||
          fresh.seq > status.anchored ||
          fresh.speculative ||
          fresh.kind !== old.kind ||
          fresh.path !== old.path ||
          !fresh.recordHash ||
          fresh.recordHash !== old.recordHash ||
          fresh.time !== old.time
        )
          throw Error(
            'History changed, has an uncheckpointed tail or is speculative. Stop recording, verify and retry.'
          )
        return fresh
      }
      if (e.store === id) validate(e)
      for (const row of rows)
        if (row.event.store === id) {
          row.event = validate(row.event)
          const recorded = row.deleted && row.event.kind === 'rename' ? row.event.from : row.event.path
          if (recorded !== row.path || (row.deleted && !['rename', 'delete'].includes(row.event.kind)))
            throw Error('Restore destination differs from the verified record.')
        }
    }
    const batch: RestoreChange[] = []
    let bytes = 0
    for (const row of rows) {
      if (!validPath(row.path) || row.event.speculative) throw Error('Invalid or speculative restore source.')
      const data = row.deleted ? null : this.revision(row.event).data
      if (!row.deleted && !data) throw Error('Missing contents for ' + row.path)
      bytes += data?.length ?? 0
      if (bytes > 256 * 1024 * 1024)
        throw Error('Safety preview exceeds 256 MiB. Choose a smaller set of files.')
      batch.push({ path: row.path, data })
    }
    return batch
  }
  private selectedShare(cursor: ShareCursor) {
    if (!Number.isSafeInteger(cursor.index) || typeof cursor.id !== 'string' || !cursor.id)
      throw Error('Select a recorded point first.')
    // A merged point may have companion records in a different store or later
    // in the same stream. Use only A's representative event as the cutoff.
    const { event } = this.point(cursor.index, cursor.id)
    const report = this.reports.get(event.store)
    if (!report || report.issue || event.speculative || !event.recordHash)
      throw Error('Choose a verified history point before sharing.')
    return { store: report.store, event, expectedHash: event.recordHash }
  }
  noteAnchor(cursor: ShareCursor & { recordHash: string }): NoteAnchor {
    if (!Number.isSafeInteger(cursor.index) || typeof cursor.id !== 'string' || !cursor.id)
      throw Error('Select an edit for this note.')
    const { event } = this.point(cursor.index, cursor.id)
    if (!event.recordHash || event.speculative || event.recordHash !== cursor.recordHash)
      throw Error('History changed. Reselect the recorded point before adding a note.')
    return {
      event: event.id,
      recordHash: event.recordHash,
      seq: event.seq,
      time: event.time,
      file: event.path,
    }
  }
  shareOptions(cursor: ShareCursor & { noteHashes?: string[] }) {
    const { store, event, expectedHash } = this.selectedShare(cursor)
    const wanted = new Set(cursor.noteHashes ?? [])
    const candidates: NoteCandidate[] = []
    const paths = publicationPaths(store, event.seq, expectedHash, (seq, recordHash, path, from) => {
      if (wanted.has(recordHash)) candidates.push({ seq, recordHash, path, from })
    })
    return {
      directory: store.directory,
      label: store.label,
      source: event.source,
      through: event.seq,
      time: event.time,
      expectedHash,
      paths,
      candidates,
    }
  }
  prepareShare(choice: ShareChoice) {
    const { store, event, expectedHash } = this.selectedShare(choice)
    if (event.seq !== choice.through || expectedHash !== choice.expectedHash)
      throw Error('The selected point changed. Inspect it again before sharing.')
    const proof = exportPublication(store, {
      through: event.seq,
      expectedHash,
      paths: choice.paths,
      hidden: choice.hidden,
      notes: choice.notes,
    })
    const bytes = Buffer.from(JSON.stringify(proof), 'utf8')
    const result = verifyPublication(bytes)
    return {
      bytes,
      journalId: result.journalId,
      shareTag: shareTag(bytes),
      fingerprint: result.fingerprint,
      receipt: result.receipt,
      first: result.first,
      through: result.through,
      legacyThrough: result.legacyThrough,
      disclosed: result.disclosed,
      hidden: result.hidden,
      gaps: result.gaps.length,
      noteCount: result.notes.length,
    }
  }
  private locatePins(pins: string[]) {
    const pinPositions = new Map<string, number>()
    if (pins.length) {
      const wanted = new Set(pins)
      for (const reader of this.readers.values()) reader.locatePins(wanted, this.byPoint, pinPositions)
    }
    return [...pinPositions]
  }
  async handle(method: string, a: any) {
    switch (method) {
      case 'scan':
        return this.scan(a.stores, a.force)
      case 'witnessPositions':
        return this.locatePins(a.pins)
      case 'timeline':
        return this.timeline(a.options, a.keep, a.at, a.notes, a.pins)
      case 'frame':
        return this.frame(a)
      case 'tree':
        return this.tree(a.index, a.expanded, a.filter, a.all)
      case 'batch':
        return this.batch(a)
      case 'stats':
        return this.stats()
      case 'noteAnchor':
        return this.noteAnchor(a)
      case 'shareOptions':
        return this.shareOptions(a)
      case 'prepareShare':
        return this.prepareShare(a)
      case 'choose':
        return this.choose(a)
      default:
        throw Error('Unknown history request')
    }
  }
}

export type ShareOptions = ReturnType<HistoryEngine['shareOptions']>
export type ShareResult = ReturnType<HistoryEngine['prepareShare']>
