import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { inspect, rows } from '../src/chain'
import { Journal } from '../src/journal'
import type { WitnessFeed } from '../src/model'
import { newSecret, setSecret } from '../src/secure'
import { Session } from '../src/session'
import { initialLocations, optionsFor } from '../src/storage'

function fixture(t: TestContext) {
  const base = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'witness-feed-'))
  const project = path.join(root, 'sample')
  const home = path.join(root, 'local')
  fs.mkdirSync(project)
  fs.mkdirSync(home)
  const options = optionsFor(
    project,
    path.join(home, 'naimov', 'checkpoints', 'vscode'),
    initialLocations(),
    home
  )
  const feed: WitnessFeed[] = []
  const failures: string[] = []
  const warnings: string[] = []
  const session = (push: (item: WitnessFeed) => void = (item) => feed.push(item)) =>
    new Session(
      options,
      (e) => failures.push(e.message),
      (m) => warnings.push(m),
      undefined,
      undefined,
      push
    )
  setSecret(newSecret())
  t.after(() => {
    setSecret()
    assert.equal(path.dirname(root), base)
    assert.ok(path.basename(root).startsWith('witness-feed-'))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    assert.deepEqual(failures, [])
  })
  return { feed, session, options, project, warnings }
}

test('worker reports exact durable signed endpoints for lifecycle transitions and clean restarts', async (t) => {
  const { feed, session, options } = fixture(t)
  const first = session()
  await first.begin()
  try {
    assert.equal(feed.length, 1)
    assert.equal(feed[0].reason, 'start')
    assert.equal(feed[0].prior, undefined)
    first.queue({ kind: 'open', path: 'private.txt', text: 'draft', time: Date.now() })
    first.queue({
      kind: 'edit',
      path: 'private.txt',
      time: Date.now(),
      changes: [
        {
          text: '!',
          line: 0,
          column: 5,
          end_line: 0,
          end_column: 5,
          rangeOffset: 5,
          rangeLength: 0,
        },
      ],
    })
    const state = await first.verify(true)
    assert.equal(feed.at(-1)?.receipt, state.receipt)
    assert.equal(feed.at(-1)?.edits, 1)
    assert.equal(feed.at(-1)?.journalId, state.privacy?.journalId)
    first.queue({ kind: 'pause', time: Date.now() })
    first.paused = true
    first.queue({ kind: 'delete', path: 'private.txt', time: Date.now() })
    first.paused = false
    first.queue({ kind: 'resume', time: Date.now() })
    first.queue({ kind: 'gap', time: Date.now(), fields: { reason: 'paused' } })
    first.queue({ kind: 'capture_status', time: Date.now(), fields: { reason: 'recovered' } })
  } finally {
    await first.close()
  }
  assert.deepEqual(
    feed.map((x) => x.reason),
    ['start', 'activity', 'pause', 'resume', 'recovery', 'stop']
  )
  assert.equal(
    feed.reduce((sum, x) => sum + x.edits, 0),
    1
  )
  const closed = await Session.inspectStore(options, true)
  assert.equal(feed.at(-1)?.receipt, closed.receipt)
  assert.equal(feed.at(-1)?.seq, closed.seq)
  const next = session()
  await next.begin()
  await next.close()
  assert.equal(feed.at(-2)?.reason, 'start')
  assert.deepEqual(feed.at(-2)?.prior, { seq: closed.seq, receipt: closed.receipt })
  const journal = [...rows(options.directory)]
  for (const [i, u] of feed.entries()) {
    assert.ok(u.seq > (feed[i - 1]?.seq ?? 0))
    assert.equal(u.journalId, closed.privacy?.journalId)
    const record = journal.find((row) => row.seq === u.seq)!
    assert.equal(u.receipt, (record.publication as { receipt: string }).receipt)
    if (u.reason === 'pause' || u.reason === 'resume') assert.equal(record.kind, u.reason)
    assert.deepEqual(
      Object.keys(u).sort(),
      ['journalId', 'seq', 'receipt', 'edits', 'reason', ...(u.prior ? ['prior'] : [])].sort()
    )
  }
  assert.equal(journal.at(-1)?.kind, 'tool_stop')
  assert.doesNotMatch(JSON.stringify(feed), /private\.txt|draft/)
})

