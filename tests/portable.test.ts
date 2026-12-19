import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Store } from '../src/browserModel'
import { rows } from '../src/chain'
import { createCheckpoint, digest, streamId, ZERO, type CheckpointFields } from '../src/continuity'
import { Journal } from '../src/journal'
import {
  compareExpectedValues,
  verifyPortable,
  readEnvelope,
  type PortableShare,
  type PortablePins,
  type EvidencePoint,
} from '../src/portable'
import { inspectEvidence, verifyEvidence } from '../src/independent'
import { parseEvidenceJson } from '../src/evidenceJson'
import { verificationReport, updateReport } from '../src/verificationReport'
import { preparePortable } from '../src/portableWriter'
import { exportPublication } from '../src/publication'
import { newSecret, setSecret } from '../src/secure'
import { centralOptions, initialLocations } from '../src/storage'

const time = Date.UTC(2026, 11, 17, 18)
const visible = 'workfile.txt'
const secretName = 'unpublished.txt'
const secret = 'redacted-test-value-1'
const future = 'after-the-cutoff-2'
const publicText = 'draft accepted'
const encode = (data: unknown) => Buffer.from(JSON.stringify(data))
const decode = (bytes: Uint8Array): PortableShare => JSON.parse(Buffer.from(bytes).toString('utf8'))

function fixture(t: TestContext) {
  const base = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(base, { recursive: true })
  const dir = fs.mkdtempSync(path.join(base, 'portable-'))
  t.after(() => {
    setSecret()
    assert.ok(path.dirname(dir) === base && path.basename(dir).startsWith('portable-'))
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  })
  const project = path.join(dir, 'sample'),
    home = path.join(dir, 'device')
  fs.mkdirSync(project)
  fs.mkdirSync(home)
  const checkpoints = path.join(home, 'naimov', 'checkpoints', 'vscode')
  const options = centralOptions(project, checkpoints, initialLocations())
  const store: Store = {
    id: 'sample-history',
    label: 'Synthetic',
    directory: options.directory,
    project,
    checkpoints,
    source: 'vscode',
  }
  setSecret(newSecret())
  const j = new Journal(options, new Date(time))
  try {
    j.write([
      { kind: 'open', path: secretName, text: secret, time: time + 1 },
      { kind: 'open', path: visible, text: publicText, time: time + 2 },
      {
        kind: 'save',
        path: visible,
        text: publicText,
        time: time + 3,
        fields: { dirty: false, reason: 'save' },
      },
      { kind: 'open', path: 'later.txt', text: future, time: time + 4 },
      { kind: 'gap', time: time + 5, fields: { reason: 'paused' } },
    ])
  } finally {
    j.close(new Date(time + 10))
  }
  const records = [...rows(store.directory)]
  const through = records.find((row) => row.kind === 'save')!.seq
  const notes = [{ seq: through, title: 'Draft', note: 'Retained the first version.' }]
  const proof = exportPublication(store, { through, paths: [visible], notes })
  const stream = streamId(proof.journalId)
  const device = generateKeyPairSync('ed25519').privateKey
  const first: CheckpointFields = {
    stream,
    index: 1,
    prev: ZERO,
    seq: proof.first,
    receipt: proof.rows[0].receipt,
    notes: ZERO,
    at: time,
    kind: 'start',
    milestone: true,
    delayed: false,
    fork: ZERO,
  }
  const start = createCheckpoint(first, device)
  const last: CheckpointFields = {
    ...first,
    index: 2,
    prev: digest(start),
    seq: through,
    receipt: proof.rows.at(-1)!.receipt,
    at: time + 10000,
    kind: 'share',
  }
  function point(row: CheckpointFields): EvidencePoint {
    return { doc: createCheckpoint(row, device), proof: {} }
  }
  const points: EvidencePoint[] = [{ doc: start, proof: {} }, point(last)]
  const writer = preparePortable(encode(proof), points)
  const pins = { key: proof.fingerprint, receipt: proof.receipt, manifest: writer.id }
  return { store, proof, points, last, point, notes, writer, pins, through, bytes: writer.finish(), records }
}

