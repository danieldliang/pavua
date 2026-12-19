import { type Lock, matches, acquire, unlock } from './writerLock'
import { DiskJournal } from './diskJournal'
import { sealRow } from './publication'
import { hasSecret, sealLine } from './secure'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync } from 'node:zlib'
import {
  anchorFile,
  atomic,
  days,
  ensureFolder,
  hash,
  inspect,
  IntegrityError,
  localDay,
  offset,
  plain,
  proof,
  readPrivacy,
  recordHash,
  startPrivacy,
  type Privacy,
  store,
  ZERO,
  type Entry,
  type Hunk,
} from './chain'
import type { Activity, OpenOptions, WitnessFeed } from './model'
import { checkStore, transition } from './storage'

function append(file: string, text: string) {
  plain(file, true)
  fs.appendFileSync(file, text, { flush: true })
}

function ignoreData(root: string) {
  const file = path.join(root, '.gitignore')
  plain(file, true)
  const raw = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0)
  if (raw.includes(0)) throw new Error('Please add .naimov/ manually to a UTF-8 .gitignore')
  const text = raw.toString('utf8')
  if (!text.split(/\r?\n/).some((l) => l.trim() === '.naimov/')) {
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    append(file, (text && !text.endsWith('\n') ? eol : '') + '.naimov/' + eol)
  }
}

function projectLink(root: string, relative: string) {
  let current = root
  for (const part of relative.split('/')) {
    if (!part || part === '..' || path.isAbsolute(part)) throw Error('Invalid relative document path')
    current = path.join(current, part)
    const info = fs.lstatSync(current, { throwIfNoEntry: false })
    if (!info) break
    if (info.isSymbolicLink())
      return {
        component: proof(path.relative(root, current).replaceAll('\\', '/')),
        target: proof(fs.readlinkSync(current)),
      }
  }
}

interface Identity {
  id: string
  first: string
  path: string
}
export class Journal {
  private disk: DiskJournal
  private readonly directory: string
  private lock?: Lock
  private projectLock?: Lock
  private readonly anchor: string
  private readonly registry: string
  private readonly ids = new Map<string, Identity>()
  private readonly mirrors = new Map<string, string>()
  private readonly links = new Set<string>()
  private readonly touched = new Map<string, Identity & { last: string; removed?: boolean }>()
  private privacy?: Privacy
  private receipt?: string
  private head = ZERO
  private seq = 0
  private count = 0
  private anchored = 0
  private lastAnchor = 0
  private lastSpace = 0
  private spaceWarning = false
  private pausedForDisk = false
  private day: string
  private pending: string[] = []
  private updates?: WitnessFeed[]
  private edits = 0
  warning?: string

