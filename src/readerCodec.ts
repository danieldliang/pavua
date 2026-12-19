import { privatePart } from './compat'
import * as fs from 'node:fs'
import { constants, zstdDecompressSync } from 'node:zlib'
import { blake3 } from '@noble/hashes/blake3.js'
import {
  HASH,
  hash,
  plain,
  privatePayload,
  readBlob,
  recordHash,
  requireValid as check,
  type Entry,
  type Hunk,
  type Value,
} from './chain'
import type { Changes, HistoryEvent, Store } from './browserModel'

export type Row = Record<string, unknown> & {
  kind: string
  seq: number
  t: string
  hash: string
  prev: string
  file_id?: string
  tool: string
  class: string
  hunks?: Hunk[]
  chunks?: unknown[]
}
const MAX = 256 * 1024 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
export function json(bytes: Buffer) {
  try {
    return JSON.parse(decoder.decode(bytes))
  } catch {
    throw Error('Invalid JSON or UTF-8 in history')
  }
}
export function folder(dir: string) {
  check(fs.lstatSync(dir).isDirectory(), 'Refusing linked history directory')
}
export function readFile(file: string, limit = MAX) {
  plain(file)
  check(fs.statSync(file).size <= limit, 'History file exceeds reader size limit')
  return fs.readFileSync(file)
}
export function decompress(bytes: Buffer, limit: number) {
  return zstdDecompressSync(bytes, {
    maxOutputLength: limit,
    params: { [constants.ZSTD_d_windowLogMax]: 29 },
  })
}
function sealed(value: unknown): string {
  check(
    value &&
      typeof value === 'object' &&
      'commit' in value &&
      'data' in value &&
      typeof value.data === 'string',
    'Missing or redacted commitment'
  )
  return value.data
}
function key(value: unknown) {
  const k = sealed(value)
  check(HASH.test(k), 'Invalid blob key')
  return k
}
function checkValue(value: Value) {
  if (value && typeof value === 'object' && 'blob' in value) {
    check(Object.keys(value).length === 1, 'Invalid content wrapper')
    key(value.blob)
  } else sealed(value)
}
const versions = new Set(['baseline', 'create', 'binary_delta', 'edit', 'metadata', 'rename', 'delete'])
export function fileVersion(r: Row) {
  return versions.has(r.kind)
}
export function detached(r: Row) {
  return (
    r.kind === 'baseline' ||
    r.kind === 'create' ||
    !!r.chunks ||
    (r.kind === 'binary_delta' && r.mode === 'full')
  )
}
function location(value: unknown) {
  const name = sealed(value)
  check(
    !name.includes('\\') &&
      !name.includes('\0') &&
      !name.includes(':') &&
      !name.split('/').some((x) => !x || x === '.' || x === '..' || privatePart(x)),
    'Invalid project-relative path'
  )
  return name
}
function natural(n: unknown) {
  return Number.isSafeInteger(n) && (n as number) >= 0
}
function position(v: unknown) {
  return Array.isArray(v) && v.length === 2 && v.every(natural)
}
export function decode(row: Row, store: Store): HistoryEvent {
  const vs = store.source === 'vscode' && row.channel !== 'watch'
  check(
    row.channel === undefined || (row.channel === 'watch' && store.source === 'vscode'),
    'Invalid recording channel'
  )
  check(
    row.v === 1 &&
      typeof row.kind === 'string' &&
      row.kind.length > 0 &&
      row.tool === store.source &&
      (row.class === 'confirmed' || (!vs && row.class === 'speculative')) &&
      typeof row.hash === 'string' &&
      HASH.test(row.hash),
    'Unexpected record schema'
  )
  check(recordHash(row as unknown as Entry) === row.hash, 'Record digest mismatch')
  const time = typeof row.t === 'string' ? Date.parse(row.t) : NaN
  check(Number.isFinite(time), 'Invalid observation time')
  const event: HistoryEvent = {
    id: store.id + ':' + row.seq,
    store: store.id,
    source: vs ? 'vscode' : 'watch',
    seq: row.seq,
    recordHash: row.hash,
    time,
    kind: row.kind,
  }
  if (
    row.path !== undefined ||
    row.file_id !== undefined ||
    fileVersion(row) ||
    row.kind === 'superseded' ||
    row.kind === 'doc_checkpoint'
  ) {
    check(typeof row.file_id === 'string' && row.file_id.length, 'Missing file identity')
    // URIs and out-of-project VS Code activity are display-only metadata, never filesystem destinations.
    if (!vs || !/^(?:[a-z][\w+.-]*:|[\\/])/i.test(sealed(row.path))) event.path = location(row.path)
    if (store.source === 'vscode')
      check(row.file_id.startsWith('disk:') === !vs, 'Cross-channel file identity')
    event.fileId = row.file_id
  }
  if (row.from != null || row.kind === 'rename') {
    if (!vs || !/^(?:[a-z][\w+.-]*:|[\\/])/i.test(sealed(row.from))) event.from = location(row.from)
    else delete event.path
  }
  if (row.class === 'speculative') event.speculative = true
  for (const field of ['before', 'after'] as const) {
    const value = row[field]
    if (value !== undefined) {
      check(value === null || (typeof value === 'string' && HASH.test(value)), 'Invalid file digest')
      event[field] = value
    }
  }
  if (!vs && fileVersion(row)) {
    check(
      event.before !== undefined && (row.kind === 'delete' ? event.after === null : !!event.after),
      'Missing digest'
    )
    if (row.kind === 'binary_delta')
      check(['zstd-dict', 'full', 'chunks'].includes(String(row.mode)), 'Unsupported binary delta')
    if (row.chunks !== undefined) {
      check(
        Array.isArray(row.chunks) &&
          row.mode === 'chunks' &&
          row.blob === undefined &&
          !['edit', 'delete'].includes(row.kind),
        'Invalid chunks'
      )
      row.chunks.forEach(key)
    } else if (row.kind === 'baseline' || row.kind === 'create' || row.kind === 'binary_delta') {
      check(row.mode !== 'chunks', 'Missing chunks')
      key(row.blob)
    }
  }
  if (row.blob != null) key(row.blob)
  if (vs) {
    check(
      row.chunks === undefined && row.blob === undefined && row.kind !== 'binary_delta',
      'Unexpected document payload'
    )
    if (row.kind === 'baseline' || row.kind === 'terminal_output')
      key((row.content as { blob?: unknown })?.blob)
    if (
      row.kind === 'baseline' ||
      row.kind === 'doc_checkpoint' ||
      (row.kind === 'edit' && row.publication !== undefined)
    )
      check(event.after, 'Missing document digest')
    if (row.kind === 'terminal_start' && row.output_enabled) sealed(row.content)
    if (row.cwd !== undefined) sealed(row.cwd)
    if (row.kind === 'link') {
      sealed(row.component)
      sealed(row.target)
    }
  }
  if (row.kind === 'edit') {
    check(Array.isArray(row.hunks) && (!vs || row.hunks.length > 0), 'Missing edit hunks')
    if (!vs) check(['utf8', 'utf16le', 'utf16be'].includes(String(row.encoding)), 'Invalid edit encoding')
    let added = 0,
      removed = 0,
      inline = true
    for (const h of row.hunks) {
      check(
        natural(h.offset) && (!vs || (natural(h.rangeOffset) && natural(h.rangeLength))),
        'Invalid hunk offsets'
      )
      checkValue(h.deleted)
      checkValue(h.inserted)
      if ('data' in h.deleted && 'data' in h.inserted) {
        added += h.inserted.data.length
        removed += h.deleted.data.length
      } else inline = false
    }
    if (inline) {
      event.added = added
      event.removed = removed
    }
  }
  if (Array.isArray(row.selections)) {
    check(
      row.selections.every((x) => position(x?.anchor) && position(x?.active)),
      'Invalid selection'
    )
    event.selections = row.selections.map((x) => ({ anchor: x.anchor, active: x.active }))
  }
  if (row.kind === 'visible_ranges' && Array.isArray(row.ranges)) {
    check(
      row.ranges.every((x) => Array.isArray(x) && x.length === 2 && x.every(position)),
      'Invalid visible range'
    )
    event.visible = row.ranges.map((x) => ({ start: x[0][0], end: x[1][0] }))
  }
  for (const k of ['intent', 'confidence', 'evidence'] as const)
    if (typeof row[k] === 'string') event[k] = row[k].slice(0, 512)
  // No terminal text, document contents, arbitrary fields or edit payloads in the index.
  const meta: NonNullable<HistoryEvent['meta']> = {}
  function pick(source: Record<string, unknown>, keys: string[]) {
    for (const k of keys) {
      const val = source[k]
      if (typeof val === 'string') meta[k] = val.slice(0, 512)
      else if (typeof val === 'number' || typeof val === 'boolean') meta[k] = val
    }
  }
  pick(row, [
    'reason',
    'origin',
    'via',
    'dirty',
    'encoding',
    'language',
    'version',
    'intent_source',
    'action',
    'source',
    'column',
    'focused',
    'mode',
    'size',
    'batch_id',
    'storage',
    'store_id',
    'previous_store',
    'archive',
    'previous_seq',
    'count',
    'record_count',
    'exit_code',
    'terminal_id',
    'session_id',
    'active',
    'operation',
    'output_enabled',
    'execution_id',
    'type',
    'debug_type',
    'task_type',
    'direction',
    'pinned',
    'enabled',
    'eol',
    'tab_size',
    'insert_spaces',
    'cursor',
    'line_numbers',
    'location',
    'fallback',
    'local',
    'previous',
    'store',
  ])
  if (row.meta && typeof row.meta === 'object')
    pick(row.meta as Record<string, unknown>, ['size', 'attributes', 'mtime_ns', 'link'])
  if (Array.isArray(row.seqs)) meta.superseded_count = row.seqs.length
  if (Array.isArray(row.extensions)) meta.extension_count = row.extensions.length
  if (Array.isArray(row.cells)) meta.cell_count = row.cells.length
  if (Object.keys(meta).length) event.meta = meta
  return event
}

