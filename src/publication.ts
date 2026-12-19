import { previous } from './compat'
import { createHash, createPublicKey, randomBytes, sign, verify, type KeyObject } from 'node:crypto'
import { blake3 } from '@noble/hashes/blake3.js'
import { hasSecret, opaqueName, signingKey } from './secure'
import { allowedName } from './diskTypes'
import { commands } from './commands'
import type { Source, Store, HistoryEvent } from './browserModel'
import type { Entry } from './chain'
import type { Reader } from './reader'

export const MAX_PUBLICATION_BYTES = 96 * 1024 * 1024
export const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024
export const MAX_PUBLICATION_ROWS = 100_000
export const MAX_PUBLICATION_PATHS = 512
export const MAX_PUBLICATION_NOTES = 256

// Both envelopes use the original recording format. Only an annotated export
// has a second signature covering the commentary chosen at sharing time.
// Wire labels have aliases. Signature inputs remain byte-compatible across releases.
const proofDomain = previous + '-proof-v1'
const notesDomain = previous + '-proof-v2'
const FORMAT = 'pavua-proof-v1'
const ANNOTATED = 'pavua-proof-v2'
const ZERO = '0'.repeat(64)
const categories = ['gap', 'pause', 'stop', 'edit', 'other', 'example'] as const
type Category = (typeof categories)[number]
type Row = Record<string, unknown>

interface Projection {
  path: string
  t: string
  kind: string
  source: Source
  after: string | null
  intent: string | null
  from: string | null
}
interface Header {
  seq: number
  prev: string
  category: Category
  source: Source
  token: string | null
  fromToken: string | null
  commitment: string
}
export interface Disclosure extends Projection {
  salt: string
  snapshot: string | null
}
export interface DisclosureRow extends Header {
  signature: string
  receipt: string
  disclosure?: Disclosure
}
interface PrivateSeal extends Header {
  journalId: string
  signature: string
  receipt: string
  salt: string
}
export type SharedNote = { seq: number; title: string; note: string }
export interface Publication {
  format: typeof FORMAT | typeof ANNOTATED
  publicKey: string
  fingerprint: string
  journalId: string
  first: number
  legacyThrough: number
  through: number
  receipt: string
  rows: DisclosureRow[]
  notes?: SharedNote[]
  notesSignature?: string
}
export interface PublicationOptions {
  through: number
  paths: string[]
  hidden?: [number, number][]
  expectedHash?: string
  notes?: SharedNote[]
}
export interface VerificationPins {
  key?: string
  receipt?: string
  files?: Record<string, Uint8Array>
}
export interface VerifiedFile {
  path: string
  seq: number
  status: 'verified' | 'deleted' | 'redacted' | 'gap'
  digest?: string
}
export interface Verification {
  pinned: boolean
  label: string
  fingerprint: string
  receipt: string
  journalId: string
  first: number
  legacyThrough: number
  through: number
  files: VerifiedFile[]
  gaps: number[]
  disclosed: number
  hidden: number
  notes: SharedNote[]
}

// Only content observations can be opened. No arbitrary extension fields,
// terminal activity, selections, comments, private record hashes or file IDs.
const versions = new Set([
  'baseline',
  'edit',
  'create',
  'binary_delta',
  'save',
  'doc_checkpoint',
  'rename',
  'delete',
])
const intents = new Set([
  ...Object.keys(commands),
  'undo',
  'redo',
  'typed',
  'format',
  'multi_cursor',
  'multi_file_edit',
  'delete_lines',
  'delete_forward',
  'word_delete_forward',
  'backspace',
  'word_backspace',
  'bracket_pair',
  'autocomplete',
  'programmatic',
  'external_reload',
  'external',
  'external_batch',
  'gap_reconcile',
])
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}
function exact(value: unknown, keys: string[]): asserts value is Row {
  check(
    value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
      Object.keys(value).length === keys.length &&
      keys.every((k) => Object.hasOwn(value, k)),
    'Invalid publication schema'
  )
}
function hex(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)
}
function sequence(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0
}
function safePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 4096 &&
    allowedName(value) &&
    !/[\x7f-\x9f\u202a-\u202e\u2066-\u2069]|#cell-/iu.test(value) &&
    value.split('/').every((p) => p.length <= 255 && !/^(conin\$|conout\$|clock\$)(?:\.|$)/i.test(p))
  )
}
function timestamp(t: unknown): t is string {
  return (
    typeof t === 'string' &&
    t.length === 24 &&
    Number.isFinite(Date.parse(t)) &&
    new Date(t).toISOString() === t
  )
}
const sha = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex')
const digest = (data: Uint8Array) => Buffer.from(blake3(data)).toString('hex')
const pathKey = (name: string) => name.toLowerCase()
const pathOf = (value: unknown) =>
  value && typeof value === 'object' && 'data' in value && typeof value.data === 'string' ? value.data : ''
