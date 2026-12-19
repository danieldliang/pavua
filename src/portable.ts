// Shared offline verifier. Only local inputs, no fetch calls or user-supplied trust roots.
import { parseEvidenceJson } from './evidenceJson'
import { createPublicKey, verify } from 'node:crypto'
import { checkLink, digest, streamId, ZERO, type Checkpoint } from './continuity'
import {
  verifyPublication,
  MAX_PUBLICATION_BYTES,
  type Publication,
  type Verification,
  type VerificationPins,
} from './publication'
import { checkFreeTSA, checkGitHubBundle } from './attest'

export const MAX_PORTABLE_BYTES = 160 * 1024 * 1024
export const PORTABLE = 'pavua-portable-v1'
export type PortablePins = VerificationPins & { manifest?: string; ownerId?: number; repoId?: number }
export type PortableEvent = {
  index: number
  seq: number
  kind: string
  github?: number
  freeTSA?: number
  delayed: boolean
}
type Level = 'pass' | 'warn' | 'neutral' | 'fail'
const optionalChecks = {
  key: 'signer fingerprint',
  receipt: 'endpoint receipt',
  manifest: 'manifest digest',
  ownerId: 'GitHub owner ID',
  repoId: 'GitHub repository ID',
} as const
type OptionalCheck = keyof typeof optionalChecks
export type PortableReport = {
  matched: OptionalCheck[]
  fullName?: string
  state: 'verified' | 'partial' | 'local' | 'conflict'
  detail: string
  rows: { label: string; value: string; level: Level }[]
  manifest?: string
  ownerId?: number
  repoId?: number
}
// A viewer can compare optional expectations after opening the file. Always
// use the values already authenticated from the single immutable input buffer.
export function compareExpectedValues(
  actual: { fingerprint: string; receipt: string; manifest?: string },
  input: { key?: unknown; receipt?: unknown; manifest?: unknown }
) {
  const fields = ['key', 'receipt', 'manifest'] as const
  type Field = (typeof fields)[number]
  const matched: Field[] = [],
    mismatch: Field[] = []
  for (const field of fields) {
    const raw = input[field]
    if (raw === undefined || (typeof raw === 'string' && !raw.trim())) continue
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    const expected = field === 'key' ? actual.fingerprint : actual[field]
    if (/^[a-f0-9]{64}$/.test(value) && value === expected) matched.push(field)
    else mismatch.push(field)
  }
  return { matched, mismatch }
}

export type PortableResult = {
  shareSha256: string
  proof: Publication
  verified: Verification
  report: PortableReport
  events: PortableEvent[]
}
export type WitnessProof = { github?: string; tsa?: { response: string; nonce: string } }
export type EvidencePoint = { doc: string; proof: WitnessProof }
export type EvidenceRepo = { ownerId: number; repoId: number; fullName: string }
export type Manifest = {
  v: 1
  signer: string
  journal: string
  through: number
  receipt: string
  endpoint: string
  publication: string
  checkpoints: string
  repository: EvidenceRepo | null
  conflict: boolean
}
export type PortableShare = {
  format: typeof PORTABLE
  publication: Publication
  checkpoints: EvidencePoint[]
  manifest: Manifest
  signature: string
  seal: WitnessProof
  envelopeSignature: string
}
export const manifestBytes = (manifest: Manifest) =>
  Buffer.from('pavua/manifest/v1\0' + JSON.stringify(manifest))
export const manifestDigest = (manifest: Manifest, signature: string) =>
  digest('pavua/signed-manifest/v1\0' + JSON.stringify([manifest, signature]))
export const finishBytes = (id: string, seal: WitnessProof) =>
  Buffer.from('pavua/sealed-export/v1\0' + JSON.stringify([id, digest(JSON.stringify(seal))]))