// Rust compresses binary deltas with a raw-content dictionary. Node's Zstandard
// API lacks a dictionary parameter. In a single segment, nonfinal raw blocks
// can supply the identical prefix history without changing repeat offsets or
// entropy tables (RFC 8878 §§3.1, 5). Both patch and output are BLAKE3-checked.
function dictionary(old: Buffer, patch: Buffer, size: unknown) {
  const magic = 0xfd2fb528
  check(
    typeof size === 'number' && natural(size) && size <= 32 * 1024 * 1024 && old.length <= 32 * 1024 * 1024,
    'Invalid binary delta size'
  )
  check(patch.length >= 8 && patch.readUInt32LE(0) === magic, 'Invalid Zstandard dictionary frame')
  const flags = patch[4],
    single = !!(flags & 32)
  check((flags & 0x1b) === 0, 'Unsupported Zstandard frame')
  const length = [single ? 1 : 0, 2, 4, 8][flags >>> 6],
    offset = single ? 5 : 6
  if (length)
    check(
      (length === 8 ? Number(patch.readBigUInt64LE(offset)) : patch.readUIntLE(offset, length)) +
        (length === 2 ? 256 : 0) ===
        size,
      'Incorrect delta length'
    )
  const header = Buffer.alloc(9)
  header.writeUInt32LE(magic)
  header[4] = 0xa0
  header.writeUInt32LE(old.length + size, 5)
  const parts: Buffer[] = [header]
  for (let offset = 0; offset < old.length; offset += 131072) {
    const block = old.subarray(offset, offset + 131072)
    const h = Buffer.alloc(3)
    h.writeUIntLE(block.length << 3, 0, 3)
    parts.push(h, block)
  }
  parts.push(patch.subarray(offset + length, patch.length - (flags & 4 ? 4 : 0)))
  const bytes = decompress(Buffer.concat(parts), Math.max(old.length + size, 1))
  check(
    bytes.length === old.length + size && old.equals(bytes.subarray(0, old.length)),
    'Invalid binary reconstruction'
  )
  return Buffer.from(bytes.subarray(old.length))
}
function encode(s: string, enc: unknown) {
  if (enc === 'utf8') return Buffer.from(s)
  const bytes = Buffer.from(s, 'utf16le')
  return enc === 'utf16be' ? bytes.swap16() : bytes
}

