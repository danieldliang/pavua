import { previous } from './compat'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto'

// Keys stay in the extension host and trusted, short-lived workers. A
// recipient only gets the SPKI public key. File and line formats are versioned.
const oldMagic = Buffer.from(previous.toUpperCase() + '\x00\x01', 'ascii')
const magic = Buffer.from('pavua\x00\x00\x02', 'ascii')
const oldPrefix = previous[0].toUpperCase() + previous.slice(1) + '.1.'
const prefix = 'pavua.2.'
const headerLength = magic.length + 16 + 12
const tagLength = 16
const context = previous + '/profile/v1/'
const checksum = (data: Buffer) => createHash('sha256').update(data).digest('hex')
type Keys = { root: Buffer; encryption: Buffer; names: Buffer; signer: KeyObject; id: string }
let keys: Keys | undefined
function decodeKey(secret: string) {
  const bytes = Buffer.from(secret, 'base64')
  if (bytes.length !== 32 || bytes.toString('base64') !== secret) throw Error('Invalid pavua profile key.')
  return bytes
}
function makeKeys(secret: string): Keys {
  const root = decodeKey(secret)
  const derive = (label: string) =>
    Buffer.from(hkdfSync('sha256', root, Buffer.from(context), Buffer.from(label), 32))
  const seed = derive('signing/ed25519')
  // RFC 8410 section 10.3, Ed25519 OneAsymmetricKey with a 32-byte seed.
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed])
  const signer = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  seed.fill(0)
  der.fill(0)
  const id = checksum(createPublicKey(signer).export({ format: 'der', type: 'spki' }))
  return { root, encryption: derive('records/aes-256-gcm'), names: derive('names/hmac-sha256'), signer, id }
}
function erase(k?: Keys) {
  k?.root.fill(0)
  k?.encryption.fill(0)
  k?.names.fill(0)
}
export function setSecret(secret?: string) {
  erase(keys)
  keys = undefined
  if (secret !== undefined) keys = makeKeys(secret)
}
export function hasSecret() {
  return !!keys
}
function unlocked() {
  if (!keys) throw Error('Encrypted pavua history is locked. Restore the matching recovery key.')
  return keys
}
export function workerSecret() {
  return keys?.root.toString('base64')
}
export function signingKey(): KeyObject {
  return unlocked().signer
}
export function fingerprint() {
  return unlocked().id
}
export function secretId(raw: string) {
  const candidate = makeKeys(raw)
  try {
    return candidate.id
  } finally {
    erase(candidate)
  }
}
export const newSecret = () => randomBytes(32).toString('base64')
export function opaqueName(id: string) {
  return keys ? createHmac('sha256', keys.names).update(id, 'utf8').digest('hex') : id
}
export function isSealed(data: Uint8Array) {
  const tag = Buffer.from(data.buffer, data.byteOffset, Math.min(data.length, magic.length))
  return tag.equals(magic) || tag.equals(oldMagic)
}
export function isSealedLine(line: string) {
  return line.startsWith(prefix) || line.startsWith(oldPrefix)
}
const failed = () => Error('pavua authentication failed. The key is wrong or protected data changed.')
function messageKey(header: Buffer) {
  return createHmac('sha256', unlocked().encryption)
    .update(header.subarray(0, magic.length + 16))
    .digest()
}
function aad(header: Buffer, domain: string) {
  if (!domain) throw Error('Missing pavua encryption context.')
  return Buffer.concat([header, Buffer.from(domain, 'utf8')])
}
// A fresh per-object subkey and random 96-bit GCM IV avoid shared counters
// across threads, disconnected drives, restores and interrupted writes.
export function seal(data: string | Uint8Array, domain: string): Buffer {
  const bytes =
    typeof data === 'string' ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (!keys) return bytes
  const header = Buffer.concat([magic, randomBytes(28)])
  const key = messageKey(header)
  try {
    const cipher = createCipheriv('aes-256-gcm', key, header.subarray(-12), { authTagLength: tagLength })
    cipher.setAAD(aad(header, domain))
    return Buffer.concat([header, cipher.update(bytes), cipher.final(), cipher.getAuthTag()])
  } finally {
    key.fill(0)
  }
}
export function unseal(data: Uint8Array, domain: string, required = false): Buffer {
  const raw = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (!isSealed(raw)) {
    if (required) throw failed()
    return raw
  }
  if (raw.length < headerLength + tagLength) throw failed()
  const header = raw.subarray(0, headerLength)
  const key = messageKey(header)
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, header.subarray(-12), { authTagLength: tagLength })
    cipher.setAAD(aad(header, domain))
    cipher.setAuthTag(raw.subarray(-tagLength))
    const body = cipher.update(raw.subarray(headerLength, -tagLength))
    try {
      cipher.final()
    } catch {
      body.fill(0)
      throw failed()
    }
    return body
  } finally {
    key.fill(0)
  }
}
export function sealLine(data: string, domain: string) {
  return keys ? prefix + seal(data, domain).toString('base64') : data
}
export function openLine(data: string, domain: string, required = false) {
  if (!isSealedLine(data)) {
    if (required) throw failed()
    return data
  }
  const legacy = data.startsWith(oldPrefix)
  const wire = data.slice(legacy ? oldPrefix.length : prefix.length)
  const bytes = Buffer.from(wire, 'base64')
  if (!bytes.subarray(0, magic.length).equals(legacy ? oldMagic : magic) || bytes.toString('base64') !== wire)
    throw failed()
  return unseal(bytes, domain, true).toString('utf8')
}

// The recovery file is deliberately not wrapped in its own key. Treat it as
// a credential. The fingerprint lets us detect damage before activating it.
export function recoveryDocument() {
  return (
    JSON.stringify(
      { format: 'pavua-recovery-v1', fingerprint: fingerprint(), secret: workerSecret()! },
      null,
      2
    ) + '\n'
  )
}
export function parseRecovery(data: string) {
  if (data.length > 2048) throw Error('Invalid recovery file size.')
  let value: unknown
  try {
    value = JSON.parse(data)
  } catch {
    throw Error('Invalid pavua recovery file.')
  }
  const r = value as { format?: unknown; fingerprint?: unknown; secret?: unknown }
  if (
    (r?.format !== 'pavua-recovery-v1' && r?.format !== previous + '-recovery-v1') ||
    typeof r.secret !== 'string' ||
    secretId(r.secret) !== r.fingerprint
  )
    throw Error('Invalid or damaged pavua recovery file.')
  return { secret: r.secret, fingerprint: r.fingerprint as string }
}
