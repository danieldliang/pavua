import { DiskAudit } from './audit'
import { createJournalId, verifyRow } from './publication'
import { hasSecret, isSealedLine, opaqueName, openLine, seal, unseal } from './secure'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { blake3 } from '@noble/hashes/blake3.js'
import type { OpenOptions } from './model'

export const ZERO = '0'.repeat(64)
export const HASH = /^[a-f0-9]{64}$/
export const dayPattern = /^log-(\d{4}-\d\d-\d\d)\.jsonl(\.zst)?$/
export const hash = (value: string | Uint8Array) =>
  Buffer.from(blake3(typeof value === 'string' ? Buffer.from(value) : value)).toString('hex')

export interface Proof {
  data: string
  commit: string
  salt: string
}
export type Value = { blob: Proof } | Proof
export type Entry = {
  v: 1
  tool: 'vscode'
  t: string
  tz: string
  kind: string
  seq: number
  class: 'confirmed'
  prev: string
  hash: string
  path?: Proof
  from?: Proof
  file_id?: string
  after?: string
  content?: { blob: Proof }
  hunks?: Hunk[]
  [key: string]: unknown
}
export interface Hunk {
  line: number
  column: number
  end_line: number
  end_column: number
  offset: number
  rangeOffset: number
  rangeLength: number
  deleted: Value
  inserted: Value
}

export function proof(data: string): Proof {
  const bytes = randomBytes(16)
  return { data, salt: bytes.toString('hex'), commit: hash(Buffer.concat([bytes, Buffer.from(data)])) }
}

export class IntegrityError extends Error {}
export function requireValid(ok: unknown, why: string): asserts ok {
  if (!ok) throw new IntegrityError(why)
}

// Commits stand in for the entire content envelope in the canonical record.
function project(v: unknown): unknown {
  if (!v || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(project)
  const item = v as Record<string, unknown>
  if ('commit' in item) {
    const keys = Object.keys(item).sort().join(',')
    requireValid(typeof item.commit === 'string' && HASH.test(item.commit), 'invalid commitment')
    if ('redacted' in item) {
      requireValid(item.redacted === true && keys === 'commit,redacted', 'invalid redacted commitment')
    } else {
      requireValid(
        keys === 'commit,data,salt' &&
          typeof item.salt === 'string' &&
          /^[a-f0-9]{32}$/.test(item.salt) &&
          typeof item.data === 'string',
        'invalid content envelope'
      )
      const bytes = Buffer.concat([Buffer.from(item.salt, 'hex'), Buffer.from(item.data)])
      requireValid(hash(bytes) === item.commit, 'content commitment mismatch')
    }
    return item.commit
  }
  return Object.fromEntries(
    Object.keys(item)
      .sort()
      .map((k) => [k, project(item[k])])
  )
}

function validatePayload(row: Entry) {
  const committed = (item: unknown) => typeof item === 'object' && item !== null && 'commit' in item
  const content = (item: unknown) =>
    committed(item) ||
    (!!item &&
      typeof item === 'object' &&
      'blob' in item &&
      Object.keys(item).length === 1 &&
      committed(item.blob))
  if ('path' in row || row.file_id)
    requireValid(
      typeof row.file_id === 'string' && committed(row.path),
      'invalid file identity or unmarked path redaction'
    )
  if (row.kind === 'rename') requireValid(committed(row.from), 'invalid rename source')
  if (row.kind === 'link') requireValid(committed(row.component) && committed(row.target), 'invalid link')
  if (row.cwd !== undefined) requireValid(committed(row.cwd), 'invalid working directory')
  if (row.kind === 'edit') {
    requireValid(row.file_id && row.hunks?.length, 'missing hunks')
    for (const h of row.hunks)
      requireValid(
        content(h.inserted) &&
          content(h.deleted) &&
          Number.isSafeInteger(h.rangeOffset) &&
          Number.isSafeInteger(h.rangeLength) &&
          Number.isSafeInteger(h.offset),
        'invalid hunk or unmarked redaction'
      )
  }
  if (row.kind === 'baseline' || row.kind === 'terminal_output')
    requireValid(row.content && committed(row.content.blob), 'missing blob commitment')
  if (row.kind === 'terminal_start' && row.output_enabled)
    requireValid(committed(row.content), 'missing command commitment')
}

export function recordHash(entry: Entry) {
  const { hash: _omitted, ...body } = entry
  const canonical = JSON.stringify(project(body))
  requireValid(
    entry.hash_algorithm === undefined || entry.hash_algorithm === 'sha256',
    'Unknown record digest'
  )
  return entry.hash_algorithm === 'sha256'
    ? createHash('sha256').update(canonical).digest('hex')
    : hash(canonical)
}

export function plain(file: string, optional = false) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info && optional) return
  if (!info || !info.isFile() || info.nlink > 1)
    throw new Error('Expected a regular unlinked file at ' + file)
}