const base64 = (data: Uint8Array) =>
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')
function bytes(value: unknown, limit: number, exactSize = false) {
  check(
    typeof value === 'string' && value.length <= Math.ceil(limit / 3) * 4 && value.length % 4 === 0,
    'Invalid or oversized proof value'
  )
  const b = Buffer.from(value, 'base64')
  check(
    (exactSize ? b.length === limit : b.length <= limit) && base64(b) === value,
    'Invalid base64 in proof'
  )
  return b
}
function classify(row: Row): Category {
  if (row.kind === 'playground_example') return 'example'
  if (row.kind === 'pause') return 'pause'
  if (row.kind === 'tool_stop') return 'stop'
  if (
    row.kind === 'gap' ||
    row.kind === 'chain_restart' ||
    row.kind === 'link' ||
    row.kind === 'filesystem' ||
    (row.kind === 'capture_status' && row.reason === 'degraded')
  )
    return 'gap'
  return versions.has(row.kind as string) ? 'edit' : 'other'
}
function projection(row: Row): Projection {
  check(
    typeof row.kind === 'string' &&
      timestamp(row.t) &&
      (row.channel === undefined || row.channel === 'watch'),
    'Invalid private row'
  )
  return {
    path: pathOf(row.path),
    t: row.t,
    kind: row.kind,
    source: row.channel === 'watch' ? 'watch' : 'vscode',
    after: row.kind !== 'delete' && hex(row.after) ? row.after : null,
    intent: typeof row.intent === 'string' && intents.has(row.intent) ? row.intent : null,
    from: row.kind === 'rename' ? pathOf(row.from) : null,
  }
}
function openable(p: Projection) {
  return (
    safePath(p.path) &&
    versions.has(p.kind) &&
    timestamp(p.t) &&
    (p.kind === 'rename' ? safePath(p.from) : p.from === null) &&
    (p.kind === 'delete' ? p.after === null : hex(p.after)) &&
    (p.intent === null || intents.has(p.intent))
  )
}

// Fixed ordered tuples avoid object-key and optional-field ambiguity. The
// public chain has its own random identity and never references the private
// hash chain. Its per-row salt stays encrypted unless a snapshot is opened.
function commitment(p: Projection, salt: string) {
  return sha(
    JSON.stringify([
      proofDomain,
      'projection',
      salt,
      p.path,
      p.t,
      p.kind,
      p.source,
      p.after,
      p.intent,
      p.from,
    ])
  )
}
function message(id: string, h: Header) {
  return Buffer.from(
    JSON.stringify([
      proofDomain,
      'row',
      id,
      h.seq,
      h.prev,
      h.category,
      h.source,
      h.token,
      h.fromToken,
      h.commitment,
    ])
  )
}
function receiptFor(body: Buffer, signature: Buffer) {
  return createHash('sha256')
    .update(proofDomain + '/receipt\0')
    .update(body)
    .update(signature)
    .digest('hex')
}

