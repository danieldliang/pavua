import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { HistoryEngine } from '../src/historyEngine'
import { discover } from '../src/discovery'
import { initialLocations, optionsFor } from '../src/storage'
import type { DiskBatch, DiskUpdate } from '../src/diskTypes'
import { previewRestore, applyRestore, previewUndo } from '../src/restore'
import { Journal } from '../src/journal'
import { days, hash, proof, recordHash, ZERO, type Entry } from '../src/chain'
import type { Activity } from '../src/model'
import type { Report } from '../src/browserModel'

const file = 'src/notes.txt'
const start = 'original'
const saved = 'Saved λ'
const current = 'live file outside history'
const epoch = new Date(2026, 8, 5, 10, 30).getTime()

function fixture(t: TestContext) {
  const root = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(root, { recursive: true })
  const dir = fs.mkdtempSync(path.join(root, 'browser-engine-'))
  const project = path.join(dir, 'test workspace')
  const home = path.join(dir, 'device')
  const code = path.join(dir, 'Code')
  const cache = path.join(dir, 'cache')
  fs.mkdirSync(path.join(project, 'src'), { recursive: true })
  fs.mkdirSync(home)
  fs.mkdirSync(code)
  const engine = new HistoryEngine(project, cache)
  t.after(() => {
    engine.close()
    assert.equal(path.dirname(dir), root)
    assert.ok(path.basename(dir).startsWith('browser-engine-'))
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 })
  })
  const opts = optionsFor(project, path.join(home, 'naimov', 'checkpoints', 'vscode'), initialLocations())
  function journal(items: Activity[]) {
    const writer = new Journal(opts, new Date(items[0].time - 1))
    try {
      writer.write(items)
    } finally {
      writer.close(new Date(items.at(-1)!.time + 1))
    }
  }
  async function locations() {
    const result = await discover(project, initialLocations(), [], { local: home, rust: home })
    assert.deepEqual(result.notices, [])
    return result.stores
  }
  return { engine, project, code, home, dir, opts, journal, locations }
}

function edit(time: number, offset: number, length: number, text: string, intent = 'typed'): Activity {
  return {
    path: file,
    kind: 'edit',
    time,
    fields: { dirty: true, intent, confidence: 'likely' },
    changes: [
      {
        rangeOffset: offset,
        rangeLength: length,
        line: 0,
        column: offset,
        end_line: 0,
        end_column: offset + length,
        text,
      },
    ],
  }
}

function session(time: number): Activity[] {
  return [
    { kind: 'open', path: file, time: time - 5, text: start, fields: { dirty: false } },
    edit(time - 4, 0, start.length, saved, 'pasted'),
    { kind: 'save', path: file, time, text: saved, fields: { reason: 'save', dirty: false } },
    {
      kind: 'selection',
      path: file,
      time: time + 1,
      fields: { selections: [{ anchor: [0, 2], active: [0, 5] }] },
    },
    {
      kind: 'visible_ranges',
      path: file,
      time: time + 1,
      fields: {
        ranges: [
          [
            [0, 0],
            [0, 7],
          ],
        ],
      },
    },
    edit(time + 2, saved.length, 0, '!'),
    edit(time + 2, saved.length + 1, 0, '?'),
  ]
}

function assertHealthy(reports: Report[], count: number) {
  assert.equal(reports.length, count)
  for (const r of reports) {
    assert.equal(r.issue, undefined, r.store.source + ': ' + r.issue)
    assert.ok(r.count > 0, r.store.source)
    assert.equal(r.anchored, r.count, r.store.source)
  }
}

const text = (value: Uint8Array | null) => (value === null ? null : Buffer.from(value).toString())

