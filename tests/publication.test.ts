import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { hash, rows } from '../src/chain'
import { Journal } from '../src/journal'
import { centralOptions, initialLocations } from '../src/storage'
import type { Store } from '../src/browserModel'
import type { Activity } from '../src/model'
import { fingerprint, newSecret, setSecret } from '../src/secure'
import {
  createJournalId,
  exportPublication,
  MAX_PUBLICATION_NOTES,
  MAX_PUBLICATION_ROWS,
  publicationPaths,
  sealRow,
  verifyPublication,
  verifyRow,
  type Publication,
  type SharedNote,
} from '../src/publication'

const start = new Date(2026, 10, 11, 12).getTime()
const visible = 'src/hello.txt'
const hidden = 'private/secret.txt'
const secretText = 'DO-NOT-PUBLISH-09b3'
const original = 'Hello'
const edited = 'Hello!'
const originalBytes = Buffer.from(original)
const finalBytes = Buffer.from(edited)
const pins = (p: Publication) => ({ key: p.fingerprint, receipt: p.receipt })
const file = (text: Uint8Array) => ({ files: { [visible]: text } })
const opened = (name = visible, text = original): Activity => ({
  kind: 'open',
  path: name,
  text,
  time: start,
})
const edit: Activity = {
  time: start + 1,
  kind: 'edit',
  path: visible,
  fields: { intent: 'typed', dirty: true, extra: secretText },
  changes: [{ line: 0, column: 5, end_line: 0, end_column: 5, rangeOffset: 5, rangeLength: 0, text: '!' }],
}

function fixture(t: TestContext, legacy = false) {
  const parent = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(parent, { recursive: true })
  const temp = fs.mkdtempSync(path.join(parent, 'proof-'))
  t.after(() => {
    setSecret()
    assert.ok(path.dirname(temp) === parent && path.basename(temp).startsWith('proof-'))
    fs.rmSync(temp, { recursive: true, force: true })
  })
  const project = path.join(temp, 'Mock project')
  const home = path.join(temp, 'Device')
  fs.mkdirSync(project)
  fs.mkdirSync(home)
  const checkpoints = path.join(home, 'naimov', 'checkpoints', 'vscode')
  const opts = centralOptions(project, checkpoints, initialLocations())
  const store: Store = {
    project,
    checkpoints,
    id: 'disposable',
    source: 'vscode',
    label: 'test',
    directory: opts.directory,
  }
  const key = newSecret()
  setSecret(legacy ? undefined : key)
  function record(items: Activity[]) {
    const j = new Journal(opts, new Date(start))
    try {
      j.write(items)
    } finally {
      j.close(new Date(start + 100))
    }
    return [...rows(store.directory)]
  }
  return { store, key, record }
}

test('a historical cutoff is immutable, reveals only allow-listed versions and verifies without any secret', (t) => {
  const { record, store } = fixture(t)
  const entries = record([
    { time: start, kind: 'terminal_output', text: secretText },
    opened(hidden, secretText),
    opened(),
    edit,
    { time: start + 2, kind: 'save', path: visible, text: edited },
    { time: start + 3, kind: 'delete', path: visible },
  ])
  const cutoff = entries.find((e) => e.kind === 'edit')!
  const through = cutoff.seq
  const anchors: [number, string, string, string | null][] = []
  assert.deepEqual(
    publicationPaths(store, through, cutoff.hash, (...anchor) => anchors.push(anchor)),
    [hidden, visible]
  )
  assert.equal(anchors.length, 3)
  assert.deepEqual(anchors.at(-1), [through, cutoff.hash, visible, null])
  assert.throws(
    () => exportPublication(store, { through, paths: [visible], expectedHash: hash('wrong') }),
    /cutoff/
  )
  const p = exportPublication(store, { through, paths: [visible], expectedHash: cutoff.hash })
  assert.equal(p.receipt, (cutoff.publication as { receipt: string }).receipt)
  assert.equal(p.fingerprint, fingerprint())
  assert.equal(p.first, 1)
  assert.equal(p.rows.length, through)
  const json = JSON.stringify(p)
  for (const forbidden of [
    secretText,
    hidden,
    hash(secretText),
    Buffer.from(secretText).toString('base64'),
    cutoff.hash,
    cutoff.file_id!,
    'terminal_output',
    'extra',
    'hunks',
    'dirty',
  ]) {
    assert.ok(!json.includes(forbidden), forbidden)
  }
  assert.deepEqual(
    p.rows.flatMap((r) => (r.disclosure ? [r.disclosure.kind] : [])),
    ['baseline', 'edit']
  )
  assert.equal(p.rows.at(-1)?.disclosure?.intent, 'typed')
  assert.equal(p.rows.at(-1)?.disclosure?.snapshot, finalBytes.toString('base64'))
  const expected = pins(p)
  setSecret()
  assert.equal(verifyPublication(json).pinned, false)
  assert.equal(verifyPublication(p, { key: expected.key }).pinned, false)
  assert.equal(verifyPublication(p, { receipt: expected.receipt }).pinned, false)
  const result = verifyPublication(Buffer.from(json), { ...expected, ...file(finalBytes) })
  assert.equal(result.pinned, true)
  assert.deepEqual(result.files, [{ path: visible, seq: through, status: 'verified', digest: hash(edited) }])
  assert.throws(() => verifyPublication(p, file(originalBytes)), /differs/)
  assert.throws(() => verifyPublication(p, { files: { [hidden]: Buffer.from(secretText) } }), /No final/)
})