export function validNoteText(title: string, note: string) {
  const forbidden = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\p{Cs}]/u
  return (
    typeof title === 'string' &&
    title.length > 0 &&
    title.length <= 120 &&
    title.trim() === title &&
    !/[\t\n\u2028\u2029]/u.test(title) &&
    !forbidden.test(title) &&
    typeof note === 'string' &&
    note.length <= 3000 &&
    note.trim().length > 0 &&
    !forbidden.test(note)
  )
}
function checkedNotes(input: unknown, proof: Publication): SharedNote[] {
  check(
    Array.isArray(input) && input.length > 0 && input.length <= MAX_PUBLICATION_NOTES,
    'An annotated share must contain between 1 and 256 notes.'
  )
  const result: SharedNote[] = []
  for (const item of input) {
    exact(item, ['seq', 'title', 'note'])
    const { seq, title, note } = item
    check(
      sequence(seq) &&
        seq >= proof.first &&
        seq <= proof.through &&
        proof.rows[seq - proof.first]?.disclosure,
      'A shared note must point to a disclosed record in the selected prefix.'
    )
    check(
      typeof title === 'string' && typeof note === 'string' && validNoteText(title, note),
      'Invalid shared note title or text.'
    )
    result.push({ seq, title, note })
  }
  return result
}
function notesMessage(proof: Publication, lastReceipt: string, notes: SharedNote[]) {
  return Buffer.from(
    JSON.stringify([
      notesDomain,
      'export-notes',
      proof.journalId,
      proof.first,
      proof.through,
      lastReceipt,
      notes.map(({ seq, title, note }) => [seq, title, note]),
    ])
  )
}
function annotatedReceipt(body: Buffer, signature: Buffer) {
  return createHash('sha256')
    .update(notesDomain + '/receipt\0')
    .update(body)
    .update(signature)
    .digest('hex')
}

function header(row: Row, id: string, prev: string, salt: string, p: Projection): Header {
  check(
    hasSecret() && hex(id) && id !== ZERO && hex(prev) && hex(salt) && sequence(row.seq),
    'Missing key or invalid publication state'
  )
  const token = (name: string | null) =>
    name ? opaqueName(JSON.stringify([proofDomain, 'path', id, pathKey(name)])) : null
  return {
    seq: row.seq,
    prev,
    category: classify(row),
    source: p.source,
    token: token(p.path),
    fromToken: token(p.from),
    commitment: commitment(p, salt),
  }
}
export function createJournalId() {
  return randomBytes(32).toString('hex')
}
export function sealRow(row: Row, journalId: string, previousReceipt = ZERO) {
  check(row.publication === undefined, 'This record is already sealed.')
  const salt = randomBytes(32).toString('hex')
  const h = header(row, journalId, previousReceipt, salt, projection(row))
  const body = message(journalId, h)
  const key = signingKey()
  check(key.asymmetricKeyType === 'ed25519', 'Expected the Ed25519 recording key.')
  const signature = sign(null, body, key)
  const receipt = receiptFor(body, signature)
  row.publication = { ...h, journalId, salt, signature: base64(signature), receipt } satisfies PrivateSeal
  return receipt
}

const rowFields = [
  'seq',
  'prev',
  'category',
  'source',
  'token',
  'fromToken',
  'commitment',
  'signature',
  'receipt',
]
function signed(key: KeyObject, id: string, h: Header, signature: string, receipt: string) {
  const body = message(id, h)
  const sig = bytes(signature, 64, true)
  check(
    hex(receipt) && receipt === receiptFor(body, sig) && verify(null, body, key, sig),
    'Invalid publication receipt or signature at sequence ' + h.seq
  )
}
function checkedSeal(row: Row, journalId: string | undefined, previousReceipt: string, key: KeyObject) {
  exact(row.publication, [...rowFields, 'journalId', 'salt'])
  const s = row.publication as unknown as PrivateSeal
  check(journalId === undefined || journalId === s.journalId, 'Journal identity changed.')
  const p = projection(row)
  const h = header(row, s.journalId, previousReceipt, s.salt, p)
  for (const field of Object.keys(h) as (keyof Header)[])
    check(s[field] === h[field], 'Private row does not match its signed projection.')
  signed(key, s.journalId, h, s.signature, s.receipt)
  return { p, h, s }
}
export function verifyRow(row: Row, journalId?: string, previousReceipt = ZERO) {
  check(hasSecret(), 'Unlock the recording key before checking a private row.')
  const { s } = checkedSeal(row, journalId, previousReceipt, signingKey())
  return { journalId: s.journalId, receipt: s.receipt }
}

