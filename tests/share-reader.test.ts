import { previous } from '../src/compat'
import { shareTag } from '../src/githubWitness'
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { HistoryEngine } from '../src/historyEngine'
import { Journal } from '../src/journal'
import { discover } from '../src/discovery'
import { initialLocations, optionsFor } from '../src/storage'
import { readProof } from '../src/shareWorker'
import { newSecret, setSecret } from '../src/secure'
import { MAX_PUBLICATION_BYTES } from '../src/publication'

const file = 'editor/a.txt',
  text = 'Δ <img src=x onerror=alert(1)>',
  hidden = 'unselected.txt'

async function workspace(t: TestContext) {
  const scratch = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(scratch, { recursive: true })
  const dir = fs.mkdtempSync(path.join(scratch, 'share-proof-'))
  const project = path.join(dir, 'sample'),
    cache = path.join(dir, 'cache'),
    home = path.join(dir, 'device')
  fs.mkdirSync(path.join(project, 'editor'), { recursive: true })
  fs.mkdirSync(home)
  const engine = new HistoryEngine(project, cache)
  t.after(() => {
    engine.close()
    setSecret(undefined)
    assert.ok(path.dirname(dir) === scratch && path.basename(dir).startsWith('share-proof-'))
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 })
  })
  setSecret(newSecret())
  const options = optionsFor(project, path.join(home, 'pavua', 'checkpoints', 'vscode'), initialLocations())
  const now = Date.now()
  const journal = new Journal(options, new Date(now))
  try {
    journal.write([
      { kind: 'playground_example', time: now },
      { kind: 'open', time: now + 1, path: file, text },
      { kind: 'open', time: now + 2, path: hidden, text: 'never publish this' },
      { kind: 'gap', time: now + 3, fields: { reason: 'paused' } },
      { kind: 'save', time: now + 4, path: file, text, fields: { dirty: false, reason: 'save' } },
      { kind: 'open', time: now + 5, path: 'later.txt', text: 'beyond selected point' },
    ])
  } finally {
    journal.close(new Date(now + 6))
  }
  const found = await discover(project, initialLocations(), [], { local: home, rust: home })
  const report = engine.scan(found.stores, true)
  assert.equal(report.reports.length, 1)
  assert.equal(report.reports[0].issue, undefined)
  const active = engine.timeline({ kinds: ['save'], path: file })
  assert.equal(active.list.length, 1)
  const { event } = engine.frame({ index: 0 })
  const cursor = { id: event.id, index: 0 }
  const point = engine.shareOptions(cursor)
  const preview = { ...cursor, expectedHash: point.expectedHash, through: point.through }
  const out = path.join(dir, 'review.pavua-share')
  return { dir, engine, report, event, cursor, point, preview, out }
}

test('share uses the selected raw endpoint regardless of filters and fails closed on changed cutoff', async (t) => {
  const { engine, report, event, cursor, point, preview } = await workspace(t)
  assert.equal(point.through, event.seq)
  assert.ok(point.through < report.total)
  assert.deepEqual(point.paths, [file, hidden])
  assert.throws(() => engine.shareOptions({ ...cursor, id: 'wrong' }))
  assert.throws(() =>
    engine.prepareShare({ ...preview, paths: [file], hidden: [], through: point.through + 1 })
  )
  assert.throws(() =>
    engine.prepareShare({ ...preview, paths: [file], hidden: [], expectedHash: '0'.repeat(64) })
  )
  const none = engine.prepareShare({ ...preview, paths: [], hidden: [] })
  assert.equal(none.disclosed, 0)
  const bytes = Buffer.from(none.bytes).toString()
  assert.ok(!bytes.includes('snapshot') && !bytes.includes(file) && !bytes.includes(hidden))
  engine.timeline({ kinds: ['baseline'] })
  assert.throws(() => engine.prepareShare({ ...preview, paths: [file], hidden: [] }))
})

test('public reader verifies independently and shows gaps and redactions without sending snapshots in metadata', async (t) => {
  const { engine, preview, out } = await workspace(t)
  const proof = engine.prepareShare({
    ...preview,
    paths: [file],
    hidden: [[preview.through, preview.through]],
  })
  fs.writeFileSync(out, proof.bytes, { flag: 'wx' })
  engine.close()
  setSecret(undefined)
  const { header, frame } = readProof(out, { key: proof.fingerprint, receipt: proof.receipt })
  assert.equal(header.signerPinned, true)
  assert.equal(header.receiptPinned, true)
  assert.equal(header.through, preview.through)
  assert.deepEqual(header.notes, [])
  assert.ok(header.gaps > 0)
  assert.ok(header.rows.some((row) => row.category === 'example'))
  assert.equal(header.files.find((f) => f.path === file)?.status, 'redacted')
  assert.ok(header.rows.some((r) => r.category === 'gap'))
  const metadata = JSON.stringify(header)
  assert.ok(
    !metadata.includes('snapshot') &&
      !metadata.includes(hidden) &&
      !metadata.includes(text) &&
      !metadata.includes('later.txt')
  )
  const first = frame(header.rows.findIndex((row) => row.path === file))
  assert.ok('text' in first && first.text === text)
  const last = frame(header.rows.length - 1)
  assert.ok('notice' in last && !('text' in last))
  assert.throws(() => frame(-1))
  assert.throws(() => frame(header.rows.length))
  assert.equal(readProof(out, {}).header.signerPinned, false)
  assert.throws(() => readProof(out, { key: '1'.repeat(64) }))
  assert.throws(() => readProof(out, { receipt: '2'.repeat(64) }))
  const broken = JSON.parse(fs.readFileSync(out, 'utf8'))
  broken.rows.find((r: { disclosure?: unknown }) => r.disclosure).disclosure.snapshot = 'YQ=='
  fs.writeFileSync(out, JSON.stringify(broken))
  assert.throws(() => readProof(out, {}))
  fs.truncateSync(out, MAX_PUBLICATION_BYTES + 1)
  assert.throws(() => readProof(out, {}), /limit/)
})