test('offline review authenticates a signed annotated prefix without exposing later edits or private text', async (t) => {
  const { pins, proof, through, bytes, notes, records } = fixture(t)
  assert.ok(through < records.at(-1)!.seq)
  assert.notEqual(proof.receipt, proof.rows.at(-1)!.receipt)
  setSecret()
  for (const value of [
    secret,
    secretName,
    'later.txt',
    future,
    Buffer.from(secret).toString('base64'),
    Buffer.from(future).toString('base64'),
  ])
    assert.ok(!bytes.includes(value))
  const { verified, events, report } = await verifyPortable(bytes, {
    ...pins,
    files: { [visible]: Buffer.from(publicText) },
  })
  assert.deepEqual(verified.notes, notes)
  assert.equal(verified.through, through)
  assert.equal(verified.pinned, true)
  assert.equal(verified.files.length, 1)
  assert.equal(verified.files[0].status, 'verified')
  assert.equal(verified.gaps.length, 0)
  assert.ok(verified.hidden > 0)
  assert.deepEqual(
    events.map((r) => r.seq),
    [1, through]
  )
  assert.equal(report.state, 'local')
  assert.equal(report.manifest, pins.manifest)
  await assert.rejects(verifyPortable(bytes, { ...pins, files: { [visible]: Buffer.from(future) } }))
})

test('the viewer checks individual optional values against its authenticated snapshot', async (t) => {
  const { bytes, pins } = fixture(t)
  const { verified, report } = await verifyPortable(bytes)
  const actual = { fingerprint: verified.fingerprint, receipt: verified.receipt, manifest: report.manifest }
  assert.deepEqual(compareExpectedValues(actual, {}), { matched: [], mismatch: [] })
  for (const field of ['key', 'receipt', 'manifest'] as const) {
    const valid = { [field]: ' ' + pins[field].toUpperCase() + ' ' }
    assert.deepEqual(compareExpectedValues(actual, valid), { matched: [field], mismatch: [] })
    for (const bad of [ZERO, 'invalid', pins[field] + '9', 12, null]) {
      assert.deepEqual(compareExpectedValues(actual, { [field]: bad }), { matched: [], mismatch: [field] })
    }
  }
  assert.deepEqual(compareExpectedValues(actual, { ...pins, receipt: ZERO }), {
    matched: ['key', 'manifest'],
    mismatch: ['receipt'],
  })
  assert.deepEqual(compareExpectedValues(verified, { manifest: pins.manifest }), {
    matched: [],
    mismatch: ['manifest'],
  })
})

test('optional expectations cannot upgrade absent evidence or authenticate a claimed repository', async (t) => {
  const { proof, points } = fixture(t)
  const writer = preparePortable(encode(proof), points, {
    ownerId: 100,
    repoId: 200,
    fullName: 'example/pavua-witness',
  })
  const bytes = writer.finish()
  for (const expected of [{}, { key: proof.fingerprint, receipt: proof.receipt, manifest: writer.id }]) {
    const { report } = await verifyPortable(bytes, expected)
    assert.equal(report.state, 'local')
    assert.equal(report.fullName, undefined)
    assert.equal(report.ownerId, undefined)
    assert.equal(report.repoId, undefined)
    assert.ok(!report.rows.some((row) => row.label === 'GitHub identity'))
  }
  for (const supplied of [{ ownerId: 100 }, { repoId: 200 }])
    await assert.rejects(verifyPortable(bytes, supplied))
})

