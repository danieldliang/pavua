import { sign } from 'node:crypto'
import { digest } from './continuity'
import { signingKey, fingerprint } from './secure'
import {
  makeManifest,
  manifestBytes,
  manifestDigest,
  finishBytes,
  MAX_PORTABLE_BYTES,
  PORTABLE,
  type EvidencePoint,
  type EvidenceRepo,
  type WitnessProof,
  type PortableShare,
} from './portable'
import { verifyPublication, type Publication } from './publication'

export function preparePortable(
  bytes: Uint8Array,
  points: EvidencePoint[] = [],
  repository: EvidenceRepo | null = null,
  conflict = false
) {
  const publication: Publication = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes))
  const owner = fingerprint()
  verifyPublication(publication, { key: owner })
  if (digest(bytes) !== digest(JSON.stringify(publication))) throw Error('Export changed during preparation.')
  const manifest = makeManifest(publication, points, repository, conflict)
  const signature = sign(null, manifestBytes(manifest), signingKey()).toString('base64')
  const id = manifestDigest(manifest, signature)
  function finish(seal: WitnessProof = {}) {
    if (owner !== fingerprint()) throw Error('The signing profile changed. Start the export again.')
    const envelopeSignature = sign(null, finishBytes(id, seal), signingKey()).toString('base64')
    const result: PortableShare = {
      format: PORTABLE,
      publication,
      checkpoints: points,
      manifest,
      signature,
      seal,
      envelopeSignature,
    }
    const data = Buffer.from(JSON.stringify(result))
    if (data.length > MAX_PORTABLE_BYTES)
      throw Error(
        'This export exceeds the portable size limit. Select a shorter prefix or disclose fewer snapshots.'
      )
    return data
  }
  return { id, finish }
}
