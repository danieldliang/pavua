import { previous } from './compat'
import { verificationReport } from './verificationReport'
import { compareSelection, type ProjectSource } from './projectInput'
import { shareTag } from './githubWitness'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { MAX_PUBLICATION_BYTES, MAX_SNAPSHOT_BYTES, type Publication } from './publication'
import {
  MAX_PORTABLE_BYTES,
  readEnvelope,
  verifyPortable,
  type PortablePins,
  type PortableResult,
} from './portable'
import { blake3 } from '@noble/hashes/blake3.js'

// This worker accepts one native file selection. The recipient webview only
// sends numeric selections. Local file paths come from native dialogs.
function boundedFile(file: string, maxBytes: number, share: boolean) {
  if (
    !path.isAbsolute(file) ||
    (share && !['.pavua-share', '.' + previous + '-share'].includes(path.extname(file).toLowerCase())) ||
    file.startsWith('\\\\') ||
    file.slice(path.parse(file).root.length).includes(':')
  )
    throw Error('Choose a local .pavua-share file.')
  const before = fs.lstatSync(file, { bigint: true })
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1n ||
    (share && !before.size) ||
    before.size > BigInt(maxBytes) ||
    fs.realpathSync.native(file).toLowerCase() !== path.resolve(file).toLowerCase()
  )
    throw Error('Choose a regular, unlinked share file within the size limit.')
  const fd = fs.openSync(file, 'r')
  try {
    function check() {
      const s = fs.fstatSync(fd, { bigint: true })
      if (
        !s.isFile() ||
        s.dev !== before.dev ||
        s.ino !== before.ino ||
        s.size !== before.size ||
        s.ctimeNs !== before.ctimeNs ||
        s.mtimeNs !== before.mtimeNs ||
        s.nlink !== 1n
      )
        throw Error('The share file changed. Open it again.')
    }
    check()
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!n) throw Error('Incomplete share file.')
      offset += n
    }
    check()
    return bytes
  } finally {
    fs.closeSync(fd)
  }
}

export function readProof(file: string, pins: { key?: string; receipt?: string }) {
  const bytes = boundedFile(file, MAX_PUBLICATION_BYTES, true)
  const { proof, verified, envelope } = readEnvelope(bytes, pins)
  if (envelope) throw Error('Open the portable share with the offline verifier.')
  return replay(bytes, proof, verified, pins)
}

// Read and authenticate a single immutable buffer. Do not let the host fetch
// new records or contact a publisher to fill omissions in a portable share.
export async function readShare(file: string, pins: PortablePins = {}) {
  const bytes = boundedFile(file, MAX_PORTABLE_BYTES, true)
  const result = await verifyPortable(bytes, pins)
  return replay(bytes, result.proof, result.verified, pins, result)
}

