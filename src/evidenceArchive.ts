import * as fs from 'node:fs'
import * as path from 'node:path'
import { atomic, ensureFolder, plain } from './chain'
import { fingerprint, opaqueName, seal, unseal } from './secure'
import { digest } from './continuity'
import type { WitnessProof } from './portable'
import { acquire, unlock } from './writerLock'

// Each validated receipt is durable independently of the other provider.
// A different digest, stream, profile or provider cannot open the file.
export class EvidenceArchive {
  private directory: string
  private owner = fingerprint()
  constructor(
    root: string,
    private stream: string
  ) {
    if (!path.isAbsolute(root) || !/^[0-9a-f]{64}$/.test(stream)) throw Error('Invalid evidence store.')
    this.directory = path.join(root, 'proofs', opaqueName(stream))
    ensureFolder(this.directory)
    this.guard()
  }
  private guard() {
    if (
      this.owner !== fingerprint() ||
      fs.realpathSync.native(this.directory).toLowerCase() !== path.resolve(this.directory).toLowerCase()
    )
      throw Error('Witness evidence location or signing identity changed.')
  }
  private location(id: string, name: 'github' | 'tsa') {
    this.guard()
    if (!/^[0-9a-f]{64}$/.test(id)) throw Error('Invalid proof ID.')
    const domain = 'pavua/evidence/v1/' + this.stream + '/' + name + '/' + id
    return { domain, file: path.join(this.directory, opaqueName(domain) + '.pve') }
  }
  private get(id: string, name: 'github' | 'tsa') {
    const { file, domain } = this.location(id, name)
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return
    plain(file)
    if (fs.statSync(file).size > 512 * 1024) throw Error('Oversized witness receipt.')
    return JSON.parse(unseal(fs.readFileSync(file), domain, true).toString('utf8'))
  }
  read(id: string): WitnessProof {
    const github = this.get(id, 'github')
    const tsa = this.get(id, 'tsa')
    return { ...(github ? { github } : {}), ...(tsa ? { tsa } : {}) }
  }
  reference(doc: string) {
    const proofs = this.read(digest(doc))
    if (proofs.github || proofs.tsa) return digest(JSON.stringify(proofs))
  }
  save(id: string, provider: 'github' | 'tsa', proof: WitnessProof) {
    const { file, domain } = this.location(id, provider)
    const value = proof[provider]
    if (!value) throw Error('Missing witness receipt.')
    const lock = acquire(file + '.lock')
    try {
      // Idempotent after a crash between the receipt write and journal update.
      if (this.get(id, provider)) return
      const bytes = seal(JSON.stringify(value), domain)
      if (bytes.byteLength > 512 * 1024) throw Error('Witness proof too large.')
      atomic(file, bytes)
    } finally {
      unlock(lock)
    }
  }
}
