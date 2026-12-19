import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { days, hash, inspect, readPrivacy, recordHash, rows, saveBlob, startPrivacy } from '../src/chain'
import { Journal } from '../src/journal'
import { Reader } from '../src/reader'
import { CHUNK_SIZE } from '../src/diskTypes'
import type { Store } from '../src/browserModel'
import type { Activity } from '../src/model'
import { initialLocations, activeOptions, checkStore } from '../src/storage'
import { survey } from '../src/vaultSurvey'
import { migrate } from '../src/vaultMigration'
import { archiveStore } from '../src/vaultArchive'
import {
  isSealed,
  isSealedLine,
  newSecret,
  opaqueName,
  openLine,
  seal,
  sealLine,
  setSecret,
  unseal,
} from '../src/secure'

function fixture(t: TestContext) {
  const root = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(root, { recursive: true })
  const scratch = fs.mkdtempSync(path.join(root, 'encrypted-writer-'))
  const project = path.join(scratch, 'project'),
    local = path.join(scratch, 'profile'),
    cache = path.join(scratch, 'index')
  for (const dir of [project, local]) fs.mkdirSync(dir)
  const checkpoints = path.join(local, 'naimov', 'checkpoints', 'vscode')
  const options = activeOptions(project, checkpoints, initialLocations())
  const directory = options.directory
  const store: Store = { project, checkpoints, directory, source: 'vscode', id: 'vscode', label: 'test' }
  const secret = newSecret()
  setSecret(secret)
  t.after(() => {
    setSecret()
    assert.equal(path.dirname(scratch), root)
    assert.ok(path.basename(scratch).startsWith('encrypted-writer-'))
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 6, retryDelay: 125 })
  })
  return {
    options,
    secret,
    directory,
    store,
    home: { local, rust: local },
    cache,
    scratch,
    marker: path.join(directory, 'private.v1'),
  }
}
const name = 'confidential-island-α.txt'
const body = 'reserved text 🪐\n'.repeat(550)
const change = 'inserted private text'
const start = new Date(2026, 2, 18, 20)
const time = start.getTime()
const open: Activity = { kind: 'open', time, path: name, text: body }
const edit: Activity = {
  kind: 'edit',
  time,
  path: name,
  fields: { dirty: true },
  changes: [{ line: 0, column: 0, end_line: 0, end_column: 0, rangeOffset: 0, rangeLength: 0, text: change }],
}
function disk(text: string, when = time): Activity {
  return {
    kind: 'disk',
    time: when,
    disk: {
      op: 'file',
      path: name,
      bytes: Buffer.from(text),
      meta: { size: Buffer.byteLength(text), mtime_ns: String(when), mode: 0 },
      batch: { id: 'external', reason: 'change', multiple: false },
    },
  }
}
function blob(dir: string, id: string) {
  return path.join(dir, 'blobs', id.slice(0, 2), id + '.zst')
}
function lines(file: string) {
  const raw = fs.readFileSync(file)
  return (file.endsWith('.zst') ? zstdDecompressSync(raw) : raw).toString().trimEnd().split('\n')
}

test('private editor and disk history share protected blobs, rotate days and resume from a protected index', async (t) => {
  const { options, directory, store, cache, home, marker } = fixture(t)
  const writer = new Journal(options, start)
  writer.write([open, disk(body), edit, { kind: 'terminal_output', time, text: body }])
  writer.log(change)
  const reader = new Reader(store, cache)
  assert.equal(reader.refresh().issue, undefined)
  const observed = reader.events.find((e) => e.kind === 'edit')!
  assert.equal(observed.after, hash(change + body))
  assert.equal(reader.revision(observed).data?.toString(), change + body)
  assert.equal(reader.changes(observed).inserted, change)
  reader.close()
  const index = path.join(cache, fs.readdirSync(cache)[0])
  assert.ok(isSealed(fs.readFileSync(index)))
  const warm = new Reader(store, cache)
  assert.equal(warm.refresh().issue, undefined)
  writer.write([disk(change + body, time + 1)])
  assert.equal(warm.refresh().issue, undefined)
  assert.equal(warm.revision(warm.events.at(-1)!).data?.toString(), change + body)
  const tomorrow = new Date(time + 86400000)
  writer.close(tomorrow)
  assert.equal(warm.refresh(true).issue, undefined)
  warm.close()
  const resumed = new Journal(options, tomorrow)
  resumed.write([disk('!' + change + body, tomorrow.getTime())])
  resumed.close(tomorrow)
  const entries = [...rows(directory)]
  assert.equal(days(directory).length, 2)
  assert.ok(entries.every((e) => e.publication && e.hash === recordHash(e)))
  assert.equal(inspect(options, true, { path: name, through: entries.length }).result, '!' + change + body)
  assert.equal(readPrivacy(directory)?.first, 1)
  assert.ok(isSealed(fs.readFileSync(marker)))
  for (const [file, domain] of [
    ...days(directory).map((day) => [day, 'journal']),
    ['files.jsonl', 'registry'],
    ['tool.log', 'diagnostics'],
  ]) {
    for (const line of lines(path.join(directory, file))) {
      assert.ok(isSealedLine(line))
      assert.ok(!line.includes(name) && !line.includes(change))
      assert.ok(openLine(line, domain, true))
      assert.throws(() => openLine(line, 'other', true))
    }
  }
  const id = hash(body)
  const packed = fs.readFileSync(blob(directory, opaqueName(id)))
  assert.ok(!fs.existsSync(blob(directory, id)))
  assert.ok(isSealed(packed))
  assert.equal(zstdDecompressSync(unseal(packed, 'blob/' + id, true)).toString(), body)
  const stats = await survey(store.project, initialLocations(), home, [], 'verify')
  assert.equal(stats.stores[0].issue, undefined)
  // The resumed disk writer stores a full new base after an earlier delta.
  const resumedBlob = fs.readFileSync(blob(directory, opaqueName(hash('!' + change + body))))
  assert.equal(stats.stores[0].blobs, 2)
  assert.equal(stats.stores[0].logical, 3 * Buffer.byteLength(body) + Buffer.byteLength('!' + change + body))
  assert.equal(stats.stores[0].packed, packed.length + resumedBlob.length)
})

