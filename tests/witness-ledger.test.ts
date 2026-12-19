import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { test, type TestContext } from 'node:test'
import { digest, parseCheckpoint, streamId, ZERO } from '../src/continuity'
import type { GitHubWitness } from '../src/githubApi'
import type { WitnessFeed } from '../src/model'
import { isSealed, newSecret, setSecret } from '../src/secure'
import { EncryptedFile, Ledger, type Network } from '../src/witnessLedger'

const minute = 60_000
const journalId = digest('synthetic journal')
const stream = streamId(journalId)
const repo = { id: 111, ownerId: 222, fullName: 'fixture/pavua-witness', private: true }
const receipt = (seq: number) => digest('receipt-' + seq)
const proof = (last: number) => ({
  journalId,
  first: 1,
  receipts: Array.from({ length: last }, (_, i) => receipt(i + 1)),
})

// Exercise the real local queue and signatures. The remote is a single in-memory
// stream with create-only checkpoint files and idempotent releases.
function fixture(t: TestContext) {
  const base = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'witness-ledger-'))
  const secret = newSecret()
  setSecret(secret)
  t.after(() => {
    setSecret()
    assert.equal(path.dirname(root), base)
    assert.ok(path.basename(root).startsWith('witness-ledger-'))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  let time = Date.UTC(2026, 11, 18)
  const now = () => time
  const advance = (ms: number) => {
    time += ms
  }
  const device = generateKeyPairSync('ed25519').privateKey
  const open = (directory = root, key = device) =>
    new Ledger(journalId, repo, key, new EncryptedFile(directory, stream), now)
  const ledger = open()
  const feed = (seq: number, reason: WitnessFeed['reason'] = 'activity', edits = 1) => {
    ledger.accept({ journalId, seq, receipt: receipt(seq), reason, edits })
  }
  const docs = new Map<number, string>()
  const forks = new Map<string, string>()
  const releases = new Map<string, GitHubWitness>()
  const api: Network = {
    async checkpointTips() {
      return {
        indices: [...docs.keys()].sort((a, b) => a - b),
        forks: [...forks].map(([digest, doc]) => ({ index: parseCheckpoint(doc).index, digest })),
      }
    },
    async readCheckpoint(_repo, _stream, index) {
      return docs.get(index)
    },
    async readFork(_repo, _stream, _index, id) {
      return forks.get(id)
    },
    async writeCheckpoint(destination, id, index, doc) {
      assert.deepEqual(destination, repo)
      assert.equal(id, stream)
      const c = parseCheckpoint(doc)
      assert.equal(c.stream, id)
      assert.equal(c.index, index)
      if (docs.has(index)) return docs.get(index) === doc ? 'existing' : 'conflict'
      docs.set(index, doc)
      return 'created'
    },
    async writeFork(_repo, _stream, index, id, doc) {
      assert.equal(parseCheckpoint(doc).index, index)
      assert.equal(digest(doc), id)
      forks.set(id, doc)
    },
    async publish(destination, tag) {
      assert.deepEqual(destination, repo)
      assert.match(tag, /^pavua-v1-[a-f0-9]{64}$/)
      if (!releases.has(tag))
        releases.set(tag, {
          repo,
          tag,
          releaseId: releases.size + 1,
          publishedAt: new Date(now()).toISOString(),
          url: 'https://example.invalid/' + tag,
        })
      return releases.get(tag)!
    },
    async verify(_repo, tag) {
      const release = releases.get(tag)
      assert.ok(release, 'missing release')
      return release
    },
  }
  return { root, secret, open, ledger, advance, now, feed, api, docs, forks, releases }
}

test('the 500th edit and five-minute timer each flush once at their exact boundary', async (t) => {
  const { ledger, feed, advance, api, releases } = fixture(t)
  feed(1, 'start')
  feed(2, 'activity', 499)
  assert.equal(ledger.queued, 1)
  feed(3)
  assert.equal(ledger.queued, 2)
  feed(4)
  for (let i = 1; i <= 4; i++) {
    advance(minute)
    feed(4 + i)
  }
  advance(minute - 1)
  ledger.tick()
  assert.equal(ledger.queued, 2)
  advance(1)
  ledger.tick()
  ledger.tick()
  assert.equal(ledger.dirty, false)
  assert.deepEqual(
    ledger.state.pending.map((p) => [p.kind, p.seq, p.milestone]),
    [
      ['start', 1, true],
      ['activity', 3, false],
      ['activity', 8, false],
    ]
  )
  await ledger.flush(api)
  assert.equal(releases.size, 1)
  assert.equal(ledger.queued, 0)
})

test('only active time counts toward a thirty-minute milestone', async (t) => {
  const { ledger, feed, advance, api, releases } = fixture(t)
  feed(1, 'start')
  feed(2)
  advance(2 * minute - 1)
  ledger.tick()
  assert.equal(ledger.idle, false)
  advance(1)
  ledger.tick()
  assert.equal(ledger.idle, true)
  assert.equal(ledger.state.pending.at(-1)?.kind, 'idle')
  advance(180 * minute)
  ledger.tick()
  assert.equal(ledger.queued, 2)
  feed(3)
  for (let i = 1; i < 30; i++) {
    advance(minute)
    feed(3 + i)
  }
  assert.equal(ledger.state.pending.filter((x) => x.milestone).length, 1)
  advance(minute)
  feed(33)
  assert.equal(ledger.state.pending.at(-1)?.milestone, true)
  assert.equal(ledger.state.pending.at(-1)?.seq, 33)
  await ledger.flush(api)
  assert.equal(releases.size, 2)
})

test('retrospective coverage, recording transitions, manual and share boundaries are milestones', async (t) => {
  const { ledger, api, advance, feed, releases } = fixture(t)
  ledger.retrospective({ seq: 1, receipt: receipt(1) })
  feed(2, 'start')
  feed(3, 'pause')
  assert.equal(ledger.idle, true)
  feed(4, 'resume')
  assert.equal(ledger.idle, false)
  advance(minute)
  ledger.manual()
  const tag = 'pavua-v1-' + digest('synthetic export')
  ledger.share(tag)
  feed(5, 'stop')
  assert.equal(ledger.idle, true)
  await ledger.flush(api)
  const checks = ledger.state.history.map((h) => parseCheckpoint(h.doc))
  assert.deepEqual(
    checks.map((c) => c.kind),
    ['retro', 'start', 'pause', 'resume', 'manual', 'share', 'stop']
  )
  assert.ok(checks.every((c) => c.milestone))
  assert.equal(releases.size, checks.length + 1)
  assert.ok(releases.has(tag))
})

test('disk encryption and remote commitments keep private notes, local identifiers and credentials out of sight', async (t) => {
  const { ledger, root, secret, feed, api, docs, releases, open } = fixture(t)
  feed(1, 'start')
  const text = 'private-note-and-file-name.code'
  const note = JSON.stringify([{ text }])
  ledger.note(note)
  ledger.note(note)
  ledger.note('[]')
  assert.equal(ledger.queued, 3)
  const file = path.join(root, stream + '.pvc')
  const queued = fs.readFileSync(file)
  assert.ok(isSealed(queued))
  for (const value of [text, secret, receipt(1), journalId, ledger.state.noteHead])
    assert.equal(queued.includes(value), false)
  await ledger.flush(api)
  const checkpoints = [...docs.values()].map(parseCheckpoint)
  assert.equal(checkpoints[0].notes, ZERO)
  assert.notEqual(checkpoints[1].notes, ZERO)
  assert.notEqual(checkpoints[2].notes, checkpoints[1].notes)
  assert.notEqual(checkpoints[2].notes, ZERO)
  const sent = JSON.stringify([...docs.values(), ...releases.keys()])
  for (const value of [text, root, secret, journalId, ledger.state.noteSnapshot!])
    assert.equal(sent.includes(value), false)
  const bytes = fs.readFileSync(file)
  assert.ok(isSealed(bytes))
  assert.equal(bytes.includes(docs.get(1)!), false)
  bytes[bytes.length - 1] ^= 1
  fs.writeFileSync(file, bytes)
  assert.throws(() => open())
})

test('a failed upload survives restart, is marked delayed and precedes recovery of later edits', async (t) => {
  const { ledger, open, feed, advance, api, docs } = fixture(t)
  feed(1, 'start')
  await assert.rejects(
    ledger.flush({
      ...api,
      async writeCheckpoint() {
        throw Error('offline')
      },
    }),
    /offline/
  )
  assert.equal(docs.size, 0)
  advance(3 * minute)
  const resumed = open()
  resumed.retrospective({ seq: 2, receipt: receipt(2) })
  assert.equal(resumed.queued, 2)
  await resumed.flush(api)
  const before = parseCheckpoint(docs.get(1)!)
  const after = parseCheckpoint(docs.get(2)!)
  assert.equal(before.delayed, true)
  assert.equal(after.delayed, true)
  assert.equal(after.kind, 'recovery')
  assert.equal(after.prev, digest(docs.get(1)!))
  await resumed.audit(api)
  assert.equal(resumed.state.conflict, undefined)
  assert.equal(open().queued, 0)
})

test('interruption after a successful write or release resends the exact document without duplicates', async (t) => {
  const { ledger, open, feed, advance, api, docs, releases } = fixture(t)
  feed(1, 'start')
  await assert.rejects(
    ledger.flush({
      ...api,
      async writeCheckpoint(...args) {
        await api.writeCheckpoint(...args)
        throw Error('lost response')
      },
    }),
    /lost response/
  )
  const original = docs.get(1)!
  advance(5 * minute)
  await assert.rejects(
    open().flush({
      ...api,
      async publish(...args) {
        await api.publish(...args)
        throw Error('release timeout')
      },
    }),
    /release timeout/
  )
  assert.equal(releases.size, 1)
  advance(5 * minute)
  const resumed = open()
  await resumed.flush(api)
  await resumed.flush(api)
  assert.equal(docs.size, 1)
  assert.equal(releases.size, 1)
  assert.equal(resumed.state.history[0].doc, original)
  assert.equal(resumed.last?.delayed, false)
  assert.equal(resumed.state.conflict, undefined)
  assert.equal(resumed.queued, 0)
})

test('disabling witnessing during upload stops later writes and preserves the queue', async (t) => {
  const { ledger, open, feed, api, docs, releases } = fixture(t)
  feed(1, 'start')
  let enabled = true
  await ledger.flush(
    {
      ...api,
      async writeCheckpoint(...args) {
        const response = await api.writeCheckpoint(...args)
        feed(2, 'stop')
        enabled = false
        return response
      },
    },
    () => enabled
  )
  assert.equal(releases.size, 0)
  assert.equal(docs.size, 1)
  assert.equal(ledger.queued, 2)
  const resumed = open()
  await resumed.flush(api)
  assert.equal(resumed.queued, 0)
  assert.equal(releases.size, 2)
  assert.equal(resumed.last?.kind, 'stop')
  assert.equal(resumed.last?.delayed, true)
})

test('an interrupted export retries its own digest without recreating the checkpoint', async (t) => {
  const { ledger, open, feed, api, docs, releases } = fixture(t)
  feed(1, 'start')
  const tag = 'pavua-v1-' + digest('offline export')
  ledger.share(tag)
  await assert.rejects(
    ledger.flush({
      ...api,
      async publish(destination, value) {
        if (value === tag) throw Error('export interrupted')
        return api.publish(destination, value)
      },
    }),
    /export interrupted/
  )
  assert.equal(ledger.queued, 1)
  assert.equal(docs.size, 2)
  assert.equal(releases.size, 2)
  const resumed = open()
  await resumed.flush(api)
  assert.equal(resumed.queued, 0)
  assert.equal(docs.size, 2)
  assert.equal(releases.size, 3)
  assert.ok(releases.has(tag))
  assert.deepEqual(open().state.receipts, [releases.get(tag)])
  releases.set(tag, { ...releases.get(tag)!, releaseId: 89143 })
  await assert.rejects(resumed.audit(api), /export receipt changed/)
  await assert.rejects(resumed.reconcile(api, proof(1)), /export receipt changed/)
})

test('only explicit reconciliation can continue a matching prefix and both branches remain available', async (t) => {
  const { ledger, root, open, feed, api, docs, forks } = fixture(t)
  const other = open(path.join(root, 'device-b'), generateKeyPairSync('ed25519').privateKey)
  other.retrospective({ seq: 1, receipt: receipt(1) })
  await other.flush(api)
  const original = docs.get(1)!
  feed(1, 'start')
  feed(2, 'stop')
  await ledger.flush(api)
  assert.ok(ledger.state.conflict)
  assert.equal(ledger.queued, 2)
  assert.equal(forks.size, 1)
  const [id] = forks.keys()
  const paused = open()
  await paused.flush(api)
  assert.equal(docs.size, 1)
  const wrong = proof(2)
  wrong.receipts[0] = digest('different')
  await assert.rejects(paused.reconcile(api, wrong))
  assert.ok(paused.state.conflict)
  assert.equal(paused.queued, 2)
  await paused.reconcile(api, proof(2))
  await paused.flush(api)
  assert.equal(docs.get(1), original)
  assert.equal(forks.size, 1)
  assert.equal(paused.last?.fork, id)
  assert.equal(paused.last?.kind, 'reconcile')
  assert.equal(paused.last?.delayed, true)
  assert.equal(paused.last?.seq, 2)
  await paused.audit(api)
  assert.equal(paused.state.conflict, undefined)
  forks.delete(id)
  await paused.audit(api)
  assert.ok(paused.state.conflict)
  await assert.rejects(paused.reconcile(api, proof(2)))
})

test('audit blocks missing documents and changed milestone timestamps, including during reconciliation', async (t) => {
  const { ledger, feed, api, docs, releases } = fixture(t)
  feed(1, 'start')
  await ledger.flush(api)
  const original = docs.get(1)!
  docs.delete(1)
  await ledger.audit(api)
  assert.ok(ledger.state.conflict)
  await assert.rejects(ledger.reconcile(api, proof(1)))
  docs.set(1, original)
  const [release] = releases.values()
  releases.set(release.tag, {
    ...release,
    publishedAt: new Date(Date.parse(release.publishedAt) + minute).toISOString(),
  })
  await assert.rejects(ledger.audit(api))
  await assert.rejects(ledger.reconcile(api, proof(1)))
  assert.ok(ledger.state.conflict)
  assert.equal(ledger.state.history[0].published, release.publishedAt)
})

test('stale writers and changed profiles cannot overwrite the encrypted queue', (t) => {
  const { ledger, open, feed } = fixture(t)
  const stale = open()
  feed(1, 'start')
  assert.throws(() => stale.retrospective({ seq: 2, receipt: receipt(2) }), /another window/)
  assert.equal(open().state.pending[0].receipt, receipt(1))
  setSecret(newSecret())
  assert.throws(() => open())
  assert.throws(() => ledger.tick())
})

test('only an abandoned process lock can be recovered after interruption', (t) => {
  const { root, feed, open } = fixture(t)
  const lock = path.join(root, stream + '.pvc.lock')
  const writer = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  assert.equal(writer.status, 0)
  fs.writeFileSync(lock, String(writer.pid))
  feed(1, 'start')
  assert.equal(open().queued, 1)
  assert.equal(fs.existsSync(lock), false)
  fs.writeFileSync(lock, String(process.pid))
  assert.throws(() => feed(2, 'pause'), /writer is already open/)
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
  assert.equal(open().queued, 1)
})

test('a disabled project cannot start another fork upload after a conflict response', async (t) => {
  const { feed, ledger, api, forks } = fixture(t)
  feed(1, 'start')
  let enabled = true
  await ledger.flush(
    {
      ...api,
      async writeCheckpoint() {
        enabled = false
        return 'conflict'
      },
    },
    () => enabled
  )
  assert.equal(forks.size, 0)
  assert.equal(ledger.queued, 1)
})

test('portable proof jobs survive an outage without changing the signed document or isolating the other witness', async (t) => {
  const { root, feed, ledger, api, open, docs, advance } = fixture(t)
  ledger.enablePortable(root)
  feed(1, 'start')
  const original = ledger.state.pending[0].attempt!
  const token = { response: 'synthetic RFC3161 response', nonce: '55'.repeat(16) }
  const valid = () => true
  await ledger.receiveTimes(async (hash) => {
    assert.equal(hash, digest(original))
    return token
  }, valid)
  await assert.rejects(
    ledger.flush({
      ...api,
      async writeCheckpoint() {
        throw Error('unreachable')
      },
    }),
    /unreachable/
  )
  assert.deepEqual(ledger.providers, { github: 1, tsa: 0 })
  advance(121000)
  const restarted = open()
  restarted.enablePortable(root)
  assert.deepEqual(restarted.evidence(1), [{ doc: original, proof: { tsa: token } }])
  await restarted.receiveTimes(async () => {
    throw Error('Duplicate timestamp')
  }, valid)
  await restarted.flush(api)
  assert.equal(docs.get(1), original)
  await restarted.receiveBundles(
    {
      ...api,
      async attestation(w) {
        assert.equal(w.tag, 'pavua-v1-' + digest(original))
        return 'proof-1'
      },
    },
    valid
  )
  assert.equal(restarted.remaining, 0)
  const reopened = open()
  reopened.enablePortable(root)
  const first = reopened.evidence(1)[0]
  assert.equal(first.proof.github, 'proof-1')
  assert.equal(reopened.remaining, 0)
  reopened.accept({ journalId, seq: 2, receipt: receipt(2), reason: 'activity', edits: 500 })
  const next = parseCheckpoint(reopened.state.pending[0].attempt!)
  assert.equal(next.priorEvidence, digest(JSON.stringify(first.proof)))
  assert.ok(next.milestone)
  const proofDir = path.join(root, 'proofs')
  const items = fs
    .readdirSync(proofDir, { recursive: true, encoding: 'utf8' })
    .filter((n) => n.endsWith('.pve'))
  assert.equal(items.length, 2)
  for (const name of items) {
    const bytes = fs.readFileSync(path.join(proofDir, name))
    assert.ok(isSealed(bytes) && !bytes.includes(token.response) && !bytes.includes('proof-1'))
  }
})

test('deferred FreeTSA request retries when GitHub evidence is already archived', async (t) => {
  const { root, feed, ledger, api, open } = fixture(t)
  ledger.enablePortable(root)
  feed(1, 'start')
  const valid = () => true
  await assert.rejects(
    ledger.receiveTimes(async () => {
      throw Error('tsa down')
    }, valid),
    /tsa down/
  )
  await ledger.flush(api)
  await ledger.receiveBundles(
    {
      ...api,
      async attestation() {
        return 'proof-1'
      },
    },
    valid
  )
  assert.deepEqual(ledger.providers, { github: 0, tsa: 1 })
  const recovered = open()
  recovered.enablePortable(root)
  const stamp = async () => ({ nonce: '45'.repeat(16), response: 'time' })
  await recovered.receiveTimes(stamp, () => false)
  assert.equal(recovered.remaining, 1)
  await recovered.receiveTimes(stamp, valid)
  assert.equal(recovered.remaining, 0)
  assert.equal(recovered.evidence(1)[0].proof.tsa?.response, 'time')
  recovered.queueExport(digest('manifest'))
  await recovered.receiveTimes(stamp, valid)
  await recovered.receiveBundles(
    {
      ...api,
      async attestation() {
        return 'manifest-bundle'
      },
    },
    valid
  )
  assert.equal(recovered.evidenceFor(digest('manifest')).github, 'manifest-bundle')
  assert.equal(recovered.remaining, 0)
})
test('earlier portable exports omit the current tip and later same-record notes', (t) => {
  const { root, feed, ledger } = fixture(t)
  ledger.enablePortable(root)
  feed(1, 'start')
  feed(2)
  ledger.freeze(2)
  ledger.note('private draft')
  feed(3, 'stop')
  const count = ledger.queued
  ledger.freeze(2)
  assert.equal(ledger.queued, count)
  const points = ledger.evidence(2).map((p) => parseCheckpoint(p.doc))
  assert.deepEqual(
    points.map((p) => p.kind),
    ['start', 'share']
  )
  assert.equal(points.at(-1)?.seq, 2)
  assert.equal(ledger.evidence(1).length, 1)
  assert.equal(ledger.evidence(3).length, 4)
})

test('upgrade recovers an older release bundle without backdating a FreeTSA request', async (t) => {
  const { root, feed, ledger, api, open } = fixture(t)
  feed(1, 'start')
  feed(2, 'activity', 500)
  await ledger.flush(api)
  const next = open()
  next.enablePortable(root)
  assert.deepEqual(next.providers, { github: 1, tsa: 0 })
  await next.receiveTimes(
    async () => {
      throw Error('Retroactive timestamp')
    },
    () => true
  )
  await next.receiveBundles(
    {
      ...api,
      async attestation() {
        return 'original-receipt'
      },
    },
    () => true
  )
  assert.deepEqual(
    next.evidence(2).map((p) => p.proof),
    [{ github: 'original-receipt' }, {}]
  )
  assert.equal(next.remaining, 0)
})

test('portable recording creates explicit idle and return anchors without inventing a request on every tick', (t) => {
  const { root, feed, ledger, advance } = fixture(t)
  ledger.enablePortable(root)
  feed(1, 'start')
  feed(2)
  advance(120000)
  ledger.tick()
  ledger.tick()
  advance(35 * minute)
  feed(3)
  assert.deepEqual(
    ledger.state.pending.map((p) => p.kind),
    ['start', 'idle', 'resume']
  )
  assert.ok(ledger.state.pending.every((p) => p.milestone && p.frozen))
})

test('an unsent 0.9 milestone stays GitHub-only when a new portable draft freezes it', async (t) => {
  const { root, feed, ledger, api, open } = fixture(t)
  feed(1, 'start')
  ledger.enablePortable(root)
  feed(2, 'stop')
  assert.equal(ledger.providers.tsa, 1)
  await ledger.flush(api)
  const reopened = open()
  reopened.enablePortable(root)
  assert.deepEqual(reopened.providers, { github: 2, tsa: 1 })
  const requested: string[] = []
  await reopened.receiveTimes(
    async (id) => {
      requested.push(id)
      return { nonce: '45'.repeat(16), response: 'live-only' }
    },
    () => true
  )
  assert.deepEqual(requested, [digest(reopened.state.history[1].doc)])
})

test('a missing release bundle does not block retrieval for later checkpoints', async (t) => {
  const { root, feed, ledger, api } = fixture(t)
  ledger.enablePortable(root)
  feed(1, 'start')
  feed(2, 'stop')
  await ledger.flush(api)
  await assert.rejects(
    ledger.receiveBundles(
      {
        ...api,
        async attestation(w) {
          if (w.releaseId === 1) throw Error('receipt unavailable')
          return 'second'
        },
      },
      () => true
    ),
    /receipt unavailable/
  )
  assert.equal(ledger.providers.github, 1)
  assert.deepEqual(
    ledger.evidence(2).map((p) => p.proof.github),
    [undefined, 'second']
  )
})
