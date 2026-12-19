import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import { createCheckpoint, streamId, digest, ZERO, type CheckpointFields } from '../src/continuity'
import { reviewContinuity, type ReviewProof, type ContinuityReport } from '../src/reviewContinuity'
import { newSecret, setSecret, fingerprint } from '../src/secure'
import type { GitHubApi, GitHubRepo } from '../src/githubApi'

const repo = { id: 97, ownerId: 12, private: true, fullName: 'Example/pavua-witness' }
const strict = { maxMinutes: 35, maxOfflineMinutes: 0, strict: true }
const start = Date.UTC(2026, 9, 5, 12)
const minute = 60000
const stamp = (doc: string) => 'pavua-v1-' + digest(doc)
const row = (report: ContinuityReport, label: string) => report.rows.find((r) => r.label === label)

function fixture(t: TestContext) {
  setSecret(newSecret())
  t.after(() => setSecret())
  const device = generateKeyPairSync('ed25519').privateKey
  const journalId = digest('journal')
  const stream = streamId(journalId)
  const shareTag = stamp('verified synthetic share')
  const proof: ReviewProof = {
    journalId,
    first: 1,
    through: 4,
    fingerprint: fingerprint(),
    receipts: [1, 2, 3, 4].map((n) => digest('row ' + n)),
    signerPinned: true,
    receiptPinned: true,
    gaps: 0,
    hidden: 1,
    notes: 2,
    shareTag,
  }
  const chain: string[] = []
  const forks: Array<{ index: number; digest: string; doc: string }> = []
  const published = new Map([[shareTag, start + 15 * minute]])
  const queries: number[] = []
  const checks: string[] = []
  const api: Pick<GitHubApi, 'verify' | 'readCheckpoint' | 'readFork' | 'checkpointTips'> = {
    verify: async (_repo: GitHubRepo, tag: string) => {
      checks.push(tag)
      const at = published.get(tag)
      if (!at) throw Error('hidden failure')
      return { repo, releaseId: checks.length, tag, publishedAt: new Date(at).toISOString(), url: '' }
    },
    checkpointTips: async () => ({
      indices: chain.map((_, i) => i + 1),
      forks: forks.map(({ index, digest }) => ({ index, digest })),
    }),
    readCheckpoint: async (_, s, index) => {
      assert.equal(s, stream)
      queries.push(index)
      return chain[index - 1]
    },
    readFork: async (_, s, index, id) => {
      assert.equal(s, stream)
      return forks.find((f) => f.index === index && f.digest === id)?.doc
    },
  }
  const fields = (index: number, seq: number, extra: Partial<CheckpointFields>): CheckpointFields => ({
    stream,
    index,
    seq,
    prev: index === 1 ? ZERO : digest(chain[index - 2]),
    receipt: proof.receipts[seq - proof.first] || digest('later'),
    notes: ZERO,
    kind: index === 1 ? 'start' : 'activity',
    milestone: true,
    at: start + index,
    delayed: false,
    fork: ZERO,
    ...extra,
  })
  function push(seq: number, extra: Partial<CheckpointFields> = {}, when = chain.length * 5, key = device) {
    const row = fields(chain.length + 1, seq, { at: start + when * minute, ...extra })
    const doc = createCheckpoint(row, key)
    chain.push(doc)
    if (row.milestone) published.set(stamp(doc), start + when * minute)
    return doc
  }
  function fork(index: number, seq: number, extra: Partial<CheckpointFields> = {}) {
    const doc = createCheckpoint(fields(index, seq, { notes: digest('fork'), ...extra }), device)
    const id = digest(doc)
    forks.push({ index, digest: id, doc })
    return id
  }
  return { api, proof, push, chain, published, queries, checks, fork, forks }
}

test('review verifies each milestone and exact share, devices, receipt links, redaction and scope', async (t) => {
  const { api, proof, push, queries, checks } = fixture(t)
  const first = push(1)
  push(2, { milestone: false })
  const device = generateKeyPairSync('ed25519').privateKey
  const last = push(4, { kind: 'share', notes: digest('notes') }, 10, device)
  push(92155, { kind: 'stop' })
  const report = await reviewContinuity(api, repo, proof, strict)
  assert.equal(report.state, 'verified')
  assert.deepEqual(queries, [1, 2, 3])
  assert.deepEqual(checks, [proof.shareTag, stamp(first), stamp(last)])
  assert.match(row(report, 'Device certificates')!.value, /2 distinct/)
  assert.equal(row(report, 'Disclosure')?.level, 'neutral')
  assert.equal(row(report, 'File comparison')?.level, 'neutral')
  assert.equal(row(report, 'Authorship')?.level, 'neutral')
  assert.ok(!JSON.stringify(report).includes('92155'))
})

test('a valid exact export alone does not prove continuous coverage for the historical tail', async (t) => {
  const { api, proof, push, checks } = fixture(t)
  push(1)
  push(2)
  const later = push(72390)
  const report = await reviewContinuity(api, repo, proof)
  assert.equal(report.state, 'partial')
  assert.equal(row(report, 'Exact export')?.level, 'pass')
  assert.equal(row(report, 'Cutoff coverage')?.level, 'warn')
  assert.ok(!checks.includes(stamp(later)))
  assert.ok(!JSON.stringify(report).includes('72390'))
})

