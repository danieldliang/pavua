import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { hash } from '../src/chain'
import {
  applyRestore,
  exportFile,
  exportFiles,
  listSnapshots,
  previewLines,
  previewRestore,
  previewUndo,
  replaceLines,
} from '../src/restore'

function fixture(t: TestContext) {
  const parent = fs.realpathSync.native(os.tmpdir())
  const temp = fs.mkdtempSync(path.join(parent, 'naimov-restore-'))
  const root = path.join(temp, 'workspace')
  const safety = path.join(temp, 'private', 'restore')
  const out = path.join(temp, 'exports')
  fs.mkdirSync(root)
  fs.mkdirSync(out)
  t.after(() => {
    assert.ok(path.dirname(temp) === parent && /^naimov-restore-[A-Za-z0-9]+$/.test(path.basename(temp)))
    fs.rmSync(temp, { recursive: true, force: true })
  })
  return { root, safety, out, temp, file: (name: string) => path.join(root, name) }
}

const edit = (name: string, data: string | null) => ({
  path: name,
  data: data === null ? null : Buffer.from(data),
})

test('project restore previews exact bytes, applies a rename, creation and deletion, and supports undo and redo', async (t) => {
  const { root, safety, file, out } = fixture(t)
  const binary = Buffer.from([0, 10, 255, 127])
  fs.writeFileSync(file('gone'), binary)
  fs.writeFileSync(file('old.txt'), 'move')
  fs.writeFileSync(file('text'), 'current')
  fs.writeFileSync(file('unrelated'), 'private')
  fs.writeFileSync(file('same'), 'same')
  const plan = await previewRestore(root, [
    edit('text', 'history'),
    edit('gone', null),
    edit('old.txt', null),
    edit('nested\\new 🧶.txt', 'move'),
    edit('empty', ''),
    edit('absent', null),
    edit('same', 'same'),
  ])
  assert.equal(plan.changes.length, 5)
  assert.equal(plan.changes[0].before?.data.toString(), 'current')
  assert.equal(plan.changes[0].after?.hash, hash('history'))
  assert.equal(plan.changes[1].before?.size, binary.length)
  assert.equal(plan.changes[1].after, null)
  assert.equal(plan.changes[3].before, null)
  assert.equal(plan.changes[3].path, 'nested/new 🧶.txt')
  assert.equal(plan.changes[4].after?.size, 0)
  assert.deepEqual(await listSnapshots(root, safety), [])
  assert.ok(!fs.existsSync(safety))
  assert.ok(!fs.existsSync(file('nested')))
  const id = await applyRestore(plan, safety)
  assert.equal(fs.readFileSync(file('text'), 'utf8'), 'history')
  assert.ok(!fs.existsSync(file('gone')))
  assert.ok(!fs.existsSync(file('old.txt')))
  assert.equal(fs.readFileSync(file('nested/new 🧶.txt'), 'utf8'), 'move')
  assert.equal(fs.statSync(file('empty')).size, 0)
  assert.equal(fs.readFileSync(file('unrelated'), 'utf8'), 'private')
  assert.equal(fs.readFileSync(file('same'), 'utf8'), 'same')
  const [saved] = await listSnapshots(root, safety)
  assert.equal(saved.id, id)
  assert.deepEqual(
    saved.paths,
    plan.changes.map((c) => c.path)
  )
  assert.deepEqual(await listSnapshots(out, safety), [])
  await assert.rejects(previewUndo(out, safety, id))
  const redoId = await applyRestore(await previewUndo(root, safety, id), safety)
  assert.equal(fs.readFileSync(file('text'), 'utf8'), 'current')
  assert.deepEqual(fs.readFileSync(file('gone')), binary)
  assert.ok(!fs.existsSync(file('empty')))
  assert.ok(!fs.existsSync(file('nested/new 🧶.txt')))
  assert.equal(fs.readFileSync(file('old.txt'), 'utf8'), 'move')
  await applyRestore(await previewUndo(root, safety, redoId), safety)
  assert.equal(fs.readFileSync(file('text'), 'utf8'), 'history')
  assert.ok(!fs.existsSync(file('old.txt')))
  assert.equal((await listSnapshots(root, safety)).length, 3)
})

