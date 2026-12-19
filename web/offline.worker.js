import { blake3 } from '@noble/hashes/blake3.js'
import { diffLines } from 'diff'
import { MAX_PORTABLE_BYTES, verifyPortable } from '../src/portable'
import { MAX_SNAPSHOT_BYTES } from '../src/publication'
import { verificationReport } from '../src/verificationReport'
import { normalizePins, summary } from './offline.common'
import { addProjectReport, compareProject, folderEntries } from './offline.project'
import { zipEntries } from './offline.zip'

let checked
let projectTicket

function snapshot(index) {
  const d = checked.proof.rows[index]?.disclosure
  if (!d) return { kind: 'withheld' }
  if (d.snapshot === null) return { kind: 'deleted' }
  const bytes = Buffer.from(d.snapshot, 'base64')
  if (bytes.length > 1024 * 1024) return { kind: 'large' }
  if (!bytes.includes(0)) {
    try {
      return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
    } catch {}
  }
  return { kind: 'binary' }
}

// Bound diff work independently of the verifier's snapshot limits. Large
// changes still get readable side-by-side previews without alignment.
function manyLines(text) {
  let n = 0
  for (let i = 0; i < text.length; i++) if (text[i] === '\n' && ++n > 2500) return true
  return false
}
function revisions(a, b) {
  const left = snapshot(a)
  const right = snapshot(b)
  const old = checked.proof.rows[a]?.disclosure,
    next = checked.proof.rows[b]?.disclosure
  if (!old || !next) throw Error('Select two disclosed revisions.')
  const same = old.snapshot === next.snapshot
  if (
    left.kind === 'text' &&
    right.kind === 'text' &&
    !same &&
    !manyLines(left.text) &&
    !manyLines(right.text)
  ) {
    const changes = diffLines(left.text, right.text, { timeout: 180, maxEditLength: 450 })
    if (changes) return { changes }
  }
  return { left, right, same }
}

// Only display metadata, requested previews and the content-free report
// cross the worker boundary. The signed proof stays in this disposable worker.
async function receive(msg) {
  if (msg.type === 'verify') {
    checked = undefined
    const file = msg.bytes
    if (!(file instanceof ArrayBuffer) || file.byteLength > MAX_PORTABLE_BYTES)
      throw Error('Choose a share within the supported size limit.')
    const pins = normalizePins(msg.pins)
    checked = await verifyPortable(new Uint8Array(file), pins)
    const { proof, verified, events } = checked
    const previous = new Map()
    self.postMessage({
      type: 'verified',
      result: summary(checked),
      verificationReport: verificationReport(checked),
      events,
      notes: verified.notes,
      rows: proof.rows.map((row, index) => {
        const d = row.disclosure
        // A save immediately after a checkpoint often repeats its bytes.
        // Prefer a prior distinct version when opening a comparison.
        let distinct
        if (d) {
          const path = d.path.toLowerCase()
          const last = previous.get(path)
          distinct = last && last.digest === d.after ? last.distinct : last?.index
          previous.set(path, { digest: d.after, index, distinct })
        }
        return [row.seq, d?.path, d?.kind ?? row.category, d?.t, row.source, d?.intent, d?.from, distinct]
      }),
    })
    return
  }
  if (!checked) return
  if (msg.type === 'cancelProject') {
    projectTicket = undefined
    return
  }
  if (msg.type === 'project') {
    const { ticket, source } = msg
    projectTicket = ticket
    const current = checked
    const entries = source === 'zip' ? await zipEntries(msg.file) : folderEntries(msg.files)
    let last = -Infinity
    const progress = (done, total) => {
      if (ticket !== projectTicket) throw Error('Comparison canceled.')
      if (performance.now() - last < 100) return
      last = performance.now()
      self.postMessage({ type: 'projectProgress', ticket, done, total })
    }
    const result = await compareProject(current.verified.files, entries, source, progress)
    if (projectTicket !== ticket || current !== checked) return
    projectTicket = undefined
    self.postMessage({
      type: 'projectResult',
      ticket,
      root: result.root,
      extras: result.extras,
      verificationReport: addProjectReport(verificationReport(current), result.report),
    })
    return
  }
  if (msg.type === 'revisions') {
    self.postMessage({ type: 'revisions', revision: msg.revision, ...revisions(msg.left, msg.right) })
    return
  }
  if (msg.type === 'frame') {
    self.postMessage({ type: 'frame', index: msg.index, ...snapshot(msg.index) })
    return
  }
  if (msg.type === 'compare') {
    const { bytes: file, index, ticket } = msg
    const expected = checked.verified.files[index]
    if (expected?.status !== 'verified' || !expected.digest)
      throw Error('No final disclosed snapshot is available.')
    if (!(file instanceof ArrayBuffer) || file.byteLength > MAX_SNAPSHOT_BYTES)
      throw Error('The candidate exceeds the snapshot size limit.')
    const digest = Buffer.from(blake3(new Uint8Array(file))).toString('hex')
    const matches = digest === expected.digest
    self.postMessage({
      type: 'compared',
      ticket,
      matches,
      name: msg.name,
      verificationReport: verificationReport(checked, [{ path: expected.path, matches }]),
    })
  }
}
self.onmessage = ({ data }) => {
  receive(data).catch((e) =>
    self.postMessage({
      type: 'error',
      project: data.type === 'project',
      ticket: data.ticket,
      revision: data.revision,
      message: String(e.message).slice(0, 300),
    })
  )
}