// Export is the only operation needing a private journal reader. Resolve it
// lazily because journal decoding itself calls verifyRow. A recipient never
// opens a local store, profile key, workspace, or filesystem path.
type Visit = (row: Entry, seal: PrivateSeal, p: Projection, event: HistoryEvent, reader: Reader) => void
function walkPrefix(store: Store, through: number, expectedHash: string | undefined, visit: Visit) {
  check(hasSecret(), 'Unlock the recording key before sharing history.')
  check(
    store.source === 'vscode' && !!store.project && sequence(through),
    'Select a recorded project and a positive cutoff.'
  )
  check(expectedHash === undefined || hex(expectedHash), 'Invalid selected record digest.')
  const { readPrivacy, rows, recordHash } = require('./chain') as typeof import('./chain')
  const { Reader } = require('./reader') as typeof import('./reader')
  const privacy = readPrivacy(store.directory)
  check(
    privacy && through >= privacy.first,
    'This cutoff precedes signed recording. Legacy history cannot be published as captured proof.'
  )
  check(
    through - privacy.first < MAX_PUBLICATION_ROWS,
    'The requested signed prefix exceeds the record limit.'
  )
  const reader = new Reader(store, '')
  try {
    const report = reader.refresh(true)
    check(
      !report.issue ||
        (report.brokenAt !== undefined && report.brokenAt > through && report.anchored >= through),
      'The journal could not be verified. Refresh history and try again.'
    )
    const start = reader.events[0]?.seq
    const end = reader.events[through - start]
    check(
      end && end.seq === through && (!expectedHash || end.recordHash === expectedHash),
      'The selected cutoff is missing or changed.'
    )
    // rows() authenticates the private marker, encryption boundary, each
    // projection and the complete receipt chain through this exact cutoff.
    let last = privacy.first - 1
    for (const row of rows(store.directory)) {
      if (row.seq > through) break
      const event = reader.events[row.seq - start]
      check(
        event && row.hash === event.recordHash && recordHash(row) === event.recordHash,
        'Journal changed during export.'
      )
      if (row.seq < privacy.first) continue
      const seal = row.publication as PrivateSeal
      check(
        seal && seal.journalId === privacy.journalId && row.seq === last + 1,
        'Missing signed history record.'
      )
      visit(row, seal, projection(row), event, reader)
      last = row.seq
      if (last === through) break
    }
    check(last === through, 'Signed history ended before the requested cutoff.')
    return privacy
  } finally {
    reader.close()
  }
}
export function publicationPaths(
  store: Store,
  through: number,
  expectedHash?: string,
  visit?: (seq: number, recordHash: string, path: string, from: string | null) => void
) {
  const names = new Set<string>()
  walkPrefix(store, through, expectedHash, (row, _seal, p) => {
    if (!openable(p)) return
    visit?.(row.seq, row.hash, p.path, p.from)
    names.add(p.path)
    if (p.from) names.add(p.from)
  })
  return [...names.values()].sort()
}

function hiddenRanges(input: [number, number][], through: number) {
  check(Array.isArray(input) && input.length <= MAX_PUBLICATION_ROWS, 'Invalid number of redaction ranges.')
  const ranges = input
    .map((interval) => {
      check(
        Array.isArray(interval) &&
          interval.length === 2 &&
          sequence(interval[0]) &&
          sequence(interval[1]) &&
          interval[0] <= interval[1] &&
          interval[1] <= through,
        'Invalid redaction interval.'
      )
      return interval
    })
    .sort((a, b) => a[0] - b[0])
  let index = 0
  return (seq: number) => {
    while (index < ranges.length && ranges[index][1] < seq) index++
    return index < ranges.length && ranges[index][0] <= seq
  }
}

