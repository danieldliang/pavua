import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Journal } from '../src/journal'
import { hash, inspect, rows } from '../src/chain'
import { DiskScanner } from '../src/diskScanner'
import { DiskMonitor } from '../src/diskMonitor'
import { DiskJournal } from '../src/diskJournal'
import { allowedName, CHUNK_SIZE } from '../src/diskTypes'
import { Reader } from '../src/reader'
import { buildTimeline } from '../src/timeline'
import { Session } from '../src/session'
import { optionsFor, initialLocations } from '../src/storage'

function fixture(t: TestContext) {
  const base = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'disk-case-'))
  const project = path.join(root, 'project'),
    local = path.join(root, 'local')
  fs.mkdirSync(project)
  fs.mkdirSync(local)
  const options = optionsFor(
    project,
    path.join(local, 'naimov', 'checkpoints', 'vscode'),
    initialLocations(),
    local
  )
  const dir = options.directory
  const file = (rel: string) => path.join(project, rel)
  function history() {
    const reader = new Reader(
      {
        id: 'sample',
        source: 'vscode',
        project,
        directory: dir,
        checkpoints: options.checkpoints,
        label: 'History',
      },
      path.join(root, 'indexes')
    )
    const report = reader.refresh(true)
    assert.equal(report.issue, undefined)
    assert.equal(report.count, report.anchored)
    return reader
  }
  function journal() {
    const writer = new Journal(options)
    const scanner = new DiskScanner(project, async (items) => writer.write(items))
    return { writer, scanner }
  }
  const disk = () => [...rows(dir)].filter((row) => row.channel === 'watch')
  t.after(() => {
    assert.equal(path.dirname(root), base)
    assert.ok(path.basename(root).startsWith('disk-case-'))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 7, retryDelay: 150 })
  })
  return { file, project, dir, root, options, history, journal, disk }
}

test('disk and editor share the same blobs, while repeated scans avoid duplicate content records', async (t) => {
  const { file, dir, options, history, journal, disk } = fixture(t)
  const text = 'same text ✈️'
  fs.writeFileSync(file('first.txt'), text)
  fs.writeFileSync(file('second.txt'), text)
  const { writer, scanner } = journal()
  writer.write([{ kind: 'open', path: 'first.txt', time: Date.now(), text }])
  await scanner.scan('startup')
  await scanner.scan('rescan', new Set(), true, true)
  await scanner.scan('change', new Set(['first.txt']), false)
  writer.close()
  assert.ok(inspect(options, true).count > 0)
  assert.equal(disk().length, 2)
  assert.ok(disk().every((row) => row.kind === 'baseline' && row.after === hash(text)))
  const shard = path.join(dir, 'blobs', hash(text).slice(0, 2))
  assert.deepEqual(fs.readdirSync(shard), [hash(text) + '.zst'])
  const reader = history()
  const versions = reader.events.filter((e) => e.kind === 'baseline')
  assert.equal(versions.length, 3)
  assert.equal(versions.filter((e) => e.source === 'watch').length, 2)
  for (const e of versions) assert.equal(reader.revision(e).data?.toString(), text)
  reader.close()
})

test('UTF-8 and UTF-16 disk deltas preserve BOM, surrogate boundaries and byte offsets', async (t) => {
  const { file, options, history, journal, disk } = fixture(t)
  const encode = (i: number, s: string) => {
    if (i === 0) return Buffer.from(s)
    const b = Buffer.from(s, 'utf16le')
    return i === 1 ? b : b.swap16()
  }
  const texts = ['\ufeffbefore\r\n😸 end', '\ufeffbefore\r\n😹 end', '\ufeffbravo\r\n😹\r\n']
  const { writer, scanner } = journal()
  for (const text of texts) {
    for (let i = 0; i < 3; i++) fs.writeFileSync(file(i + '.txt'), encode(i, text))
    await scanner.scan('change', new Set(['0.txt', '1.txt', '2.txt']))
  }
  writer.close()
  assert.ok(inspect(options, true).count > 0)
  assert.equal(disk().filter((e) => e.kind === 'edit').length, 6)
  const reader = history()
  for (let i = 0; i < 3; i++) {
    const events = reader.events.filter((e) => e.source === 'watch' && e.path === i + '.txt')
    assert.equal(events.length, 3)
    events.forEach((e, j) => assert.deepEqual(reader.revision(e).data, encode(i, texts[j])))
    assert.deepEqual(reader.changes(events[1]), { inserted: '😹', deleted: '😸' })
  }
  reader.close()
})