export function makeManifest(
  publication: Publication,
  checkpoints: EvidencePoint[],
  repository: EvidenceRepo | null,
  conflict: boolean
): Manifest {
  return {
    v: 1,
    signer: publication.fingerprint,
    journal: publication.journalId,
    through: publication.through,
    receipt: publication.receipt,
    endpoint: publication.rows.at(-1)!.receipt,
    publication: digest(JSON.stringify(publication)),
    checkpoints: digest(JSON.stringify(checkpoints)),
    repository,
    conflict,
  }
}
function requireValid(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message)
}
function exact(value: unknown, names: string[]) {
  requireValid(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).length === names.length &&
      names.every((n) => Object.hasOwn(value, n)),
    'Invalid portable evidence fields.'
  )
}
function certificate(proof: WitnessProof) {
  requireValid(proof && typeof proof === 'object', 'Invalid evidence.')
  exact(proof, [
    ...(proof.github === undefined ? [] : ['github']),
    ...(proof.tsa === undefined ? [] : ['tsa']),
  ])
  if (proof.github !== undefined)
    requireValid(
      typeof proof.github === 'string' && !!proof.github && proof.github.length <= 256 * 1024,
      'Invalid GitHub bundle.'
    )
  if (proof.tsa !== undefined) {
    exact(proof.tsa, ['response', 'nonce'])
    requireValid(
      typeof proof.tsa.response === 'string' &&
        proof.tsa.response.length <= 96 * 1024 &&
        typeof proof.tsa.nonce === 'string' &&
        /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/.test(proof.tsa.nonce),
      'Invalid timestamp data.'
    )
  }
}
function signatureValid(bytes: Buffer, sig: string, key: ReturnType<typeof createPublicKey>) {
  requireValid(typeof sig === 'string' && sig.length === 88, 'Invalid manifest signature.')
  const raw = Buffer.from(sig, 'base64')
  requireValid(
    raw.length === 64 && raw.toString('base64') === sig && verify(null, bytes, key, raw),
    'Invalid portable signature.'
  )
}
const positive = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
function checkRepo(repo: EvidenceRepo | null, pins: PortablePins) {
  if (repo !== null) {
    exact(repo, ['ownerId', 'repoId', 'fullName'])
    requireValid(
      positive(repo.ownerId) &&
        positive(repo.repoId) &&
        typeof repo.fullName === 'string' &&
        /^[a-z0-9][a-z0-9-]{0,38}\/pavua-witness$/i.test(repo.fullName),
      'Invalid portable repository.'
    )
  }
  requireValid(
    (pins.ownerId === undefined || repo?.ownerId === pins.ownerId) &&
      (pins.repoId === undefined || repo?.repoId === pins.repoId),
    'GitHub identity differs from the supplied pin.'
  )
}
export function readEnvelope(bytes: Uint8Array, pins: PortablePins = {}) {
  requireValid(bytes.byteLength > 0 && bytes.byteLength <= MAX_PORTABLE_BYTES, 'Invalid share size.')
  const raw = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
  const parsed = parseEvidenceJson(raw) as any
  const envelope: PortableShare | undefined = parsed?.format === PORTABLE ? parsed : undefined
  const proof: Publication = envelope ? envelope.publication : parsed
  requireValid(proof && typeof proof === 'object' && !Array.isArray(proof), 'Invalid publication object.')
  requireValid(
    envelope ? JSON.stringify(envelope) === raw : bytes.byteLength <= MAX_PUBLICATION_BYTES,
    'Invalid portable encoding or oversized share.'
  )
  if (envelope)
    requireValid(
      proof && Buffer.byteLength(JSON.stringify(proof)) <= MAX_PUBLICATION_BYTES,
      'Invalid or oversized nested publication.'
    )
  const verified = verifyPublication(proof, pins)
  if (!envelope) {
    requireValid(
      pins.manifest === undefined && pins.ownerId === undefined && pins.repoId === undefined,
      'Legacy shares have no portable evidence pins.'
    )
    return { proof, verified, envelope: undefined, id: undefined }
  }
  exact(envelope, [
    'format',
    'publication',
    'checkpoints',
    'manifest',
    'signature',
    'seal',
    'envelopeSignature',
  ])
  const { manifest, signature, checkpoints, seal, envelopeSignature } = envelope
  requireValid(
    Array.isArray(checkpoints) && checkpoints.length <= 16384 && typeof manifest?.conflict === 'boolean',
    'Invalid portable manifest.'
  )
  checkRepo(manifest.repository, pins)
  for (const point of checkpoints) {
    exact(point, ['doc', 'proof'])
    requireValid(typeof point.doc === 'string' && point.doc.length <= 2048, 'Malformed checkpoint.')
    certificate(point.proof)
  }
  certificate(seal)
  requireValid(
    JSON.stringify(makeManifest(proof, checkpoints, manifest.repository, manifest.conflict)) ===
      JSON.stringify(manifest),
    'The portable manifest does not match the exact publication and evidence.'
  )
  const key = createPublicKey({ key: Buffer.from(proof.publicKey, 'base64'), format: 'der', type: 'spki' })
  signatureValid(manifestBytes(manifest), signature, key)
  const id = manifestDigest(manifest, signature)
  requireValid(
    pins.manifest === undefined || pins.manifest === id,
    'This is not the expected exact disclosure.'
  )
  signatureValid(finishBytes(id, seal), envelopeSignature, key)
  return { proof, verified, envelope, id }
}

