import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  seal,
  unseal,
  sealLine,
  openLine,
  isSealed,
  opaqueName,
  newSecret,
  setSecret,
  parseRecovery,
  recoveryDocument,
  fingerprint,
} from '../src/secure'
import { applyRestore, previewRestore, previewUndo, listSnapshots } from '../src/restore'
import { centralOptions, checkStore, initialLocations, optionsFor } from '../src/storage'
import { Journal } from '../src/journal'
import { hash, inspect, readPrivacy, rows } from '../src/chain'
import { seedExample } from '../src/playground'
import { exportPublication, verifyPublication } from '../src/publication'
import { protectHistory, migrateVault } from '../src/vault'
import { Reader } from '../src/reader'
import type { Store } from '../src/browserModel'

function fixture(t: TestContext) {
  const base = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'privacy-'))
  const project = path.join(root, 'workspace'),
    local = path.join(root, 'device'),
    safety = path.join(root, 'safety')
  fs.mkdirSync(project)
  fs.mkdirSync(local)
  const checkpoints = path.join(local, 'naimov', 'checkpoints', 'vscode')
  const opts = centralOptions(project, checkpoints, initialLocations())
  const store: Store = {
    id: 'original',
    label: 'Original',
    project,
    checkpoints,
    directory: opts.directory,
    source: 'vscode',
  }
  setSecret(newSecret())
  t.after(() => {
    setSecret()
    assert.equal(path.dirname(root), base)
    assert.match(path.basename(root), /^privacy-/)
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })
  return { root, store, opts, project, safety, local }
}
const cli = (...args: string[]) =>
  spawnSync(process.execPath, [path.join(__dirname, 'cli.js'), ...args], { encoding: 'utf8', timeout: 12000 })
const name = 'not-public-Ω.txt',
  text = 'Keep this unmistakable draft out of every public copy.'