export function ensureFolder(folder: string) {
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true })
  if (!fs.lstatSync(folder).isDirectory()) throw new Error('Refusing linked directory ' + folder)
}

export function atomic(file: string, data: string | Uint8Array) {
  const staged = file + '.' + randomBytes(6).toString('hex') + '.tmp'
  fs.writeFileSync(staged, data, { flag: 'wx', flush: true })
  // Windows indexing or antivirus may briefly hold a sharing lock on the
  // replacement target. Retry only the atomic rename, never an append.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(staged, file)
      return
    } catch (e) {
      if (attempt >= 6 || !['EACCES', 'EPERM', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? ''))
        throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt)
    }
  }
}

// A signed row may never resolve to an older cleartext copy of the same
// digest. Its on-disk name and the authenticated blob domain must both match.
function blobFile(dir: string, id: string, encrypted: boolean, create: boolean) {
  requireValid(HASH.test(id), 'invalid or redacted blob reference')
  if (encrypted && !hasSecret()) throw Error('The key for this private blob is unavailable.')
  const key = encrypted ? opaqueName(id) : id
  const root = path.join(dir, 'blobs')
  const shard = path.join(root, key.slice(0, 2))
  for (const folder of [root, shard]) {
    if (create) ensureFolder(folder)
    else {
      const stat = fs.lstatSync(folder, { throwIfNoEntry: false })
      if (!stat) return
      requireValid(stat.isDirectory(), 'linked blob folder')
    }
  }
  return path.join(shard, key + '.zst')
}

export function saveBlob(dir: string, id: string, bytes: Buffer) {
  const encrypted = hasSecret()
  const file = blobFile(dir, id, encrypted, true)!
  if (!fs.lstatSync(file, { throwIfNoEntry: false }))
    return atomic(file, seal(zstdCompressSync(bytes), 'blob/' + id))
  if (!encrypted) return plain(file)
  // All writers supply the digest of the incoming bytes. Authenticate the
  // existing object and compare it byte-for-byte before signing another
  // reference. Bound expansion even for empty files. Never repair in place.
  const { compressed } = readBlob(dir, id, true)
  const existing = zstdDecompressSync(compressed, { maxOutputLength: Math.max(1, bytes.length) })
  requireValid(existing.equals(bytes), 'Protected blob contents differ from the incoming version.')
}

export function readBlob(dir: string, id: string, encrypted: boolean, maxSize = 256 * 1024 ** 2) {
  const file = blobFile(dir, id, encrypted, false)
  requireValid(file && fs.lstatSync(file, { throwIfNoEntry: false }), 'missing blob ' + id)
  plain(file)
  requireValid(fs.statSync(file).size <= maxSize, 'History file exceeds reader size limit')
  const raw = fs.readFileSync(file)
  return { compressed: unseal(raw, 'blob/' + id, encrypted), size: raw.length }
}

export function store(dir: string, text: string, force = false): Value {
  const bytes = Buffer.from(text)
  if (!force && bytes.length <= 4096) return proof(text)
  const key = hash(bytes)
  saveBlob(dir, key, bytes)
  return { blob: proof(key) }
}

function valueOf(dir: string, value: Value, encrypted: boolean): string {
  if ('blob' in value) {
    const key = value.blob.data
    const { compressed } = readBlob(dir, key, encrypted)
    let bytes: Buffer
    try {
      bytes = zstdDecompressSync(compressed, { maxOutputLength: 256 * 1024 ** 2 })
    } catch (e) {
      throw new IntegrityError('unreadable blob ' + key + ' ' + e)
    }
    requireValid(hash(bytes) === key, 'invalid blob ' + key)
    return bytes.toString('utf8')
  }
  requireValid(typeof value.data === 'string', 'redacted text cannot be replayed')
  return value.data
}