test('redacted versions, pauses and gaps cannot leave stale bytes verified', (t) => {
  const { record, store } = fixture(t)
  const entries = record([
    opened(),
    edit,
    { kind: 'pause', time: start + 2 },
    { kind: 'resume', time: start + 3 },
    { kind: 'gap', time: start + 4 },
    { kind: 'doc_checkpoint', time: start + 5, path: visible, text: edited },
    { time: start + 6, kind: 'delete', path: visible },
  ])
  const at = (kind: string) => entries.find((e) => e.kind === kind)!.seq
  const proof = (kind: string, redactions?: [number, number][]) =>
    exportPublication(store, { through: at(kind), paths: [visible], hidden: redactions })
  const redacted = proof('edit', [[at('edit'), at('edit')]])
  assert.equal(redacted.rows.at(-1)?.disclosure, undefined)
  assert.equal(verifyPublication(redacted).files[0].status, 'redacted')
  assert.ok(!JSON.stringify(redacted).includes(hash(edited)))
  assert.throws(() => verifyPublication(redacted, file(originalBytes)), /No final/)
  const incomplete = proof('gap', [[at('pause'), at('gap')]])
  const report = verifyPublication(incomplete)
  assert.deepEqual(report.gaps, [at('pause'), at('gap')])
  assert.equal(report.files[0].status, 'gap')
  assert.throws(() => verifyPublication(incomplete, file(finalBytes)), /No final/)
  assert.equal(verifyPublication(proof('doc_checkpoint'), file(finalBytes)).files[0].status, 'verified')
  const deleted = proof('tool_stop')
  assert.equal(verifyPublication(deleted).files[0].status, 'deleted')
  assert.equal(deleted.rows.at(-1)?.category, 'stop')
  assert.throws(() => verifyPublication(deleted, file(finalBytes)), /No final/)
  const empty = exportPublication(store, { through: at('tool_stop'), paths: [] })
  assert.equal(verifyPublication(empty).disclosed, 0)
  assert.ok(!JSON.stringify(empty).includes(visible))
  assert.equal(empty.receipt, deleted.receipt)
  assert.throws(() => proof('edit', [[1, Number.MAX_SAFE_INTEGER]]), /interval/)
})

test('signatures prevent edits, omitted sequences, switched keys and a cut suffix under fixed pins', (t) => {
  const { record, store } = fixture(t)
  const entries = record([opened(), edit])
  const through = entries.at(-1)!.seq
  const proof = exportPublication(store, { paths: [visible], through })
  const expected = pins(proof)
  const tamper = (fn: (p: Publication) => void) => {
    const p = structuredClone(proof)
    fn(p)
    assert.throws(() => verifyPublication(p, expected))
  }
  const openedVersion = (p: Publication) => p.rows.find((r) => r.disclosure)!.disclosure!
  tamper((p) => p.rows.splice(1, 1))
  tamper((p) => {
    p.rows.pop()
    p.through--
    p.receipt = p.rows.at(-1)!.receipt
  })
  tamper((p) => {
    p.rows[1].category = 'pause'
  })
  tamper((p) => {
    p.rows[0].source = 'watch'
  })
  tamper((p) => {
    p.rows[0].signature = Buffer.alloc(64).toString('base64')
  })
  tamper((p) => {
    p.rows[0].token = hash('substitute')
  })
  tamper((p) => {
    p.journalId = createJournalId()
  })
  tamper((p) => {
    p.publicKey = Buffer.alloc(44).toString('base64')
  })
  tamper((p) => {
    openedVersion(p).snapshot = finalBytes.toString('base64')
  })
  tamper((p) => {
    openedVersion(p).salt = hash('salt')
  })
  tamper((p) => {
    openedVersion(p).path = '../private'
  })
  tamper((p) => {
    openedVersion(p).t = new Date(start + 1000).toISOString()
  })
  tamper((p) => {
    Object.assign(openedVersion(p), { terminal: 'wrong' })
  })
  tamper((p) => {
    Object.assign(p, { latest: true })
  })
  tamper((p) => {
    p.rows.length = MAX_PUBLICATION_ROWS + 1
  })
  assert.throws(() => verifyPublication(proof, { key: hash('other') }), /fingerprint/)
  assert.throws(() => verifyPublication(proof, { receipt: hash('other') }), /receipt/)
  assert.throws(() => verifyPublication(Buffer.from([0xff])))
  assert.throws(() => verifyPublication('{"format":'))
  const shorter = exportPublication(store, { paths: [visible], through: through - 1 })
  assert.equal(verifyPublication(shorter).pinned, false)
  assert.throws(() => verifyPublication(shorter, expected), /receipt/)
})

