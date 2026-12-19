import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import {
  ZERO,
  HASH,
  atomic,
  dayPattern,
  hash,
  plain,
  requireValid as check,
  openRecord,
  readPrivacy,
  type Privacy,
} from './chain'
import { verifyRow } from './publication'
import { hasSecret, fingerprint, seal, unseal } from './secure'
import { canonical, isInside } from './storage'
import type { Changes, HistoryEvent, Report, Revision, Store } from './browserModel'
import {
  decode,
  decompress,
  detached,
  fileVersion,
  folder,
  json,
  Payloads,
  readFile,
  type Row,
} from './readerCodec'
import { Binding } from './readerStore'

interface Day {
  name: string
  size: number
  stamp: string
  digest: string
  error?: string
}
interface Ref {
  event: HistoryEvent
  hash: string
  day: string
  start: number
  end: number
  version?: number // index of last content-bearing record, possibly this one
  prior?: number // preceding content needed to apply this edit
  receipt?: string // signed predecessor for incremental appends
}
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const cap = 384 * 1024 * 1024
const transition = (kind: string) =>
  ['storage_start', 'storage_transition', 'storage_selected'].includes(kind)
function stamp(file: string) {
  plain(file)
  const stat = fs.statSync(file, { bigint: true })
  return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}
function unpack(day: Day, bytes: Buffer) {
  return day.name.endsWith('.zst') ? decompress(bytes, cap) : bytes
}

// The persistent index is disposable metadata in trusted, per-user extension
// storage. No file contents are written there. The source fingerprint is
// rechecked on reopen. Force verification bypasses *all* derived state.
export class Reader {
  events: HistoryEvent[] = []
  private refs: Ref[] = []
  private days: Day[] = []
  private latest = new Map<string, number>()
  private links: number[] = []
  private payloads!: Payloads
  private privacy?: Privacy
  private profile?: string