export function localDay(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}
export function offset(date: Date) {
  const minutes = -date.getTimezoneOffset()
  return (
    (minutes >= 0 ? '+' : '-') +
    String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0') +
    ':' +
    String(Math.abs(minutes) % 60).padStart(2, '0')
  )
}

export function anchorFile(o: OpenOptions) {
  return path.join(o.checkpoints, hash(path.resolve(o.directory).toLowerCase()) + '.jsonl')
}

function readJson(line: string, where: string) {
  try {
    return JSON.parse(line)
  } catch {
    throw new IntegrityError(where + ' invalid JSON or truncated record')
  }
}

export function days(dir: string) {
  return fs
    .readdirSync(dir)
    .filter((f) => dayPattern.test(f))
    .sort()
}

export interface Privacy {
  v: 1
  first: number // first signed record
  journalId: string
  protectedLegacy?: true
}

export function readPrivacy(dir: string): Privacy | undefined {
  const file = path.join(dir, 'private.v1')
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return
  plain(file)
  if (fs.statSync(file).size > 4096) throw Error('Invalid private history marker.')
  const marker = JSON.parse(unseal(fs.readFileSync(file), 'private.v1', true).toString('utf8'))
  if (
    marker?.v !== 1 ||
    !Number.isSafeInteger(marker.first) ||
    marker.first < 1 ||
    (marker.protectedLegacy !== undefined && marker.protectedLegacy !== true) ||
    typeof marker.journalId !== 'string' ||
    !HASH.test(marker.journalId)
  )
    throw Error('Invalid private history marker.')
  return {
    v: 1,
    first: marker.first,
    journalId: marker.journalId,
    ...(marker.protectedLegacy ? { protectedLegacy: true as const } : {}),
  }
}

export function startPrivacy(dir: string, first: number, protectedLegacy?: true): Privacy {
  if (!hasSecret() || !Number.isSafeInteger(first) || first < 1) throw Error('Cannot start private history.')
  const marker: Privacy = {
    v: 1,
    first,
    journalId: createJournalId(),
    ...(protectedLegacy ? { protectedLegacy } : {}),
  }
  const file = path.join(dir, 'private.v1')
  if (fs.lstatSync(file, { throwIfNoEntry: false })) throw Error('Private history marker already exists.')
  atomic(file, seal(JSON.stringify(marker), 'private.v1'))
  return marker
}