test('only a signed suffix can be shared after the unsigned legacy period', (t) => {
  const { store, key, record } = fixture(t, true)
  const old = record([opened(hidden, secretText)])
  const end = old.at(-1)!.seq
  setSecret(key)
  assert.throws(() => exportPublication(store, { paths: [], through: end }), /Legacy/)
  const all = record([opened(), edit])
  assert.throws(() => exportPublication(store, { paths: [visible], through: end }), /Legacy/)
  const p = exportPublication(store, { paths: [visible], through: all.at(-1)!.seq })
  assert.equal(p.first, end + 1)
  assert.equal(p.legacyThrough, end)
  assert.equal(p.rows[0].prev, '0'.repeat(64))
  assert.match(verifyPublication(p, pins(p)).label, /unproven/)
  assert.ok(!JSON.stringify(p).includes(hidden))
  const reopened = record([opened(visible, edited)])
  const longer = exportPublication(store, { paths: [visible], through: reopened.at(-1)!.seq })
  assert.deepEqual(longer.rows.slice(0, p.rows.length), p.rows)
})

test('invalid paths and non-file metadata are never disclosed even if requested', (t) => {
  const { store, record } = fixture(t)
  const through = record([opened(), { kind: 'terminal_start', text: secretText, time: start }]).at(-1)!.seq
  const p = exportPublication(store, { paths: [visible], through })
  for (const name of [
    '../x',
    'a/./b',
    'a//x',
    '/absolute',
    'C:/x',
    'x:.txt',
    'a\\b',
    'x/.naimov/data',
    'CON.txt',
    'a. ',
    'untitled:Untitled-1',
    'x#cell-2',
    'x\u202ey',
  ]) {
    assert.throws(() => exportPublication(store, { paths: [name], through }), /safe relative/)
    assert.throws(() => verifyPublication(p, { files: { [name]: originalBytes } }), /Unsafe/)
  }
  assert.throws(() => exportPublication(store, { paths: [hidden], through }), /no shareable/)
  assert.throws(() => exportPublication(store, { paths: [visible, visible], through }), /Duplicate/)
  assert.throws(() => exportPublication({ ...store, source: 'watch' }, { paths: [], through }))
})

test('a disk rename requires both names and invalidates any hidden source snapshot', (t) => {
  const { store, record } = fixture(t)
  const meta = { identity: 'demo', size: 5, mtime_ns: '12', mode: 0 }
  const scan = (name: string): Activity[] => {
    const batch = { id: randomUUID(), reason: 'change' as const, multiple: false }
    return [
      { kind: 'disk', time: start, disk: { op: 'inventory', batch, names: [name], unreadable: [] } },
      { kind: 'disk', time: start, disk: { op: 'file', batch, path: name, bytes: originalBytes, meta } },
      { kind: 'disk', time: start, disk: { op: 'finish', batch } },
    ]
  }
  const entries = record([...scan(visible), ...scan(hidden)])
  const through = entries.at(-1)!.seq
  const partial = exportPublication(store, { through, paths: [visible] })
  assert.equal(verifyPublication(partial).files[0].status, 'redacted')
  assert.throws(() => verifyPublication(partial, file(originalBytes)), /No final/)
  assert.ok(!JSON.stringify(partial).includes(hidden))
  const complete = exportPublication(store, { through, paths: [visible, hidden] })
  assert.equal(complete.rows.find((r) => r.disclosure?.kind === 'rename')?.source, 'watch')
  const state = verifyPublication(complete, { files: { [hidden]: originalBytes } })
  assert.equal(state.files.find((f) => f.path === visible)?.status, 'deleted')
  assert.equal(state.files.find((f) => f.path === hidden)?.status, 'verified')
})