test('editor frames compare same-ms edits, previous, pinned, saved and live versions without writing', async (t) => {
  const { project, journal, engine, locations } = fixture(t)
  const disk = path.join(project, file)
  fs.writeFileSync(disk, current)
  journal(session(epoch))
  assertHealthy(engine.scan(await locations()).reports, 1)
  const result = engine.timeline({ path: file, kinds: ['@edits'] })
  assert.equal(result.list.length, 3)
  const first = engine.frame({ index: 0 })
  assert.equal(first.selected.text, saved)
  assert.equal(first.other.text, start)
  assert.equal(first.trusted, true)
  const middle = engine.frame({ index: 1, compare: 'current' })
  assert.equal(middle.selected.text, saved + '!')
  assert.equal(middle.other.text, current)
  assert.deepEqual(middle.selections, [{ anchor: [0, 2], active: [0, 5] }])
  assert.deepEqual(middle.visible, [{ start: 0, end: 0 }])
  const last = engine.frame({ index: 2, compare: 'previous' })
  assert.equal(last.selected.text, saved + '!?')
  assert.equal(last.other.text, saved + '!')
  assert.equal(engine.frame({ index: 2, compare: 'two', other: 0 }).other.text, saved)
  assert.equal(engine.frame({ index: 2, compare: 'disk' }).other.text, saved)
  assert.equal(engine.timeline({ intents: ['typed'] }, middle.event.id).selected, 0)
  assert.throws(() => engine.choose({ scope: 'file', index: 0, id: first.event.id }), /changed|reselect/i)
  const request = { index: 0, id: middle.event.id }
  for (const scope of ['project', 'file', 'selected', 'lines'] as const) {
    const chosen = engine.choose({ ...request, scope, paths: [file] })
    assert.equal(chosen.length, 1)
    assert.equal(chosen[0].path, file)
    assert.equal(text(chosen[0].data), saved + '!')
  }
  assert.equal(fs.readFileSync(disk, 'utf8'), current)
  assert.equal(engine.timeline({ search: 'deleted', query: 'original' }).list.length, 1)
  assert.equal(engine.timeline({ search: 'inserted', query: 'SAVED .', regex: true }).list.length, 1)
  assert.equal(engine.timeline({ search: 'content', query: 'λ!?' }).list.length, 1)
  const stats = engine.stats()
  assert.equal(stats.saves, 1)
  assert.equal(stats.edits, 3)
  assert.equal(stats.byIntent.pasted, 1)
  assert.equal(stats.byIntent.typed, 2)
})

test('current comparison exposes the real size of oversized files without a fabricated digest', async (t) => {
  const { project, journal, engine, locations } = fixture(t)
  journal(session(epoch))
  assertHealthy(engine.scan(await locations()).reports, 1)
  engine.timeline({ path: file, kinds: ['edit'] })
  const disk = path.join(project, file)
  const limit = 1024 * 1024
  const bytes = Buffer.alloc(limit, 0x61)
  fs.writeFileSync(disk, bytes)
  const atLimit = engine.frame({ index: 0, compare: 'current' }).other
  assert.equal(atLimit.size, limit)
  assert.equal(atLimit.text.length, limit)
  assert.ok('hash' in atLimit && atLimit.hash === hash(bytes))
  fs.appendFileSync(disk, Buffer.alloc(43_219, 0x62))
  const { selected, other } = engine.frame({ index: 0, compare: 'current' })
  assert.equal(selected.text, saved)
  assert.ok('large' in other && other.large)
  assert.equal(other.size, limit + 43_219)
  assert.equal(other.text, '')
  assert.ok(!('hash' in other) || other.hash === undefined)
  assert.ok(!('data' in other) || other.data === undefined)
  assert.ok(!('absent' in other) || !other.absent)
})

