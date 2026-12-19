// Public, read-only interface. No recording, file access, network, profile or
// caller-defined trust store. Only authenticated results return proof data.
import { verifyPortable, type PortablePins } from './portable'
import { verificationReport, verifierVersion } from './verificationReport'
export { verifierVersion, verificationReport }
export { MAX_PORTABLE_BYTES } from './portable'
export { MAX_SNAPSHOT_BYTES, MAX_PUBLICATION_BYTES } from './publication'

export async function inspectEvidence(bytes: Uint8Array, expectations: PortablePins = {}) {
  const fields = ['key', 'receipt', 'manifest', 'ownerId', 'repoId', 'files']
  if (
    !(bytes instanceof Uint8Array) ||
    !expectations ||
    typeof expectations !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(expectations)) ||
    Object.keys(expectations).some((name) => !fields.includes(name))
  )
    throw Error('Invalid verifier inputs.')
  return verifyPortable(bytes, { ...expectations })
}

export async function verifyEvidence(bytes: Uint8Array, expectations: PortablePins = {}) {
  const resultPromise = inspectEvidence(bytes, expectations)
  const files = Object.keys(expectations?.files ?? {})
  const result = await resultPromise
  return {
    verificationReport: verificationReport(
      result,
      files.map((path) => ({ path, matches: true }))
    ),
    publication: result.proof,
    files: result.verified.files,
  }
}