export function exportPublication(store: Store, options: PublicationOptions): Publication {
  const { paths, through, expectedHash } = options
  check(
    Array.isArray(paths) && paths.length <= MAX_PUBLICATION_PATHS && paths.every(safePath),
    'Choose only safe relative project paths.'
  )
  // Disclosure requires an exact name match. The verifier deliberately
  // treats a hidden case variant as a potential change to the same Windows file.
  const selected = new Set(paths)
  check(selected.size === paths.length, 'Duplicate path in the disclosure list.')
  const missing = new Set(selected)
  const hidden = hiddenRanges(options.hidden ?? [], through)
  const published: DisclosureRow[] = []
  let estimated = 0
  const { journalId, first } = walkPrefix(store, through, expectedHash, (row, s, p, event, reader) => {
    const { seq, prev, category, source, token, fromToken, commitment, signature, receipt } = s
    // Enumerate the wire fields. Never spread a private row into a share.
    const item: DisclosureRow = {
      seq,
      prev,
      category,
      source,
      token,
      fromToken,
      commitment,
      signature,
      receipt,
    }
    if (openable(p)) {
      const name = p.path
      const from = p.from
      missing.delete(name)
      if (from) missing.delete(from)
      if (selected.has(name) && (!from || selected.has(from)) && !hidden(seq)) {
        if (row.chunks !== undefined)
          check(
            typeof row.size === 'number' && row.size <= MAX_SNAPSHOT_BYTES,
            'A selected snapshot is too large. Hide its sequence to continue.'
          )
        const { data, path } = reader.revision(event)
        check(
          path === p.path && (p.after === null ? data === null : !!data && digest(data) === p.after),
          'The reconstructed file differs from the signed version at sequence ' + seq
        )
        check(
          !data || data.length <= MAX_SNAPSHOT_BYTES,
          'A selected snapshot is too large. Hide its sequence to continue.'
        )
        item.disclosure = { ...p, salt: s.salt, snapshot: data === null ? null : base64(data) }
      }
    }
    estimated += Buffer.byteLength(JSON.stringify(item)) + 1
    check(
      estimated <= MAX_PUBLICATION_BYTES,
      'This publication exceeds the size limit. Select fewer files or hide more versions.'
    )
    published.push(item)
  })
  check(!missing.size, 'A selected path has no shareable version at this cutoff.')
  const publicKey = createPublicKey(signingKey()).export({ format: 'der', type: 'spki' })
  const proof: Publication = {
    format: FORMAT,
    publicKey: base64(publicKey),
    fingerprint: sha(publicKey),
    journalId,
    first,
    legacyThrough: first - 1,
    through,
    receipt: published.at(-1)!.receipt,
    rows: published,
  }
  if (options.notes !== undefined) {
    check(Array.isArray(options.notes), 'Invalid notes selection.')
    if (options.notes.length) {
      proof.format = ANNOTATED
      proof.notes = checkedNotes(options.notes, proof)
      const body = notesMessage(proof, proof.receipt, proof.notes)
      const signature = sign(null, body, signingKey())
      proof.notesSignature = base64(signature)
      proof.receipt = annotatedReceipt(body, signature)
    }
  }
  // The exact same public-only verifier runs before anything can leave.
  verifyPublication(proof, { key: proof.fingerprint, receipt: proof.receipt })
  return proof
}

