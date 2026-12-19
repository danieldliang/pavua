import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blake3 } from '@noble/hashes/blake3.js'
import { MAX_SNAPSHOT_BYTES, type VerifiedFile } from '../src/publication'

type Entry = { path: string; size: number; read(): Promise<Uint8Array> }
type Report = {
  wrapped: boolean
  outcome: string
  counts: Record<string, number>
  files: { path: string; status: string; reason?: string }[]
}
const {
  compareProject,
  folderEntries,
  addProjectReport,
}: {
  compareProject(
    signed: VerifiedFile[],
    entries: Entry[],
    source: 'folder' | 'zip'
  ): Promise<{ report: Report; extras: string[]; root: string }>
  folderEntries(rows: { relative: string; file: File }[]): Entry[]
  addProjectReport(
    base: object,
    report: Report
  ): {
    projectFiles: string
    comparisons: { path: string; matches: boolean }[]
  }
} = require('../web/offline.project.js')

function signed(path: string, bytes = 'ok'): VerifiedFile {
  return { path, seq: 1, status: 'verified', digest: Buffer.from(blake3(Buffer.from(bytes))).toString('hex') }
}

function entry(path: string, bytes = 'ok'): Entry {
  return { path, size: Buffer.byteLength(bytes), read: async () => Buffer.from(bytes) }
}

function unreadable(path: string): Entry {
  return { path, size: 1, read: async () => assert.fail('Unexpected file read: ' + path) }
}

test('folder comparisons use relative paths, signed spelling and exact bytes', async () => {
  const entries = folderEntries([
    { relative: 'private/src/A.bin', file: new File(['\0é'], 'A.bin') },
    { relative: 'private/empty', file: new File([], 'empty') },
  ])
  const result = await compareProject([signed('Empty', ''), signed('src/a.bin', '\0é')], entries, 'folder')
  assert.equal(result.report.outcome, 'matched')
  assert.deepEqual(result.report.files, [
    { path: 'Empty', status: 'matched' },
    { path: 'src/a.bin', status: 'matched' },
  ])
  assert.equal(addProjectReport({}, result.report).projectFiles, 'matched')
  assert.throws(() => folderEntries([{ relative: 'a', file: new File([], 'a') }]))
  assert.throws(() => folderEntries([{ relative: 'd/a', file: new File([], 'b') }]))
  assert.throws(() =>
    folderEntries([
      { relative: 'x/a', file: new File([], 'a') },
      { relative: 'y/b', file: new File([], 'b') },
    ])
  )
})

test('duplicate and ambiguous paths fail before reading any candidates', async () => {
  for (const paths of [
    ['x', 'X'],
    ['src/a', 'SRC/A'],
    ['x', 'X/y'],
    ['x/y', 'X'],
    ['root/a', 'root/a'],
  ]) {
    await assert.rejects(compareProject([signed('x')], paths.map(unreadable), 'zip'), /ambiguous|both/i)
  }
  for (const bad of ['../a', 'x/./a', '/root', 'c:/a', 'x//a', 'x\\a', 'a.', 'a ', 'a\u202e', 'a\0b']) {
    await assert.rejects(compareProject([signed('x')], [unreadable('x'), unreadable(bad)], 'folder'), /path/i)
  }
  await assert.rejects(compareProject([signed('A'), signed('a')], [unreadable('a')], 'folder'), /ambiguous/i)
  await assert.rejects(compareProject([], [], 'zip'), /no disclosed/i)
})

test('only one common ZIP wrapper can be stripped, and a direct match takes precedence', async () => {
  const signedRoot = [signed('src/a')]
  const wrapped = [entry('project/src/a')]
  const match = await compareProject(signedRoot, wrapped, 'zip')
  assert.equal(match.root, 'project/')
  assert.equal(match.report.wrapped, true)
  assert.equal(match.report.outcome, 'matched')
  const exact = await compareProject([signed('project/src/a'), ...signedRoot], wrapped, 'zip')
  assert.equal(exact.root, '')
  assert.deepEqual(
    exact.report.files.map((f) => f.status),
    ['matched', 'missing']
  )
  for (const other of [[...wrapped, unreadable('README')], [unreadable('a/b/src/a')]]) {
    const { report, root } = await compareProject(signedRoot, other, 'zip')
    assert.equal(root, '')
    assert.equal(report.counts.missing, 1)
  }
  assert.equal((await compareProject(signedRoot, wrapped, 'folder')).report.outcome, 'mismatch')
})

test('signed state and unexpected files stay distinct, with no reads of withheld or unrelated data', async () => {
  const expected: VerifiedFile[] = [
    signed('a'),
    signed('b', 'line\n'),
    signed('missing'),
    { path: 'removed', status: 'deleted', seq: 2 },
    { path: 'reappeared', status: 'deleted', seq: 3 },
    { path: 'hidden', status: 'redacted', seq: 4 },
    { path: 'uncertain', status: 'gap', seq: 5 },
  ]
  const candidates = [
    entry('private-root/A'),
    entry('private-root/b', 'line\r\n'),
    ...['reappeared', 'hidden', 'uncertain', 'private-name'].map((p) => unreadable('private-root/' + p)),
  ]
  const { report, extras } = await compareProject(expected, candidates, 'zip')
  assert.deepEqual(extras, ['private-name'])
  assert.deepEqual(report.counts, {
    matched: 1,
    different: 1,
    missing: 1,
    deleted: 1,
    unexpected: 1,
    unverified: 2,
    extra: 1,
  })
  assert.deepEqual(report.files.slice(-2), [
    { path: 'hidden', status: 'unverified', reason: 'redacted' },
    { path: 'uncertain', status: 'unverified', reason: 'gap' },
  ])
  const exported = addProjectReport({ projectFiles: 'unchecked' }, report)
  assert.equal(exported.projectFiles, 'mismatch')
  assert.deepEqual(exported.comparisons, [
    { path: 'a', matches: true },
    { path: 'b', matches: false },
  ])
  assert.doesNotMatch(JSON.stringify(exported), /private-root|private-name|line|digest/)
})

test('unavailable endpoints, extras and an all-deleted selection cannot produce a full match', async () => {
  const withExtra = await compareProject([signed('a')], [entry('a'), unreadable('other')], 'folder')
  const hidden = await compareProject(
    [signed('a'), { path: 'old', status: 'redacted', seq: 1 }],
    [entry('a')],
    'folder'
  )
  const absent = await compareProject([{ path: 'removed', status: 'deleted', seq: 1 }], [], 'zip')
  for (const { report } of [withExtra, hidden, absent]) {
    assert.equal(report.outcome, 'incomplete')
    assert.equal(addProjectReport({}, report).projectFiles, 'unchecked')
  }
})

test('oversized and partial reads cannot yield a match', async () => {
  const only = [signed('a')]
  const tooBig = { ...unreadable('a'), size: MAX_SNAPSHOT_BYTES + 1 }
  await assert.rejects(compareProject(only, [tooBig], 'zip'), /16 MiB/)
  await assert.rejects(compareProject(only, [{ ...entry('a'), size: 3 }], 'folder'), /read completely/)
})