// Preserve the earlier standalone disk journal layout for compatibility.
function watchLifecycle({ project, home }: ReturnType<typeof fixture>) {
  const directory = path.join(project, '.naimov', 'watch')
  const checkpoints = path.join(home, 'naimov', 'checkpoints', 'watch')
  const digest = hash(start)
  const shard = path.join(directory, 'blobs', digest.slice(0, 2))
  fs.mkdirSync(shard, { recursive: true })
  fs.mkdirSync(checkpoints, { recursive: true })
  fs.writeFileSync(path.join(shard, digest + '.zst'), zstdCompressSync(Buffer.from(start)))
  const identity = path.toNamespacedPath(fs.realpathSync.native(project)).toLowerCase()
  const anchor = path.join(checkpoints, hash(identity) + '-original.jsonl')
  let head = ZERO
  for (const [seq, time, kind, fields] of [
    [1, epoch - 2000, 'create', { before: null, after: digest, blob: proof(digest) }],
    [2, epoch + 500, 'delete', { before: digest, after: null }],
  ] as const) {
    const row = {
      v: 1,
      tool: 'watch',
      kind,
      seq,
      file_id: 'notes',
      path: proof(file),
      t: new Date(time).toISOString(),
      tz: '+00:00',
      class: 'confirmed',
      prev: head,
      hash: '',
      ...fields,
    }
    head = row.hash = recordHash(row as Entry)
    fs.appendFileSync(
      path.join(directory, 'log-' + row.t.slice(0, 10) + '.jsonl'),
      JSON.stringify(row) + '\n'
    )
    fs.appendFileSync(anchor, JSON.stringify({ seq, hash: head }) + '\n')
  }
}

test('disk comparison uses the latest observed save as of the selected edit', async (t) => {
  const f = fixture(t)
  watchLifecycle(f)
  f.journal(session(epoch))
  assertHealthy(f.engine.scan(await f.locations(), true).reports, 2)
  const edits = f.engine.timeline({ path: file, kinds: ['edit'] })
  assert.equal(edits.list.length, 3)
  const before = f.engine.frame({ index: 0, compare: 'disk' })
  assert.equal(before.other.text, start)
  assert.equal(before.otherTime, epoch - 2000)
  const after = f.engine.frame({ index: 2, compare: 'disk' })
  assert.equal(after.selected.text, saved + '!?')
  assert.equal(after.other.text, saved)
  assert.equal(after.otherTime, epoch)
  f.engine.timeline({ path: file, kinds: ['delete'] })
  const deleted = f.engine.frame({ index: 0, compare: 'disk' })
  assert.equal(deleted.otherTime, epoch + 500)
  assert.equal(deleted.other.text, '')
  const automatic = f.engine.frame({ index: 0, compare: 'auto' })
  assert.equal(automatic.compare, 'previous')
  assert.equal(automatic.other.text, start)
})

test('create and delete can be searched by path, but only the create has version text and neither has hunks', async (t) => {
  const f = fixture(t)
  watchLifecycle(f)
  assertHealthy(f.engine.scan(await f.locations(), true).reports, 1)
  const kinds = (search: 'all' | 'path' | 'content' | 'inserted' | 'deleted', query: string) =>
    f.engine.timeline({ search, query }).list.map((point) => point[4])
  assert.deepEqual(kinds('path', 'notes.txt'), ['create', 'delete'])
  assert.deepEqual(kinds('content', start), ['create'])
  assert.deepEqual(kinds('all', start), ['create'])
  assert.deepEqual(kinds('inserted', start), [])
  assert.deepEqual(kinds('deleted', start), [])
})