function parseProof(input: unknown): Publication {
  if (input instanceof Uint8Array) {
    check(input.byteLength <= MAX_PUBLICATION_BYTES, 'Publication exceeds the size limit.')
    input = new TextDecoder('utf-8', { fatal: true }).decode(input)
  }
  if (typeof input === 'string') {
    check(Buffer.byteLength(input) <= MAX_PUBLICATION_BYTES, 'Publication exceeds the size limit.')
    try {
      input = JSON.parse(input)
    } catch {
      throw Error('Invalid publication JSON.')
    }
  }
  if (input && typeof input === 'object' && 'format' in input) {
    if (input.format === proofDomain) input = { ...input, format: FORMAT }
    else if (input.format === notesDomain) input = { ...input, format: ANNOTATED }
  }
  const annotated = input && typeof input === 'object' && 'format' in input && input.format === ANNOTATED
  exact(input, [
    'format',
    'publicKey',
    'fingerprint',
    'journalId',
    'first',
    'legacyThrough',
    'through',
    'receipt',
    'rows',
    ...(annotated ? ['notes', 'notesSignature'] : []),
  ])
  const p = input as unknown as Publication
  check(
    (p.format === FORMAT || p.format === ANNOTATED) &&
      hex(p.journalId) &&
      p.journalId !== ZERO &&
      hex(p.fingerprint) &&
      hex(p.receipt) &&
      sequence(p.first) &&
      sequence(p.through) &&
      p.legacyThrough === p.first - 1 &&
      Array.isArray(p.rows) &&
      p.rows.length > 0 &&
      p.rows.length <= MAX_PUBLICATION_ROWS &&
      p.through - p.first === p.rows.length - 1,
    'Invalid signed prefix or missing sequence.'
  )
  return p
}
function publicKey(proof: Publication) {
  const der = bytes(proof.publicKey, 44, true)
  check(
    der.subarray(0, 12).toString('hex') === '302a300506032b6570032100' && sha(der) === proof.fingerprint,
    'Invalid Ed25519 key or fingerprint.'
  )
  // Reject the zero and identity encodings even on permissive SPKI readers.
  check(der[12] > 1 || der.subarray(13).some((b) => b !== 0), 'Invalid Ed25519 public key.')
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  check(
    key.asymmetricKeyType === 'ed25519' && key.export({ format: 'der', type: 'spki' }).equals(der),
    'Expected an Ed25519 public key.'
  )
  return key
}

function verifyDisclosure(r: DisclosureRow, d: Disclosure) {
  exact(d, ['path', 't', 'kind', 'source', 'after', 'intent', 'from', 'salt', 'snapshot'])
  check(
    r.category === 'edit' &&
      r.token &&
      d.source === r.source &&
      openable(d) &&
      (d.from === null) === (r.fromToken === null) &&
      hex(d.salt) &&
      commitment(d, d.salt) === r.commitment,
    'Invalid path, kind or signed disclosure at sequence ' + r.seq
  )
  if (d.after === null) check(d.snapshot === null, 'A deleted file cannot contain a snapshot.')
  else
    check(
      digest(bytes(d.snapshot, MAX_SNAPSHOT_BYTES)) === d.after,
      'Snapshot differs from signed bytes at sequence ' + r.seq
    )
}

function verifyFiles(files: VerificationPins['files'], verified: VerifiedFile[]) {
  if (files === undefined) return
  check(
    files &&
      typeof files === 'object' &&
      !Array.isArray(files) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(files)),
    'Expected relative paths and file bytes.'
  )
  const proposed = Object.entries(files)
  check(
    proposed.length > 0 && proposed.length <= MAX_PUBLICATION_PATHS,
    'Select at least one file within the path limit.'
  )
  const remaining = new Map(verified.map((f) => [pathKey(f.path), f]))
  let budget = MAX_PUBLICATION_BYTES
  for (const [name, data] of proposed) {
    check(
      safePath(name) && data instanceof Uint8Array && data.byteLength <= MAX_SNAPSHOT_BYTES,
      'Unsafe path or unsupported candidate size.'
    )
    budget -= data.byteLength
    check(budget >= 0, 'Candidate files exceed the size limit.')
    const last = remaining.get(pathKey(name))
    check(
      last?.status === 'verified',
      'No final disclosed version for this file. It may be hidden, missing, deleted or followed by a recording gap.'
    )
    check(last.digest === digest(data), 'File differs from the final signed snapshot in this prefix.')
    remaining.delete(pathKey(name))
  }
}