test('independent digest pins bind redaction choices even if the signed journal endpoint is identical', async (t) => {
  const { store, through, notes, pins, proof, points, bytes } = fixture(t)
  const revealed = exportPublication(store, { through, paths: [visible, secretName], notes })
  assert.equal(revealed.receipt, proof.receipt)
  const second = preparePortable(encode(revealed), points)
  assert.notEqual(second.id, pins.manifest)
  await assert.rejects(verifyPortable(second.finish(), pins))
  for (const field of ['key', 'receipt', 'manifest']) {
    await assert.rejects(verifyPortable(bytes, { ...pins, [field]: ZERO }))
  }
  await assert.rejects(verifyPortable(bytes, { ...pins, ownerId: 143 }))
  await assert.rejects(verifyPortable(bytes, { ...pins, repoId: 901 }))
  const changed = decode(bytes)
  changed.publication = revealed
  await assert.rejects(verifyPortable(encode(changed)))
})

test('malformed or altered envelopes fail even before any network or trust lookup', async (t) => {
  const { bytes } = fixture(t)
  setSecret()
  for (const change of [
    (p: PortableShare) => (p.publication.notes![0].note = 'other commentary'),
    (p: PortableShare) => p.manifest.through++,
    (p: PortableShare) => (p.manifest.conflict = true),
    (p: PortableShare) => p.checkpoints.reverse(),
    (p: PortableShare) => p.checkpoints.pop(),
    (p: PortableShare) => (p.checkpoints[0].proof.github = '{}'),
    (p: PortableShare) => (p.seal.tsa = { response: 'AAAA', nonce: '12'.repeat(16) }),
    (p: PortableShare) => (p.signature = p.envelopeSignature),
    (p: PortableShare) => (p.envelopeSignature = p.signature),
    (p: PortableShare) => Object.assign(p, { roots: [] }),
    (p: PortableShare) => Object.assign(p.seal, { url: 'https://example.invalid/lookup' }),
  ]) {
    const item = decode(bytes)
    change(item)
    await assert.rejects(verifyPortable(encode(item)))
  }
  for (const input of [
    Buffer.concat([bytes, Buffer.from('\n')]),
    bytes.subarray(0, bytes.length - 1),
    Buffer.alloc(0),
    Buffer.from([255, 254]),
  ])
    await assert.rejects(verifyPortable(input))
})

test('a valid export signature cannot legitimize a checkpoint outside its scope, a forged link or fake time evidence', async (t) => {
  const { proof, points, last, point, records, through } = fixture(t)
  const later = records.find((row) => row.seq === through + 1)!
  const futureReceipt = (later.publication as { receipt: string }).receipt
  const chains = [
    [points[0], point({ ...last, seq: through + 1, receipt: futureReceipt })],
    [points[0], point({ ...last, receipt: digest('different') })],
    [points[0], point({ ...last, stream: digest('different') })],
    [points[0], point({ ...last, prev: digest('unrelated') })],
    [points[0], point({ ...last, index: 3 })],
    [points[0], point({ ...last, priorEvidence: digest('a missing witness') })],
    [{ ...points[0], proof: { tsa: { response: 'AAAA', nonce: 'ab'.repeat(16) } } }, points[1]],
    [{ ...points[0], proof: { github: '{"success":true}' } }, points[1]],
  ]
  for (const chain of chains) {
    await assert.rejects(async () => verifyPortable(preparePortable(encode(proof), chain).finish()))
  }
  const writer = preparePortable(encode(proof), points)
  await assert.rejects(async () =>
    verifyPortable(writer.finish({ tsa: { nonce: '00'.repeat(16), response: 'AAAA' } }))
  )
  await assert.rejects(async () => verifyPortable(writer.finish({ github: '{}' })))
})

test('old shares remain locally verifiable, but cannot satisfy portable pins, and profile changes interrupt export', async (t) => {
  const { proof, writer, pins } = fixture(t)
  const legacy = encode(proof)
  const oldPins = { key: pins.key, receipt: pins.receipt }
  const old = await verifyPortable(legacy, oldPins)
  assert.equal(old.report.state, 'local')
  assert.deepEqual(old.events, [])
  assert.equal(readEnvelope(legacy).envelope, undefined)
  for (const pin of [{ manifest: pins.manifest }, { repoId: 300 }, { ownerId: 100 }]) {
    await assert.rejects(verifyPortable(legacy, { ...oldPins, ...pin }))
  }
  setSecret(newSecret())
  assert.throws(() => writer.finish())
  assert.throws(() => preparePortable(legacy))
})