test('encrypted deduplication rejects damaged or mismatched objects without replacing them', (t) => {
  const { options, directory } = fixture(t)
  checkStore(options, 'start')
  for (const data of [Buffer.alloc(0), Buffer.from(body)]) {
    const id = hash(data)
    const file = blob(directory, opaqueName(id))
    saveBlob(directory, id, data)
    const original = fs.readFileSync(file)
    saveBlob(directory, id, data)
    assert.deepEqual(fs.readFileSync(file), original)
    const damaged = Buffer.from(original)
    damaged[damaged.length - 1] ^= 1
    const mismatch = seal(zstdCompressSync(Buffer.alloc(data.length || 1)), 'blob/' + id)
    for (const bad of [damaged, mismatch, zstdCompressSync(data)]) {
      fs.writeFileSync(file, bad)
      assert.throws(() => saveBlob(directory, id, data))
      assert.deepEqual(fs.readFileSync(file), bad)
    }
  }
})

test('absent and wrong keys reject warm reads, inspection and writes without altering the journal', (t) => {
  const { options, secret, directory, marker, store, cache } = fixture(t)
  const writer = new Journal(options, start)
  writer.write([open])
  const reader = new Reader(store, cache)
  assert.equal(reader.refresh().issue, undefined)
  setSecret()
  assert.throws(() => writer.write([edit]))
  assert.throws(() => writer.log(change))
  assert.throws(() => reader.revision(reader.events.at(-1)!))
  setSecret(secret)
  writer.close(start)
  const file = path.join(directory, days(directory)[0])
  const before = fs.readFileSync(file)
  const privateBytes = fs.readFileSync(marker)
  for (const key of [undefined, newSecret()]) {
    setSecret(key)
    assert.ok(reader.refresh().issue)
    assert.equal(reader.events.length, 0)
    assert.throws(() => inspect(options))
    assert.throws(() => new Journal({ ...options, requireAnchors: false }, start))
    assert.deepEqual(fs.readFileSync(file), before)
    assert.deepEqual(fs.readFileSync(marker), privateBytes)
    assert.ok(!fs.existsSync(path.join(directory, 'writer.lock')))
  }
  setSecret(secret)
  assert.equal(reader.refresh().issue, undefined)
  fs.unlinkSync(marker)
  assert.ok(reader.refresh().issue)
  assert.throws(() => new Journal(options, start), /marker/)
  setSecret()
  assert.throws(() => new Journal({ ...options, requireAnchors: false }, start), /marker/)
  assert.deepEqual(fs.readFileSync(file), before)
  setSecret(secret)
  fs.writeFileSync(marker, privateBytes)
  assert.equal(reader.refresh(true).issue, undefined)
  reader.close()
})

test('authenticated journals reject plaintext, unsigned or altered records and forged markers', (t) => {
  const { options, directory, marker, store, cache } = fixture(t)
  const writer = new Journal(options, start)
  writer.write([open, edit])
  writer.close(start)
  const file = path.join(directory, days(directory)[0])
  const original = lines(file)
  const reader = new Reader(store, cache)
  assert.equal(reader.refresh().issue, undefined)
  const latest = [...rows(directory)].at(-1)!
  const unprotected = JSON.stringify(latest)
  const unsigned = { ...latest }
  delete unsigned.publication
  unsigned.hash = recordHash(unsigned)
  const forged = { ...latest, publication: { ...(latest.publication as object), receipt: 'f'.repeat(64) } }
  forged.hash = recordHash(forged)
  for (const replacement of [
    unprotected,
    sealLine(JSON.stringify(unsigned), 'journal'),
    sealLine(JSON.stringify(forged), 'journal'),
    sealLine(unprotected, 'registry'),
  ]) {
    fs.writeFileSync(file, [...original.slice(0, -1), replacement, ''].join('\n'))
    assert.ok(reader.refresh().issue)
    assert.throws(() => inspect(options, true))
    assert.throws(() => new Journal(options, start))
  }
  fs.writeFileSync(file, [...original, ''].join('\n'))
  const valid = readPrivacy(directory)!
  for (const payload of [
    Buffer.from(JSON.stringify(valid)),
    seal(JSON.stringify({ ...valid, first: 2 }), 'private.v1'),
    seal(JSON.stringify({ ...valid, journalId: 'a'.repeat(64) }), 'private.v1'),
  ]) {
    fs.writeFileSync(marker, payload)
    assert.ok(reader.refresh().issue)
    assert.throws(() => inspect(options, true))
    assert.throws(() => new Journal(options, start))
  }
  reader.close()
})