test('historical tree contains rename/deletion tombstones and previews the last live content', async (t) => {
  const { journal, engine, locations } = fixture(t)
  const moved = 'src/moved.txt'
  journal([
    ...session(epoch),
    { kind: 'rename', from: file, path: moved, time: epoch + 4 },
    { kind: 'delete', path: moved, time: epoch + 6 },
  ])
  const stores = await locations()
  assertHealthy(engine.scan(stores).reports, 1)
  const points = engine.timeline({ path: moved, kinds: ['edit', 'rename', 'delete'] })
  assert.deepEqual(
    points.list.map((row) => row[4]),
    ['edit', 'edit', 'edit', 'rename', 'delete']
  )
  assert.deepEqual(
    engine.tree(2, ['src'], '').paths.map((p) => p.path),
    ['src', file]
  )
  const atMove = engine.tree(3, ['src'], '')
  assert.equal(atMove.total, 2)
  assert.deepEqual(
    atMove.paths.filter((p) => !p.folder).map((p) => [p.path, p.deleted]),
    [
      [moved, false],
      [file, true],
    ]
  )
  assert.equal(engine.tree(3, [], 'notes').total, 1)
  assert.equal(engine.tree(3, [], '').paths.length, 1)
  const batch = engine.choose({ scope: 'project', index: 3 })
  assert.deepEqual(
    batch.map((row) => [row.path, text(row.data)]),
    [
      [moved, saved + '!?'],
      [file, null],
    ]
  )
  const deleted = engine.frame({ index: 4 })
  assert.equal(deleted.selected.text, '')
  assert.equal(deleted.other.text, saved + '!?')
  assert.equal(text(engine.choose({ scope: 'file', index: 4 })[0].data), saved + '!?')
  assert.equal(engine.choose({ scope: 'selected', index: 4, paths: [moved] })[0].data, null)
  assert.throws(() => engine.choose({ scope: 'selected', index: 3, paths: [file, 'never-seen.txt'] }))
})

test('tampering after a scan blocks stale previews and appears in verification results', async (t) => {
  const { journal, engine, locations, opts } = fixture(t)
  journal(session(epoch))
  const stores = await locations()
  assertHealthy(engine.scan(stores).reports, 1)
  engine.timeline({ kinds: ['edit'] })
  const request = { index: 0, id: engine.frame({ index: 0 }).event.id }
  assert.equal(text(engine.choose({ ...request, scope: 'file' })[0].data), saved)
  const log = path.join(opts.directory, days(opts.directory)[0])
  const raw = fs.readFileSync(log, 'utf8')
  const bad = raw.replace('"intent":"pasted"', '"intent":"erased"')
  assert.notEqual(raw, bad)
  assert.equal(raw.length, bad.length)
  fs.writeFileSync(log, bad)
  assert.throws(() => engine.choose({ ...request, scope: 'file' }))
  assert.throws(() => engine.choose({ ...request, scope: 'project' }))
  const broken = engine.scan(stores, true).reports[0]
  assert.ok(broken.issue)
  assert.ok(broken.brokenAt)
  fs.writeFileSync(log, raw)
  assertHealthy(engine.scan(stores, true).reports, 1)
  engine.timeline({ kinds: ['edit'] })
  assert.equal(text(engine.choose({ ...request, scope: 'file' })[0].data), saved)
})

test('two-point comparison follows a rename and never projects content onto a reused name', async (t) => {
  const { journal, engine, locations } = fixture(t)
  const moved = 'src/moved.txt'
  journal([
    { kind: 'open', path: moved, time: epoch - 12, text: 'prior occupant', fields: { dirty: false } },
    { kind: 'delete', path: moved, time: epoch - 8 },
    ...session(epoch),
    { kind: 'rename', from: file, path: moved, time: epoch + 5 },
  ])
  assertHealthy(engine.scan(await locations()).reports, 1)
  const points = engine.timeline({ path: moved, kinds: ['baseline', 'rename', 'edit'] })
  const last = points.list.length - 1
  assert.equal(engine.frame({ index: 0 }).selected.text, 'prior occupant')
  assert.ok('absent' in engine.frame({ index: last, compare: 'two', other: 0 }).other)
  assert.equal(engine.frame({ index: last, compare: 'two', other: last - 1 }).other.text, saved + '!?')
  assert.equal(engine.frame({ index: last - 1, compare: 'two', other: last }).other.text, saved + '!?')
  assert.equal(engine.choose({ scope: 'file', index: last - 1 })[0].path, file)
  assert.equal(engine.choose({ scope: 'file', index: last })[0].path, moved)
})

