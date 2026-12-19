// The shared verification modules use this subset of node:crypto.
// Never import private-key operations or a signing implementation into the reader.
import { Buffer } from 'buffer'
import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'

export function createHash(algorithm) {
  if (algorithm !== 'sha256') throw Error('Unsupported digest algorithm.')
  const hash = sha256.create()
  return {
    update(value) {
      hash.update(typeof value === 'string' ? Buffer.from(value) : value)
      return this
    },
    digest(encoding) {
      const result = Buffer.from(hash.digest())
      return encoding ? result.toString(encoding) : result
    },
  }
}
export function createPublicKey({ key, format, type }) {
  const der = Buffer.from(key)
  if (
    format !== 'der' ||
    type !== 'spki' ||
    der.length !== 44 ||
    der.subarray(0, 12).toString('hex') !== '302a300506032b6570032100'
  )
    throw Error('Expected an Ed25519 verification key.')
  return { asymmetricKeyType: 'ed25519', export: () => Buffer.from(der) }
}
export function verify(algorithm, message, key, signature) {
  if (algorithm !== null || key.asymmetricKeyType !== 'ed25519')
    throw Error('Unsupported signature algorithm.')
  return ed25519.verify(
    new Uint8Array(signature),
    new Uint8Array(message),
    new Uint8Array(key.export().subarray(12)),
    { zip215: false }
  )
}
function unavailable() {
  throw Error('Signing is unavailable in the offline reader.')
}
export { unavailable as randomBytes, unavailable as sign }