test('the recipient can read multiple signed notes at exact disclosed points without the private key', async (t) => {
  const { engine, preview, out } = await workspace(t)
  const options = { ...preview, paths: [file], hidden: [] }
  const original = engine.prepareShare(options)
  fs.writeFileSync(out, original.bytes, { flag: 'wx' })
  const before = readProof(out, {}).header
  const first = before.rows.find((row) => row.path === file)!.seq
  assert.ok(first < preview.through)
  const notes = [
    { seq: first, title: 'Before <script>', note: 'First draft\n\tNot the final version' },
    { seq: preview.through, title: 'Saved', note: 'Feedback after the review.' },
    { seq: preview.through, title: 'Follow-up', note: '<img src=x onerror=alert(1)> 🙂' },
  ]
  const proof = engine.prepareShare({ ...options, notes })
  assert.notEqual(proof.receipt, original.receipt)
  assert.equal(proof.through, preview.through)
  fs.writeFileSync(out, proof.bytes)
  engine.close()
  setSecret(undefined)
  const { header, frame } = readProof(out, { key: proof.fingerprint, receipt: proof.receipt })
  assert.deepEqual(header.notes, notes)
  assert.deepEqual(header.rows, before.rows)
  for (const item of header.notes) {
    const index = item.seq - header.first
    assert.equal(header.rows[index].path, file)
    const revision = frame(index)
    assert.ok('text' in revision && revision.text === text)
  }
  assert.equal(readProof(out, {}).header.receiptPinned, false)
  assert.throws(() => readProof(out, { receipt: original.receipt }))
  const altered = JSON.parse(fs.readFileSync(out, 'utf8'))
  altered.notes[0].note = 'Changed after signing'
  fs.writeFileSync(out, JSON.stringify(altered))
  assert.throws(() => readProof(out, {}))
})

test('compare reads bounded native selections and refuses hidden final states', async (t) => {
  const { engine, preview, out, dir } = await workspace(t)
  const candidate = path.join(dir, 'my own selection.txt')
  const write = (hidden: [number, number][]) => {
    const proof = engine.prepareShare({ ...preview, paths: [file], hidden })
    fs.writeFileSync(out, proof.bytes)
    return readProof(out, { key: proof.fingerprint, receipt: proof.receipt })
  }
  const { compare } = write([])
  fs.writeFileSync(candidate, text)
  assert.equal(compare(0, candidate), true)
  assert.throws(() => compare(-1, candidate))
  assert.throws(() => write([[preview.through, preview.through]]).compare(0, candidate), /not disclosed/)
  fs.appendFileSync(candidate, '!')
  assert.equal(compare(0, candidate), false)
  assert.equal(fs.readFileSync(candidate, 'utf8'), text + '!')
  fs.truncateSync(candidate, 17 * 1024 * 1024)
  assert.throws(() => compare(0, candidate), /limit/)
})

test('pavua reads both current and legacy share extensions while rejecting unrelated files', async (t) => {
  const { engine, preview, dir, out } = await workspace(t)
  const proof = engine.prepareShare({
    ...preview,
    paths: [file],
    hidden: [],
    notes: [{ seq: preview.through, title: 'An annotated save', note: 'Signed author note.' }],
  })
  const pins = { key: proof.fingerprint, receipt: proof.receipt }
  setSecret(undefined)
  fs.writeFileSync(out, proof.bytes, { flag: 'wx' })
  const current = readProof(out, pins)
  assert.equal(current.header.notes[0].note, 'Signed author note.')
  for (const [index, ext] of [
    '.' + previous + '-share',
    '.PAVUA-SHARE',
    '.' + previous.toUpperCase() + '-SHARE',
  ].entries()) {
    const target = path.join(dir, 'legacy-' + index + ext)
    fs.copyFileSync(out, target)
    assert.deepEqual(readProof(target, pins).header, current.header)
  }
  const wrong = path.join(dir, 'history.pavua-share.txt')
  fs.copyFileSync(out, wrong)
  assert.throws(() => readProof(wrong, pins), /Choose a local/)
})

test('GitHub witnesses bind the exact verified disclosure, including notes, whitespace and redactions', async (t) => {
  const { engine, preview, out } = await workspace(t)
  const samePoint = { ...preview, paths: [file], hidden: [] }
  const visible = engine.prepareShare(samePoint)
  const hidden = engine.prepareShare({ ...samePoint, hidden: [[preview.through, preview.through]] })
  assert.equal(visible.receipt, hidden.receipt)
  assert.notEqual(visible.shareTag, hidden.shareTag)
  const annotated = engine.prepareShare({
    ...samePoint,
    notes: [{ seq: preview.through, title: 'Review', note: 'Only for this recipient.' }],
  })
  assert.notEqual(annotated.shareTag, visible.shareTag)
  fs.writeFileSync(out, annotated.bytes)
  engine.close()
  setSecret()
  const { header } = readProof(out, {})
  assert.equal(header.shareTag, annotated.shareTag)
  assert.equal(header.shareTag, shareTag(annotated.bytes))
  assert.match(header.shareTag, /^pavua-v1-[a-f0-9]{64}$/)
  fs.appendFileSync(out, '\n')
  const reread = readProof(out, {})
  assert.equal(reread.header.receipt, header.receipt)
  assert.notEqual(reread.header.shareTag, header.shareTag)
  assert.equal(header.shareTag, annotated.shareTag)
})