function writeDocument(opts: ReturnType<typeof centralOptions>, value = text) {
  const j = new Journal(opts)
  j.write([{ kind: 'open', path: name, time: Date.now(), text: value }])
  j.close()
}
function checkDisk(folder: string) {
  for (const file of fs.readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
    const full = path.join(folder, file)
    if (fs.lstatSync(full).isFile()) {
      const raw = fs.readFileSync(full)
      assert.ok(!raw.includes(name) && !raw.includes(text), 'Unexpected plaintext stored in ' + file)
      assert.ok(!file.includes(hash(text)))
    }
  }
}
test('sealed data authenticates header, ciphertext, role and tag, and recovers the signing identity', (t) => {
  fixture(t)
  const recovery = recoveryDocument(),
    id = fingerprint(),
    sample = seal(text, 'A'),
    key = opaqueName(hash(text))
  assert.ok(isSealed(sample))
  assert.notDeepEqual(seal(text, 'A'), sample)
  assert.throws(() => unseal(sample, 'B', true))
  for (const byte of [0, 8, 27, sample.length - 17, sample.length - 1]) {
    const changed = Buffer.from(sample)
    changed[byte] ^= 1
    assert.throws(() => unseal(changed, 'A', true))
  }
  assert.throws(() => openLine(sealLine(text, 'A') + ' ', 'A', true))
  assert.throws(() => parseRecovery(recovery.replace(id, 'a'.repeat(64))))
  setSecret(newSecret())
  assert.throws(() => unseal(sample, 'A'))
  setSecret(parseRecovery(recovery).secret)
  assert.equal(fingerprint(), id)
  assert.equal(opaqueName(hash(text)), key)
  assert.equal(unseal(sample, 'A', true).toString(), text)
})
test('safety snapshot contents and manifests are encrypted, recoverable and fail closed on tampering', async (t) => {
  const { project, safety } = fixture(t)
  const file = path.join(project, name)
  fs.writeFileSync(file, text)
  const plan = await previewRestore(project, [{ path: name, data: Buffer.from('replacement') }])
  const id = await applyRestore(plan, safety)
  checkDisk(safety)
  assert.equal((await listSnapshots(project, safety))[0].id, id)
  const undo = await previewUndo(project, safety, id)
  assert.equal(undo.changes[0].after?.data.toString(), text)
  const raw = fs.readdirSync(safety, { recursive: true, encoding: 'utf8' }).find((f) => f.endsWith('.bin'))!
  const payload = path.join(safety, raw)
  const b = fs.readFileSync(payload)
  b[b.length - 1] ^= 1
  fs.writeFileSync(payload, b)
  await assert.rejects(previewUndo(project, safety, id), /authentication/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'replacement')
})
for (const mixed of [false, true]) {
  test('opt-in conversion preserves all hashes and the unsigned boundary · mixed ' + mixed, async (t) => {
    const { root, store, opts } = fixture(t)
    const dir = store.directory
    setSecret()
    writeDocument(opts)
    const cut = inspect(opts, true).seq
    const drive = path.join(root, 'drive')
    fs.mkdirSync(drive)
    const dest = optionsFor(store.project, store.checkpoints, initialLocations(), drive)
    if (!mixed) await migrateVault(dest, dir)
    setSecret(newSecret())
    if (mixed) writeDocument(opts)
    const before = inspect(opts, true)
    const log = [...rows(dir)]
    const result = await protectHistory(store)
    assert.equal(result.head, before.head)
    assert.equal(readPrivacy(dir)?.first, cut + 1)
    assert.equal(readPrivacy(dir)?.protectedLegacy, true)
    assert.deepEqual([...rows(dir)], log)
    assert.equal(inspect(opts, true, { path: name, through: cut }).result, text)
    checkDisk(dir)
    assert.throws(() => exportPublication(store, { paths: [name], through: cut }), /precedes/)
    if (!mixed) await assert.rejects(migrateVault(dest, dir), /different encryption/)
    writeDocument(opts)
    const after = inspect(opts, true)
    const r = new Reader(store, '')
    assert.equal(r.refresh(true).issue, undefined)
    r.close()
    const pub = exportPublication(store, { paths: [name], through: after.seq })
    assert.equal(pub.legacyThrough, cut)
    assert.equal(verifyPublication(pub).files[0].status, 'verified')
    await assert.rejects(protectHistory(store), /already encrypted/)
  })
}
test('conversion rejects live writers, unrecognized files and interrupted swaps', async (t) => {
  const { store, opts } = fixture(t)
  setSecret()
  writeDocument(opts)
  const j = new Journal(opts)
  setSecret(newSecret())
  await assert.rejects(protectHistory(store), /Stop recording/)
  setSecret()
  j.close()
  const state = inspect(opts, true)
  setSecret(newSecret())
  fs.writeFileSync(path.join(store.directory, 'do-not-touch'), 'owner')
  await assert.rejects(protectHistory(store), /recognized/)
  assert.equal(inspect(opts, true).head, state.head)
  fs.mkdirSync(store.directory + '.earlier-' + randomUUID())
  assert.throws(() => checkStore(opts, 'start'), /Interrupted/)
})
test('isolated demo has signed synthetic markers, matching pinned CLI and exact earlier-state file check', (t) => {
  const base = path.join(fixture(t).root, 'Pavua-070-0123456789abcdef')
  const project = path.join(base, 'Playground'),
    home = path.join(base, 'local'),
    profile = path.join(base, 'profile')
  for (const dir of [home, profile, path.join(project, '.naimov')]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(project, '.naimov', 'playground-v1'), 'naimov-playground-v1')
  const latest = 'Hello, Playground!\r\n\r\nThe sky is gold.\r\nClouds at sunset.\r\nTry a new ending!'
  const file = path.join(project, 'hello.txt')
  fs.writeFileSync(file, latest)
  const notes: import('../src/timelineNotes').TimelineNote[] = []
  assert.equal(seedExample(base, project, home, profile, notes), true)
  assert.equal(notes.length, 3)
  assert.ok(notes[0].seq < notes[1].seq && notes[1].seq < notes[2].seq)
  assert.equal(seedExample(base, project, home, profile), false)
  const checkpoints = path.join(home, 'naimov', 'checkpoints', 'vscode')
  const { directory } = centralOptions(project, checkpoints, initialLocations())
  const through = [...rows(directory)].find((row) => row.kind === 'save')!.seq
  const bundle = exportPublication(
    { id: 'demo', source: 'vscode', project, directory, checkpoints, label: 'Demo' },
    { paths: ['hello.txt'], through }
  )
  const earlier = path.join(base, 'earlier.txt')
  fs.writeFileSync(earlier, 'Hello, Playground!\r\n\r\nThe sky is green.\r\n')
  const output = path.join(base, 'demo.pavua-share')
  fs.writeFileSync(output, JSON.stringify(bundle))
  assert.ok(!fs.readFileSync(output, 'utf8').includes('gold'))
  setSecret()
  const args = [
    'verify-share',
    output,
    '--key',
    bundle.fingerprint,
    '--receipt',
    bundle.receipt,
    '--file',
    'hello.txt',
  ]
  const ok = cli(...args, earlier)
  assert.equal(ok.status, 0, ok.stderr)
  assert.ok(JSON.parse(ok.stdout).pinned)
  assert.match(ok.stdout, /simulated Playground/)
  const wrong = cli(...args, file)
  assert.notEqual(wrong.status, 0)
  assert.match(wrong.stderr, /differs/)
  assert.equal(fs.readFileSync(file, 'utf8'), latest)
})