test('a hidden editor rename invalidates the old path even after disclosure removal by a recipient', (t) => {
  const { store, record } = fixture(t)
  const entries = record([opened(), edit, { kind: 'rename', from: visible, path: hidden, time: start + 2 }])
  const through = entries.at(-1)!.seq
  const full = exportPublication(store, { through, paths: [visible, hidden] })
  const expected = pins(full)
  const rename = full.rows.find((r) => r.disclosure?.kind === 'rename')!
  assert.equal(rename.disclosure?.from, visible)
  assert.equal(rename.disclosure?.snapshot, finalBytes.toString('base64'))
  assert.equal(verifyPublication(full, { ...expected, files: { [hidden]: finalBytes } }).pinned, true)
  delete rename.disclosure
  const withheld = verifyPublication(full, expected)
  assert.equal(withheld.pinned, true)
  assert.equal(withheld.files[0].status, 'redacted')
  assert.throws(() => verifyPublication(full, { ...expected, ...file(finalBytes) }), /No final/)
  assert.ok(!JSON.stringify(full).includes(hidden))
})

test('capture verification is bound to the profile, journal, prior receipt and safe projection', (t) => {
  const { key } = fixture(t)
  const id = createJournalId()
  const row: Record<string, unknown> = {
    seq: 1,
    t: new Date(start).toISOString(),
    kind: 'baseline',
    path: { data: visible },
    after: hash(original),
  }
  const receipt = sealRow(row, id)
  assert.equal(verifyRow(row).receipt, receipt)
  assert.throws(() => verifyRow(row, id, hash('bad')))
  assert.throws(() => verifyRow(row, createJournalId()))
  assert.throws(() => verifyRow({ ...row, after: hash('bad') }))
  setSecret(newSecret())
  assert.throws(() => verifyRow(row))
  setSecret(key)
  const other = { ...row, publication: undefined }
  assert.notEqual(sealRow(other, id), receipt)
  setSecret()
  assert.throws(() => verifyRow(row))
  assert.throws(() => sealRow({ ...row, publication: undefined }, id))
})

test('an exact allowlist never discloses another spelling of a Windows path', (t) => {
  const { record, store } = fixture(t)
  const other = visible.toUpperCase()
  const entries = record([
    opened(),
    { kind: 'delete', time: start + 1, path: visible },
    { ...opened(other, secretText), time: start + 2 },
  ])
  const through = entries.at(-1)!.seq
  assert.deepEqual(publicationPaths(store, through), [other, visible].sort())
  const one = exportPublication(store, { through, paths: [visible] })
  assert.ok(!JSON.stringify(one).includes(other))
  assert.ok(!JSON.stringify(one).includes(Buffer.from(secretText).toString('base64')))
  assert.equal(verifyPublication(one).files[0]?.status, 'redacted')
  const both = exportPublication(store, { through, paths: [other, visible] })
  assert.ok(both.rows.some((r) => r.disclosure?.path === other))
  assert.ok(both.rows.some((r) => r.disclosure?.path === visible))
})

test('export-time notes preserve capture receipts and leave ordinary v1 shares unchanged', (t) => {
  const { record, store } = fixture(t)
  const entries = record([opened(), edit])
  const through = entries.find((e) => e.kind === 'edit')!.seq
  const cutoff = { paths: [visible], through }
  const plain = exportPublication(store, cutoff)
  assert.equal(plain.format, 'naimov-proof-v1')
  assert.ok(!Object.hasOwn(plain, 'notes') && !Object.hasOwn(plain, 'notesSignature'))
  assert.deepEqual(verifyPublication(plain).notes, [])
  assert.deepEqual(exportPublication(store, { ...cutoff, notes: [] }), plain)

  const notes = [
    { seq: entries.find((e) => e.kind === 'baseline')!.seq, title: 'Start', note: 'Original greeting' },
    { seq: through, title: 'Decision 🧭', note: 'Kept this version.\n\t理由はここ。' },
    { seq: through, title: 'Review', note: '<b>This stays literal</b>' },
  ]
  const annotated = exportPublication(store, { ...cutoff, notes })
  assert.equal(annotated.format, 'naimov-proof-v2')
  assert.deepEqual(annotated.rows, plain.rows)
  assert.notEqual(annotated.receipt, plain.receipt)
  assert.deepEqual(exportPublication(store, cutoff), plain)
  assert.ok(!JSON.stringify(annotated).includes(secretText))
  setSecret()
  const result = verifyPublication(Buffer.from(JSON.stringify(annotated)), {
    ...pins(annotated),
    ...file(finalBytes),
  })
  assert.equal(result.pinned, true)
  assert.deepEqual(result.notes, notes)
  assert.match(result.label, /signed at export/i)
  assert.throws(() => verifyPublication(plain, pins(annotated)), /receipt/)
  assert.throws(() => verifyPublication(annotated, pins(plain)), /receipt/)
})