export function verifyPublication(input: unknown, pins: VerificationPins = {}): Verification {
  const proof = parseProof(input)
  const { journalId, first, legacyThrough, through, receipt, fingerprint } = proof
  const key = publicKey(proof)
  check(
    pins.key === undefined || pins.key === fingerprint,
    'The signer does not match the pinned fingerprint.'
  )
  check(
    pins.receipt === undefined || pins.receipt === receipt,
    'The cutoff does not match the expected receipt.'
  )
  const notes = proof.format === ANNOTATED ? checkedNotes(proof.notes, proof) : []
  const names = new Map<string, string>()
  const tokens = new Map<string, string>()
  const states = new Map<string, Omit<VerifiedFile, 'path'>>()
  const gaps: number[] = []
  function bind(name: string, token: string) {
    const canonical = pathKey(name)
    const old = names.get(token)
    check(
      (!old || pathKey(old) === canonical) && (!tokens.has(canonical) || tokens.get(canonical) === token),
      'Inconsistent signed file identity.'
    )
    names.set(token, name)
    tokens.set(canonical, token)
    check(names.size <= MAX_PUBLICATION_PATHS, 'Too many disclosed paths.')
  }
  let prev = ZERO,
    disclosed = 0,
    globalGap = 0
  let size = Buffer.byteLength(JSON.stringify({ ...proof, rows: [] })) - 1
  for (let i = 0; i < proof.rows.length; i++) {
    const r = proof.rows[i]
    const opened = !!r && Object.hasOwn(r, 'disclosure')
    exact(r, opened ? [...rowFields, 'disclosure'] : rowFields)
    check(
      r.seq === first + i &&
        r.prev === prev &&
        hex(r.commitment) &&
        categories.includes(r.category) &&
        (r.source === 'watch' || r.source === 'vscode') &&
        (r.token === null || hex(r.token)) &&
        (r.fromToken === null || (r.category === 'edit' && hex(r.fromToken))) &&
        (r.category !== 'edit' || r.token !== null),
      'Invalid or missing signed sequence at ' + (first + i)
    )
    signed(key, journalId, r, r.signature, r.receipt)
    prev = r.receipt
    const seq = r.seq
    if (opened) {
      const d = r.disclosure!
      verifyDisclosure(r, d)
      if (d.from !== null) {
        bind(d.from, r.fromToken!)
        states.set(r.fromToken!, { seq, status: 'deleted' })
      }
      bind(d.path, r.token!)
      states.set(
        r.token!,
        d.after === null ? { seq, status: 'deleted' } : { seq, status: 'verified', digest: d.after }
      )
      disclosed++
    } else if (r.category === 'edit') {
      // A hidden deletion or rename must invalidate the last visible bytes
      // of both affected names, even when the destination was not shared.
      states.set(r.token!, { seq, status: 'redacted' })
      if (r.fromToken) states.set(r.fromToken, { seq, status: 'redacted' })
    } else if (r.category === 'gap' || r.category === 'pause') {
      gaps.push(seq)
      if (r.token) states.set(r.token, { seq, status: 'gap' })
      else globalGap = seq
    }
    size += Buffer.byteLength(JSON.stringify(r)) + 1
    check(size <= MAX_PUBLICATION_BYTES, 'Publication exceeds the size limit.')
  }
  if (proof.format === ANNOTATED) {
    const body = notesMessage(proof, prev, notes)
    const signature = bytes(proof.notesSignature, 64, true)
    check(
      receipt === annotatedReceipt(body, signature) && verify(null, body, key, signature),
      'Invalid signed notes or annotated receipt.'
    )
  } else check(prev === receipt, 'Terminal signed receipt mismatch.')
  const files: VerifiedFile[] = []
  for (const [token, path] of names) {
    const state = states.get(token)!
    files.push(globalGap > state.seq ? { path, seq: globalGap, status: 'gap' } : { path, ...state })
  }
  verifyFiles(pins.files, files)
  const pinned = pins.key !== undefined && pins.receipt !== undefined
  const label =
    (pinned ? 'Pinned key and cutoff verified.' : 'Signatures valid.') +
    ' Signed records ' +
    first +
    ' through ' +
    through +
    '. No claim about later records.' +
    (notes.length ? ' Notes are signed at export. Their time of creation is unverified.' : '') +
    (proof.rows.some((r) => r.category === 'example') ? ' Contains simulated Playground history.' : '') +
    (legacyThrough ? ' Earlier records 1 through ' + legacyThrough + ' are unproven.' : '') +
    (gaps.length ? ' Contains recording gaps or pauses.' : '')
  return {
    pinned,
    label,
    fingerprint,
    receipt,
    journalId,
    first,
    legacyThrough,
    through,
    files,
    gaps,
    disclosed,
    hidden: proof.rows.length - disclosed,
    notes,
  }
}