function replay(
  bytes: Buffer,
  proof: Publication,
  verified: PortableResult['verified'],
  pins: PortablePins,
  checked?: PortableResult
) {
  const portable = checked?.report.manifest ? checked : undefined
  const header = {
    verificationReport: checked ? verificationReport(checked) : undefined,
    type: 'header' as const,
    // Online lookup applies only to legacy byte-for-byte exports. A portable
    // release witnesses the signed manifest inside the completed envelope.
    shareTag: portable ? '' : shareTag(bytes),
    receipts: portable ? [] : proof.rows.map((row) => row.receipt),
    portable: portable && {
      report: portable.report,
      events: portable.events,
      manifestPinned: !!pins.manifest,
    },
    fingerprint: verified.fingerprint,
    receipt: verified.receipt,
    journal: verified.journalId,
    first: verified.first,
    through: verified.through,
    legacyThrough: verified.legacyThrough,
    signerPinned: !!pins.key,
    receiptPinned: !!pins.receipt,
    disclosed: verified.disclosed,
    hidden: verified.hidden,
    gaps: verified.gaps.length,
    // Only authenticated commentary travels to the viewer. It remains
    // separate from the original edits and their observed timestamps.
    notes: verified.notes,
    files: verified.files.map((f) => ({ path: f.path, status: f.status, seq: f.seq })),
    rows: proof.rows.map((row) => {
      const d = row.disclosure
      return {
        seq: row.seq,
        category: row.category,
        source: row.source,
        ...(d ? { path: d.path, from: d.from, kind: d.kind, t: d.t } : {}),
      }
    }),
  }
  function frame(index: number) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= proof.rows.length)
      throw Error('Unknown revision.')
    const d = proof.rows[index].disclosure
    const base = { type: 'revision' as const, index }
    if (!d) return { ...base, notice: 'This record has no disclosed contents.' }
    if (d.snapshot === null) return { ...base, notice: 'File deleted at this record.' }
    const data = Buffer.from(d.snapshot, 'base64')
    const info = { ...base, size: data.length, digest: d.after }
    if (data.length > 1024 * 1024)
      return { ...info, notice: 'Snapshot verified. Inline preview is limited to 1 MiB.' }
    const bom = data.length >= 2 ? data.readUInt16BE(0) : 0
    const encoding = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : 'utf-8'
    try {
      const text = new TextDecoder(encoding, { fatal: true }).decode(data)
      if (!text.includes('\0')) return { ...info, text }
    } catch {
      /* show the digest and byte count instead */
    }
    return { ...info, notice: 'Binary or unsupported text encoding. The snapshot bytes were verified.' }
  }
  function compare(index: number, candidate: string) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= verified.files.length)
      throw Error('Unknown file.')
    const target = verified.files[index]
    if (target.status !== 'verified' || !target.digest) throw Error('The final version was not disclosed.')
    const bytes = boundedFile(candidate, MAX_SNAPSHOT_BYTES, false)
    return Buffer.from(blake3(bytes)).toString('hex') === target.digest
  }
  function project(
    source: ProjectSource,
    candidate: string,
    progress?: (done: number, total: number) => void,
    active?: () => void
  ) {
    return compareSelection(verified.files, source, candidate, progress, active)
  }
  return { header, frame, compare, project }
}
export type ShareHeader = ReturnType<typeof readProof>['header']

type ReaderRequest =
  | number
  | { index: number; candidate: string }
  | { type: 'project'; ticket: number; source: ProjectSource; candidate: string }
  | { type: 'cancelProject'; ticket: number }

if (parentPort && workerData?.kind === 'readShare') {
  const port = parentPort
  void readShare(workerData.file, workerData.pins)
    .then(({ header, frame, compare, project }) => {
      let pending: number | undefined
      port.on('message', (request: ReaderRequest) => {
        if (typeof request !== 'number') {
          if ('type' in request) {
            const { ticket } = request
            if (!Number.isSafeInteger(ticket)) return
            if (request.type === 'cancelProject') {
              if (ticket === pending) pending = undefined
              return
            }
            if (request.type !== 'project') return
            pending = ticket
            let last = -Infinity
            void project(
              request.source,
              request.candidate,
              (done, total) => {
                if (performance.now() - last < 100) return
                last = performance.now()
                port.postMessage({ type: 'projectProgress', ticket, done, total })
              },
              () => {
                if (pending !== ticket) throw Error('Comparison canceled.')
              }
            ).then(
              (result) => {
                if (pending !== ticket) return
                pending = undefined
                port.postMessage({ type: 'projectResult', ticket, ...result })
              },
              (error: Error) => {
                if (pending !== ticket) return
                pending = undefined
                port.postMessage({ type: 'projectError', ticket, message: error.message })
              }
            )
            return
          }
          pending = undefined
          try {
            port.postMessage({ type: 'compared', match: compare(request.index, request.candidate) })
          } catch {
            port.postMessage({ type: 'compared' })
          }
          return
        }
        try {
          port.postMessage(frame(request))
        } catch {
          port.postMessage({ type: 'invalid' })
        }
      })
      port.postMessage(header)
    })
    .catch(() => {
      // Untrusted rows, paths, metadata and validation messages never go to logs.
      port.postMessage({ type: 'invalid' })
    })
}