  constructor(
    readonly options: OpenOptions,
    now = new Date(),
    updates?: WitnessFeed[]
  ) {
    this.directory = options.directory
    this.disk = new DiskJournal(this.directory)
    this.anchor = anchorFile(options)
    this.registry = path.join(this.directory, 'files.jsonl')
    checkStore(options, 'start')
    ensureFolder(path.dirname(this.directory))
    ensureFolder(this.directory)
    ensureFolder(options.checkpoints)
    if (options.storage) {
      this.projectLock = acquire(
        path.join(options.checkpoints, 'project-' + options.storage.projectId + '.lock')
      )
    }
    try {
      this.lock = acquire(
        path.join(this.directory, 'writer.lock'),
        !!this.projectLock && !!options.storage?.base
      )
      this.day = localDay(now)
      this.space(now)
      if (typeof zstdCompressSync !== 'function')
        throw Error('Update VS Code to a release with Node.js zstd support.')
      const audit = transition(options)
      let prior: WitnessFeed['prior']
      let reason: WitnessFeed['reason'] = 'start'
      try {
        const state = inspect(options, false, undefined, (row) => {
          if (row.channel === 'watch') {
            this.disk.observe(row)
            return
          }
          if (row.file_id && row.path?.data) {
            const key = row.path.data.toLowerCase()
            if (row.from?.data) this.ids.delete(row.from.data.toLowerCase())
            if (row.kind === 'delete') this.ids.delete(key)
            else
              this.ids.set(key, {
                id: row.file_id,
                first: String(row.first_seen ?? row.t),
                path: row.path.data,
              })
          }
        })
        this.seq = state.seq
        this.head = state.head
        this.count = state.count
        this.anchored = state.anchored
        if (state.count && !state.anchored)
          this.warning =
            'No prior independent checkpoint found. The existing chain was verified internally only.'
        this.privacy = state.privacy
        this.receipt = state.receipt
        if (state.receipt) {
          prior = { seq: state.seq, receipt: state.receipt }
          if (state.lastKind !== 'tool_stop') reason = 'recovery'
        }
        if (!this.privacy && hasSecret()) this.privacy = startPrivacy(this.directory, state.seq + 1)
        if (this.privacy && this.privacy.first > 1 && !this.privacy.protectedLegacy) {
          this.warning = [
            this.warning,
            'Earlier history remains unencrypted. New records are encrypted and signed.',
          ]
            .filter(Boolean)
            .join(' ')
        }
        const old = days(this.directory).at(-1)
        if (old) {
          this.day = old.slice(4, 14)
          if (old.endsWith('.zst')) {
            if (this.day >= localDay(now)) throw Error('Clock precedes the last compressed record')
            this.day = localDay(now)
          }
          this.rotate(now)
          this.record('gap', now, { reason: state.lastKind === 'tool_stop' ? 'stopped' : 'unclean_stop' })
        }
      } catch (e) {
        // Never treat a locked or damaged private store as a fresh chain.
        if (
          options.requireAnchors ||
          hasSecret() ||
          !(e instanceof IntegrityError) ||
          readPrivacy(this.directory)
        )
          throw e
        this.restart(now, e.message)
      }
      if (options.project && !options.storage?.base) ignoreData(options.project)
      // Rotation of an older day may already have flushed a checkpoint.
      // Report the verified prior head and this session's start together.
      if (this.privacy) this.updates = updates
      this.record('tool_start', now, { pid: process.pid })
      if (audit) this.record('storage_start', now, audit)
      this.flush(now, true, reason, prior)
    } catch (e) {
      this.release()
      throw e
    }
  }
  private restart(now: Date, message: string) {
    const tag = 'damaged-' + now.getTime() + '-' + randomUUID()
    const archive = path.join(this.directory, tag)
    ensureFolder(archive)
    const preserved = [...days(this.directory), 'files.jsonl', 'last-sequence']
    for (const item of preserved) {
      const from = path.join(this.directory, item)
      if (!fs.existsSync(from)) continue
      plain(from)
      if (item === 'last-sequence') {
        const high = Number(fs.readFileSync(from, 'utf8'))
        if (Number.isSafeInteger(high) && high > this.seq) this.seq = high
      }
      fs.renameSync(from, path.join(archive, item))
    }
    if (fs.existsSync(this.anchor)) {
      plain(this.anchor)
      fs.renameSync(this.anchor, this.anchor + '.' + tag)
    }
    this.head = ZERO
    this.count = 0
    this.anchored = 0
    this.ids.clear()
    this.disk = new DiskJournal(this.directory)
    this.log(message)
    this.warning = 'Damaged log preserved in ' + tag + '. A new chain has started. ' + message
    this.record('chain_restart', now, { archive: tag, reason: 'verification_failed' })
  }
  private assertWriter() {
    if (this.options.storage?.base) checkStore(this.options, 'read')
    if (!this.lock || !matches(this.lock) || (this.projectLock && !matches(this.projectLock)))
      throw Error('History writer lock is missing or was replaced.')
    const marker = readPrivacy(this.directory)
    if (
      hasSecret() !== !!this.privacy ||
      marker?.journalId !== this.privacy?.journalId ||
      marker?.protectedLegacy !== this.privacy?.protectedLegacy ||
      marker?.first !== this.privacy?.first
    )
      throw Error('Private history marker or key changed during recording.')
  }
  log(message: string) {
    this.assertWriter()
    append(
      path.join(this.directory, 'tool.log'),
      sealLine(new Date().toISOString() + ' ' + message, 'diagnostics') + '\n'
    )
  }
  private space(now: Date) {
    if (now.getTime() - this.lastSpace < 5000) return
    this.lastSpace = now.getTime()
    const { bavail, bsize } = fs.statfsSync(this.directory)
    const gib = (bavail * bsize) / 2 ** 30
    if (gib < 5 && !this.spaceWarning) {
      this.warning = 'Under 5 GiB free. Recording pauses below 2 GiB.'
      this.spaceWarning = true
    }
    if (gib >= 5) this.spaceWarning = false
    if (gib < 2 && !this.pausedForDisk) {
      this.pausedForDisk = true
      throw Error('Recording stopped below 2 GiB free. Free space and restart to record the gap.')
    }
  }
  private rotate(now: Date) {
    const day = localDay(now)
    if (day <= this.day) return
    this.record('checkpoint', now, { chain_head: this.head, record_count: this.count })
    this.flush(now, true)
    const file = this.file()
    const packed = file + '.zst'
    if (fs.existsSync(packed)) throw Error('Unexpected compressed day ' + packed)
    atomic(packed, zstdCompressSync(fs.readFileSync(file)))
    fs.unlinkSync(file)
    this.day = day
  }
  private file() {
    return path.join(this.directory, 'log-' + this.day + '.jsonl')
  }
  private record(kind: string, time: Date, fields: Record<string, unknown> = {}) {
    const entry: Entry = {
      ...fields,
      kind,
      v: 1,
      seq: ++this.seq,
      class: 'confirmed',
      prev: this.head,
      t: time.toISOString(),
      tz: offset(time),
      tool: 'vscode',
      hash_algorithm: 'sha256',
      hash: '',
    }
    if (this.privacy) this.receipt = sealRow(entry, this.privacy.journalId, this.receipt)
    entry.hash = recordHash(entry)
    this.head = entry.hash
    this.pending.push(sealLine(JSON.stringify(entry), 'journal') + '\n')
    // Count actual mutation records from either recorder, never scan baselines,
    // file metadata, chunk traffic, cursor events or failed edit attempts.
    if (this.updates && ['edit', 'binary_delta', 'create', 'delete', 'rename'].includes(kind)) this.edits++
    this.count++
  }
  private resolve(relative: string, t: Date) {
    const key = relative.toLowerCase()
    const id = this.ids.get(key) ?? { id: randomUUID(), first: t.toISOString(), path: relative }
    this.ids.set(key, id)
    return id
  }
  private document(item: Activity, date: Date) {
    const name = item.path!
    const id = this.resolve(item.from ?? name, date)
    const key = name.toLowerCase()
    if (item.from) {
      this.ids.delete(item.from.toLowerCase())
      this.ids.set(key, id)
      id.path = name
    }
    const fields = {
      ...item.fields,
      file_id: id.id,
      first_seen: id.first,
      path: proof(name),
      ...(item.from ? { from: proof(item.from) } : {}),
    }
    this.touched.set(id.id, { ...id, last: date.toISOString(), removed: item.kind === 'delete' })
    if (item.kind === 'open' && this.options.project) {
      const link = projectLink(this.options.project, name)
      if (link) {
        this.links.add(id.id)
        this.mirrors.delete(id.id)
        this.record('link', date, { ...fields, ...link })
      } else this.links.delete(id.id)
    }
    if (this.links.has(id.id)) {
      if (item.kind === 'delete') this.links.delete(id.id)
      else if (item.kind !== 'rename') return
    }
    const text = this.mirrors.get(id.id)
    if (item.kind === 'edit') {
      if (text === undefined) {
        this.record('gap', date, { ...fields, reason: 'no_open_buffer' })
        return
      }
      const sorted = [...item.changes!].sort((a, b) => b.rangeOffset - a.rangeOffset)
      const hunks: Hunk[] = []
      let next = text,
        limit = text.length
      for (const { text: inserted, ...h } of sorted) {
        const start = h.rangeOffset,
          end = start + h.rangeLength
        if (start < 0 || start > end || end > limit) {
          this.record('gap', date, { ...fields, reason: 'invalid_change_range' })
          this.mirrors.delete(id.id)
          return
        }
        hunks.push({
          ...h,
          offset: Buffer.byteLength(text.slice(0, start)),
          deleted: store(this.directory, text.slice(start, end)),
          inserted: store(this.directory, inserted),
        })
        next = next.slice(0, start) + inserted + next.slice(end)
        limit = start
      }
      this.mirrors.set(id.id, next)
      this.record('edit', date, {
        ...fields,
        hunks,
        ...(this.privacy || item.fields?.dirty === false ? { after: hash(next) } : {}),
      })
      return
    }
    if (item.text !== undefined) {
      if (item.kind === 'open') this.record('open', date, fields)
      const digest = hash(item.text)
      if (item.fields?.reason === 'resume' && text !== undefined && text !== item.text) {
        // Resume can only recover the net difference. Keep it reversible without
        // attributing paused changes to keyboard activity or inventing timestamps.
        let lo = 0,
          end = text.length,
          nextEnd = item.text.length
        while (lo < end && lo < nextEnd && text[lo] === item.text[lo]) lo++
        if (lo && /[\uD800-\uDBFF]/.test(text[lo - 1])) lo--
        while (end > lo && nextEnd > lo && text[end - 1] === item.text[nextEnd - 1]) {
          end--
          nextEnd--
        }
        if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) {
          end++
          nextEnd++
        }
        const location = (n: number) => {
          const lines = text.slice(0, n).split(/\r\n|\r|\n/)
          return { line: lines.length - 1, column: lines.at(-1)!.length }
        }
        const oldEnd = location(end)
        this.document(
          {
            kind: 'edit',
            time: item.time,
            path: name,
            fields: {
              ...item.fields,
              intent: 'gap_reconcile',
              intent_source: 'heuristic',
              confidence: 'certain',
              evidence: 'net difference at resume',
            },
            changes: [
              {
                ...location(lo),
                end_line: oldEnd.line,
                end_column: oldEnd.column,
                rangeOffset: lo,
                rangeLength: end - lo,
                text: item.text.slice(lo, nextEnd),
              },
            ],
          },
          date
        )
      } else if (item.kind === 'open' || text === undefined || text !== item.text) {
        if (item.kind !== 'open') this.record('gap', date, { ...fields, reason: 'mirror_resync' })
        this.mirrors.set(id.id, item.text)
        this.record('baseline', date, {
          ...fields,
          after: digest,
          content: store(this.directory, item.text, true),
        })
      }
      if (item.kind !== 'open') this.record('doc_checkpoint', date, { ...fields, after: digest })
      if (item.kind === 'save') Object.assign(fields, { after: digest })
      if (item.kind === 'doc_checkpoint' || item.kind === 'open') return
    }
    if (this.privacy && item.kind === 'rename') {
      const current = this.mirrors.get(id.id)
      if (current !== undefined) Object.assign(fields, { after: hash(current) })
    }
    this.record(item.kind, date, fields)
    if (item.kind === 'close' || item.kind === 'delete') this.mirrors.delete(id.id)
    if (item.kind === 'delete') this.ids.delete(key)
  }
  write(items: Activity[]) {
    this.assertWriter()
    for (const item of items) {
      const now = new Date(item.time)
      this.space(now)
      this.rotate(now)
      if (item.disk)
        this.disk.write(item, (kind, fields) => this.record(kind, now, { ...fields, channel: 'watch' }))
      else if (item.path) this.document(item, now)
      else {
        const fields = { ...item.fields }
        if (typeof fields.cwd === 'string') fields.cwd = proof(fields.cwd)
        if (item.text !== undefined)
          fields.content =
            item.kind === 'terminal_output' ? store(this.directory, item.text, true) : proof(item.text)
        this.record(item.kind, now, fields)
      }
      if (this.updates && (item.kind === 'pause' || item.kind === 'resume')) this.flush(now, true, item.kind)
      else if (this.updates && item.kind === 'capture_status' && item.fields?.reason === 'recovered')
        this.flush(now, true, 'recovery')
      else if (this.seq - this.anchored >= 1000) this.flush(now)
    }
    this.flush(new Date(items.at(-1)?.time ?? Date.now()))
  }
  tick(now = new Date()) {
    this.assertWriter()
    this.space(now)
    this.rotate(now)
    this.flush(now)
  }
  private flush(
    now: Date,
    force = false,
    reason: WitnessFeed['reason'] = 'activity',
    prior?: WitnessFeed['prior']
  ) {
    const changed = this.pending.length > 0
    if (changed) {
      atomic(path.join(this.directory, 'last-sequence'), String(this.seq))
      append(this.file(), this.pending.join(''))
      this.pending = []
    }
    if (this.touched.size) {
      const rows = Array.from(
        this.touched.values(),
        (id) =>
          sealLine(
            JSON.stringify({
              file_id: id.id,
              path: proof(id.path),
              first_seen: id.first,
              last_seen: id.last,
              removed: id.removed,
            }),
            'registry'
          ) + '\n'
      )
      append(this.registry, rows.join(''))
      this.touched.clear()
    }
    if (
      this.anchored !== this.seq &&
      (force || this.seq - this.anchored >= 1000 || now.getTime() - this.lastAnchor >= 60000)
    ) {
      append(this.anchor, JSON.stringify({ seq: this.seq, hash: this.head, t: now.toISOString() }) + '\n')
      this.lastAnchor = now.getTime()
      this.anchored = this.seq
    }
    // Only expose the receipt after its journal rows and all due metadata
    // have been flushed. Idle ticks and inventory-only batches emit nothing.
    if (changed && this.updates && this.privacy && this.receipt) {
      this.updates.push({
        journalId: this.privacy.journalId,
        seq: this.seq,
        receipt: this.receipt,
        edits: this.edits,
        reason,
        ...(prior ? { prior } : {}),
      })
      this.edits = 0
    }
  }
  close(now = new Date()) {
    try {
      this.assertWriter()
      this.rotate(now)
      this.record('tool_stop', now)
      this.flush(now, true, 'stop')
    } finally {
      this.release()
    }
  }
  release() {
    const { lock, projectLock } = this
    this.lock = this.projectLock = undefined
    try {
      if (lock) {
        if (this.options.storage?.base) {
          try {
            checkStore(this.options, 'read')
          } catch {
            // Leave detached or untrusted media untouched. A returning drive
            // can recover its old lock under the independent project lock.
            return
          }
        }
        unlock(lock)
      }
    } finally {
      if (projectLock) unlock(projectLock)
    }
  }
}
