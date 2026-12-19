import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { signingKey } from './secure'
export const ZERO = '0'.repeat(64)
const kinds = [
  'start',
  'activity',
  'pause',
  'resume',
  'stop',
  'recovery',
  'retro',
  'idle',
  'share',
  'note',
  'manual',
  'reconcile',
] as const
export type Reason = (typeof kinds)[number]
export interface CheckpointFields {
  stream: string
  index: number
  prev: string
  seq: number
  receipt: string
  notes: string
  at: number
  kind: Reason
  milestone: boolean
  delayed: boolean
  fork: string
  priorEvidence?: string
}
export interface Checkpoint extends CheckpointFields {
  v: 1
  author: string
  device: string
  certificate: string
  signature: string
}
export const digest = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
export const streamId = (journalId: string) => digest('pavua/stream/v1\0' + journalId)
export const deviceId = (key: KeyObject) =>
  digest(createPublicKey(key).export({ format: 'der', type: 'spki' }))
const isHex = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const positive = (n: number) => Number.isSafeInteger(n) && n > 0
export const requiredMilestone = (kind: Reason) => !['activity', 'idle', 'note'].includes(kind)
function fields(c: CheckpointFields) {
  if (
    ![c.stream, c.prev, c.receipt, c.notes, c.fork].every(isHex) ||
    !positive(c.index) ||
    !positive(c.seq) ||
    !positive(c.at) ||
    c.at > 8640000000000000 ||
    !kinds.includes(c.kind) ||
    typeof c.milestone !== 'boolean' ||
    typeof c.delayed !== 'boolean' ||
    (c.index === 1) !== (c.prev === ZERO) ||
    (c.priorEvidence !== undefined &&
      (!isHex(c.priorEvidence) || c.priorEvidence === ZERO || c.index === 1)) ||
    c.receipt === ZERO ||
    c.stream === ZERO ||
    (c.kind === 'reconcile') !== (c.fork !== ZERO) ||
    ((requiredMilestone(c.kind) || c.index === 1) && !c.milestone)
  )
    throw Error('Invalid checkpoint fields.')
  return {
    v: 1 as const,
    stream: c.stream,
    index: c.index,
    prev: c.prev,
    seq: c.seq,
    receipt: c.receipt,
    notes: c.notes,
    at: c.at,
    kind: c.kind,
    milestone: c.milestone,
    delayed: c.delayed,
    fork: c.fork,
    ...(c.priorEvidence ? { priorEvidence: c.priorEvidence } : {}),
  }
}
const encode = (key: KeyObject) =>
  createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64')
function decode(input: string, size: number) {
  if (typeof input !== 'string' || input.length > 100) throw Error('Invalid checkpoint key or signature.')
  const raw = Buffer.from(input, 'base64')
  if (raw.length !== size || raw.toString('base64') !== input) throw Error('Invalid checkpoint encoding.')
  return raw
}
function publicKey(input: string) {
  const raw = decode(input, 44)
  const key = createPublicKey({ key: raw, format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(raw))
    throw Error('Invalid device certificate.')
  return key
}
const message = (scope: string, data: object) =>
  Buffer.from('pavua/' + scope + '/v1\0' + JSON.stringify(data))
export function createCheckpoint(input: CheckpointFields, device: KeyObject) {
  const root = signingKey()
  const cert = { author: encode(root), device: encode(device) }
  const certificate = sign(null, message('device', cert), root).toString('base64')
  const row = { ...fields(input), ...cert, certificate }
  return JSON.stringify({
    ...row,
    signature: sign(null, message('checkpoint', row), device).toString('base64'),
  })
}
export function parseCheckpoint(document: string): Checkpoint {
  if (typeof document !== 'string' || document.length > 2048) throw Error('Unexpected checkpoint size.')
  const c: Checkpoint = JSON.parse(document)
  if (!c || c.v !== 1) throw Error('Unsupported checkpoint version.')
  const cert = { author: c.author, device: c.device }
  const row = { ...fields(c), ...cert, certificate: c.certificate }
  if (
    document !== JSON.stringify({ ...row, signature: c.signature }) ||
    !verify(null, message('device', cert), publicKey(c.author), decode(c.certificate, 64)) ||
    !verify(null, message('checkpoint', row), publicKey(c.device), decode(c.signature, 64))
  )
    throw Error('Invalid checkpoint signature, device certificate or format.')
  return c
}
export const authorId = (c: Checkpoint) => digest(decode(c.author, 44))
export const deviceFingerprint = (c: Checkpoint) => digest(decode(c.device, 44))
export function checkLink(
  document: string,
  stream: string,
  index: number,
  prev: string,
  author: string,
  prior?: Checkpoint
) {
  const c = parseCheckpoint(document)
  if (
    c.stream !== stream ||
    c.index !== index ||
    c.prev !== prev ||
    authorId(c) !== author ||
    (prior && (c.seq < prior.seq || (c.seq === prior.seq && c.receipt !== prior.receipt)))
  )
    throw Error('Conflicting checkpoint, author or predecessor.')
  return c
}
