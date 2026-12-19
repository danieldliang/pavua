import { namespaces } from './compat'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { HASH, hash, requireValid as check } from './chain'
import { canonical, isInside, projectId, storeId } from './storage'
import { folder, json, readFile, type Row } from './readerCodec'
import type { Store } from './browserModel'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const previous = /^[a-f0-9]{64}-(original|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.jsonl$/
function checkedFolder(dir: string) {
  folder(dir)
  check(canonical(fs.realpathSync.native(dir)) === canonical(dir), 'Refusing redirected history directory')
}

function checkpoints(file: string, vs: boolean, optional = false) {
  const pins = new Map<number, string>()
  if (optional && !fs.lstatSync(file, { throwIfNoEntry: false })) return pins
  const bytes = readFile(file, 64 * 1024 * 1024)
  let seq = 0
  for (let i = 0; i < bytes.length;) {
    const end = bytes.indexOf(10, i)
    check(end >= 0, 'Truncated independent checkpoint')
    const pin = json(bytes.subarray(i, end))
    check(
      Number.isSafeInteger(pin?.seq) && pin.seq > 0 && typeof pin.hash === 'string' && HASH.test(pin.hash),
      'Invalid independent checkpoint'
    )
    check(
      pin.seq > seq || (!vs && pin.seq === seq && pins.get(seq) === pin.hash),
      'Conflicting or reordered checkpoints'
    )
    pins.set(pin.seq, pin.hash)
    seq = pin.seq
    i = end + 1
  }
  return pins
}

// Location and epoch are part of the independent identity. In particular a
// copied, internally consistent journal may not inherit another store's pins.
export class Binding {
  readonly blobs: string
  private readonly base: string
  private readonly signed: string
  private readonly owner: string | null = null
  private readonly anchor: string
  private readonly id: string
  private readonly vs: boolean
  private linked = new Map<string, Map<number, string>>()
  constructor(private store: Store) {
    const { project, directory, source, checkpoints: cp } = store
    this.vs = source === 'vscode'
    const tag = path.basename(directory)
    const recovered = this.vs
      ? /^damaged-\d+-/.test(tag) && uuid.test(tag.replace(/^damaged-\d+-/, ''))
      : uuid.test(tag)
    this.base = recovered ? path.dirname(directory) : directory
    this.signed = store.origin ?? this.base
    if (store.origin)
      check(
        this.vs && !recovered && path.isAbsolute(store.origin) && !isInside(project, this.base),
        'Invalid migrated store'
      )
    this.blobs = this.vs ? this.base : directory
    checkedFolder(directory)
    if (recovered) checkedFolder(this.base)
    check(
      !isInside(project, cp) && !isInside(this.base, cp),
      'Independent checkpoints must be outside the project and store'
    )
    if (fs.lstatSync(cp, { throwIfNoEntry: false })) checkedFolder(cp)
    this.id = projectId(project)
    const local = namespaces.some(
      (n) => canonical(path.join(project, '.' + n, source)) === canonical(this.signed)
    )
    const prefix = this.id.slice(0, 24)
    const rustPath = path.toNamespacedPath(fs.realpathSync.native(this.base))
    if (!local) {
      check(
        !isInside(project, this.signed) &&
          namespaces.some((n) => canonical(this.signed).endsWith('/' + n + '/' + prefix + '/' + source)),
        'Unexpected external store path'
      )
      if (this.vs) {
        const owner = json(readFile(path.join(this.base, 'owner.json'), 8192))
        check(
          owner?.v === 1 &&
            owner.tool === 'vscode' &&
            owner.project === this.id &&
            owner.store === storeId(this.signed),
          'Invalid external store marker'
        )
      } else {
        const owner = readFile(path.join(this.base, 'owner.uuid'), 256).toString()
        const receipt = path.join(cp, prefix + '-' + hash(rustPath) + '.receipt')
        check(
          uuid.test(owner) && readFile(receipt, 256).toString() === owner,
          'External store receipt mismatch'
        )
        this.owner = owner
      }
    }
    if (this.vs) {
      this.anchor = path.join(cp, storeId(this.signed) + '.jsonl' + (recovered ? '.' + tag : ''))
    } else {
      // Rust's Windows Path::canonicalize returns a verbatim path. The
      // checkpoint includes lowercased identity, unlike the exact-case receipt.
      const root = path.toNamespacedPath(fs.realpathSync.native(project)).toLowerCase()
      const identity = root + (local ? '' : '\0' + rustPath.toLowerCase())
      this.anchor = path.join(cp, hash(identity) + '-' + (recovered ? tag : 'original') + '.jsonl')
    }
  }
  pins() {
    return checkpoints(this.anchor, this.vs, true)
  }
  watermark() {
    if (this.vs) {
      const file = path.join(this.store.directory, 'last-sequence')
      if (fs.lstatSync(file, { throwIfNoEntry: false })) return Number(readFile(file, 128).toString())
    }
    return undefined
  }
  private link(name: string, seq: unknown, digest: unknown) {
    check(
      typeof seq === 'number' && Number.isSafeInteger(seq) && typeof digest === 'string' && HASH.test(digest),
      'Invalid previous checkpoint reference'
    )
    if (!this.linked.has(name))
      this.linked.set(name, checkpoints(path.join(this.store.checkpoints, name), this.vs))
    check(this.linked.get(name)!.get(seq) === digest, 'Previous store checkpoint mismatch')
  }
  transition(row: Row) {
    if (this.vs && row.kind === 'storage_start') {
      check(
        row.project_id === this.id && row.store_id === storeId(this.signed),
        'Wrong project or store identity'
      )
      if (row.previous_store !== undefined) {
        check(
          typeof row.previous_store === 'string' && HASH.test(row.previous_store),
          'Invalid previous store identity'
        )
        this.link(row.previous_store + '.jsonl', row.previous_seq, row.previous_head)
      }
    } else if (!this.vs && (row.kind === 'storage_transition' || row.kind === 'storage_selected')) {
      check(row.store === this.owner, 'Unexpected storage volume')
      if (row.previous_checkpoint != null) {
        const pin = row.previous_checkpoint as { anchor: string; seq: number; hash: string }
        check(typeof pin.anchor === 'string' && previous.test(pin.anchor), 'Invalid prior checkpoint name')
        this.link(pin.anchor, pin.seq, pin.hash)
      }
    }
  }
}