  private dirty = false
  private retry = false
  private lastSave = 0
  private snapshots = new Map<number, Buffer>()
  private bytes = 0
  private archived?: { day: string; bytes: Buffer }
  constructor(
    private store: Store,
    private cacheDir: string
  ) {}
  private reset() {
    this.events = []
    this.refs = []
    this.latest.clear()
    this.links = []
    this.snapshots.clear()
    this.bytes = 0
    this.archived = undefined
    this.days = []
    this.dirty = false
    this.payloads?.clear()
  }
  private cachePath() {
    const { project, directory, checkpoints } = this.store
    const dir = this.cacheDir
    check(
      path.isAbsolute(dir) && ![project, directory, checkpoints].some((root) => isInside(root, dir)),
      'Unsafe index directory'
    )
    let ancestor = dir
    while (!fs.lstatSync(ancestor, { throwIfNoEntry: false })) {
      check(path.dirname(ancestor) !== ancestor, 'No available index directory')
      ancestor = path.dirname(ancestor)
    }
    folder(ancestor)
    check(
      canonical(fs.realpathSync.native(ancestor)) === canonical(ancestor),
      'Refusing redirected index parent'
    )
    fs.mkdirSync(dir, { recursive: true })
    folder(dir)
    check(canonical(fs.realpathSync.native(dir)) === canonical(dir), 'Refusing redirected index directory')
    return path.join(
      dir,
      hash(JSON.stringify(['reader-v5', this.store.id, this.store.source, directory, project])) + '.index.zst'
    )
  }
  private load() {
    try {
      const file = this.cachePath()
      if (!fs.lstatSync(file, { throwIfNoEntry: false })) return
      const packed = unseal(readFile(file, cap), 'index/' + path.basename(file), hasSecret())
      check(packed.subarray(0, 64).toString() === sha(packed.subarray(64)), 'Corrupt browser index')
      const cache = json(decompress(packed.subarray(64), cap))
      check(
        cache.privacy?.journalId === this.privacy?.journalId &&
          cache.privacy?.protectedLegacy === this.privacy?.protectedLegacy &&
          cache.privacy?.first === this.privacy?.first,
        'Stale browser protection settings'
      )
      check(Array.isArray(cache.days) && Array.isArray(cache.refs), 'Invalid browser index')
      this.days = cache.days.map((d: Day) => ({ ...d, stamp: '' }))
      const names = new Set(this.days.map((d) => d.name))
      for (const ref of cache.refs as Ref[]) {
        const event = ref.event
        check(
          event.store === this.store.id &&
            (event.source === this.store.source ||
              (event.source === 'watch' && this.store.source === 'vscode')) &&
            event.recordHash === ref.hash &&
            HASH.test(ref.hash) &&
            (this.privacy && event.seq >= this.privacy.first
              ? typeof ref.receipt === 'string' && HASH.test(ref.receipt)
              : ref.receipt === undefined) &&
            dayPattern.test(ref.day) &&
            names.has(ref.day) &&
            ref.start >= 0 &&
            ref.end > ref.start &&
            (this.refs.length === 0 || this.events.at(-1)!.seq + 1 === event.seq),
          'Invalid browser index entry'
        )
        this.append(ref)
      }
    } catch {
      this.reset()
    }
  }
  private save() {
    if (!this.dirty || this.retry || this.profile !== (hasSecret() ? fingerprint() : undefined)) return
    try {
      const file = this.cachePath()
      plain(file, true)
      const bytes = Buffer.from(JSON.stringify({ days: this.days, refs: this.refs, privacy: this.privacy }))
      if (bytes.length <= cap) {
        const packed = zstdCompressSync(bytes)
        atomic(file, seal(Buffer.concat([Buffer.from(sha(packed)), packed]), 'index/' + path.basename(file)))
      }
    } catch {
      /* Read-only or full user storage should not disable browsing. */
    }
    this.lastSave = Date.now()
    this.dirty = false
  }
  close() {
    this.save()
    this.reset()
  }
  private files(remember: (day: Day, bytes: Buffer) => void): Day[] {
    const names = fs
      .readdirSync(this.store.directory)
      .filter((n) => n.startsWith('log-') && /\.jsonl(?:\.zst)?$/.test(n))
      .sort()
    return names.map((name, i) => {
      try {
        const day = dayPattern.exec(name)?.[1]
        check(
          day && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day,
          'Invalid history day'
        )
        check(i === 0 || !names[i - 1].startsWith('log-' + day + '.'), 'Duplicate history day')
        const file = path.join(this.store.directory, name)
        const signature = stamp(file)
        const previous = this.days[i]
        if (previous?.name === name && previous.stamp === signature) return previous
        const raw = readFile(file, cap)
        const next = { name, size: raw.length, stamp: signature, digest: sha(raw) }
        if (i === names.length - 1) remember(next, raw)
        return next
      } catch (err) {
        return { name, size: 0, stamp: '', digest: '', error: (err as Error).message }
      }
    })
  }
  private bytesOf(day: Day) {
    const raw = readFile(path.join(this.store.directory, day.name), cap)
    check(sha(raw) === day.digest, 'History changed while reading. Refresh to retry.')
    return raw
  }
  private row(ref: Ref) {
    const file = path.join(this.store.directory, ref.day)
    let bytes: Buffer
    if (ref.day.endsWith('.zst')) {
      if (this.archived?.day !== ref.day) {
        const day = this.days.find((x) => x.name === ref.day)!
        this.archived = { day: ref.day, bytes: unpack(day, this.bytesOf(day)) }
      }
      bytes = this.archived.bytes.subarray(ref.start, ref.end)
    } else {
      plain(file)
      const fd = fs.openSync(file, 'r')
      try {
        bytes = Buffer.alloc(ref.end - ref.start)
        check(fs.readSync(fd, bytes, 0, bytes.length, ref.start) === bytes.length, 'Short read in journal')
      } finally {
        fs.closeSync(fd)
      }
    }
    const row = openRecord(bytes, this.privacy) as Row
    check(row.hash === ref.hash && row.seq === ref.event.seq, 'History changed since indexing')
    decode(row, this.store)
    return row
  }
  private memo(index: number, data: Buffer) {
    const max = 64 * 1024 * 1024
    if (data.length > max || this.snapshots.has(index)) return
    while (this.bytes + data.length > max || this.snapshots.size >= 512) {
      const key = this.snapshots.keys().next().value!
      this.bytes -= this.snapshots.get(key)!.length
      this.snapshots.delete(key)
    }
    this.snapshots.set(index, data)
    this.bytes += data.length
  }
  private restore(index: number | undefined) {
    const pending: number[] = []
    let data: Buffer | null = null
    while (index !== undefined) {
      const cached = this.snapshots.get(index)
      if (cached) {
        this.snapshots.delete(index)
        this.snapshots.set(index, cached)
        data = cached
        break
      }
      const ref: Ref = this.refs[index]
      check(
        ref && ref.version === index && (ref.prior === undefined || ref.prior < index),
        'Invalid reconstruction dependency'
      )
      pending.push(index)
      index = ref.prior
    }
    while (pending.length) {
      const i = pending.pop()!
      const row = this.row(this.refs[i])
      data = this.payloads.apply(row, data)
      if (data && (i % 32 === 0 || !pending.length)) this.memo(i, data)
    }
    return data
  }
  // Anchor filtered-out lifecycle events to the most recent visible point in
  // the same verified journal. Never use wall time to join unrelated stores.
  locatePins(pins: Set<string>, visible: Map<string, number>, positions: Map<string, number>) {
    let index: number | undefined
    for (const ref of this.refs) {
      if (ref.event.speculative) continue
      index = visible.get(ref.event.id) ?? index
      if (index !== undefined && ref.receipt && pins.has(ref.receipt)) positions.set(ref.receipt, index)
    }
  }
  private at(event: HistoryEvent) {
    check(
      this.profile === (hasSecret() ? fingerprint() : undefined),
      'History key changed. Refresh to retry.'
    )
    const ref = this.refs[event.seq - this.events[0]?.seq]
    check(
      ref &&
        ref.event.id === event.id &&
        event.recordHash === ref.hash &&
        event.store === this.store.id &&
        ref.event.path === event.path,
      'History no longer available'
    )
    return ref
  }
  revision(event: HistoryEvent): Revision {
    const ref = this.at(event)
    if (!ref.event.path) return { data: null, path: '', event: ref.event }
    const data = this.restore(ref.version)
    if (ref.event.after !== undefined)
      check((data ? hash(data) : null) === ref.event.after, 'Document checkpoint mismatch')
    return { data: data && Buffer.from(data), path: ref.event.path ?? '', event: ref.event }
  }
  changes(event: HistoryEvent): Changes {
    const ref = this.at(event)
    check(ref.event.path && ref.event.kind === 'edit', 'This event has no project edit hunks')
    return this.payloads.changes(this.row(ref))
  }
  private append(ref: Ref) {
    const index = this.refs.length,
      e = ref.event
    this.events.push(e)
    this.refs.push(ref)
    if (transition(e.kind)) this.links.push(index)
    if (e.kind === 'tool_stop' && e.source === 'vscode') {
      for (const id of this.latest.keys()) if (!id.startsWith('disk:')) this.latest.delete(id)
    }
    if (e.fileId && !e.speculative) {
      if (e.kind === 'delete' || (e.source === 'vscode' && ['open', 'close', 'link'].includes(e.kind)))
        this.latest.delete(e.fileId)
      else if (ref.version !== undefined) this.latest.set(e.fileId, index)
    }
  }
  private indexRow(row: Row, day: string, start: number, end: number, binding: Binding, full: boolean) {
    const last = this.refs.at(-1)
    check(
      Number.isSafeInteger(row.seq) &&
        row.seq > 0 &&
        (row.seq === (last?.event.seq ?? 0) + 1 ||
          (!last && row.kind === 'chain_restart' && this.store.source === 'vscode')),
      'Sequence gap'
    )
    check(row.prev === (last?.hash ?? ZERO), 'Previous record mismatch')
    const event = decode(row, this.store)
    const vs = event.source === 'vscode'
    const reusesContent = !vs && ['rename', 'metadata'].includes(row.kind) && !row.chunks
    if (full && row.chunks) this.payloads.verifyChunks(row)
    // Only large hunk values are external. Resolve them once so character
    // totals remain exact. Whole-file snapshots still load lazily.
    if (row.kind === 'edit' && event.added === undefined) {
      const changes = this.payloads.changes(row)
      event.added = changes.inserted.length
      event.removed = changes.deleted.length
    }
    if (row.kind === 'checkpoint')
      check(
        row.chain_head === row.prev && (vs ? row.record_count : row.count) === this.refs.length,
        'Daily checkpoint mismatch'
      )
    if (transition(row.kind)) binding.transition(row)
    const index = this.refs.length
    const ref: Ref = { event, day, start, end, hash: row.hash }
    if (this.privacy && row.seq >= this.privacy.first) {
      check(row.seq === this.privacy.first || last?.receipt, 'Missing previous private record')
      ref.receipt = verifyRow(row, this.privacy.journalId, last?.receipt).receipt
    }
    if (event.fileId) {
      const i = this.latest.get(event.fileId)
      const prior = i === undefined ? undefined : this.refs[i]
      const old = prior?.version
      const before = prior?.event.after
      if (!vs && fileVersion(row)) {
        check((before ?? null) === event.before, 'Wrong replay predecessor')
        if (prior)
          check(prior.event.path === (event.from ?? event.path), 'File identity changed without rename')
        if (row.kind === 'delete') check(old !== undefined && !event.speculative, 'Invalid deletion')
        if (row.kind === 'metadata' || row.kind === 'rename')
          check(event.before === event.after, 'Metadata changed content')
      }
      if (vs && row.kind === 'doc_checkpoint') {
        check(old !== undefined, 'Checkpoint without document')
        if (before !== undefined) check(before === event.after, 'Incorrect document checkpoint')
      }
      const content = vs
        ? row.kind === 'baseline' || row.kind === 'edit'
        : fileVersion(row) && row.kind !== 'delete'
      if (content && reusesContent) {
        check(old !== undefined, 'Metadata without preceding snapshot')
        ref.version = old
      } else if (content) {
        ref.version = index
        if (!detached(row)) {
          check(old !== undefined, 'Revision has no preceding snapshot')
          ref.prior = old
        }
        if (full && !row.chunks) {
          const data = this.payloads.apply(row, this.restore(ref.prior))
          check(data, 'Empty reconstruction')
          this.memo(index, data)
          if (vs && row.kind === 'edit') event.after = hash(data)
        }
      } else if (row.kind === 'delete') {
        event.after = null
      } else if (row.kind !== 'open' && row.kind !== 'link') {
        ref.version = old
        if (vs && row.kind === 'doc_checkpoint' && full) this.payloads.apply(row, this.restore(old))
        if (event.after === undefined && before) event.after = before
      }
      if (vs && event.before === undefined && before && !['open', 'baseline'].includes(row.kind))
        event.before = before
    } else if (full && row.kind === 'terminal_output') this.payloads.apply(row, null)
    this.append(ref)
  }
  private scan(binding: Binding, full: boolean, setRecord: (seq: number) => void) {
    // Keep only the newest raw day during the scan. Its digest authenticates
    // the old prefix, so an append only needs to parse the newly arrived rows.
    let recent: Day | undefined, raw: Buffer | undefined
    const days = this.files((day, bytes) => {
      recent = day
      raw = bytes
    })
    const bytesFor = (d: Day) => (d === recent ? raw! : this.bytesOf(d))
    let n = 0,
      offset = 0
    while (n < days.length && days[n].name === this.days[n]?.name && days[n].digest === this.days[n]?.digest)
      n++
    if (n < this.days.length) {
      const old = this.days[n],
        day = days[n]
      if (
        n === this.days.length - 1 &&
        old.name === day?.name &&
        !old.name.endsWith('.zst') &&
        day.size > old.size &&
        sha(bytesFor(day).subarray(0, old.size)) === old.digest
      )
        offset = old.size
      else {
        this.reset()
        n = 0
      }
    }
    this.days = days
    for (const i of this.links) {
      setRecord(this.events[i].seq)
      binding.transition(this.row(this.refs[i]))
    }
    for (; n < days.length; n++) {
      this.dirty = true
      const day = days[n]
      setRecord((this.events.at(-1)?.seq ?? 0) + 1)
      if (day.error) throw Error(day.error)
      const bytes = unpack(day, bytesFor(day))
      for (let i = offset; i < bytes.length;) {
        setRecord((this.events.at(-1)?.seq ?? 0) + 1)
        const end = bytes.indexOf(10, i)
        check(end >= 0, 'Truncated journal record')
        const row = openRecord(bytes.subarray(i, end), this.privacy) as Row
        if (
          this.store.source === 'vscode' &&
          !this.refs.length &&
          row.kind === 'chain_restart' &&
          Number.isSafeInteger(row.seq) &&
          row.seq > 0
        )
          setRecord(row.seq)
        this.indexRow(row, day.name, i, end, binding, full)
        i = end + 1
      }
      offset = 0
    }
  }
  refresh(force = false): Report {
    let anchored = 0,
      brokenAt: number | undefined,
      issue: string | undefined,
      reading = 1
    const fail = (seq: number, e: unknown) => {
      if (brokenAt !== undefined && brokenAt <= seq) return
      brokenAt = seq
      issue = (e instanceof Error ? e.message : String(e)) || 'Invalid history'
    }
    if (force || this.retry) this.reset()
    try {
      const binding = new Binding(this.store)
      const privacy = readPrivacy(this.store.directory)
      const profile = hasSecret() ? fingerprint() : undefined
      if (
        privacy?.journalId !== this.privacy?.journalId ||
        privacy?.first !== this.privacy?.first ||
        privacy?.protectedLegacy !== this.privacy?.protectedLegacy ||
        profile !== this.profile
      )
        this.reset()
      this.privacy = privacy
      this.profile = profile
      if (!this.payloads || !this.days.length) this.payloads = new Payloads(binding.blobs)
      if (!force && !this.retry && !this.days.length) this.load()
      try {
        this.scan(binding, force, (seq) => (reading = seq))
      } catch (e) {
        fail(reading, e)
      }
      const first = this.events[0]?.seq ?? 1,
        last = this.events.at(-1)
      const next = last ? last.seq + 1 : reading
      try {
        for (const [seq, digest] of binding.pins()) {
          if (seq < first || seq >= next || this.refs[seq - first]?.hash !== digest) {
            fail(Math.min(seq, next), 'Independent checkpoint mismatch at ' + seq)
            break
          }
          anchored = seq
        }
        if (!last && brokenAt === undefined) fail(1, 'No history records found')
        if (last && !anchored && brokenAt === undefined) fail(next, 'Missing independent checkpoint')
        if (last?.kind === 'tool_stop' && anchored !== last.seq) fail(next, 'Missing final checkpoint')
        if (this.privacy && this.privacy.first > next)
          fail(next, 'Private history marker exceeds the journal length.')
        const mark = binding.watermark()
        if (mark !== undefined && mark !== (last?.seq ?? 0))
          fail(next, 'Journal length differs from watermark')
      } catch (e) {
        fail(next, e)
      }
    } catch (e) {
      this.reset()
      fail(1, e)
    }
    this.retry = brokenAt !== undefined
    if (brokenAt !== undefined) {
      const keep = Math.max(0, Math.min(this.events.length, brokenAt - (this.events[0]?.seq ?? 1)))
      this.events.length = this.refs.length = keep
      if (anchored >= brokenAt) anchored = 0
    } else if (Date.now() - this.lastSave > 30_000) this.save()
    return { store: this.store, count: this.events.length, anchored, ...(issue ? { issue, brokenAt } : {}) }
  }
}
