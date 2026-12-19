import { requireValid as check, type Entry } from './chain'
import type { OpenOptions } from './model'
import type { Store } from './browserModel'
import { decode, detached, fileVersion, Payloads, type Row } from './readerCodec'

interface DiskState {
  path: string
  digest: string
  // Keep only references for lazy reconstruction. A bulk inventory should
  // never materialize an entire workspace in RAM.
  refs: Row[]
}
export class DiskAudit {
  private files = new Map<string, DiskState>()
  private payloads: Payloads
  private store: Store
  constructor(options: OpenOptions) {
    this.payloads = new Payloads(options.directory)
    this.store = {
      id: 'audit',
      source: 'vscode',
      directory: options.directory,
      project: options.project ?? '',
      checkpoints: options.checkpoints,
      label: 'History',
    }
  }
  // Hold just the reference chain through the requested point. Later edits can
  // append to the audit's own array before verification completes.
  textAt(id: string) {
    const refs = this.files.get(id)?.refs.slice()
    if (!refs?.length) return
    return () => {
      let data: Buffer | null = null
      for (const ref of refs) data = this.payloads.apply(ref, data)
      check(data, 'No file data for replay')
      const bom = data.length >= 2 ? data.readUInt16BE(0) : 0
      const encoding = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : 'utf-8'
      try {
        const text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(data)
        if (!text.includes('\0')) return text
      } catch {
        /* Binary files require the browser's byte-preserving export. */
      }
      throw Error('This revision is binary or uses another encoding. Use Export in History.')
    }
  }
  accept(entry: Entry, full: boolean) {
    const row = entry as unknown as Row
    const event = decode(row, this.store)
    if (!fileVersion(row)) return
    const id = event.fileId!
    const old = this.files.get(id)
    check(event.path && (old?.digest ?? null) === event.before, 'Wrong disk predecessor')
    if (old) check(old.path === (event.from ?? event.path), 'Disk identity changed without a rename')
    if (row.kind === 'delete') {
      check(old, 'Deletion without a prior disk file')
      this.files.delete(id)
      return
    }
    if (row.kind === 'metadata' || row.kind === 'rename') {
      check(old && event.before === event.after, 'Metadata changed disk content')
      old.path = event.path
      return
    }
    const refs = detached(row) ? [] : old?.refs
    check(refs && event.after, 'Disk delta without a snapshot')
    if (full) {
      if (row.chunks) this.payloads.verifyChunks(row)
      else {
        let base: Buffer | null = null
        for (const ref of refs) base = this.payloads.apply(ref, base)
        this.payloads.apply(row, base)
      }
      refs.push(row)
    }
    this.files.set(id, { path: event.path, digest: event.after, refs })
  }
}