test('an annotated receipt binds the ordered text, exact anchors and signed cutoff', (t) => {
  const { record, store } = fixture(t)
  const entries = record([opened(), edit, { kind: 'save', path: visible, time: start + 2, text: edited }])
  const seq = entries.find((e) => e.kind === 'edit')!.seq
  const notes = [
    { seq, title: 'Question', note: 'What changed?' },
    { seq, title: 'Answer', note: 'The punctuation.' },
  ]
  const earlier = exportPublication(store, { through: seq, paths: [visible], notes })
  const proof = exportPublication(store, { through: entries.at(-1)!.seq, paths: [visible], notes })
  const expected = pins(proof)
  const tamper = (alter: (p: Publication) => void) => {
    const p = structuredClone(proof)
    alter(p)
    assert.throws(() => verifyPublication(p))
    assert.throws(() => verifyPublication(p, expected))
  }
  tamper((p) => {
    p.notes![0].note = 'Different explanation'
  })
  tamper((p) => {
    p.notes![0].title = 'Different title'
  })
  tamper((p) => {
    p.notes![0].seq = entries.find((e) => e.kind === 'save')!.seq
  })
  tamper((p) => p.notes!.reverse())
  tamper((p) => p.notes!.pop())
  tamper((p) => {
    delete p.notesSignature
  })
  tamper((p) => {
    delete p.notes
  })
  tamper((p) => {
    p.notes = []
  })
  tamper((p) => {
    p.notesSignature = Buffer.alloc(64).toString('base64')
  })
  tamper((p) => {
    p.notesSignature = earlier.notesSignature
    p.receipt = earlier.receipt
  })
  tamper((p) => {
    delete p.rows[seq - p.first].disclosure
  })
  tamper((p) => Object.assign(p.notes![0], { file: hidden }))
  tamper((p) => {
    p.format = 'naimov-proof-v1'
  })
  const stripped = structuredClone(proof)
  stripped.format = 'naimov-proof-v1'
  delete stripped.notes
  delete stripped.notesSignature
  assert.throws(() => verifyPublication(stripped), /receipt/)
  stripped.receipt = stripped.rows.at(-1)!.receipt
  assert.throws(() => verifyPublication(stripped, expected), /receipt/)
})

test('notes require disclosed records in the prefix and bounded, validated text', (t) => {
  const { record, store } = fixture(t)
  const entries = record([opened(hidden, secretText), opened(), edit])
  const through = entries.find((e) => e.kind === 'edit')!.seq
  const options = { through, paths: [visible] }
  const item = { seq: through, title: 'Intent', note: 'Short note' }
  const selected = (notes: SharedNote[]) => exportPublication(store, { ...options, notes })
  assert.throws(
    () =>
      exportPublication(store, {
        ...options,
        hidden: [[through, through]],
        notes: [item],
      }),
    /disclosed/
  )
  for (const seq of [0, -1, 1, through + 1, through - 0.5, entries.find((e) => e.kind === 'baseline')!.seq])
    assert.throws(() => selected([{ ...item, seq }]), /disclosed/)
  for (const title of ['', '  ', ' padded', 'a\tb', 'a\nb', 'x'.repeat(121)])
    assert.throws(() => selected([{ ...item, title }]), /note/)
  for (const note of ['', ' \n\t', 'a\rb', 'a\0b', 'x\u202ey', '\ud800', 'x'.repeat(3001)])
    assert.throws(() => selected([{ ...item, note }]), /note/)
  const leaking = { ...item, file: hidden, privateKey: secretText }
  assert.throws(() => selected([leaking]), /schema/)
  assert.throws(() => selected(Array(MAX_PUBLICATION_NOTES + 1).fill(item)), /256/)
  const max = { ...item, title: 'a'.repeat(120), note: 'b'.repeat(3000) }
  const proof = selected([max, ...Array(MAX_PUBLICATION_NOTES - 1).fill(item)])
  assert.equal(verifyPublication(proof).notes.length, MAX_PUBLICATION_NOTES)
})
