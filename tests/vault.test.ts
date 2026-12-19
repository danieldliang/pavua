import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import * as path from 'node:path'
import * as fs from 'node:fs'
import {
  activeOptions,
  centralOptions,
  canonical,
  externalPath,
  initialLocations,
  folderIdentity,
  missingPreferredBase,
  optionsFor,
  projectId,
  storeId,
} from '../src/storage'
import { migrateVault, reportVault } from '../src/vault'
import { discover } from '../src/discovery'
import { archiveRoot } from '../src/vaultArchive'
import { Reader } from '../src/reader'
import { Journal } from '../src/journal'
import { anchorFile, days, hash, rows } from '../src/chain'
import type { OpenOptions } from '../src/model'

function fixture(t: TestContext) {
  const root = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(root, { recursive: true })
  const dir = fs.mkdtempSync(path.join(root, 'vault-'))
  const project = path.join(dir, 'Folder Ω')
  const local = path.join(dir, 'profile')
  const checkpoints = path.join(local, 'naimov', 'checkpoints', 'vscode')
  const drive = path.join(dir, 'USB test')
  for (const name of [local, project, drive]) fs.mkdirSync(name)
  const home = { local, rust: local }
  const config = { ...initialLocations(), selected: drive, known: [drive], automaticFallback: true }
  const localStore = centralOptions(project, checkpoints, config)
  const external = activeOptions(project, checkpoints, config)
  t.after(() => {
    assert.equal(path.dirname(dir), root)
    assert.ok(path.basename(dir).startsWith('vault-'))
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  })
  return { project, local, dir, home, checkpoints, drive, config, localStore, external }
}

const repeated = 'one payload '.repeat(600)
function capture(location: OpenOptions, content = repeated) {
  const j = new Journal(location)
  try {
    j.write([
      { kind: 'open', path: 'one.txt', time: Date.now(), text: content },
      { kind: 'open', path: 'two.txt', time: Date.now(), text: content },
    ])
  } finally {
    j.close()
  }
}

test('new recordings default to a shared user directory, discover without preferences and leave no project files', async (t) => {
  const { project, local, home, checkpoints } = fixture(t)
  const location = activeOptions(project, checkpoints, initialLocations())
  assert.equal(location.directory, externalPath(local, projectId(project)))
  capture(location)
  const writer = new Journal(location)
  try {
    writer.write([
      {
        kind: 'disk',
        time: Date.now(),
        disk: {
          op: 'file',
          path: 'one.txt',
          meta: { size: Buffer.byteLength(repeated), mtime_ns: '100', mode: 0 },
          batch: { id: 'disk-sample', reason: 'change', multiple: false },
          bytes: Buffer.from(repeated),
        },
      },
    ])
  } finally {
    writer.close()
  }
  assert.deepEqual(fs.readdirSync(project), [])
  const found = await discover(project, { ...initialLocations(), last: location.directory }, [], home)
  assert.deepEqual(found.notices, [])
  assert.deepEqual(
    found.stores.map((item) => item.directory),
    [location.directory]
  )
  const stats = await reportVault(project, initialLocations(), home, [], 'verify')
  assert.equal(stats.verified, true)
  const usage = stats.stores[0]
  assert.equal(usage.issue, undefined)
  assert.equal(usage.raw, Buffer.byteLength(repeated))
  assert.equal(usage.logical, 3 * usage.raw)
  assert.equal(usage.blobs, 1)
  assert.ok(usage.packed < usage.raw)
  assert.ok(usage.records === usage.anchored && usage.records > 0)
})

test('reconnect migrates signed local history, preserves device pins, and never counts a copy twice', async (t) => {
  const { project, drive, config, home, checkpoints, external } = fixture(t)
  capture(external, 'external start')
  const gone = drive + '-detached'
  fs.renameSync(drive, gone)
  const fallback = activeOptions(project, checkpoints, { ...config, last: external.directory })
  assert.equal(fallback.storage?.kind, 'fallback')
  capture(fallback, 'fallback')
  assert.ok(!fs.existsSync(path.join(project, '.naimov')))
  const pin = anchorFile(fallback)
  const original = fs.readFileSync(pin)
  fs.renameSync(gone, drive)
  const next = activeOptions(project, checkpoints, { ...config, last: fallback.directory })
  const migrated = await migrateVault(next, fallback.directory)
  assert.equal(migrated.head, [...rows(fallback.directory)].at(-1)?.hash)
  assert.deepEqual(original, fs.readFileSync(pin))
  assert.ok(fs.existsSync(fallback.directory))
  assert.deepEqual(await migrateVault(next, fallback.directory), migrated)
  capture(next, 'back online')
  const found = await discover(project, { ...config, last: next.directory }, [], home)
  assert.deepEqual(found.notices, [])
  assert.equal(found.stores.length, 2)
  assert.equal(new Set(found.stores.map((s) => s.id)).size, 2)
  const away = fallback.directory + '-missing'
  fs.renameSync(fallback.directory, away)
  const recovered = await discover(project, config, [], home)
  assert.deepEqual(recovered.notices, [])
  assert.equal(recovered.stores.length, 2)
  const copy = recovered.stores.find((s) => s.origin === fallback.directory)!
  assert.equal(copy.id, hash(canonical(fallback.directory)).slice(0, 24))
  assert.equal(copy.directory, migrated.archive)
  const r = new Reader(copy, '')
  try {
    const report = r.refresh(true)
    assert.equal(report.issue, undefined)
    assert.equal(report.count, migrated.records)
    const text = r.events.find((e) => e.kind === 'baseline')!
    assert.equal(r.revision(text).data!.toString(), 'fallback')
  } finally {
    r.close()
  }
  fs.renameSync(away, fallback.directory)
  capture(fallback, 'another fallback')
  const migration2 = await migrateVault(next, fallback.directory)
  assert.ok(migration2.records > migrated.records)
  assert.ok(fs.existsSync(migration2.archive))
  assert.equal(fs.existsSync(migrated.archive), false)
  assert.equal(fs.readdirSync(path.dirname(migration2.archive)).length, 2)
})