test('downtime and directory renames reconcile by physical identity without confusing a later occupant', async (t) => {
  const { file, options, history, journal, disk } = fixture(t)
  fs.mkdirSync(file('src'))
  fs.writeFileSync(file('src/α.txt'), 'first')
  fs.writeFileSync(file('gone'), 'obsolete')
  const initial = journal()
  await initial.scanner.scan('startup')
  initial.writer.close()
  fs.renameSync(file('src'), file('dest'))
  fs.unlinkSync(file('gone'))
  fs.appendFileSync(file('dest/α.txt'), '!')
  const second = journal()
  await second.scanner.scan('startup')
  fs.mkdirSync(file('src'))
  fs.writeFileSync(file('src/α.txt'), 'second')
  await second.scanner.scan('change')
  second.writer.close()
  assert.ok(inspect(options, true).count > 0)
  const changes = disk()
  const original = changes.find((e) => e.path?.data === 'src/α.txt')!
  const rename = changes.find((e) => e.kind === 'rename')!
  assert.equal(rename.from?.data, 'src/α.txt')
  assert.equal(rename.path?.data, 'dest/α.txt')
  assert.equal(rename.file_id, original.file_id)
  assert.equal(changes.find((e) => e.kind === 'delete')?.path?.data, 'gone')
  assert.notEqual(changes.at(-1)!.file_id, original.file_id)
  const reader = history()
  assert.equal(
    reader.revision(reader.events.filter((e) => e.path === 'dest/α.txt').at(-1)!).data?.toString(),
    'first!'
  )
  reader.close()
})

test('large binary revisions share chunks, replay byte for byte and detect corrupted stored blobs', async (t) => {
  const { file, dir, options, history, journal, disk } = fixture(t)
  const start = Buffer.alloc(CHUNK_SIZE * 3 + 1, 0)
  const changed = Buffer.from(start)
  changed[CHUNK_SIZE + 12] = 255
  const { writer, scanner } = journal()
  fs.writeFileSync(file('data.bin'), start)
  await scanner.scan('startup')
  fs.writeFileSync(file('data.bin'), changed)
  await scanner.scan('change', new Set(['data.bin']))
  writer.close()
  assert.ok(inspect(options, true).count > 0)
  const actual = disk()
  assert.equal(actual.length, 2)
  assert.equal(actual[1].mode, 'chunks')
  const keys = (actual[1].chunks as { data: string }[]).map((c) => c.data)
  assert.equal(keys.length, 4)
  assert.equal(new Set(keys).size, 3)
  const reader = history()
  const revisions = reader.events.filter((e) => e.source === 'watch')
  assert.deepEqual(reader.revision(revisions[0]).data, start)
  assert.deepEqual(reader.revision(revisions[1]).data, changed)
  reader.close()
  const corrupted = keys[1]
  fs.writeFileSync(path.join(dir, 'blobs', corrupted.slice(0, 2), corrupted + '.zst'), 'broken')
  assert.throws(() => inspect(options, true))
})

test('links, private stores, alternate data streams and device paths cannot become captured bytes', async (t) => {
  const { file, root, journal, disk } = fixture(t)
  for (const name of [
    '.NAIMOV/contents',
    'nested/.git/ref',
    '../relative',
    './a',
    'text:private',
    'a/b.',
    './nul',
    'CON.txt',
    'a\\b',
  ])
    assert.equal(allowedName(name), false)
  for (const name of ['.git', '.jj', '.naimov', 'src/.NAIMOV']) {
    fs.mkdirSync(file(name), { recursive: true })
    fs.writeFileSync(file(name + '/secret'), 'do not store')
  }
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'secret'), 'private')
  fs.symlinkSync(outside, file('redirect'), 'junction')
  fs.linkSync(path.join(outside, 'secret'), file('shared'))
  fs.writeFileSync(file('record.txt'), 'ok')
  const { writer, scanner } = journal()
  await scanner.scan('startup')
  writer.close()
  assert.deepEqual(
    disk().map((e) => e.path?.data),
    ['record.txt']
  )
})

