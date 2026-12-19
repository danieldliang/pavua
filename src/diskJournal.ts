import { hasSecret } from './secure'
import { randomUUID } from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'
import {
  privatePayload,
  readBlob,
  saveBlob,
  hash,
  HASH,
  proof,
  requireValid as check,
  store,
  type Entry,
} from './chain'
import type { Activity } from './model'
import {
  allowedName,
  CHUNK_SIZE,
  diskKey,
  SINGLE_BLOB_LIMIT,
  type DiskBatch,
  type FileStamp,
} from './diskTypes'

type RecordDisk = (kind: string, fields: Record<string, unknown>) => void
type Prior = { name: string; id: string; digest: string; meta: FileStamp; depth: number; encrypted: boolean }

function encoding(bytes: Buffer) {
  const bom = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0
  if (bom === 0xfffe) return 'utf16le'
  if (bom === 0xfeff) return 'utf16be'
  if (!bytes.includes(0)) return 'utf8'
}

// A single exact replacement keeps common local edits small. A disjoint or
// wholesale rewrite falls back to a compressed blob. Cuts may not split a pair.
function hunk(directory: string, before: Buffer, after: Buffer) {
  const enc = encoding(before)
  if (!enc || enc !== encoding(after)) return
  const decoder = new TextDecoder(enc === 'utf8' ? 'utf-8' : enc === 'utf16le' ? 'utf-16le' : 'utf-16be', {
    fatal: true,
    ignoreBOM: true,
  })
  let a: string, b: string
  try {
    a = decoder.decode(before)
    b = decoder.decode(after)
  } catch {
    return
  }
  let start = 0,
    end = a.length,
    to = b.length
  while (start < end && start < to && a[start] === b[start]) start++
  if (start && /[\uD800-\uDBFF]/.test(a[start - 1])) start--
  while (end > start && to > start && a[end - 1] === b[to - 1]) {
    end--
    to--
  }
  if (end < a.length && /[\uDC00-\uDFFF]/.test(a[end])) {
    end++
    to++
  }
  if (end - start + (to - start) > Math.max(256, Math.floor(b.length / 2))) return
  const prefix = a.slice(0, start)
  const line = (s: string) => {
    let n = 0,
      last = 0
    for (let i = 0; i < s.length; i++) {
      if (s[i] !== '\r' && s[i] !== '\n') continue
      if (s[i] === '\r' && s[i + 1] === '\n') i++
      n++
      last = i + 1
    }
    return [n, s.length - last]
  }
  const [row, column] = line(prefix)
  const [endLine, endColumn] = line(a.slice(0, end))
  return {
    encoding: enc,
    hunks: [
      {
        line: row,
        column,
        end_line: endLine,
        end_column: endColumn,
        offset: enc === 'utf8' ? Buffer.byteLength(prefix) : start * 2,
        rangeOffset: start,
        rangeLength: end - start,
        deleted: store(directory, a.slice(start, end)),
        inserted: store(directory, b.slice(start, to)),
      },
    ],
  }
}

function context(batch: DiskBatch) {
  const reconciled = batch.reason === 'startup' || batch.reason === 'resume'
  const grouped = batch.reason === 'change' && batch.multiple
  return {
    channel: 'watch',
    via: 'filesystem',
    batch_id: batch.id,
    reason: batch.reason,
    intent: reconciled ? 'gap_reconcile' : grouped ? 'external_batch' : 'external',
    confidence: grouped ? 'guess' : 'certain',
    intent_source: 'filesystem',
    evidence: reconciled
      ? 'Net change between filesystem scans'
      : grouped
        ? 'Several paths changed close together. The responsible process is unknown.'
        : 'Observed on disk. The responsible process is unknown.',
  }
}

export class DiskJournal {
  private files = new Map<string, Prior>()
  private missing = new Map<string, Prior>()
  private moved = new Map<string, Prior | null>()
  private recent = new Map<string, Buffer>()
  private recentBytes = 0
  private inventory?: string
  private first = true

  constructor(private directory: string) {}

  // Rebuild disk identity from the already verified stream, independently of
  // open editors. The same path can have different unsaved and saved bytes.
  observe(row: Entry) {
    if (row.channel !== 'watch' || !row.file_id || !row.path) return
    this.first = false
    const name = row.path.data,
      key = diskKey(name)
    const previous = this.files.get(row.from ? diskKey(row.from.data) : key)
    if (row.from) this.files.delete(diskKey(row.from.data))
    if (row.kind === 'delete') this.files.delete(key)
    else if (row.after)
      this.files.set(key, {
        name,
        id: row.file_id,
        digest: row.after,
        meta: row.meta as FileStamp,
        depth: Number(row.depth ?? 0),
        encrypted:
          row.kind === 'metadata' || row.kind === 'rename' ? !!previous?.encrypted : privatePayload(row),
      })
  }

  private remember(id: string, data: Buffer) {
    if (this.recent.has(id)) return
    while (this.recent.size >= 1024 || this.recentBytes + data.length > 16 * CHUNK_SIZE) {
      const oldest = this.recent.keys().next().value!
      this.recentBytes -= this.recent.get(oldest)!.length
      this.recent.delete(oldest)
    }
    this.recent.set(id, data)
    this.recentBytes += data.length
  }

