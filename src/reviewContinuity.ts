import { checkLink, digest, streamId, ZERO, type Checkpoint } from './continuity'
import type { GitHubApi, GitHubRepo } from './githubApi'
import { sameRepository } from './githubWitness'

// Only the host constructs this from a locally verified publication. Never
// accept signer pins, event receipts, or an endpoint from a webview message.
export type ReviewProof = {
  journalId: string
  first: number
  through: number
  fingerprint: string
  receipts: string[]
  signerPinned: boolean
  receiptPinned: boolean
  gaps: number
  hidden: number
  shareTag: string
  notes: number
}
export type ReviewPolicy = { maxMinutes: number; maxOfflineMinutes: number; strict: boolean }
export type ContinuityReport = {
  state: 'verified' | 'partial' | 'conflict' | 'unavailable'
  detail: string
  rows: { label: string; value: string; level: 'pass' | 'warn' | 'fail' | 'neutral' }[]
}
type Api = Pick<GitHubApi, 'checkpointTips' | 'readCheckpoint' | 'verify' | 'readFork'>
type Row = ContinuityReport['rows'][number]
const defaults: ReviewPolicy = { maxMinutes: 35, maxOfflineMinutes: 0, strict: false }
const hex = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const count = (n: number) => Number.isSafeInteger(n) && n >= 0
const minutes = (ms: number) => String(Math.ceil(ms / 6000) / 10) + ' min'
const failed = 'The selected history could not be checked completely against GitHub.'
class Interrupted extends Error {
  constructor(
    readonly state: 'conflict' | 'unavailable',
    message: string
  ) {
    super(message)
  }
}
function conflict(message: string): never {
  throw new Interrupted('conflict', message)
}
function unavailable(message: string): never {
  throw new Interrupted('unavailable', message)
}

function valid(proof: ReviewProof, policy: ReviewPolicy) {
  return (
    proof &&
    hex(proof.journalId) &&
    proof.journalId !== ZERO &&
    hex(proof.fingerprint) &&
    count(proof.first) &&
    proof.first > 0 &&
    count(proof.through) &&
    Array.isArray(proof.receipts) &&
    proof.receipts.length > 0 &&
    proof.receipts.length <= 100000 &&
    proof.receipts.length === proof.through - proof.first + 1 &&
    proof.receipts.every((r) => hex(r) && r !== ZERO) &&
    typeof proof.signerPinned === 'boolean' &&
    typeof proof.receiptPinned === 'boolean' &&
    count(proof.gaps) &&
    count(proof.hidden) &&
    count(proof.notes) &&
    proof.hidden <= proof.receipts.length &&
    proof.gaps <= proof.receipts.length &&
    typeof proof.shareTag === 'string' &&
    /^pavua-v1-[a-f0-9]{64}$/.test(proof.shareTag) &&
    policy &&
    typeof policy.strict === 'boolean' &&
    Number.isFinite(policy.maxMinutes) &&
    policy.maxMinutes > 0 &&
    Number.isFinite(policy.maxOfflineMinutes) &&
    policy.maxOfflineMinutes >= 0
  )
}

// Use GitHub publication times for interval checks. Local clocks cannot
// establish the duration of an outage. The preceding witnessed boundary
// gives a conservative outer bound for a delayed batch, if one exists.
class Timing {
  milestones = 0
  delayed = 0
  clockDifferences = 0
  maxActive = 0
  maxOffline = 0
  private last?: number
  private inactive = false
  private lastSeq = 0
  private live?: number
  private pending = false
  record(c: Checkpoint, published?: number) {
    // A commit can arrive before an outage holds up the release. An
    // unsigned local clock can weaken a claim, never strengthen it.
    const difference = published !== undefined && Math.abs(published - c.at) > 60000
    if (difference && !c.delayed) this.clockDifferences++
    if (c.delayed || difference) {
      this.delayed++
      this.pending = true
    }
    if (published === undefined) {
      if (c.kind === 'activity') this.inactive = false
      return
    }
    this.milestones++
    if (this.last !== undefined) {
      if (published < this.last) conflict('GitHub milestone times are out of order.')
      const resumed = c.kind === 'resume' || c.kind === 'start'
      if (!this.inactive || (!resumed && c.seq !== this.lastSeq))
        this.maxActive = Math.max(this.maxActive, published - this.last)
    }
    if (this.pending) {
      this.maxOffline = Math.max(this.maxOffline, this.live === undefined ? Infinity : published - this.live)
      this.pending = false
    }
    if (!c.delayed && !difference) this.live = published
    this.last = published
    // Only an independently witnessed boundary can justify excluding
    // paused time. An ordinary idle commit has no trusted wall clock.
    this.inactive =
      ['stop', 'pause', 'idle'].includes(c.kind) ||
      (this.inactive && c.seq === this.lastSeq && c.kind !== 'start' && c.kind !== 'resume')
    this.lastSeq = c.seq
  }
  get unbounded() {
    return this.pending || !Number.isFinite(this.maxOffline)
  }
}