test('line restore keeps destination BOM, unaffected mixed endings and final newline', async (t) => {
  const { root, safety, file } = fixture(t)
  const current = '\uFEFFone\r\ntwo\r\nthree\nfour'
  fs.writeFileSync(file('a'), current)
  const old = Buffer.from('\uFEFFΩ\n🍏\nthree')
  const plan = await previewLines(root, 'a', old, { start: 1, end: 2 }, { start: 2, end: 2 })
  assert.equal(plan.changes[0].after?.data.toString(), '\uFEFFone\r\nΩ\r\n🍏\r\nthree\nfour')
  await applyRestore(plan, safety)
  assert.equal(fs.readFileSync(file('a'), 'utf8'), '\uFEFFone\r\nΩ\r\n🍏\r\nthree\nfour')
  const first = { start: 1, end: 1 }
  const second = { start: 2, end: 2 }
  assert.equal(replaceLines(Buffer.from('x\n'), old, second, first).toString(), '🍏\n')
  assert.equal(replaceLines(Buffer.from('x\n'), old, first, second).toString(), 'x\nΩ')
  assert.equal(replaceLines(Buffer.from('x\ry\rz'), old, first, { start: 2, end: 3 }).toString(), 'x\rΩ')
  for (const invalid of [0, -1, 1.5, 4, NaN])
    assert.throws(() => replaceLines(old, old, first, { start: invalid, end: invalid }), /Line range/)
  assert.throws(() => replaceLines(old, old, { start: 2, end: 1 }, first), /Line range/)
  assert.throws(() => replaceLines(old, Buffer.from([0xff]), first, first), /UTF-8/)
  assert.throws(() => replaceLines(Buffer.from('\0'), old, first, first), /NUL/)
  await assert.rejects(previewLines(root, 'missing', old, first, first), /existing/)
})

test('unsafe Win32 names, metadata, aliases and file/directory conflicts are rejected before I/O', async (t) => {
  const { root, out } = fixture(t)
  const unsafe = [
    '',
    '.',
    '..',
    'a/./b',
    'a/../b',
    '..\\outside',
    'a//b',
    '/absolute',
    'C:relative',
    'C:\\absolute',
    '\\\\server\\share',
    '\\\\?\\C:\\absolute',
    'a:stream',
    'x.',
    'x ',
    'NUL.txt',
    'CoM1.js',
    'COM³',
    'conin$',
    'lpt2  .foo',
    'a\nb',
    'a*',
    '.Naimov/log',
    'nested/.GIT/config',
    '.jj',
    'nested/.git. /config',
    'naimov/' + 'f'.repeat(24) + '/watch/log',
  ]
  for (const name of unsafe) {
    await assert.rejects(previewRestore(root, [edit(name, 'bad')]), Error, name)
    await assert.rejects(exportFiles(out, [edit(name, 'bad')]), Error, name)
  }
  await assert.rejects(previewRestore(root, [edit('a', null), edit('A', 'replacement')]), /alias/)
  await assert.rejects(previewRestore(root, [edit('a', 'x'), edit('A/b', 'y')]), /Conflicting/)
  await assert.rejects(exportFile(path.join(out, '.naimov', 'log'), Buffer.from('a')))
  assert.deepEqual(fs.readdirSync(root), [])
  assert.deepEqual(fs.readdirSync(out), [])
})