const unitBatch = (id: string, reason: DiskBatch['reason'] = 'change'): DiskBatch => ({
  id,
  reason,
  multiple: true,
})
function snapshot(time: number, id: string, files: Record<string, string | [string, string]>): Activity[] {
  const batch = unitBatch(id, id === 'initial' ? 'startup' : 'change')
  const entries: DiskUpdate[] = [{ op: 'inventory', batch, names: Object.keys(files), unreadable: [] }]
  for (const [name, value] of Object.entries(files)) {
    const [content, identity] = typeof value === 'string' ? [value, name] : value
    const bytes = Buffer.from(content)
    entries.push({
      op: 'file',
      path: name,
      meta: { size: bytes.length, identity, mode: 0o666, mtime_ns: String(time) },
      bytes,
      batch,
    })
  }
  entries.push({ op: 'finish', batch })
  return entries.map((disk) => ({ kind: 'disk', time, disk }))
}
test('unified editor and disk records share the same timeline, even when the disk write arrives after another edit', async (t) => {
  const { journal, locations, engine } = fixture(t)
  journal([
    ...snapshot(epoch - 20, 'initial', { [file]: start }),
    ...session(epoch),
    ...snapshot(epoch + 3000, 'save', { [file]: saved }),
  ])
  const stores = await locations()
  assertHealthy(engine.scan(stores).reports, 1)
  const merged = engine.timeline({ kinds: ['@content'] })
  const savePoint = merged.list.findIndex((p) => p[1] === 3 && p[4] === 'save')
  assert.ok(savePoint >= 0, JSON.stringify(merged.list))
  const frame = engine.frame({ index: savePoint, compare: 'disk' })
  assert.equal(frame.selected.text, saved)
  assert.equal(frame.other.text, saved)
  assert.deepEqual(
    frame.evidence.map((e) => e.source),
    ['vscode', 'vscode', 'watch']
  )
  assert.equal(merged.externalCount, 0)
  assert.equal(engine.stats().files, 1)
  assert.equal(engine.stats().saves, 1)
  assert.equal(engine.stats().edits, 3)
  const tracks = engine.timeline({ merged: false, kinds: ['@content'] })
  assert.equal(tracks.list.length, merged.list.length + 2)
  const latest = engine.frame({ index: tracks.list.length - 1 })
  assert.equal(latest.event.source, 'watch')
  assert.equal(latest.collision, undefined)
  assert.equal(text(engine.choose({ scope: 'project', index: tracks.list.length - 1 })[0].data), saved + '!?')
  const disk = engine.timeline({ sources: ['watch'], kinds: ['@content'] })
  assert.equal(disk.list.length, 2)
  assert.equal(engine.frame({ index: 1 }).selected.text, saved)
  assert.equal(engine.timeline({ search: 'deleted', query: start, sources: ['watch'] }).list.length, 1)
  assertHealthy(engine.scan(stores, true).reports, 1)
})
test('a filesystem write while an unsaved edit exists shows both versions and retains the draft for a project restore', async (t) => {
  const { journal, locations, engine } = fixture(t)
  journal([
    ...snapshot(epoch - 20, 'initial', { [file]: start }),
    ...session(epoch),
    ...snapshot(epoch + 4, 'external', { [file]: 'elsewhere' }),
    { kind: 'selection', time: epoch + 5, path: file },
  ])
  assertHealthy(engine.scan(await locations(), true).reports, 1)
  const merged = engine.timeline({ kinds: ['@content'] })
  assert.equal(merged.externalCount, 1)
  const i = merged.list.length - 1
  const last = engine.frame({ index: i, compare: 'disk' })
  assert.ok(last.collision)
  const automatic = engine.frame({ index: i, compare: 'auto' })
  assert.equal(automatic.compare, 'disk')
  assert.equal(automatic.other.text, last.other.text)
  assert.equal(last.selected.text, 'elsewhere')
  assert.equal(last.other.text, saved + '!?')
  assert.equal(text(engine.choose({ index: i, scope: 'project' })[0].data), saved + '!?')
  const selections = engine.timeline({ kinds: ['selection'] })
  const cursor = engine.frame({ index: selections.list.length - 1, compare: 'disk' })
  assert.ok(cursor.collision)
  assert.equal(cursor.selected.text, saved + '!?')
  assert.equal(cursor.other.text, 'elsewhere')
})
const originalFiles = {
  'was.txt': ['old name', 'id-a'],
  'a.txt': 'first',
  'gone.txt': 'recovered',
} satisfies Record<string, string | [string, string]>
const changedFiles = {
  'now.txt': ['old name', 'id-a'],
  'a.txt': 'second',
  'new.txt': 'new data',
} satisfies Record<string, string | [string, string]>
test('external batch undo verifies every affected path before replacing, creating, removing or reversing a rename', async (t) => {
  const { project, dir, journal, engine, locations } = fixture(t)
  journal([...snapshot(epoch, 'initial', originalFiles), ...snapshot(epoch + 20, 'external', changedFiles)])
  assertHealthy(engine.scan(await locations(), true).reports, 1)
  const timeline = engine.timeline({ kinds: ['@content'] })
  assert.equal(timeline.externalCount, 1)
  const batch = engine.batch({})
  assert.ok('groups' in batch && batch.groups)
  const group = batch.groups[0]
  assert.equal(group.count, 4)
  const all = engine.batch({ id: group.id })
  assert.ok('events' in all && all.events)
  assert.deepEqual(all.events.map((item) => item.kind).sort(), ['create', 'delete', 'edit', 'rename'])
  const index = timeline.list.length - 1
  const q = { index, scope: 'batch' as const, id: engine.frame({ index }).event.id, batchId: group.id }
  const plan = engine.choose(q)
  const pairs = Object.fromEntries(plan.map((row) => [row.path, text(row.data)]))
  assert.deepEqual(pairs, {
    'a.txt': 'first',
    'gone.txt': 'recovered',
    'was.txt': 'old name',
    'now.txt': null,
    'new.txt': null,
  })
  for (const [file, value] of Object.entries(changedFiles))
    fs.writeFileSync(path.join(project, file), typeof value === 'string' ? value : value[0])
  const safe = path.join(dir, 'safety')
  fs.writeFileSync(path.join(project, 'a.txt'), 'unexpected write')
  await assert.rejects(previewRestore(project, plan), /changed/)
  fs.writeFileSync(path.join(project, 'a.txt'), 'second')
  const preview = await previewRestore(project, plan)
  const id = await applyRestore(preview, safe)
  for (const [file, expected] of Object.entries(pairs)) {
    const target = path.join(project, file)
    if (expected === null) assert.equal(fs.existsSync(target), false)
    else assert.equal(fs.readFileSync(target, 'utf8'), expected)
  }
  const undo = await previewUndo(project, safe, id)
  await applyRestore(undo, safe)
  for (const [file, expected] of Object.entries(changedFiles))
    assert.equal(
      fs.readFileSync(path.join(project, file), 'utf8'),
      typeof expected === 'string' ? expected : expected[0]
    )
  assert.throws(() => engine.choose({ ...q, batchId: 'mismatch' }), /choose/i)
})
test('batch undo refuses a later recorded revision of the same path or a damaged contributing store', async (t) => {
  const { journal, engine, locations, opts } = fixture(t)
  journal([
    ...snapshot(epoch, 'initial', originalFiles),
    ...snapshot(epoch + 20, 'external', changedFiles),
    ...snapshot(epoch + 40, 'later', { ...changedFiles, 'a.txt': 'third' }),
  ])
  assertHealthy(engine.scan(await locations(), true).reports, 1)
  const timeline = engine.timeline({ kinds: ['@content'] })
  assert.equal(timeline.externalCount, 2)
  const index = timeline.list.length - 2
  const frame = engine.frame({ index })
  const q = { index, scope: 'batch' as const, id: frame.event.id, batchId: frame.batch!.id }
  assert.throws(() => engine.choose(q), /further changes/i)
  fs.appendFileSync(path.join(opts.directory, days(opts.directory)[0]), '{')
  assert.throws(() => engine.choose(q), /restore blocked/i)
})