test('missing independent pins, delayed evidence, gaps and retrospective starts withhold a full verdict', async (t) => {
  const { api, proof, push, published } = fixture(t)
  push(1)
  push(4, { kind: 'share' })
  for (const change of [{ gaps: 1 }, { signerPinned: false }, { receiptPinned: false }]) {
    const report = await reviewContinuity(api, repo, { ...proof, ...change }, strict)
    assert.equal(report.state, 'partial')
    assert.equal(row(report, 'Review mode')?.level, 'fail')
  }
  published.delete(proof.shareTag)
  assert.equal((await reviewContinuity(api, repo, proof)).state, 'partial')
  const f = fixture(t)
  f.push(1, { kind: 'retro' })
  f.push(4, { kind: 'recovery', delayed: true })
  const backfill = await reviewContinuity(f.api, repo, f.proof)
  assert.equal(backfill.state, 'partial')
  assert.match(row(backfill, 'Earlier coverage')!.value, /Retrospective.*Recovered/)
})

test('strict review checks server time, a conservative offline bound, and anchored inactive periods', async (t) => {
  const { api, proof, push, published } = fixture(t)
  push(1)
  push(2, { milestone: false, delayed: true })
  const end = push(4, { kind: 'share' }, 9)
  const report = await reviewContinuity(api, repo, proof, strict)
  assert.equal(report.state, 'partial')
  assert.equal(row(report, 'Delayed publication')?.level, 'fail')
  assert.match(row(report, 'Delayed publication')!.value, /9 min/)
  const tolerant = await reviewContinuity(api, repo, proof, { ...strict, maxOfflineMinutes: 10 })
  assert.equal(row(tolerant, 'Delayed publication')?.level, 'warn')
  published.set(stamp(end), start + 38 * minute)
  const long = await reviewContinuity(api, repo, proof, strict)
  assert.equal(row(long, 'Active milestone spacing')?.level, 'fail')
  const paused = fixture(t)
  paused.push(1)
  paused.push(2, { kind: 'pause' }, 8)
  paused.push(3, { kind: 'resume' }, 480)
  paused.push(4, { kind: 'share' }, 500)
  const result = await reviewContinuity(paused.api, repo, paused.proof, strict)
  assert.match(row(result, 'Active milestone spacing')!.value, /20 min/)
  assert.equal(result.state, 'verified')
})

test('missing and malformed links, changed signed receipts and clock inversions are independently rejected', async (t) => {
  const f = fixture(t)
  f.push(1)
  const last = f.push(4)
  const missing = { ...f.api, checkpointTips: async () => ({ indices: [1, 3], forks: [] }) }
  const absent = { ...f.api, readCheckpoint: async () => undefined }
  for (const api of [missing, absent]) {
    assert.equal((await reviewContinuity(api, repo, f.proof)).state, 'conflict')
  }
  f.published.delete(stamp(last))
  assert.equal((await reviewContinuity(f.api, repo, f.proof)).state, 'unavailable')
  f.published.set(stamp(last), start - minute)
  assert.equal((await reviewContinuity(f.api, repo, f.proof)).state, 'conflict')
  f.published.set(stamp(last), start + minute)
  const wrong = { ...f.proof, receipts: f.proof.receipts.map((r, i) => (i === 3 ? digest('other') : r)) }
  assert.equal((await reviewContinuity(f.api, repo, wrong)).state, 'conflict')
  f.chain[1] = last + ' '
  assert.equal((await reviewContinuity(f.api, repo, f.proof)).state, 'conflict')
  const changed = fixture(t)
  changed.push(1)
  changed.push(4, { prev: digest('bad predecessor') })
  assert.equal((await reviewContinuity(changed.api, repo, changed.proof)).state, 'conflict')
})

test('fork conflict persists until a signed reconciliation at the same cutoff references preserved branch evidence', async (t) => {
  const { api, proof, push, fork, forks } = fixture(t)
  push(1)
  push(4, { kind: 'share' })
  const id = fork(2, 4)
  assert.equal((await reviewContinuity(api, repo, proof)).state, 'conflict')
  push(4, { kind: 'reconcile', fork: id, delayed: true })
  const reconciled = await reviewContinuity(api, repo, proof)
  assert.equal(reconciled.state, 'partial')
  assert.match(row(reconciled, 'Branch history')!.value, /reconciled/)
  forks[0].doc += ' '
  assert.equal((await reviewContinuity(api, repo, proof)).state, 'conflict')
})

test('invalid policy, failed connection and inaccessible milestone never produce verified status or leak errors', async (t) => {
  const { api, proof, push } = fixture(t)
  push(1)
  push(4)
  const unreachable = {
    ...api,
    checkpointTips: async () => {
      throw Error('sensitive transport data')
    },
  }
  const report = await reviewContinuity(unreachable, repo, proof, strict)
  assert.equal(report.state, 'unavailable')
  assert.ok(!JSON.stringify(report).includes('sensitive'))
  assert.equal(
    (await reviewContinuity(api, repo, proof, { ...strict, maxMinutes: NaN })).state,
    'unavailable'
  )
  assert.equal((await reviewContinuity(api, { ...repo, private: false }, proof)).state, 'unavailable')
  assert.equal((await reviewContinuity(api, repo, { ...proof, receipts: [] })).state, 'unavailable')
})

test('a late release with an on-time checkpoint flag is surfaced as a delay or clock difference', async (t) => {
  const { api, proof, push } = fixture(t)
  push(1)
  push(4, { kind: 'share', at: start + minute }, 8)
  const report = await reviewContinuity(api, repo, proof, strict)
  assert.equal(report.state, 'partial')
  assert.equal(row(report, 'Clock comparison')?.level, 'warn')
  assert.equal(row(report, 'Delayed publication')?.level, 'fail')
})