test('disk-only feed counts observed mutations, not initial baselines or editor traffic', async (t) => {
  const { feed, session, project, options } = fixture(t)
  options.capture = 'disk'
  const name = path.join(project, 'sensitive.txt')
  fs.writeFileSync(name, 'before')
  const disk = session()
  await disk.begin()
  try {
    disk.queue({ kind: 'delete', path: 'never.txt', time: Date.now() })
    const until = Date.now() + 12000
    while (!feed.some((u) => u.reason === 'activity') && Date.now() < until) await delay(50)
    assert.equal(feed.at(-1)?.reason, 'activity')
    assert.equal(feed.at(-1)?.edits, 0)
    fs.writeFileSync(name, 'after changed')
  } finally {
    await disk.close()
  }
  assert.equal(
    feed.reduce((n, u) => n + u.edits, 0),
    1
  )
  assert.equal(feed.at(-1)?.reason, 'stop')
  assert.equal(feed.at(-1)?.receipt, inspect(options, true).receipt)
  assert.doesNotMatch(JSON.stringify(feed), /sensitive|before|after changed/)
})

test('recovery reports the prior signed receipt and idle ticks emit no phantom updates', (t) => {
  const { feed, options } = fixture(t)
  const interrupted = new Journal(options)
  interrupted.write([{ kind: 'open', path: 'hello.txt', text: 'hello', time: Date.now() }])
  interrupted.release()
  const { seq, receipt } = inspect(options, true)
  const resumed = new Journal(options, undefined, feed)
  try {
    resumed.tick()
    resumed.write([])
    assert.equal(feed.length, 1)
    assert.equal(feed[0].reason, 'recovery')
    assert.deepEqual(feed[0].prior, { seq, receipt })
  } finally {
    resumed.close()
  }
})

test('failed writes do not advertise an uncommitted head', (t) => {
  const { feed, options } = fixture(t)
  const writer = new Journal(options, undefined, feed)
  try {
    const log = fs.readdirSync(options.directory).find((n) => /^log-.*\.jsonl$/.test(n))!
    const target = path.join(options.directory, log)
    fs.renameSync(target, target + '.saved')
    fs.mkdirSync(target)
    assert.throws(() => writer.write([{ kind: 'pause', time: Date.now() }]))
    assert.equal(feed.length, 1)
  } finally {
    writer.release()
  }
})

test('throwing or rejecting a witness callback cannot interrupt local recording', async (t) => {
  const { session, warnings, options } = fixture(t)
  const got: string[] = []
  const recorder = session((update) => {
    got.push(update.reason)
    if (update.reason === 'start') throw Error('sensitive error')
    return Promise.reject(Error('other error'))
  })
  await recorder.begin()
  recorder.queue({ kind: 'open', path: 'hello.txt', text: 'hello', time: Date.now() })
  await recorder.close()
  assert.deepEqual(got, ['start', 'activity', 'stop'])
  assert.equal(warnings.filter((m) => m.includes('witness')).length, 1)
  assert.doesNotMatch(warnings.join(' '), /sensitive error|other error/)
  assert.equal(inspect(options, true).lastKind, 'tool_stop')
})

test('receipt inspection only returns the signed suffix of a stopped, intact history', async (t) => {
  const { options, session, feed } = fixture(t)
  setSecret()
  const earlier = new Journal(options)
  earlier.close()
  const legacy = inspect(options, true)
  await assert.rejects(Session.inspectReceipts(options), /signed history/)
  setSecret(newSecret())
  const writer = session()
  await writer.begin()
  try {
    await assert.rejects(Session.inspectReceipts(options), /Stop recording/)
    writer.queue({ kind: 'open', time: Date.now(), path: 'private.txt', text: 'secret text' })
  } finally {
    await writer.close()
  }
  const history = await Session.inspectReceipts(options)
  assert.equal(history.first, legacy.seq + 1)
  assert.equal(history.journalId, feed[0].journalId)
  assert.equal(history.receipts.length, feed.at(-1)!.seq - legacy.seq)
  for (const update of feed) assert.equal(history.receipts[update.seq - history.first], update.receipt)
  assert.ok(history.receipts.every((r) => /^[a-f0-9]{64}$/.test(r)))
  fs.writeFileSync(path.join(options.directory, 'last-sequence'), '1')
  await assert.rejects(Session.inspectReceipts(options), /watermark/)
})

test('unsigned journals never generate witness receipts', (t) => {
  const { feed, options } = fixture(t)
  setSecret()
  const writer = new Journal(options, undefined, feed)
  writer.close()
  assert.deepEqual(feed, [])
})