export class Payloads {
  private pool = new Map<string, Buffer>()
  private bytes = 0
  constructor(private directory: string) {}
  clear() {
    this.pool.clear()
    this.bytes = 0
  }
  private blob(value: unknown, row: Row) {
    const id = key(value)
    const encrypted = privatePayload(row)
    const cacheKey = encrypted ? 'private/' + id : id
    const cached = this.pool.get(cacheKey)
    if (cached) return cached
    const { compressed } = readBlob(this.directory, id, encrypted, MAX)
    const b = decompress(compressed, MAX)
    check(hash(b) === id, 'Blob digest mismatch')
    if (b.length <= 4 * 1024 * 1024) {
      while (this.pool.size >= 2048 || this.bytes + b.length > 16 * 1024 * 1024) {
        const first = this.pool.keys().next().value!
        this.bytes -= this.pool.get(first)!.length
        this.pool.delete(first)
      }
      this.pool.set(cacheKey, b)
      this.bytes += b.length
    }
    return b
  }
  // A single very large file must not prevent verification or restore of its
  // neighbors. Only materialize all chunks when this revision is requested.
  verifyChunks(row: Row) {
    const digest = blake3.create()
    for (const chunk of row.chunks!) digest.update(this.blob(chunk, row))
    check(Buffer.from(digest.digest()).toString('hex') === row.after, 'Chunked digest mismatch')
  }
  private text(value: Value, row: Row) {
    return 'blob' in value ? decoder.decode(this.blob(value.blob, row)) : sealed(value)
  }
  changes(row: Row): Changes {
    const hunks = (row.hunks ?? []).slice()
    if (row.tool === 'vscode' && row.channel !== 'watch') hunks.reverse()
    const strings = (field: 'inserted' | 'deleted') => {
      let size = 0
      return hunks
        .map((h) => {
          const s = this.text(h[field], row)
          size += s.length
          check(size <= MAX, 'Edit payload exceeds reader size limit')
          return s
        })
        .join('')
    }
    return { inserted: strings('inserted'), deleted: strings('deleted') }
  }
  private edit(row: Row, old: Buffer) {
    if (row.tool === 'vscode' && row.channel !== 'watch') {
      let text = decoder.decode(old),
        limit = text.length
      for (const h of row.hunks!) {
        const start = h.rangeOffset,
          end = start + h.rangeLength
        check(
          end <= limit && Buffer.byteLength(text.slice(0, start)) === h.offset,
          'Wrong document range or UTF-8 offset'
        )
        check(text.slice(start, end) === this.text(h.deleted, row), 'Deleted text mismatch')
        text = text.slice(0, start) + this.text(h.inserted, row) + text.slice(end)
        check(text.length <= MAX, 'Document exceeds reader size limit')
        limit = start
      }
      return Buffer.from(text)
    }
    let from = 0,
      size = old.length
    const parts: Buffer[] = []
    for (const h of row.hunks!) {
      const removed = encode(this.text(h.deleted, row), row.encoding)
      const added = encode(this.text(h.inserted, row), row.encoding)
      check(
        h.offset >= from &&
          h.offset <= old.length &&
          removed.equals(old.subarray(h.offset, h.offset + removed.length)),
        'Wrong offset or deleted bytes'
      )
      size += added.length - removed.length
      check(size <= MAX, 'Document exceeds reader size limit')
      parts.push(old.subarray(from, h.offset), added)
      from = h.offset + removed.length
    }
    parts.push(old.subarray(from))
    return Buffer.concat(parts, size)
  }
  apply(row: Row, old: Buffer | null) {
    let data = old
    if (
      row.tool === 'vscode' &&
      row.channel !== 'watch' &&
      (row.kind === 'baseline' || row.kind === 'terminal_output')
    ) {
      data = this.blob((row.content as { blob: unknown }).blob, row)
      decoder.decode(data)
    } else if (row.kind === 'delete') data = null
    else if (row.chunks) {
      let size = 0
      const buffers = row.chunks.map((k) => {
        const b = this.blob(k, row)
        size += b.length
        check(size <= MAX, 'Chunked revision exceeds reader size limit')
        return b
      })
      data = Buffer.concat(buffers, size)
    } else if (row.kind === 'binary_delta' && row.mode === 'zstd-dict') {
      check(old, 'Missing dictionary base')
      data = dictionary(old, this.blob(row.blob, row), row.size)
    } else if (
      row.kind === 'baseline' ||
      row.kind === 'binary_delta' ||
      (row.kind === 'create' && (row.tool !== 'vscode' || row.channel === 'watch'))
    )
      data = this.blob(row.blob, row)
    else if (row.kind === 'edit') {
      check(old, 'Missing edit base')
      data = this.edit(row, old)
    }
    if (row.after !== undefined)
      check((data ? hash(data) : null) === row.after, 'Reconstructed digest mismatch')
    return data
  }
}