test('refuses hard links, junction ancestors at any depth and junction swaps after preview', async (t) => {
  const { root, file, safety, temp, out } = fixture(t)
  const external = path.join(out, 'target')
  fs.writeFileSync(external, 'external')
  fs.linkSync(external, file('hard'))
  await assert.rejects(previewRestore(root, [edit('hard', 'new')]), /unlinked/)
  fs.unlinkSync(file('hard'))
  const junction = (name: string) => fs.symlinkSync(out, name, 'junction')
  const plan = await previewRestore(root, [edit('child/target', 'new')])
  junction(file('child'))
  await assert.rejects(applyRestore(plan, safety), /Linked/)
  await assert.rejects(previewRestore(root, [edit('child/target', null)]), /Linked/)
  await assert.rejects(exportFile(file('child/ new'), Buffer.from('x')), /Linked/)
  const other = await previewRestore(root, [edit('new', 'safe')])
  junction(path.join(temp, 'private'))
  await assert.rejects(applyRestore(other, safety), /Linked/)
  assert.deepEqual(fs.readdirSync(out), ['target'])
  assert.equal(fs.readFileSync(external, 'utf8'), 'external')
})

test('preflight refuses stale targets and nested safety directories, undo protects subsequent edits', async (t) => {
  const { root, file, safety } = fixture(t)
  fs.writeFileSync(file('a'), 'before')
  const plan = await previewRestore(root, [edit('a', 'after'), edit('b', 'new')])
  await assert.rejects(applyRestore(plan, file('snapshots')), /outside/)
  assert.ok(!fs.existsSync(file('snapshots')))
  fs.writeFileSync(file('b'), 'concurrent')
  await assert.rejects(applyRestore(plan, safety), /changed/)
  assert.equal(fs.readFileSync(file('a'), 'utf8'), 'before')
  fs.unlinkSync(file('b'))
  fs.writeFileSync(file('a'), 'edited')
  await assert.rejects(applyRestore(plan, safety), /changed/)
  await assert.rejects(previewRestore(root, [{ ...edit('a', 'x'), expectedHash: hash('before') }]), /changed/)
  const id = await applyRestore(await previewRestore(root, [edit('a', 'after')]), safety)
  fs.writeFileSync(file('a'), 'subsequent')
  await assert.rejects(previewUndo(root, safety, id), /changed/)
  assert.equal(fs.readFileSync(file('a'), 'utf8'), 'subsequent')
})

test('failure during a batch rolls back additions, deletions and replacements in reverse order', async (t) => {
  const { root, file, safety } = fixture(t)
  fs.writeFileSync(file('a'), 'before')
  fs.writeFileSync(file('b'), 'deleted')
  fs.writeFileSync(file('c'), 'current')
  const plan = await previewRestore(root, [
    edit('a', 'after'),
    edit('nested/added', 'new'),
    edit('b', null),
    edit('c', 'blocked'),
  ])
  let commits = 0
  await assert.rejects(
    applyRestore(plan, safety, () => {
      if (++commits === 4) throw Error('editor became dirty')
    }),
    /editor became dirty/
  )
  assert.equal(commits, 4)
  assert.deepEqual(fs.readdirSync(root).sort(), ['a', 'b', 'c'])
  assert.equal(fs.readFileSync(file('a'), 'utf8'), 'before')
  assert.equal(fs.readFileSync(file('b'), 'utf8'), 'deleted')
  assert.equal(fs.readFileSync(file('c'), 'utf8'), 'current')
  assert.deepEqual(await listSnapshots(root, safety), [])
})

test('a concurrent writer is protected even when a rollback cannot complete', async (t) => {
  const { root, file, safety } = fixture(t)
  const plan = await previewRestore(root, [edit('a', 'first'), edit('b', 'second')])
  let commits = 0
  await assert.rejects(
    applyRestore(plan, safety, () => {
      if (++commits === 2) {
        fs.writeFileSync(file('a'), 'external')
        throw Error('forced error')
      }
    }),
    /Rollback incomplete/
  )
  assert.equal(fs.readFileSync(file('a'), 'utf8'), 'external')
  assert.ok(!fs.existsSync(file('b')))
  assert.equal((await listSnapshots(root, safety)).length, 1)
})

