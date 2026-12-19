import { EvidenceArchive } from './evidenceArchive'
import type { WitnessProof, EvidencePoint } from './portable'
import { type KeyObject } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { acquire, unlock } from './writerLock'
import { atomic, ensureFolder, plain } from './chain'
import { seal, unseal, fingerprint, opaqueName } from './secure'
import {
  checkLink,
  createCheckpoint,
  digest,
  parseCheckpoint,
  requiredMilestone,
  streamId,
  ZERO,
  type Checkpoint,
  type Reason,
} from './continuity'
import { type GitHubApi, type GitHubRepo, type GitHubWitness } from './githubApi'
import type { WitnessFeed } from './model'

export type Network = Pick<
  GitHubApi,
  'checkpointTips' | 'readCheckpoint' | 'readFork' | 'writeCheckpoint' | 'writeFork' | 'publish' | 'verify'
>
const minute = 60000
const tagOf = (doc: string) => 'pavua-v1-' + digest(doc)
export type End = { seq: number; receipt: string }
type Draft = End & {
  kind: Reason
  at: number
  milestone: boolean
  notes: string
  delayed: boolean
  fork: string
  dual?: boolean
  frozen?: boolean
  attempt?: string
  shareTag?: string
}
type Published = {
  dual?: boolean
  late?: boolean
  doc: string
  published?: string
  releaseId?: number
  committed: number
}
type State = {
  v: 1
  owner: string
  stream: string
  repoId: number
  history: Published[]
  pending: Draft[]
  noteHead: string
  noteSnapshot?: string
  conflict?: string
  branches: string[]
  exports: string[]
  receipts?: GitHubWitness[]
  lastAudit?: number
  acknowledged: string[]
  interrupted?: boolean
  proofJobs?: { id: string; exporting: boolean; github: boolean; tsa: boolean }[]
}
const empty = (stream: string, repoId: number): State => ({
  v: 1,
  owner: fingerprint(),
  repoId,
  stream,
  history: [],
  pending: [],
  noteHead: ZERO,
  branches: [],
  exports: [],
  acknowledged: [],
})
function matching(a: End, b: End) {
  return a.seq === b.seq && a.receipt === b.receipt
}
function previous<T>(a: T[]) {
  return a.at(-1)
}
function published(doc: string, w?: GitHubWitness): Published {
  return { doc, committed: Date.now(), ...(w ? { published: w.publishedAt, releaseId: w.releaseId } : {}) }
}

// Exclusive compare-and-replace. A competing VS Code window cannot silently
// overwrite a queued branch. Fail closed on stale state or an invalid seal.
export class EncryptedFile<T = State> {
  private revision?: string
  private file: string
  private domain: string
  constructor(directory: string, stream: string) {
    if (!path.isAbsolute(directory) || !/^[a-f0-9]{64}$/.test(stream)) throw Error('Unsafe witness location.')
    ensureFolder(directory)
    if (path.resolve(directory).toLowerCase() !== fs.realpathSync.native(directory).toLowerCase())
      throw Error('Redirected witness location.')
    this.file = path.join(directory, stream + '.pvc')
    this.domain = 'pavua/witness/v1/' + stream
  }
  private bytes() {
    if (!fs.lstatSync(this.file, { throwIfNoEntry: false })) return
    plain(this.file)
    if (fs.statSync(this.file).size > 128 * 1024 * 1024)
      throw Error('Witness queue exceeds its storage limit.')
    return fs.readFileSync(this.file)
  }
  load(): T | undefined {
    const data = this.bytes()
    this.revision = data && digest(data)
    return data ? JSON.parse(unseal(data, this.domain, true).toString('utf8')) : undefined
  }
  store(state: T) {
    const file = this.file + '.lock'
    const lock = acquire(file)
    try {
      const bytes = this.bytes()
      if ((bytes && digest(bytes)) !== this.revision)
        throw Error('Witness queue changed in another window. Reopen this project.')
      const data = seal(JSON.stringify(state), this.domain)
      if (data.length > 128 * 1024 * 1024) throw Error('Witness queue full. Local history is still recorded.')
      atomic(this.file, data)
      this.revision = digest(data)
    } finally {
      unlock(lock)
    }
  }
}
export class Ledger {
  readonly state: State
  readonly stream: string
  private latest?: End
  private lastActivity = 0
  private pendingSince?: number
  private count = 0
  private activeMs = 0
  private awake = false
  private fault = false
  private stopped = false
  private quiet = false
  private lastBoundary?: number
  get idle() {
    return !this.awake
  }
  get dirty() {
    return this.pendingSince !== undefined
  }
  get queued() {
    return this.state.pending.length + this.state.exports.length
  }
  get last(): Checkpoint | undefined {
    const tail = previous(this.state.history)
    return tail && parseCheckpoint(tail.doc)
  }
  constructor(
    readonly journalId: string,
    readonly repo: GitHubRepo,
    private device: KeyObject,
    private file: EncryptedFile,
    readonly now: () => number = Date.now
  ) {
    if (!/^[a-f0-9]{64}$/.test(journalId)) throw Error('Invalid journal identity.')
    this.stream = streamId(journalId)
    const state = (this.state = file.load() ?? empty(this.stream, repo.id))
    if (
      state.v !== 1 ||
      state.owner !== fingerprint() ||
      state.repoId !== repo.id ||
      state.stream !== this.stream
    )
      throw Error('Witness identity changed. Restore the original profile.')
    let prior: Checkpoint | undefined
    for (const [i, item] of state.history.entries()) {
      prior = checkLink(
        item.doc,
        this.stream,
        i + 1,
        i ? digest(state.history[i - 1].doc) : ZERO,
        state.owner,
        prior
      )
    }
    const end = previous(state.pending) ?? prior
    if (end) this.latest = { seq: end.seq, receipt: end.receipt }
    for (const pending of state.pending) pending.delayed = true
  }