// Integration fixture contains private repository identifiers. Keep it outside
// source control. Only the two files below are read, and no GitHub sign-in,
// timestamp service, project directory or local signing key is required.
const fixtureDirectory = process.env.PAVUA_PORTABLE_FIXTURE
if (fixtureDirectory) {
  const bytes = fs.readFileSync(path.join(fixtureDirectory, 'test.pavua-share'))
  const pins: PortablePins = JSON.parse(fs.readFileSync(path.join(fixtureDirectory, 'pins.json'), 'utf8'))
  test('a recorded two-provider export verifies fully offline with all expected independent pins', async () => {
    setSecret()
    const { verified, report, events } = await verifyPortable(bytes, pins)
    assert.equal(verified.pinned, true)
    assert.equal(report.state, 'verified')
    assert.equal(report.manifest, pins.manifest)
    assert.equal(report.ownerId, pins.ownerId)
    assert.equal(report.repoId, pins.repoId)
    assert.ok(verified.notes.length > 0 && verified.hidden > 0 && verified.disclosed > 0)
    assert.ok(events.length >= 2 && events.every((e) => e.github && e.freeTSA))
    assert.equal(events.at(-1)!.seq, verified.through)
    assert.equal(report.fullName, decode(bytes).manifest.repository!.fullName)
    assert.deepEqual(report.matched, ['key', 'receipt', 'manifest', 'ownerId', 'repoId'])
  })
  test('the same witnessed file verifies alone or with any subset of the three optional comparisons', async () => {
    setSecret()
    const names = ['key', 'receipt', 'manifest'] as const
    for (let mask = 0; mask < 8; mask++) {
      const supplied = names.filter((_, i) => mask & (1 << i))
      const expected = Object.fromEntries(supplied.map((name) => [name, pins[name]]))
      const { report, verified } = await verifyPortable(bytes, expected)
      assert.equal(report.state, 'verified')
      assert.deepEqual(report.matched, supplied)
      assert.equal(verified.pinned, (mask & 3) === 3)
      assert.equal(report.fullName, decode(bytes).manifest.repository!.fullName)
      assert.equal(report.ownerId, pins.ownerId)
      assert.equal(report.repoId, pins.repoId)
      assert.ok(!report.rows.some((row) => row.level === 'warn' || row.level === 'fail'))
      assert.equal(
        report.rows.some((row) => row.label === 'Optional checks'),
        mask !== 0
      )
      assert.ok(report.detail.includes('#' + verified.through))
    }
    for (const field of ['ownerId', 'repoId'] as const) {
      const { report } = await verifyPortable(bytes, { [field]: pins[field] })
      assert.equal(report.state, 'verified')
      assert.deepEqual(report.matched, [field])
    }
  })
  test('mismatched independent pins, altered notes, swapped witnesses and stripped export seals fail offline', async () => {
    setSecret()
    for (const change of [
      { key: ZERO },
      { receipt: ZERO },
      { manifest: ZERO },
      { repoId: pins.repoId! + 1 },
      { ownerId: pins.ownerId! + 1 },
    ]) {
      await assert.rejects(verifyPortable(bytes, change))
      await assert.rejects(verifyPortable(bytes, { ...pins, ...change }))
    }
    for (const change of [
      (p: PortableShare) => (p.publication.notes![0].note += ' changed'),
      (p: PortableShare) => (p.seal = {}),
      (p: PortableShare) => (p.seal.github = p.checkpoints[0].proof.github),
      (p: PortableShare) => (p.checkpoints[0].proof.tsa = p.seal.tsa),
      (p: PortableShare) => (p.checkpoints[0].proof.github = p.checkpoints[1].proof.github),
      (p: PortableShare) => delete p.seal.github,
    ]) {
      const tampered = decode(bytes)
      change(tampered)
      await assert.rejects(verifyPortable(encode(tampered)))
      await assert.rejects(verifyPortable(encode(tampered), pins))
    }
  })
}