// Reprotected historical data retains its original hash and has no signature.
// Only authenticated decoding can add this non-serializable marker.
const protectedPrefix = Symbol('encrypted legacy payload')
export function privatePayload(row: Record<string, unknown>) {
  return row.publication !== undefined || Object.hasOwn(row, protectedPrefix)
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
export function openRecord(bytes: Buffer, privacy: Privacy | undefined, where = 'History'): Entry {
  const line = utf8.decode(bytes)
  const encrypted = isSealedLine(line)
  if (encrypted && !privacy) throw Error('Missing private history marker.')
  const item = readJson(openLine(line, 'journal', encrypted), where)
  requireValid(item && typeof item === 'object', where + ' invalid record')
  const signed = !!privacy && item.seq >= privacy.first
  if (encrypted !== (signed || !!privacy?.protectedLegacy))
    throw Error('Private history encryption boundary mismatch.')
  if (signed !== (item.publication !== undefined)) throw Error('Private history signature boundary mismatch.')
  if (encrypted && !signed) Object.defineProperty(item, protectedPrefix, { value: true })
  return item
}

export function* rows(dir: string): Generator<Entry> {
  yield* stream(dir, readPrivacy(dir))
}

function* stream(dir: string, privacy: Privacy | undefined): Generator<Entry> {
  let receipt: string | undefined,
    last = 0
  let previousDay: string | undefined
  for (const name of days(dir)) {
    const file = path.join(dir, name)
    const day = dayPattern.exec(name)![1]
    requireValid(previousDay !== day, 'two log versions for ' + day)
    previousDay = day
    plain(file)
    let bytes = fs.readFileSync(file)
    if (file.endsWith('.zst')) {
      try {
        bytes = zstdDecompressSync(bytes) as typeof bytes
      } catch (e) {
        throw new IntegrityError(name + ' invalid compressed day ' + e)
      }
    }
    let start = 0,
      i = 0
    while (start < bytes.length) {
      const end = bytes.indexOf(10, start)
      requireValid(end >= 0, name + ' truncated at line ' + (i + 1))
      const item = openRecord(bytes.subarray(start, end), privacy, name + ':' + ++i)
      if (privacy && item.seq >= privacy.first) {
        if (!receipt && item.seq !== privacy.first) throw Error('Missing initial private record.')
        receipt = verifyRow(item, privacy.journalId, receipt).receipt
      } else if (receipt) throw Error('Unexpected unsigned record in private history.')
      last = item.seq
      yield item
      start = end + 1
    }
  }
  // A crash can leave just the marker if it happened before the first append.
  if (privacy && privacy.first > last + 1) throw Error('Private history marker exceeds the journal length.')
}

export interface Snapshot {
  path: string
  through: number | string
}
export function inspect(
  options: OpenOptions,
  full = false,
  target?: Snapshot,
  visit?: (entry: Entry) => void
) {
  const anchors = new Map<number, string>()
  const file = anchorFile(options)
  if (fs.existsSync(file)) {
    plain(file)
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    requireValid(lines.pop() === '', 'truncated independent checkpoint')
    for (const line of lines) {
      const cp = readJson(line, 'independent checkpoint')
      requireValid(cp && Number.isSafeInteger(cp.seq) && HASH.test(cp.hash), 'invalid independent checkpoint')
      requireValid(!anchors.has(cp.seq), 'duplicated independent checkpoint')
      anchors.set(cp.seq, cp.hash)
    }
  }
  const disk = new DiskAudit(options)
  const linked = new Map<string, Map<number, string>>()
  const open = new Map<string, string>()
  let seq = 0,
    count = 0,
    head = ZERO,
    anchored = 0,
    result: string | undefined,
    lastKind = ''
  let activeId: string | undefined
  let diskText: (() => string) | undefined
  const max = target && typeof target.through === 'string' ? Date.parse(target.through) : 0
  if (target && typeof target.through === 'string' && !Number.isFinite(max)) throw Error('Invalid timestamp')
  const privacy = readPrivacy(options.directory)
  let receipt: string | undefined
  for (const row of stream(options.directory, privacy)) {
    const encrypted = privatePayload(row)
    if (row.publication !== undefined) receipt = (row.publication as { receipt: string }).receipt
    try {
      requireValid(row.v === 1 && row.tool === 'vscode' && row.class === 'confirmed', 'wrong schema')
      requireValid(
        Number.isSafeInteger(row.seq) &&
          row.seq > 0 &&
          (row.seq === seq + 1 || (count === 0 && row.kind === 'chain_restart')),
        'sequence gap'
      )
      if (row.channel !== 'watch') validatePayload(row)
      if (row.kind === 'storage_start') {
        requireValid(
          row.store_id === hash(path.resolve(options.directory).toLowerCase()),
          'record was copied from a different store'
        )
        if (options.storage)
          requireValid(row.project_id === options.storage.projectId, 'wrong project for this storage')
        if (row.previous_store !== undefined) {
          const id = row.previous_store
          requireValid(
            typeof id === 'string' && HASH.test(id) && typeof row.previous_seq === 'number',
            'invalid prior history marker'
          )
          if (!linked.has(id)) {
            const previous = path.join(options.checkpoints, id + '.jsonl')
            plain(previous)
            const points = new Map<number, string>()
            for (const line of fs.readFileSync(previous, 'utf8').trimEnd().split('\n')) {
              const cp = readJson(line, 'previous checkpoint')
              requireValid(
                !points.has(cp.seq) && HASH.test(cp.hash) && Number.isSafeInteger(cp.seq),
                'bad previous checkpoint'
              )
              points.set(cp.seq, cp.hash)
            }
            linked.set(id, points)
          }
          requireValid(
            linked.get(id)!.get(row.previous_seq) === row.previous_head,
            'previous store checkpoint mismatch'
          )
        }
      }
      requireValid(row.prev === head && recordHash(row) === row.hash, 'record hash or previous link mismatch')
      if (anchors.has(row.seq)) {
        requireValid(anchors.get(row.seq) === row.hash, 'independent checkpoint mismatch')
        anchored = row.seq
        anchors.delete(row.seq)
      }
      if (row.kind === 'checkpoint')
        requireValid(row.chain_head === head && row.record_count === count, 'invalid daily checkpoint')
      const through =
        target && (typeof target.through === 'string' ? Date.parse(row.t) <= max : row.seq <= target.through)
      if (row.channel === 'watch') {
        disk.accept(row, full || !!target)
        if (target && through && row.file_id) {
          const wanted = target.path.toLowerCase()
          const moved = row.kind === 'rename' && row.from?.data?.toLowerCase() === wanted
          const matches = row.path?.data?.toLowerCase() === wanted
          if (matches || moved) {
            diskText = matches ? disk.textAt(row.file_id) : undefined
            // Preserve an active editor draft even if another process writes
            // different bytes. Otherwise the latest disk observation wins.
            if (!activeId || !open.has(activeId)) {
              result = undefined
              activeId = undefined
            }
          }
        }
      } else if (full || target) {
        const id = row.file_id
        if (id) {
          let text = open.get(id)
          if (row.kind === 'baseline') {
            requireValid(row.content && 'blob' in row.content, 'missing baseline')
            text = valueOf(options.directory, row.content, encrypted)
            open.set(id, text)
          } else if (row.kind === 'edit') {
            requireValid(text !== undefined && Array.isArray(row.hunks), 'edit has no baseline')
            let limit = text.length
            for (const h of row.hunks) {
              const start = h.rangeOffset,
                end = start + h.rangeLength
              requireValid(start >= 0 && start <= end && end <= limit, 'invalid edit range')
              requireValid(Buffer.byteLength(text.slice(0, start)) === h.offset, 'wrong UTF-8 offset')
              const del = valueOf(options.directory, h.deleted, encrypted)
              requireValid(text.slice(start, end) === del, 'deleted text mismatch')
              text =
                text.slice(0, start) + valueOf(options.directory, h.inserted, encrypted) + text.slice(end)
              limit = start
            }
            open.set(id, text)
          }
          if (
            row.kind === 'doc_checkpoint' ||
            row.kind === 'baseline' ||
            (row.kind === 'edit' && row.publication !== undefined)
          )
            requireValid(text !== undefined && hash(text) === row.after, 'document checkpoint mismatch')
          if (target && through) {
            const matches = row.path?.data?.toLowerCase() === target.path.toLowerCase()
            if (row.kind === 'rename' && row.from?.data?.toLowerCase() === target.path.toLowerCase()) {
              result = undefined
              diskText = undefined
              activeId = undefined
            }
            if (matches && row.kind === 'delete') diskText = undefined
            if (matches && (row.kind === 'delete' || (activeId && id !== activeId))) result = undefined
            if (matches && text !== undefined && row.kind !== 'delete') {
              result = text
              activeId = id
            }
          }
          if (row.kind === 'close' || row.kind === 'delete') open.delete(id)
        }
        if (row.kind === 'terminal_output') {
          requireValid(row.content, 'missing output blob')
          valueOf(options.directory, row.content, encrypted)
        }
        if (row.kind === 'tool_stop') open.clear()
      }
      visit?.(row)
      count++
      seq = row.seq
      head = row.hash
      lastKind = row.kind
    } catch (e) {
      throw new IntegrityError('Record ' + (row.seq ?? seq + 1) + ': ' + (e as Error).message)
    }
  }
  requireValid(!anchors.size, 'missing records for independent checkpoint ' + anchors.keys().next().value)
  if (options.requireAnchors && count) {
    requireValid(anchored > 0, 'independent checkpoint is missing')
    if (lastKind === 'tool_stop') requireValid(anchored === seq, 'final independent checkpoint is missing')
  }
  const watermark = path.join(options.directory, 'last-sequence')
  if (fs.existsSync(watermark)) {
    plain(watermark)
    requireValid(
      Number(fs.readFileSync(watermark, 'utf8')) === seq,
      'log length differs from last-sequence watermark'
    )
  }
  if (target && result === undefined) result = diskText?.()
  if (target && result === undefined)
    throw new Error('No document at the requested path and point in history')
  return { count, seq, head, anchored, lastKind, result, privacy, receipt }
}