  private archive?: EvidenceArchive
  enablePortable(directory: string) {
    this.check()
    if (this.archive) return
    this.archive = new EvidenceArchive(directory, this.stream)
    // Existing immutable releases can be recovered verbatim. Never send a
    // retroactive request to FreeTSA for a pre-upgrade checkpoint.
    let dirty = false
    const known = new Set(this.state.proofJobs?.map((j) => j.id))
    for (const item of this.state.history) {
      if (!item.releaseId) continue
      const id = digest(item.doc)
      if (known.has(id)) continue
      const saved = this.archive.read(id)
      if (saved.github && (!item.dual || saved.tsa)) continue
      ;(this.state.proofJobs ??= []).push({
        id,
        exporting: false,
        github: !!saved.github,
        tsa: !item.dual || !!saved.tsa,
      })
      dirty = true
    }
    if (dirty) this.save()
  }
  get portable() {
    return !!this.archive
  }
  get remaining() {
    return this.state.proofJobs?.length ?? 0
  }
  get providers() {
    const jobs = this.state.proofJobs ?? []
    return { github: jobs.filter((j) => !j.github).length, tsa: jobs.filter((j) => !j.tsa).length }
  }
  private addJob(id: string, exporting = false) {
    if (!this.archive) return
    const jobs = (this.state.proofJobs ??= [])
    if (jobs.some((j) => j.id === id)) return
    const saved = this.archive.read(id)
    if (!saved.github || !saved.tsa) jobs.push({ id, exporting, github: !!saved.github, tsa: !!saved.tsa })
  }
  queueExport(id: string) {
    this.check()
    if (!this.archive || this.state.conflict) throw Error('The witness queue is unavailable.')
    this.addJob(id, true)
    this.save()
  }
  freeze(through: number) {
    this.check()
    // Never bind the current tip when sharing an earlier cutoff. If an
    // existing checkpoint already covers this exact sequence, use it.
    if (this.archive && this.latest?.seq === through && !this.state.conflict) {
      const tail = previous(this.state.pending)?.attempt ?? previous(this.state.history)?.doc
      if (!tail || parseCheckpoint(tail).seq !== through) this.queue('share', this.now())
    }
  }
  evidence(through: number) {
    this.check()
    const points: EvidencePoint[] = []
    if (!this.archive) return points
    const all = [...this.state.history.map((p) => p.doc), ...this.state.pending.map((p) => p.attempt)]
    let size = 0
    for (const doc of all) {
      if (!doc) break
      const c = parseCheckpoint(doc)
      if (c.seq > through) break
      // Notes and other later actions may reuse the same record number.
      // Stop before an annotation-only observation at the cutoff.
      if (c.seq === through && c.kind === 'note') break
      const proof = this.archive.read(digest(doc))
      size += Buffer.byteLength(doc) + Buffer.byteLength(JSON.stringify(proof))
      if (size > 64 * 1024 * 1024 || points.length >= 16384)
        throw Error('Evidence exceeds the portable export limit.')
      points.push({ doc, proof })
      if (c.seq === through) break
    }
    return points
  }
  evidenceFor(id: string) {
    return this.archive?.read(id) ?? {}
  }
  // Jobs contain only commitment IDs. Evidence is validated before writing
  // and kept in individually authenticated files outside the queue.
  private complete(id: string, kind: 'github' | 'tsa', proof: WitnessProof) {
    this.check()
    if (!this.archive) throw Error('Missing witness evidence storage.')
    this.archive.save(id, kind, proof)
    const jobs = this.state.proofJobs ?? []
    const job = jobs.find((j) => j.id === id)
    if (!job) return
    job[kind] = true
    if (job.tsa && job.github) jobs.splice(jobs.indexOf(job), 1)
    this.save()
  }
  async receiveTimes(
    stamp: (hash: string, active: () => boolean) => Promise<{ response: string; nonce: string }>,
    active: () => boolean
  ) {
    this.check()
    if (!this.archive) return
    for (const job of [...(this.state.proofJobs ?? [])]) {
      if (!active() || this.state.conflict) return
      if (job.tsa) continue
      const { response, nonce } = this.archive.read(job.id).tsa ?? (await stamp(job.id, active))
      this.complete(job.id, 'tsa', { tsa: { response, nonce } })
    }
  }
  async receiveBundles(api: Pick<GitHubApi, 'verify' | 'publish' | 'attestation'>, active: () => boolean) {
    this.check()
    if (!this.archive) return
    const outstanding = new Set(this.state.pending.flatMap((p) => (p.attempt ? [digest(p.attempt)] : [])))
    const published = new Map(this.state.history.filter((p) => p.releaseId).map((p) => [digest(p.doc), p]))
    let issue: unknown
    let failures = 0
    for (const job of [...(this.state.proofJobs ?? [])]) {
      if (!active() || this.state.conflict) return
      if (job.github || outstanding.has(job.id)) continue
      if (!job.exporting && !published.has(job.id)) continue
      const tag = 'pavua-v1-' + job.id
      try {
        const existing = this.archive.read(job.id)
        if (existing.github) {
          this.complete(job.id, 'github', existing)
          continue
        }
        const w = job.exporting ? await api.publish(this.repo, tag) : await api.verify(this.repo, tag)
        const prior = published.get(job.id)
        if (prior && (w.releaseId !== prior.releaseId || w.publishedAt !== prior.published)) {
          this.conflict('Archived GitHub milestone identity changed.')
          throw Error('Archived GitHub milestone identity changed.')
        }
        if (!active()) return
        const github = await api.attestation(w)
        this.complete(job.id, 'github', { github })
      } catch (e) {
        issue = e
        if (this.state.conflict || this.fault || (e instanceof Error && 'retryAt' in e)) throw e
        // Keep a missing historical bundle from blocking fresh checkpoints.
        // Rotate failed requests behind other work and bound each retry burst.
        const jobs = this.state.proofJobs!
        const index = jobs.indexOf(job)
        if (index >= 0) {
          jobs.splice(index, 1)
          jobs.push(job)
          this.save()
        }
        if (++failures >= 3) break
      }
    }
    if (issue) throw issue
  }
  private prepareDrafts() {
    if (!this.archive) return
    const s = this.state
    let tail = previous(s.history)?.doc
    for (const [i, p] of s.pending.entries()) {
      if (!p.attempt) {
        const priorEvidence = tail && this.archive.reference(tail)
        p.attempt = createCheckpoint(
          {
            ...p,
            stream: this.stream,
            index: s.history.length + i + 1,
            prev: tail ? digest(tail) : ZERO,
            delayed: p.delayed || this.now() - p.at > 60000,
            ...(priorEvidence ? { priorEvidence } : {}),
          },
          this.device
        )
      }
      p.frozen = true
      tail = p.attempt
    }
    if (tail) this.addJob(digest(tail))
  }