test('legacy records stay readable with a signed suffix and cannot substitute cleartext for a protected blob', (t) => {
  const { options, directory, secret, store, cache } = fixture(t)
  setSecret()
  const old = new Journal(options, start)
  old.write([open, disk(body)])
  old.close(start)
  const legacy = inspect(options, true)
  assert.equal(legacy.privacy, undefined)
  const reader = new Reader(store, cache)
  assert.equal(reader.refresh().issue, undefined)
  reader.close()
  setSecret(secret)
  const upgraded = new Journal(options, start)
  assert.match(upgraded.warning!, /unencrypted/)
  upgraded.write([open, disk(change + body), edit])
  upgraded.close(start)
  const all = [...rows(directory)]
  assert.equal(readPrivacy(directory)?.first, legacy.seq + 1)
  assert.ok(all.slice(0, legacy.seq).every((e) => !e.publication))
  assert.ok(all.slice(legacy.seq).every((e) => e.publication))
  assert.equal(inspect(options, true, { path: name, through: legacy.seq }).result, body)
  assert.equal(reader.refresh(true).issue, undefined)
  reader.close()
  assert.ok(isSealed(fs.readFileSync(path.join(cache, fs.readdirSync(cache)[0]))))
  const id = hash(body)
  const keyed = blob(directory, opaqueName(id))
  assert.ok(fs.existsSync(blob(directory, id)))
  fs.writeFileSync(keyed, zstdCompressSync(body))
  assert.throws(() => inspect(options, true))
  assert.ok(reader.refresh(true).issue)
  fs.unlinkSync(keyed)
  assert.throws(() => inspect(options, true), /missing blob/)
  assert.ok(reader.refresh(true).issue)
  reader.close()
})

test('a durable first marker survives interruption and verified migration preserves private identity', async (t) => {
  const { options, directory, store, marker, scratch } = fixture(t)
  checkStore(options, 'start')
  const expected = startPrivacy(directory, 1)
  const writer = new Journal(options, start)
  writer.write([open, edit])
  writer.close(start)
  assert.deepEqual(readPrivacy(directory), expected)
  const drive = path.join(scratch, 'drive')
  fs.mkdirSync(drive)
  const destination = activeOptions(store.project, store.checkpoints, {
    ...initialLocations(),
    selected: drive,
    known: [drive],
  })
  const copy = await migrate(destination, directory)
  assert.deepEqual(fs.readFileSync(path.join(copy.archive, 'private.v1')), fs.readFileSync(marker))
  const archived = new Reader(archiveStore(copy.archive, store.project, store.checkpoints, directory), '')
  assert.equal(archived.refresh(true).issue, undefined)
  assert.equal(
    archived.revision(archived.events.find((e) => e.kind === 'edit')!).data?.toString(),
    change + body
  )
  archived.close()
})

test('signed editor rename retains the open buffer and encrypted disk chunks reject substitution', (t) => {
  const { options, directory, store, cache } = fixture(t)
  const writer = new Journal(options, start)
  const moved = 'renamed.txt'
  const part = Buffer.alloc(CHUNK_SIZE, 0xa2),
    tail = Buffer.from([1, 0, 3])
  const a = hash(part),
    b = hash(tail),
    bytes = Buffer.concat([part, part, tail])
  writer.write([
    open,
    edit,
    { kind: 'rename', time, from: name, path: moved },
    { kind: 'disk', time, disk: { op: 'chunk', bytes: part, key: a } },
    { kind: 'disk', time, disk: { op: 'chunk', bytes: tail, key: b } },
    {
      kind: 'disk',
      time,
      disk: {
        op: 'file',
        path: 'binary.bin',
        chunks: [a, a, b],
        digest: hash(bytes),
        meta: { size: bytes.length, mode: 0, mtime_ns: '2' },
        batch: { id: 'chunks', reason: 'change', multiple: false },
      },
    },
  ])
  writer.close(start)
  const reader = new Reader(store, cache)
  assert.equal(reader.refresh(true).issue, undefined)
  const renamed = reader.events.find((e) => e.kind === 'rename')!
  assert.equal(renamed.after, hash(change + body))
  assert.equal(reader.revision(renamed).data?.toString(), change + body)
  assert.deepEqual(reader.revision(reader.events.find((e) => e.path === 'binary.bin')!).data, bytes)
  const second = blob(directory, opaqueName(b))
  fs.writeFileSync(second, fs.readFileSync(blob(directory, opaqueName(a))))
  assert.ok(reader.refresh(true).issue)
  assert.throws(() => inspect(options, true))
  reader.close()
})