test('the read-only engine distinguishes file coverage from local evidence and a signed branch conflict', async (t) => {
  const { proof, points, bytes, notes } = fixture(t)
  const conflict = preparePortable(encode(proof), points, null, true).finish()
  setSecret()
  const a = await verifyEvidence(bytes)
  const r = a.verificationReport
  assert.equal(r.shareSha256, digest(bytes))
  assert.equal(r.status, 'unverified')
  assert.equal(r.state, 'local')
  assert.equal(r.projectFiles, 'unchecked')
  assert.equal(r.signedNotes[0], notes[0].seq)
  assert.ok(!JSON.stringify(r).includes(notes[0].note))
  assert.ok(!JSON.stringify(r).includes(publicText))
  assert.equal((await verifyEvidence(conflict)).verificationReport.status, 'conflict')
  const checked = await verifyEvidence(bytes, { files: { [visible]: Buffer.from(publicText) } })
  assert.equal(checked.verificationReport.projectFiles, 'matched')
  const bad = updateReport(r, [], [{ path: visible, matches: false }])
  assert.equal(bad.projectFiles, 'mismatch')
  assert.equal(r.projectFiles, 'unchecked')
  await assert.rejects(verifyEvidence(bytes, { files: { [visible]: Buffer.from(future) } }))
  await assert.rejects(verifyEvidence(bytes, { roots: [] } as any))
  await assert.rejects(verifyEvidence(bytes, { policy: 'trust me' } as any))
})
test('untrusted inputs reject duplicate keys, nested publications and resource excess before verification', async (t) => {
  const { proof, bytes } = fixture(t)
  const raw = JSON.stringify(proof)
  for (const invalid of [
    '{"format": "ambiguous",' + raw.slice(1),
    '{"for\\u006dat": "ambiguous",' + raw.slice(1),
    JSON.stringify(raw),
    '[[[[[[[[[[[[[[[[[0]]]]]]]]]]]]]]]]]',
    '{"name":"bad\\\\\\"',
    JSON.stringify({ ...decode(bytes), publication: raw }),
    '{"__proto__":{"trusted":true}}',
  ])
    await assert.rejects(verifyPortable(Buffer.from(invalid)))
  assert.throws(() => parseEvidenceJson('[' + '0,'.repeat(100000) + '0]'))
  assert.throws(() => parseEvidenceJson('{"name":"a","name":"b"}'))
  assert.deepEqual(parseEvidenceJson(' { "x": [ "a\\\"b", {"x":null} ] } '), { x: ['a"b', { x: null }] })
  assert.equal(
    (await verifyEvidence(Buffer.from(JSON.stringify(proof, null, 2)))).verificationReport.state,
    'local'
  )
})
test('signed conflict takes precedence over a local-only status but cannot legitimize invalid evidence', async (t) => {
  const { proof, points, last, point } = fixture(t)
  const linked = [points[0], point({ ...last, kind: 'reconcile', fork: digest('branch') })]
  const conflict = preparePortable(encode(proof), linked).finish()
  const report = verificationReport(await verifyPortable(conflict))
  assert.equal(report.status, 'conflict')
  const corrupt = decode(conflict)
  corrupt.checkpoints.reverse()
  await assert.rejects(verifyEvidence(encode(corrupt)))
})

test('the Node CLI and library share the same verified input, optional checks and report', async (t) => {
  const { bytes, pins, proof } = fixture(t)
  setSecret()
  const checked = await inspectEvidence(bytes, pins)
  const api = await verifyEvidence(bytes, pins)
  assert.deepEqual(verificationReport(checked), api.verificationReport)
  assert.deepEqual(checked.proof, proof)
  assert.deepEqual(checked.verified.files, api.files)
  assert.deepEqual(api.verificationReport.matched, ['key', 'receipt', 'manifest'])
  await assert.rejects(inspectEvidence(bytes, { policy: 'trust' } as any))
  await assert.rejects(inspectEvidence(bytes, { key: '0'.repeat(64) }))
})