test('unavailable directories do not generate false deletion records', (t) => {
  const { root } = fixture(t)
  const records: string[] = []
  const capture = new DiskJournal(root)
  const batch = { id: '1', reason: 'startup' as const, multiple: false }
  capture.write(
    {
      time: 1,
      kind: 'disk',
      disk: {
        op: 'file',
        path: 'blocked/file',
        meta: { size: 2, mtime_ns: '1', mode: 0 },
        bytes: Buffer.from('hi'),
        batch,
      },
    },
    (kind) => records.push(kind)
  )
  capture.write(
    { time: 1, kind: 'disk', disk: { op: 'inventory', names: [], unreadable: ['blocked'], batch } },
    (kind) => records.push(kind)
  )
  capture.write({ time: 1, kind: 'disk', disk: { op: 'finish', batch } }, (kind) => records.push(kind))
  assert.deepEqual(records, ['create'])
})

async function until(condition: () => boolean, why: string) {
  const deadline = Date.now() + 8500
  while (!condition()) {
    if (Date.now() >= deadline) throw Error(why)
    await delay(40)
  }
}

test('real filesystem worker settles saves, batches external edits, honors pause and drains on close', async (t) => {
  const { file, options, history, journal, disk } = fixture(t)
  fs.writeFileSync(file('main.ts'), 'a')
  const { writer } = journal()
  const warnings: string[] = []
  const monitor = new DiskMonitor(
    options,
    async (items) => writer.write(items),
    (issue) => {
      if (issue) warnings.push(issue)
    }
  )
  try {
    await monitor.start()
    await until(() => disk().some((r) => r.kind === 'baseline'), 'initial baseline not captured')
    fs.writeFileSync(file('main.ts'), 'b')
    fs.writeFileSync(file('second.ts'), 'c')
    await until(() => disk().some((r) => r.path?.data === 'second.ts'), 'filesystem notification missed')
    const edits = disk().filter((r) => r.reason === 'change')
    assert.equal(edits.length, 2)
    assert.equal(edits[0].batch_id, edits[1].batch_id)
    await monitor.pause()
    const count = disk().length
    fs.writeFileSync(file('main.ts'), 'temporary')
    await delay(190)
    assert.equal(disk().length, count)
    fs.writeFileSync(file('main.ts'), 'resumed')
    fs.unlinkSync(file('second.ts'))
    await monitor.resume()
    await until(() => disk().some((r) => r.kind === 'delete'), 'missing deletion while paused')
    assert.ok(!disk().some((e) => e.after === hash('temporary')))
    fs.writeFileSync(file('main.ts'), 'last edit')
  } finally {
    await monitor.close()
    writer.close()
  }
  assert.deepEqual(warnings, [])
  assert.equal(disk().at(-1)?.after, hash('last edit'))
  assert.ok(inspect(options, true).count > 0)
  history().close()
})

test('combined session keeps unsaved editor contents independent from conflicting external bytes', async (t) => {
  const { file, options, history, disk, dir } = fixture(t)
  fs.writeFileSync(file('hello.txt'), 'saved')
  const errors: string[] = []
  const session = new Session(
    { ...options, capture: 'both' },
    (error) => errors.push(error.message),
    (error) => errors.push(error)
  )
  await session.begin()
  try {
    session.queue({
      kind: 'open',
      time: Date.now(),
      path: 'hello.txt',
      text: 'unsaved',
      fields: { dirty: true },
    })
    await until(
      () => fs.existsSync(dir) && disk().some((r) => r.kind === 'baseline'),
      'observer baseline not available'
    )
    fs.writeFileSync(file('hello.txt'), 'external')
    await until(() => disk().some((r) => r.after === hash('external')), 'external write not recorded')
    assert.equal(await session.replay('hello.txt', new Date(Date.now() + 1000).toISOString()), 'unsaved')
  } finally {
    await session.close()
  }
  assert.deepEqual(errors, [])
  const reader = history()
  const last = reader.events.filter((e) => e.source === 'watch').at(-1)!
  assert.equal(reader.revision(last).data?.toString(), 'external')
  reader.close()
})