export async function verifyPortable(bytes: Uint8Array, pins: PortablePins = {}): Promise<PortableResult> {
  const { proof, verified, envelope, id } = readEnvelope(bytes, pins)
  const report: PortableReport = {
    state: 'local',
    matched: (Object.keys(optionalChecks) as OptionalCheck[]).filter((field) => pins[field] !== undefined),
    detail: 'Signed history verified locally. No portable time evidence.',
    rows: [],
  }
  const add = (label: string, value: string, level: Level = 'neutral') =>
    report.rows.push({ label, value, level })
  const events: PortableEvent[] = []
  const result = { proof, verified, report, events, shareSha256: digest(bytes) }
  // Compare optional expectations against authenticated values, never against
  // expectations provided by the share itself. A mismatch aborts verification.
  add('Signer and cutoff', 'Valid signatures through record #' + proof.through + '.', 'pass')
  if (report.matched.length)
    add(
      'Optional checks',
      'Matched ' + report.matched.map((field) => optionalChecks[field]).join(', ') + '.',
      'pass'
    )
  add(
    'Disclosure',
    verified.disclosed +
      ' disclosed · ' +
      verified.hidden +
      ' hidden · ' +
      verified.notes.length +
      (verified.notes.length === 1 ? ' signed note' : ' signed notes')
  )
  add('Recording gaps', String(verified.gaps.length), verified.gaps.length ? 'warn' : 'pass')
  if (verified.legacyThrough) add('Earlier records', 'Unsigned through #' + verified.legacyThrough, 'warn')
  if (!envelope || !id) return result
  report.manifest = id
  const repo = envelope.manifest.repository
  add('Exact disclosure', 'Signed manifest covers the disclosed history and checkpoint evidence.', 'pass')
  add('Manifest digest', id)
  const times = async (e: WitnessProof, hash: string) => {
    const out: { github?: number; freeTSA?: number } = {}
    if (e.github !== undefined) {
      requireValid(repo, 'GitHub proof has no repository identity.')
      const response = await checkGitHubBundle(e.github, 'pavua-v1-' + hash, repo)
      requireValid(
        response.repoId === repo.repoId &&
          response.ownerId === repo.ownerId &&
          response.fullName === repo.fullName,
        'Witness repository identity changed.'
      )
      out.github = response.time
    }
    if (e.tsa !== undefined) out.freeTSA = await checkFreeTSA(e.tsa.response, hash, e.tsa.nonce)
    for (const n of Object.values(out))
      requireValid(positive(n) && n < 8640000000000000, 'Invalid witness time.')
    return out
  }
  const stream = streamId(proof.journalId)
  let prior: Checkpoint | undefined,
    previous = ZERO,
    previousProof: WitnessProof | undefined
  let delayed = 0,
    retro = 0,
    branches = 0,
    gaps = 0,
    missing = 0,
    nGitHub = 0,
    nFree = 0,
    firstKind = ''
  let maxInterval = 0,
    unlinked = 0
  const lastTimes: { github?: number; freeTSA?: number } = {}
  for (const [i, point] of envelope.checkpoints.entries()) {
    const c = checkLink(point.doc, stream, i + 1, previous, verified.fingerprint, prior)
    requireValid(
      c.seq >= proof.first && c.seq <= proof.through && c.receipt === proof.rows[c.seq - proof.first].receipt,
      'Witness does not match the disclosed prefix.'
    )
    if (c.priorEvidence) {
      requireValid(previousProof, 'Missing previous witness.')
      const prev = previousProof
      const candidates = [
        ...(prev.github ? [{ github: prev.github }] : []),
        ...(prev.tsa ? [{ tsa: prev.tsa }] : []),
        { github: prev.github, tsa: prev.tsa },
      ]
      requireValid(
        candidates.some(
          (x) =>
            !!Object.keys(x).some((k) => (x as WitnessProof)[k as keyof WitnessProof]) &&
            digest(JSON.stringify(x)) === c.priorEvidence
        ),
        'A checkpoint refers to different prior evidence.'
      )
    }
    previous = digest(point.doc)
    previousProof = point.proof
    const stamps = await times(point.proof, previous)
    if (!i) {
      firstKind = c.kind
      if (proof.rows.slice(0, c.seq - proof.first + 1).some((row) => row.category === 'edit')) retro++
    } else if (!c.priorEvidence) unlinked++
    if (stamps.github) nGitHub++
    if (stamps.freeTSA) nFree++
    if (!stamps.github || !stamps.freeTSA) missing++
    const witnessed = Object.values(stamps)
    const late =
      c.delayed ||
      witnessed.some((t) => Math.abs(t - c.at) > 60000) ||
      (witnessed.length === 2 && Math.abs(witnessed[0] - witnessed[1]) > 60000)
    if (late) delayed++
    if (c.kind === 'retro' || c.kind === 'recovery') retro++
    if (c.kind === 'reconcile') branches++
    for (const provider of ['github', 'freeTSA'] as const) {
      const time = stamps[provider]
      if (time === undefined) continue
      const prevTime = lastTimes[provider]
      if (prevTime !== undefined) {
        const elapsed = time - prevTime
        const inactive =
          prior && ['pause', 'stop', 'idle'].includes(prior.kind) && ['start', 'resume'].includes(c.kind)
        if (!inactive) maxInterval = Math.max(maxInterval, elapsed)
        if ((!inactive && elapsed > 360000) || elapsed < -2000) gaps++
      }
      lastTimes[provider] = time
    }
    events.push({ index: c.index, seq: c.seq, kind: c.kind, ...stamps, delayed: late })
    prior = c
  }
  const seals = await times(envelope.seal, id),
    n = events.length
  const hasGit = !!(nGitHub || seals.github)
  if (hasGit && repo) {
    report.fullName = repo.fullName
    report.ownerId = repo.ownerId
    report.repoId = repo.repoId
    add(
      'GitHub identity',
      repo.fullName + ' · owner ' + repo.ownerId + ' · repository ' + repo.repoId,
      'pass'
    )
  }
  if (!hasGit && (pins.ownerId !== undefined || pins.repoId !== undefined))
    throw Error('No signed GitHub evidence for the supplied identity.')
  const anchored =
    !!prior && prior.seq === proof.through && (!!events.at(-1)?.github || !!events.at(-1)?.freeTSA)
  const hasTimes = !!(hasGit || nFree || seals.freeTSA)
  const dual = !!seals.github && !!seals.freeTSA
  const conflict = envelope.manifest.conflict || branches > 0
  add('GitHub checkpoints', nGitHub + ' of ' + n + ' attested', nGitHub && nGitHub === n ? 'pass' : 'warn')
  add('FreeTSA checkpoints', nFree + ' of ' + n + ' timestamped', nFree && nFree === n ? 'pass' : 'warn')
  add(
    'Cutoff coverage',
    anchored
      ? 'Time evidence for the selected endpoint #' + proof.through
      : 'No independent checkpoint at the selected endpoint.',
    anchored ? 'pass' : 'warn'
  )
  add(
    'Time coverage',
    n < 2
      ? 'Fewer than two checkpoints.'
      : Math.ceil(maxInterval / 1000) +
          ' s longest observed active interval · ' +
          delayed +
          ' late or clock differences · ' +
          gaps +
          ' interval warnings',
    n >= 2 && !delayed && !gaps && !missing ? 'pass' : 'warn'
  )
  if (unlinked)
    add('Witness links', unlinked + ' checkpoints were signed before an earlier receipt was bound.', 'warn')
  if (retro) add('Earlier coverage', retro + ' retrospective or recovery checkpoints.', 'warn')
  add(
    'Branches',
    conflict
      ? 'Conflict or reconciliation disclosed.'
      : 'Checks only the supplied branch. Other histories may exist.',
    conflict ? 'warn' : 'neutral'
  )
  const date = (t?: number) => (t ? new Date(t).toISOString() : 'No timestamp')
  add('GitHub export', date(seals.github), seals.github ? 'pass' : 'warn')
  add('FreeTSA export', date(seals.freeTSA), seals.freeTSA ? 'pass' : 'warn')
  const orderIssue = events.some(
    (event) =>
      (event.github && seals.github && event.github > seals.github + 2000) ||
      (event.freeTSA && seals.freeTSA && event.freeTSA > seals.freeTSA + 2000)
  )
  const mismatch = dual && Math.abs(seals.github! - seals.freeTSA!) > 60000
  if (orderIssue || mismatch)
    add('Export timing', 'Check the witness times. A delay or clock difference was detected.', 'warn')
  add(
    'Authorship',
    'Review the revisions, reversals, external changes and gaps. Time evidence cannot establish human authorship.'
  )
  // Coverage concerns the signed prefix and its witnesses. Independent
  // expectations narrow which disclosure the recipient is willing to accept.
  const complete =
    n >= 2 &&
    firstKind === 'start' &&
    anchored &&
    dual &&
    !missing &&
    !unlinked &&
    !gaps &&
    !delayed &&
    !retro &&
    !conflict &&
    !verified.legacyThrough &&
    !verified.gaps.length &&
    !orderIssue &&
    !mismatch
  if (conflict) {
    report.state = 'conflict'
    report.detail =
      'This signed disclosure reports conflicting or reconciled branches. Review the competing histories separately.'
  } else if (complete) {
    report.state = 'verified'
    report.detail = 'GitHub and FreeTSA verified offline through record #' + proof.through + '.'
  } else if (hasTimes) {
    report.state = 'partial'
    report.detail = 'Valid signed export with incomplete witness coverage. Review the checks below.'
  }
  return result
}