  private check() {
    if (this.fault || this.state.owner !== fingerprint())
      throw Error('Witness queue unavailable. Reopen the original profile.')
  }
  private save() {
    this.check()
    try {
      this.file.store(this.state)
    } catch (e) {
      this.fault = true
      throw e
    }
  }
  private queue(
    kind: Reason,
    at: number,
    extra: { shareTag?: string; fork?: string; delayed?: boolean } = {}
  ) {
    if (!this.latest) return
    const milestone =
      !!this.archive ||
      requiredMilestone(kind) ||
      this.activeMs >= 30 * minute ||
      (!this.state.pending.length && !this.state.history.length)
    this.state.pending.push({
      ...this.latest,
      kind,
      at,
      notes: this.state.noteHead,
      ...(this.archive ? { dual: true } : {}),
      milestone,
      delayed: false,
      fork: ZERO,
      ...extra,
    })
    this.prepareDrafts()
    if (milestone) this.activeMs = 0
    this.count = 0
    this.pendingSince = undefined
    this.lastBoundary = at
    this.save()
  }
  // Existing history gets a retrospective anchor, never backdated live coverage.
  retrospective(end: End) {
    this.check()
    if (this.latest) {
      if (!matching(this.latest, end)) {
        if (end.seq <= this.latest.seq) {
          this.conflict('The local journal no longer matches its witnessed endpoint.')
          return
        }
        this.latest = { seq: end.seq, receipt: end.receipt }
        this.queue('recovery', this.now(), { delayed: true })
      }
      return
    }
    this.latest = { seq: end.seq, receipt: end.receipt }
    this.queue('retro', this.now())
  }
  accept(update: WitnessFeed) {
    this.check()
    if (update.journalId !== this.journalId) throw Error('Wrong journal stream.')
    if (update.prior) this.retrospective(update.prior)
    if (
      this.latest &&
      (update.seq < this.latest.seq || (update.seq === this.latest.seq && !matching(update, this.latest)))
    ) {
      this.conflict('A local sequence number was reused with different evidence.')
      return
    }
    const at = this.now()
    this.latest = { seq: update.seq, receipt: update.receipt }
    if (this.awake) this.activeMs += Math.max(0, Math.min(2 * minute, at - this.lastActivity))
    const wake = this.quiet && update.reason === 'activity'
    this.quiet = false
    this.lastActivity = at
    this.stopped = update.reason === 'pause' || update.reason === 'stop'
    this.awake = !this.stopped
    if (update.reason !== 'activity') {
      this.queue(update.reason, at, { delayed: update.reason === 'recovery' })
      return
    }
    if (wake && this.archive) {
      this.queue('resume', at)
      return
    }
    this.pendingSince ??= at
    this.count += update.edits
    if (this.count >= 500 || this.activeMs >= 30 * minute || at - this.pendingSince >= 5 * minute)
      this.queue('activity', at)
  }
  tick() {
    this.check()
    const at = this.now()
    if (!this.awake || this.stopped) return
    if (at - this.lastActivity >= 2 * minute) {
      this.awake = false
      this.quiet = true
      if (this.dirty || this.archive) this.queue('idle', at)
    } else if (this.pendingSince !== undefined && at - this.pendingSince >= 5 * minute)
      this.queue('activity', at)
  }
  note(snapshot: string) {
    this.check()
    // The keyed snapshot never leaves this device. Only the running opaque
    // commitment enters the main chain, including when a note is deleted.
    const hash = opaqueName('pavua/note-state/v1\0' + snapshot)
    if (this.state.noteSnapshot === hash || (!this.state.noteSnapshot && snapshot === '[]')) return
    this.state.noteSnapshot = hash
    this.state.noteHead = digest('pavua/note-chain/v1\0' + this.state.noteHead + hash)
    if (this.latest) this.queue('note', this.now())
    else this.save()
  }
  manual() {
    if (this.latest && (!this.lastBoundary || this.now() - this.lastBoundary >= 1000))
      this.queue('manual', this.now())
  }
  share(tag: string) {
    if (!/^pavua-v1-[0-9a-f]{64}$/.test(tag) || !this.latest) throw Error('No local witness for this share.')
    this.queue('share', this.now(), { shareTag: tag })
  }
  private conflict(msg: string) {
    this.state.conflict = msg
    this.save()
  }
  private async checkTail(api: Network) {
    const history = this.state.history
    const tail = previous(history)
    if (!tail) return
    const remote = await api.readCheckpoint(this.repo, this.stream, history.length)
    if (remote !== tail.doc) {
      this.conflict(remote ? 'The published chain changed.' : 'A previously published checkpoint is missing.')
      return false
    }
    const saved = [...history].reverse().find((x) => x.published)
    if (saved) await this.verifyAnchor(api, saved)
    return true
  }
  private async verifyAnchor(api: Network, item: Published) {
    const proof = await api.verify(this.repo, tagOf(item.doc))
    if (proof.publishedAt !== item.published || proof.releaseId !== item.releaseId) {
      this.conflict('GitHub milestone identity changed.')
      throw Error('GitHub milestone identity changed.')
    }
  }
  private sign(p: Draft, delayed: boolean) {
    const tail = previous(this.state.history)
    return createCheckpoint(
      {
        ...p,
        stream: this.stream,
        index: this.state.history.length + 1,
        prev: tail ? digest(tail.doc) : ZERO,
        delayed,
      },
      this.device
    )
  }
  private async preserveFork(api: Network, doc: string) {
    const c = parseCheckpoint(doc)
    const id = digest(doc)
    if (!this.state.branches.includes(doc)) {
      this.state.branches.push(doc)
      this.save()
    }
    await api.writeFork(this.repo, this.stream, c.index, id, doc)
  }
  async flush(api: Network, active: () => boolean = () => true) {
    this.check()
    const state = this.state
    if (state.conflict || !active()) return
    const pending = previous(state.pending)
    try {
      if (state.pending.length && (await this.checkTail(api)) === false) return
      while (state.pending.length && active() && !state.conflict) {
        this.check()
        const p = state.pending[0]
        const index = state.history.length + 1
        const late = p.delayed || this.now() - p.at > 60000
        // An interrupted POST might already have succeeded. Keep the original
        // signature if it is online. Otherwise sign the delayed observation.
        if (!p.frozen && p.attempt && late && !parseCheckpoint(p.attempt).delayed) {
          const found = await api.readCheckpoint(this.repo, this.stream, index)
          if (!found) p.attempt = undefined
        }
        if (!p.attempt) {
          p.attempt = this.sign(p, late)
          this.save()
        }
        if (!active()) return
        const doc = p.attempt
        const result = await api.writeCheckpoint(this.repo, this.stream, index, doc)
        if (!active()) return
        if (result === 'conflict') {
          await this.preserveFork(api, doc)
          this.conflict('A competing history occupies checkpoint ' + index + '. Both versions are preserved.')
          return
        }
        const w = p.milestone ? await api.publish(this.repo, tagOf(doc)) : undefined
        if (p.shareTag) state.exports.push(p.shareTag)
        const record = published(doc, w)
        if (p.dual && p.milestone) {
          record.dual = true
          record.late = !!(w && Math.abs(Date.parse(w.publishedAt) - p.at) > 60000)
        }
        state.history.push(record)
        state.pending.shift()
        this.save()
        if (p === pending) break
      }
      while (state.exports.length && active() && !state.conflict) {
        const witness = await api.publish(this.repo, state.exports[0])
        state.receipts = [witness, ...(state.receipts ?? []).filter((r) => r.tag !== witness.tag)].slice(
          0,
          100
        )
        state.exports.shift()
        this.save()
      }
    } catch (e) {
      for (const p of state.pending) p.delayed = true
      this.save()
      throw e
    }
  }
  private async checkExports(api: Network) {
    for (const confirmed of this.state.receipts ?? []) {
      const proof = await api.verify(this.repo, confirmed.tag)
      if (proof.releaseId !== confirmed.releaseId || proof.publishedAt !== confirmed.publishedAt) {
        this.conflict('GitHub export receipt changed. Preserve the original verification details.')
        throw Error('GitHub export receipt changed.')
      }
    }
  }
  async audit(api: Network) {
    this.check()
    const s = this.state
    const tips = await api.checkpointTips(this.repo, this.stream)
    if (
      tips.indices.length !== s.history.length ||
      tips.indices.some((n, i) => n !== i + 1) ||
      tips.forks.some((f) => !s.acknowledged.includes(f.digest))
    ) {
      this.conflict('Missing or additional checkpoints or a divergent branch. Inspect before reconciling.')
      return
    }
    for (const [i, item] of s.history.entries()) {
      const remote = await api.readCheckpoint(this.repo, this.stream, i + 1)
      if (remote !== item.doc) {
        this.conflict('Published checkpoint ' + (i + 1) + ' is missing or changed.')
        return
      }
      if (parseCheckpoint(item.doc).milestone) await this.verifyAnchor(api, item)
    }
    for (const id of s.acknowledged) {
      const fork = tips.forks.find((f) => f.digest === id)
      if (!fork || !(await api.readFork(this.repo, this.stream, fork.index, id))) {
        this.conflict('Missing acknowledged branch.')
        return
      }
    }
    await this.checkExports(api)
    s.lastAudit = this.now()
    this.save()
  }
  // Only a stopped, verified local journal can resume a reconciled stream.
  // Keep both copies. An incompatible journal must remain a separate history.
  async reconcile(api: Network, proof: { journalId: string; first: number; receipts: string[] }) {
    this.check()
    if (proof.journalId !== this.journalId || !proof.receipts.length)
      throw Error('Open the matching signed history.')
    const s = this.state
    await this.checkExports(api)
    const matches = (c: End) => proof.receipts[c.seq - proof.first] === c.receipt
    const tips = await api.checkpointTips(this.repo, this.stream)
    const seen: Published[] = []
    let prior: Checkpoint | undefined
    if (tips.indices.length < s.history.length) throw Error('Restore missing checkpoints before reconciling.')
    for (const [i, index] of tips.indices.entries()) {
      if (index !== i + 1) throw Error('Missing checkpoint. Reconciliation stopped.')
      const doc = await api.readCheckpoint(this.repo, this.stream, index)
      if (!doc || (s.history[i] && s.history[i].doc !== doc))
        throw Error('Previously confirmed history changed. No data was replaced.')
      const c = checkLink(doc, this.stream, index, i ? digest(seen[i - 1].doc) : ZERO, s.owner, prior)
      if (!matches(c))
        throw Error(
          'The remote branch has different recorded edits. Preserve both and reopen the matching journal before continuing.'
        )
      const w = c.milestone ? await api.verify(this.repo, tagOf(doc)) : undefined
      if (
        w &&
        s.history[i] &&
        (s.history[i].releaseId !== w.releaseId || s.history[i].published !== w.publishedAt)
      )
        throw Error('Milestone identity changed.')
      seen.push(s.history[i] ?? published(doc, w))
      prior = c
    }
    const pending = s.pending.slice()
    if (pending.some((item) => !matches(item)))
      throw Error('Local journal and queued branch differ. Restore the matching history.')
    const forks = new Set<string>()
    for (const f of tips.forks) {
      const doc = await api.readFork(this.repo, this.stream, f.index, f.digest)
      if (!doc || digest(doc) !== f.digest || f.index > seen.length)
        throw Error('Missing or invalid competing history.')
      checkLink(doc, this.stream, f.index, f.index === 1 ? ZERO : digest(seen[f.index - 2].doc), s.owner)
      if (!s.acknowledged.includes(f.digest)) forks.add(f.digest)
    }
    const first = pending[0]
    if (first && seen.length > s.history.length) {
      const doc = first.attempt ?? this.sign(first, true)
      if (seen[s.history.length].doc !== doc) {
        await this.preserveFork(api, doc)
        forks.add(digest(doc))
      }
    }
    if (s.acknowledged.some((id) => !tips.forks.some((x) => x.digest === id)))
      throw Error('A preserved branch has disappeared.')
    const end = { seq: proof.first + proof.receipts.length - 1, receipt: proof.receipts.at(-1)! }
    if (s.pending.length !== pending.length) throw Error('Witness queue changed. Stop recording and retry.')
    const noteHead = s.noteHead
    // Retain every queued item before adopting a matching remote prefix.
    // Re-attest the current state rather than pretending that a delayed local
    // checkpoint was observed by GitHub at its original time.
    if (pending.length) {
      const archive = JSON.stringify(pending)
      s.branches.push(archive)
      for (const p of pending) if (p.shareTag) s.exports.push(p.shareTag)
    }
    // The conflicting documents remain in the encrypted branch archive.
    // Retire jobs for abandoned requests rather than timestamping a fork
    // that was not adopted into the canonical chain.
    const adopted = new Set(seen.map((x) => digest(x.doc)))
    s.proofJobs = s.proofJobs?.filter((j) => j.exporting || adopted.has(j.id))
    s.history = seen
    s.pending = []
    this.latest = end
    s.conflict = undefined
    s.lastAudit = undefined
    s.noteHead = noteHead
    for (const fork of forks) {
      s.acknowledged.push(fork)
      this.queue('reconcile', this.now(), { fork, delayed: true })
    }
    if (!forks.size) this.queue('recovery', this.now(), { delayed: true })
  }
}