  private oldBytes(prior: Prior) {
    if (prior.meta.size > SINGLE_BLOB_LIMIT) return
    const cached = this.recent.get(prior.digest)
    if (cached) return cached
    // An evicted delta is safe to replace with a full version. Never attempt
    // to infer a patch from the current project file or an editor buffer.
    if (prior.depth) return
    const { compressed } = readBlob(this.directory, prior.digest, prior.encrypted, 2 * SINGLE_BLOB_LIMIT)
    const bytes = zstdDecompressSync(compressed, { maxOutputLength: SINGLE_BLOB_LIMIT })
    check(hash(bytes) === prior.digest, 'Previous filesystem blob failed verification')
    return bytes
  }

  write(item: Activity, record: RecordDisk) {
    const update = item.disk!
    if (update.op === 'chunk') {
      const bytes = Buffer.from(update.bytes.buffer, update.bytes.byteOffset, update.bytes.byteLength)
      check(bytes.length <= CHUNK_SIZE && hash(bytes) === update.key, 'Invalid filesystem chunk')
      saveBlob(this.directory, update.key, bytes)
      return
    }
    const { batch } = update
    if (update.op === 'inventory') {
      this.missing.clear()
      this.moved.clear()
      this.inventory = batch.id
      const present = new Set(update.names.map(diskKey))
      const unreadable = new Set(update.unreadable.map(diskKey))
      const blocked = (key: string) => {
        if (unreadable.has('') || unreadable.has(key)) return true
        for (let i = key.indexOf('/'); i !== -1; i = key.indexOf('/', i + 1))
          if (unreadable.has(key.slice(0, i))) return true
        return false
      }
      for (const [key, file] of this.files) {
        if (present.has(key) || blocked(key)) continue
        this.missing.set(key, file)
        const physical = file.meta.identity
        if (physical) this.moved.set(physical, this.moved.has(physical) ? null : file)
      }
      return
    }
    if (update.op === 'finish') {
      check(this.inventory === batch.id, 'Incomplete filesystem inventory')
      for (const [key, file] of this.missing) {
        record('delete', {
          ...context(batch),
          file_id: file.id,
          path: proof(file.name),
          before: file.digest,
          after: null,
        })
        this.files.delete(key)
      }
      this.missing.clear()
      this.moved.clear()
      this.inventory = undefined
      this.first = false
      return
    }
    const { path: name, meta } = update
    check(allowedName(name), 'Unsafe path from filesystem observer')
    const key = diskKey(name)
    const data =
      'bytes' in update
        ? Buffer.from(update.bytes.buffer, update.bytes.byteOffset, update.bytes.byteLength)
        : undefined
    const digest = 'digest' in update ? update.digest : hash(data!)
    check(HASH.test(digest), 'Invalid filesystem digest')
    if (data) {
      check(data.length === meta.size && data.length <= SINGLE_BLOB_LIMIT, 'Wrong filesystem payload size')
      this.remember(digest, data)
    }
    let prior = this.files.get(key)
    if (!prior && this.inventory === batch.id && meta.identity) {
      prior = this.moved.get(meta.identity) ?? undefined
      this.moved.delete(meta.identity)
    }
    if (
      prior?.digest === digest &&
      prior.name === name &&
      prior.meta.identity === meta.identity &&
      prior.meta.mtime_ns === meta.mtime_ns &&
      prior.meta.mode === meta.mode
    )
      return
    const id = prior?.id ?? 'disk:' + randomUUID()
    const fields = { ...context(batch), file_id: id, path: proof(name), meta, size: meta.size }
    if (prior && prior.name !== name) {
      // Reuse identity only after a complete inventory proved that the old
      // name vanished and the same physical file appeared at a new path.
      const oldKey = diskKey(prior.name)
      this.missing.delete(oldKey)
      this.files.delete(oldKey)
      record('rename', {
        ...fields,
        from: proof(prior.name),
        before: prior.digest,
        after: prior.digest,
        depth: prior.depth,
      })
      prior = { ...prior, name, meta }
      this.files.set(key, prior)
    }
    if (prior?.digest === digest) {
      if (
        prior.meta.identity !== meta.identity ||
        prior.meta.mode !== meta.mode ||
        prior.meta.mtime_ns !== meta.mtime_ns
      ) {
        record('metadata', { ...fields, before: digest, after: digest, depth: prior.depth })
        this.files.set(key, { ...prior, meta })
      }
      return
    }
    let depth = 0
    const entry = { ...fields, before: prior?.digest ?? null, after: digest }
    const old = data && prior && prior.depth < 31 && this.oldBytes(prior)
    const delta = old && hunk(this.directory, old, data!)
    if (delta) {
      depth = prior!.depth + 1
      record('edit', { ...entry, ...delta, depth })
    } else {
      const kind = prior ? 'binary_delta' : this.first && this.inventory === batch.id ? 'baseline' : 'create'
      if ('chunks' in update) {
        check(
          update.chunks.length === Math.ceil(meta.size / CHUNK_SIZE) &&
            update.chunks.every((k) => HASH.test(k)),
          'Wrong filesystem chunk list'
        )
        record(kind, { ...entry, mode: 'chunks', chunks: update.chunks.map(proof) })
      } else {
        saveBlob(this.directory, digest, data!)
        record(kind, { ...entry, mode: 'full', blob: proof(digest) })
      }
    }
    this.files.set(key, { id, name, digest, meta, depth, encrypted: hasSecret() })
  }
}