test('editor save and disk payload group into one logical version without losing raw evidence', async (t) => {
  const { file, journal, history } = fixture(t)
  const { writer, scanner } = journal()
  const name = 'example.ts'
  fs.writeFileSync(file(name), 'first')
  writer.write([{ kind: 'open', path: name, text: 'first', time: Date.now() }])
  await scanner.scan('startup')
  writer.write([
    {
      kind: 'edit',
      path: name,
      time: Date.now(),
      changes: [
        {
          line: 0,
          column: 5,
          end_line: 0,
          end_column: 5,
          rangeOffset: 5,
          rangeLength: 0,
          text: '!',
        },
      ],
      fields: { intent: 'typed', dirty: true },
    },
    { kind: 'save', path: name, time: Date.now(), text: 'first!', fields: { dirty: false, reason: 'save' } },
  ])
  fs.writeFileSync(file(name), 'first!')
  await scanner.scan('change', new Set([name]))
  writer.close()
  const reader = history()
  const options = { path: name, kinds: ['@content'] }
  const points = buildTimeline(reader.events, options)
  assert.deepEqual(
    points.map((p) => p.event.kind),
    ['baseline', 'edit', 'save']
  )
  const paired = points[2].members
  assert.ok(paired.some((e) => e.source === 'vscode' && e.kind === 'save'))
  assert.ok(paired.some((e) => e.source === 'watch' && e.kind === 'edit'))
  assert.equal(buildTimeline(reader.events, { ...options, merged: false }).length, 5)
  reader.close()
})

test('failed worker acknowledgement recovers with a fresh inventory and a visible health transition', async (t) => {
  const { file, journal, options, dir, disk } = fixture(t)
  fs.writeFileSync(file('example.txt'), 'recover')
  const { writer } = journal()
  const states: (string | undefined)[] = []
  let first = true
  const monitor = new DiskMonitor(
    options,
    async (items) => {
      if (first) {
        first = false
        throw Error('Synthetic write refusal')
      }
      writer.write(items)
    },
    (issue) => states.push(issue)
  )
  try {
    await monitor.start()
    await until(
      () =>
        fs.existsSync(dir) &&
        disk().some((r) => r.after === hash('recover')) &&
        states.length > 0 &&
        states.at(-1) === undefined,
      'failed to recover observer'
    )
    assert.ok(states.some((v) => v?.includes('Synthetic write refusal')))
  } finally {
    await monitor.close()
    writer.close()
  }
  assert.ok(inspect(options, true).count > 0)
})

test('text replay accepts unopened files through edits, rename and delete, preserving binary export boundaries', async (t) => {
  const { file, options, journal, disk } = fixture(t)
  const { writer, scanner } = journal()
  const scan = () => scanner.scan('rescan', new Set(), true, true)
  fs.writeFileSync(file('before.txt'), 'first')
  fs.writeFileSync(file('other.bin'), Buffer.from([0, 3, 1]))
  await scan()
  const first = disk().at(-1)!.seq
  fs.writeFileSync(file('before.txt'), 'first🌙')
  await scan()
  const changed = disk().at(-1)!.seq
  fs.renameSync(file('before.txt'), file('after.txt'))
  await scan()
  const renamed = disk().at(-1)!.seq
  fs.unlinkSync(file('after.txt'))
  await scan()
  writer.close()
  const replay = (path: string, through = Number.MAX_SAFE_INTEGER) =>
    inspect(options, true, { path, through }).result
  assert.equal(replay('before.txt', first), 'first')
  assert.equal(replay('before.txt', changed), 'first🌙')
  assert.equal(replay('after.txt', renamed), 'first🌙')
  assert.throws(() => replay('before.txt', renamed), /No document/)
  assert.throws(() => replay('after.txt'), /No document/)
  assert.throws(() => replay('other.bin'), /binary/)
})