test('migration refuses active writers, damaged blobs, unexpected owners and stale staged snapshots', async (t) => {
  const { localStore, external } = fixture(t)
  const open = new Journal(localStore)
  try {
    await assert.rejects(migrateVault(external, localStore.directory), /Stop recording|writer/)
  } finally {
    open.close()
  }
  capture(localStore)
  const id = hash(repeated)
  const blob = path.join(localStore.directory, 'blobs', id.slice(0, 2), id + '.zst')
  const prior = fs.readFileSync(blob)
  fs.writeFileSync(blob, 'corrupt')
  await assert.rejects(migrateVault(external, localStore.directory))
  assert.equal(fs.existsSync(external.directory), false)
  fs.writeFileSync(blob, prior)
  capture(external)
  const owner = path.join(external.directory, 'owner.json')
  const valid = fs.readFileSync(owner)
  fs.writeFileSync(owner, '{}')
  await assert.rejects(migrateVault(external, localStore.directory), /different project/)
  assert.equal(fs.existsSync(archiveRoot(external.directory, localStore.directory)), false)
  fs.writeFileSync(owner, valid)
  const destinationLog = path.join(external.directory, days(external.directory)[0])
  const journal = fs.readFileSync(destinationLog)
  fs.appendFileSync(destinationLog, '{')
  await assert.rejects(migrateVault(external, localStore.directory))
  assert.equal(fs.existsSync(archiveRoot(external.directory, localStore.directory)), false)
  fs.writeFileSync(destinationLog, journal)
  const first = await migrateVault(external, localStore.directory)
  const log = path.join(first.archive, days(first.archive)[0])
  fs.appendFileSync(log, '{')
  await assert.rejects(migrateVault(external, localStore.directory))
  assert.deepEqual(fs.readFileSync(blob), prior)
})

test('a missing external original is served from a matching copy; stale copies cannot satisfy newer checkpoints', async (t) => {
  const { home, drive, config, external, localStore, project } = fixture(t)
  capture(external)
  const archived = await migrateVault(localStore, external.directory)
  assert.ok(archived.records > 0)
  const copied = await reportVault(project, config, home, [], 'verify')
  assert.ok(copied.archiveBytes >= archived.bytes)
  fs.renameSync(drive, drive + '-away')
  const offline = await discover(project, config, [], home)
  assert.deepEqual(offline.notices, [])
  assert.equal(offline.stores[0].origin, external.directory)
  fs.renameSync(drive + '-away', drive)
  capture(external, 'newer')
  fs.renameSync(drive, drive + '-away')
  const stale = await discover(project, config, [], home)
  assert.equal(stale.stores.length, 0)
  assert.equal(stale.notices[0].issue, 'Offline or missing')
})

test('legacy project copy has the original identity; manual cleanup only removes project-specific derived indexes', async (t) => {
  const { home, project, checkpoints, local, localStore } = fixture(t)
  const legacy = optionsFor(project, checkpoints, initialLocations())
  capture(legacy)
  const archived = await migrateVault(localStore, legacy.directory)
  assert.equal(path.basename(path.dirname(archived.archive)), storeId(legacy.directory))
  fs.renameSync(legacy.directory, legacy.directory + '-stopped')
  const audit = await reportVault(project, initialLocations(), home, [], 'verify')
  assert.equal(audit.stores[0].issue, undefined)
  assert.equal(audit.stores[0].store.origin, legacy.directory)
  const cache = path.join(local, 'naimov', 'browser', 'index', projectId(project).slice(0, 24))
  fs.mkdirSync(cache, { recursive: true })
  const index = path.join(cache, 'a'.repeat(64) + '.index.zst')
  fs.writeFileSync(index, 'cache')
  const keep = path.join(cache, 'notes.txt')
  fs.writeFileSync(keep, 'keep')
  const pin = fs.readFileSync(anchorFile(legacy))
  const result = await reportVault(project, initialLocations(), home, [], 'clean')
  assert.equal(result.reclaimed, 5)
  assert.equal(fs.existsSync(index), false)
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep')
  assert.deepEqual(fs.readFileSync(anchorFile(legacy)), pin)
})

test('destination junction cannot redirect migrated history into another folder', async (t) => {
  const { dir, external, localStore, drive } = fixture(t)
  capture(localStore)
  const victim = path.join(dir, 'other')
  fs.mkdirSync(victim)
  fs.symlinkSync(victim, path.join(drive, 'naimov'), 'junction')
  await assert.rejects(migrateVault(external, localStore.directory))
  assert.deepEqual(fs.readdirSync(victim), [])
})

test('a replacement drive cannot receive an initial recording or any verified copies', async (t) => {
  const { drive, project, checkpoints, config, localStore } = fixture(t)
  const bound = { ...config, selectedIdentity: folderIdentity(drive) }
  const pending = activeOptions(project, checkpoints, bound)
  capture(localStore)
  fs.renameSync(drive, drive + ' original')
  fs.mkdirSync(drive)
  assert.ok(missingPreferredBase(drive, bound.selectedIdentity))
  assert.equal(activeOptions(project, checkpoints, bound).storage?.kind, 'fallback')
  assert.throws(() => activeOptions(project, checkpoints, { ...bound, automaticFallback: false }), /replaced/)
  assert.throws(() => capture(pending), /replaced/)
  await assert.rejects(migrateVault(pending, localStore.directory), /replaced/)
  assert.deepEqual(fs.readdirSync(drive), [])
})