test('damaged safety payloads and manifests are detected before undo', async (t) => {
  const { root, file, safety } = fixture(t)
  fs.writeFileSync(file('a'), 'old')
  const plan = await previewRestore(root, [edit('a', 'new')])
  const id = await applyRestore(plan, safety)
  const folder = path.join(safety, fs.readdirSync(safety)[0], id)
  await assert.rejects(previewUndo(root, safety, '../escape'), /Invalid/)
  fs.writeFileSync(path.join(folder, hash('old') + '.bin'), 'bad')
  await assert.rejects(previewUndo(root, safety, id), /damaged/)
  fs.writeFileSync(path.join(folder, 'manifest.json'), '{}')
  await assert.rejects(previewUndo(root, safety, id), /Damaged/)
  assert.equal(fs.readFileSync(file('a'), 'utf8'), 'new')
})

test('exports never overwrite or delete existing files and preflight the complete selection', async (t) => {
  const { out } = fixture(t)
  const restored = path.join(out, 'copy.txt')
  await exportFile(restored, Buffer.from('copy'))
  await assert.rejects(exportFile(restored, Buffer.from('new')), /overwrite/)
  await assert.rejects(exportFiles(out, [edit('a', 'new'), edit('copy.txt', 'collision')]), /overwrite/)
  await assert.rejects(exportFiles(out, [edit('copy.txt', null)]), /deletion/)
  assert.deepEqual(fs.readdirSync(out), ['copy.txt'])
  assert.equal(fs.readFileSync(restored, 'utf8'), 'copy')
  await exportFiles(out, [edit('nested/empty', ''), { path: 'nested/bytes', data: Buffer.from([0, 255]) }])
  assert.equal(fs.statSync(path.join(out, 'nested/empty')).size, 0)
  assert.deepEqual(fs.readFileSync(path.join(out, 'nested/bytes')), Buffer.from([0, 255]))
})

test('rechecks the file after hashing and refuses a last-minute external edit', async (t) => {
  const { root, file, safety } = fixture(t)
  for (const next of ['replacement', null]) {
    fs.writeFileSync(file('target'), 'original')
    const plan = await previewRestore(root, [edit('target', next)])
    await assert.rejects(
      applyRestore(plan, safety, () => {
        fs.writeFileSync(file('target'), 'competing writer')
      }),
      /changed/
    )
    assert.equal(fs.readFileSync(file('target'), 'utf8'), 'competing writer')
    assert.deepEqual(fs.readdirSync(root), ['target'])
  }
})

test('current files above the safety budget and read-only targets are refused before snapshotting', async (t) => {
  const { root, file } = fixture(t)
  fs.writeFileSync(file('large'), '')
  fs.truncateSync(file('large'), 256 * 1024 * 1024 + 1)
  await assert.rejects(previewRestore(root, [edit('large', null)]), /256 MiB/)
  fs.writeFileSync(file('protected'), 'old')
  fs.chmodSync(file('protected'), 0o444)
  try {
    await assert.rejects(previewRestore(root, [edit('protected', 'new')]), /read-only/)
  } finally {
    fs.chmodSync(file('protected'), 0o600)
  }
})

test('undo after a partially applied restore skips already recovered files and blocks divergent files', async (t) => {
  const { root, file, safety } = fixture(t)
  fs.writeFileSync(file('one'), 'A')
  const plan = await previewRestore(root, [edit('one', 'B'), edit('two', 'added')])
  const id = await applyRestore(plan, safety)
  fs.unlinkSync(file('two'))
  const undo = await previewUndo(root, safety, id)
  assert.deepEqual(
    undo.changes.map((item) => item.path),
    ['one']
  )
  await applyRestore(undo, safety)
  assert.equal(fs.readFileSync(file('one'), 'utf8'), 'A')
  fs.writeFileSync(file('two'), 'new work')
  await assert.rejects(previewUndo(root, safety, id), /changed/)
  assert.equal(fs.readFileSync(file('two'), 'utf8'), 'new work')
})