export async function reviewContinuity(
  api: Api,
  repo: GitHubRepo,
  proof: ReviewProof,
  policy: ReviewPolicy = defaults
): Promise<ContinuityReport> {
  const rows: ContinuityReport['rows'] = []
  const add = (label: string, value: string, level: Row['level']) => {
    rows.push({ label, value, level })
  }
  if (
    !valid(proof, policy) ||
    !repo ||
    repo.private !== true ||
    typeof repo.fullName !== 'string' ||
    !repo.fullName.endsWith('/pavua-witness')
  )
    return {
      state: 'unavailable',
      detail: 'Choose a validated private witness repository, signed share and valid review policy.',
      rows,
    }
  const stream = streamId(proof.journalId)
  const pinned = proof.signerPinned && proof.receiptPinned
  add(
    'Author key',
    proof.signerPinned ? 'Matches the expected signing key' : 'No independent fingerprint',
    proof.signerPinned ? 'pass' : 'warn'
  )
  add(
    'Signed endpoint',
    proof.receiptPinned ? 'Matches the expected receipt' : 'No independent receipt',
    proof.receiptPinned ? 'pass' : 'warn'
  )
  add('Disclosure', proof.hidden + ' hidden records · ' + proof.notes + ' signed notes', 'neutral')
  add('Recording gaps', String(proof.gaps), proof.gaps ? (policy.strict ? 'fail' : 'warn') : 'pass')
  add('File comparison', 'Use Compare file to check the candidate bytes separately.', 'neutral')
  add(
    'Authorship',
    'Review revisions, external edits and gaps together. Signatures alone cannot establish human authorship.',
    'neutral'
  )
  // Each lookup rechecks the repository on either side of a content read.
  // Bound both network use and waiting time. Never certify a sampled chain.
  let budget = 280
  const deadline = Date.now() + 120000
  function charge() {
    if (--budget < 0 || Date.now() >= deadline)
      unavailable('Review limit reached before every required checkpoint could be checked.')
  }
  async function anchor(tag: string) {
    charge()
    const release = await api.verify(repo, tag)
    if (
      !release ||
      release.tag !== tag ||
      !sameRepository(repo, release.repo) ||
      !Number.isSafeInteger(release.releaseId) ||
      release.releaseId < 1 ||
      !Number.isFinite(Date.parse(release.publishedAt))
    )
      conflict('GitHub returned a different release identity.')
    return Date.parse(release.publishedAt)
  }
  let exact = false
  try {
    try {
      const at = await anchor(proof.shareTag)
      exact = true
      add('Exact export', 'GitHub release · ' + new Date(at).toISOString(), 'pass')
    } catch (e) {
      if (e instanceof Interrupted) throw e
      add(
        'Exact export',
        'No matching immutable release could be confirmed.',
        policy.strict ? 'fail' : 'warn'
      )
    }
    const tips = await api.checkpointTips(repo, stream)
    if (tips.indices.length + tips.forks.length > 100000)
      unavailable('The repository contains too many checkpoint entries for this review.')
    const ordered = tips.indices.slice().sort((a, b) => a - b)
    const timing = new Timing()
    const docs: string[] = []
    const checkpoints: Checkpoint[] = []
    const devices = new Set<string>()
    const reconciled = new Set<string>()
    let endpoint = false,
      retro = 0,
      recoveries = 0
    let prior: Checkpoint | undefined
    for (const index of ordered) {
      if (index !== docs.length + 1) conflict('A required checkpoint position is missing or repeated.')
      charge()
      const document = await api.readCheckpoint(repo, stream, index)
      if (!document) conflict('A listed checkpoint is missing from GitHub.')
      let c: Checkpoint
      try {
        c = checkLink(document, stream, index, prior ? digest(docs.at(-1)!) : ZERO, proof.fingerprint, prior)
      } catch {
        conflict('A checkpoint signature, author, sequence or predecessor differs.')
      }
      // The file is a prefix. Never include information beyond its scope in
      // the report or require a later document to verify the selected end.
      if (c.seq > proof.through) break
      if (c.seq < proof.first || proof.receipts[c.seq - proof.first] !== c.receipt)
        conflict('A witnessed receipt disagrees with the signed history.')
      let at: number | undefined
      if (c.milestone) {
        try {
          at = await anchor('pavua-v1-' + digest(document))
        } catch (e) {
          if (e instanceof Interrupted) throw e
          unavailable('A required immutable milestone is missing or unavailable.')
        }
      }
      if (c.kind === 'retro') retro++
      if (c.kind === 'recovery') recoveries++
      if (c.kind === 'reconcile') {
        if (reconciled.has(c.fork)) conflict('A reconciliation repeats the same fork.')
        reconciled.add(c.fork)
      }
      timing.record(c, at)
      devices.add(c.device)
      docs.push(document)
      checkpoints.push(c)
      prior = c
      if (c.seq === proof.through && c.milestone) {
        endpoint = true
        // A reconciliation can be independently witnessed later at the very
        // same signed journal position. Do not follow unrelated later work.
        if (!tips.forks.some((f) => f.index <= index && !reconciled.has(f.digest))) break
      }
    }
    add(
      'Checkpoint links',
      docs.length + ' linked · ' + timing.milestones + ' immutable milestones',
      docs.length ? 'pass' : 'warn'
    )
    add(
      'Device certificates',
      devices.size + ' distinct device keys under this signer',
      devices.size ? 'pass' : 'neutral'
    )
    add(
      'Cutoff coverage',
      endpoint
        ? 'Milestone matches the exact signed record'
        : 'No independent milestone at the selected endpoint.',
      endpoint ? 'pass' : policy.strict ? 'fail' : 'warn'
    )
    const branches = new Set<string>()
    for (const fork of tips.forks) {
      if (fork.index > docs.length) continue
      if (!count(fork.index) || fork.index === 0 || !hex(fork.digest) || branches.has(fork.digest))
        conflict('Invalid or duplicate branch evidence.')
      charge()
      const text = await api.readFork(repo, stream, fork.index, fork.digest)
      if (!text || digest(text) !== fork.digest || docs[fork.index - 1] === text)
        conflict('Fork evidence is missing or inconsistent.')
      const prev = fork.index === 1 ? ZERO : digest(docs[fork.index - 2])
      try {
        checkLink(text, stream, fork.index, prev, proof.fingerprint, checkpoints[fork.index - 2])
      } catch {
        conflict('A fork has an inconsistent signature, author, position or predecessor.')
      }
      branches.add(fork.digest)
      if (!reconciled.has(fork.digest)) conflict('An unresolved fork affects this prefix.')
      const merge = checkpoints.find((c) => c.kind === 'reconcile' && c.fork === fork.digest)
      if (!merge || merge.index < fork.index) conflict('A reconciliation precedes the preserved fork.')
    }
    if (reconciled.size !== branches.size) conflict('A reconciliation has no matching preserved branch.')
    add(
      'Branch history',
      branches.size ? branches.size + ' reconciled divergences' : 'No conflicting branch reported in scope.',
      branches.size ? 'warn' : docs.length ? 'pass' : 'neutral'
    )
    const activeExceeded = timing.maxActive > policy.maxMinutes * 60000
    const offlineExceeded = timing.unbounded || timing.maxOffline > policy.maxOfflineMinutes * 60000
    add(
      'Active milestone spacing',
      timing.milestones < 2 ? 'Fewer than two time anchors' : minutes(timing.maxActive) + ' maximum observed',
      activeExceeded ? (policy.strict ? 'fail' : 'warn') : timing.milestones < 2 ? 'neutral' : 'pass'
    )
    add(
      'Delayed publication',
      !timing.delayed
        ? 'No checkpoints marked delayed.'
        : timing.delayed +
            ' delayed · ' +
            (timing.unbounded ? 'duration unbounded' : minutes(timing.maxOffline) + ' outer bound'),
      !timing.delayed ? 'neutral' : policy.strict && offlineExceeded ? 'fail' : 'warn'
    )
    if (timing.clockDifferences)
      add(
        'Clock comparison',
        timing.clockDifferences +
          ' milestones differ from the reported time by over a minute. Possible late upload or local clock error.',
        'warn'
      )
    const legacy = proof.first > 1
    if (legacy || retro || recoveries)
      add(
        'Earlier coverage',
        [
          legacy ? 'Unsigned earlier records' : '',
          retro ? 'Retrospective baseline' : '',
          recoveries ? 'Recovered recording' : '',
        ]
          .filter(Boolean)
          .join(' · '),
        'warn'
      )
    const deficient =
      !exact ||
      !endpoint ||
      timing.milestones < 2 ||
      checkpoints[0]?.kind !== 'start' ||
      !pinned ||
      proof.gaps > 0 ||
      legacy ||
      retro > 0 ||
      recoveries > 0 ||
      branches.size > 0
    const strictFailed = policy.strict && (deficient || activeExceeded || offlineExceeded)
    add(
      'Review mode',
      policy.strict
        ? 'Strict · ' +
            policy.maxMinutes +
            ' min between active milestones · ' +
            policy.maxOfflineMinutes +
            ' min offline allowance'
        : 'Standard · publication times apply only to observed milestones.',
      strictFailed ? 'fail' : 'neutral'
    )
    const partial = deficient || strictFailed || timing.delayed > 0 || activeExceeded
    return {
      state: partial ? 'partial' : 'verified',
      detail: strictFailed
        ? 'Strict review requirements were not met.'
        : partial
          ? 'Only part of the requested evidence could be confirmed.'
          : 'GitHub matches this exact share and the linked checkpoints through its endpoint.',
      rows,
    }
  } catch (e) {
    const state = e instanceof Interrupted ? e.state : 'unavailable'
    const detail = e instanceof Interrupted ? e.message : failed
    add('Continuity', detail, 'fail')
    return { state, detail, rows }
  }
}
