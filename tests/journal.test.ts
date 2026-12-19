import { allowedName } from '../src/diskTypes'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Journal } from '../src/journal'
import { inspect, hash, anchorFile, rows, days, recordHash, type Proof } from '../src/chain'
import type { Activity, ContentChange } from '../src/model'
import { describeIntent, exclude } from '../src/model'
import {
  activeOptions,
  canonical,
  externalPath,
  initialLocations,
  optionsFor,
  projectId,
  readHistory,
  validateBase,
} from '../src/storage'

function fixture(t: import('node:test').TestContext) {
  const root = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(root, { recursive: true })
  const project = fs.mkdtempSync(path.join(root, 'unit-'))
  t.after(() => {
    assert.ok(path.dirname(project) === root && path.basename(project).startsWith('unit-'))
    fs.rmSync(project, { recursive: true, force: true })
  })
  return {
    project,
    directory: path.join(project, '.naimov', 'vscode'),
    checkpoints: path.join(project, 'external'),
  }
}

const time = new Date(2026, 5, 14, 23, 59, 10).getTime()
const file = 'sample/漢字.txt'
const chg = (rangeOffset: number, rangeLength: number, text: string): ContentChange => ({
  line: 0,
  column: rangeOffset,
  end_line: 0,
  end_column: rangeOffset + rangeLength,
  rangeOffset,
  rangeLength,
  text,
})
const open: Activity = { time, path: file, kind: 'open', text: 'a😀bcd' }
const edit: Activity = { time: time + 1, path: file, kind: 'edit', changes: [chg(4, 1, 'é'), chg(0, 1, 'Α')] }
const checkpoint: Activity = { time: time + 2, path: file, kind: 'doc_checkpoint', text: 'Α😀béd' }

test('BLAKE3 matches a known vector, UTF-8 and UTF-16 offsets differ', (t) => {
  assert.equal(hash('abc'), '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85')
  const opts = fixture(t),
    j = new Journal(opts, new Date(time))
  j.write([open, edit, checkpoint])
  j.close(new Date(time + 3))
  const entries = [...rows(opts.directory)]
  const hunks = entries.find((r) => r.kind === 'edit')!.hunks!
  assert.equal(hunks[0].offset, 6)
  assert.equal(hunks[0].rangeOffset, 4)
  assert.equal((hunks[0].deleted as Proof).data, 'c')
  assert.equal(inspect(opts, true, { path: file, through: 3 }).result, open.text)
  const state = inspect(opts, true, { path: file, through: new Date(time + 3).toISOString() })
  assert.equal(state.result, checkpoint.text)
  assert.equal(state.anchored, state.seq)
  assert.equal(fs.readFileSync(path.join(opts.project, '.gitignore'), 'utf8'), '.naimov/\n')
})

test('daily rotation, rename identity, restart, durable anchors, no duplicate writers', (t) => {
  const opts = fixture(t),
    j = new Journal(opts, new Date(time))
  assert.throws(() => new Journal(opts, new Date(time)), /writer/)
  j.write([open, edit, checkpoint])
  const tomorrow = time + 60000
  const moved = 'Folder with spaces/' + 'Ω'.repeat(200) + '.txt'
  j.write([{ kind: 'rename', time: tomorrow, path: moved, from: file }])
  j.close(new Date(tomorrow))
  assert.ok(days(opts.directory)[0].endsWith('.zst'))
  const other = new Journal(opts, new Date(tomorrow + 100))
  other.write([{ ...open, time: tomorrow + 101, path: moved }])
  other.close(new Date(tomorrow + 102))
  assert.equal(new Set([...rows(opts.directory)].filter((r) => r.file_id).map((r) => r.file_id)).size, 1)
  assert.equal(inspect(opts, true, { path: moved, through: 999 }).result, open.text)
  assert.throws(() => inspect(opts, true, { path: file, through: 999 }), /No document/)
  assert.equal(fs.readFileSync(path.join(opts.project, '.gitignore'), 'utf8'), '.naimov/\n')
})

test('corruption, redaction, independent anchor and chain recovery', (t) => {
  const opts = fixture(t),
    j = new Journal(opts, new Date(time))
  j.write([open, edit, checkpoint])
  j.close(new Date(time))
  const entries = [...rows(opts.directory)],
    logged = path.join(opts.directory, days(opts.directory)[0])
  const content = entries[1].path!
  entries[1].path = { commit: content.commit, redacted: true } as unknown as Proof
  const rewrite = () => fs.writeFileSync(logged, entries.map((e) => JSON.stringify(e) + '\n').join(''))
  rewrite()
  assert.equal(inspect(opts).count, entries.length)
  entries[1].path = content
  content.data = 'tampered'
  rewrite()
  assert.throws(() => inspect(opts), /commitment mismatch/)
  content.data = file
  entries[1].altered = true
  for (let i = 1; i < entries.length; i++) {
    entries[i].prev = entries[i - 1].hash
    entries[i].hash = recordHash(entries[i])
  }
  rewrite()
  assert.throws(() => inspect(opts), /independent checkpoint/)
  const renewed = new Journal(opts, new Date(time + 10))
  assert.match(renewed.warning!, /Damaged log/)
  renewed.close(new Date(time + 11))
  assert.equal([...rows(opts.directory)][0].kind, 'chain_restart')
  assert.ok(inspect(opts, true).seq > entries.length)
})

test('large insert, missing blob detected only by full verification and damaged tails by anchors', (t) => {
  const opts = fixture(t),
    j = new Journal(opts, new Date(time))
  j.write([open, { ...edit, changes: [chg(0, 0, 'z'.repeat(4097))] }])
  j.close(new Date(time))
  const entries = [...rows(opts.directory)]
  const inserted = entries.find((r) => r.kind === 'edit')!.hunks![0].inserted
  assert.ok('blob' in inserted)
  const h = inserted.blob.data
  assert.ok(inspect(opts, true).count)
  fs.unlinkSync(path.join(opts.directory, 'blobs', h.slice(0, 2), h + '.zst'))
  assert.ok(inspect(opts, false).count)
  assert.throws(() => inspect(opts, true), /missing blob/)
  fs.writeFileSync(path.join(opts.directory, days(opts.directory)[0]), JSON.stringify(entries[0]) + '\n')
  assert.throws(() => inspect(opts), /missing records/)
  assert.ok(fs.existsSync(anchorFile(opts)))
})

test('intent heuristics and recursive exclusions', () => {
  const sel = [{ anchor: [0, 1] as [number, number], active: [0, 1] as [number, number] }]
  assert.equal(describeIntent([chg(1, 0, 'a')], { selections: sel }).intent, 'typed')
  assert.equal(describeIntent([chg(1, 0, '()')], { selections: sel }).intent, 'bracket_pair')
  assert.equal(describeIntent([chg(0, 1, '')], { selections: sel }).intent, 'backspace')
  assert.equal(describeIntent([chg(0, 1, '')], { reason: 1, command: 'cut' }).intent, 'undo')
  assert.equal(describeIntent([chg(0, 1, '')], { command: 'cut' }).intent, 'cut')
  for (const p of ['.naimov/x', 'foo/.NAIMOV/log', '../secret', 'D:/x', '/outside', 'dir/.naimov. /x'])
    assert.ok(exclude(p))
  assert.equal(exclude('src/.naimov-helper/x'), false)
})

test('paused edits preserve net difference without splitting surrogate pairs', (t) => {
  const opts = fixture(t),
    j = new Journal(opts, new Date(time))
  const text = 'a😁bcd'
  j.write([
    open,
    { kind: 'pause', time },
    { kind: 'resume', time },
    { ...checkpoint, fields: { reason: 'resume' }, text },
  ])
  j.close(new Date(time + 4))
  const h = [...rows(opts.directory)].find((e) => e.intent === 'gap_reconcile')!.hunks![0]
  assert.equal((h.deleted as Proof).data, '😀')
  assert.equal((h.inserted as Proof).data, '😁')
  assert.equal(inspect(opts, true, { path: file, through: 999 }).result, text)
})

test('bounded anchors across high event volume and terminal output blob verification', (t) => {
  const opts = fixture(t),
    j = new Journal(opts, new Date(time))
  const event = { kind: 'focus', time }
  j.write([
    { kind: 'terminal_start', time, text: 'echo SYNTHETIC', fields: { output_enabled: true } },
    { kind: 'terminal_output', time, text: 'SYNTHETIC\n' },
    ...Array(2001).fill(event),
  ])
  const head = inspect(opts, true)
  assert.equal(head.anchored, 2001)
  j.tick(new Date(time + 61000))
  j.close(new Date(time + 62000))
  const anchors = fs
    .readFileSync(anchorFile(opts), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  for (let i = 1; i < anchors.length; i++) assert.ok(anchors[i].seq - anchors[i - 1].seq <= 1000)
  assert.equal(inspect(opts, true).lastKind, 'tool_stop')
})

test('restarted unclean session reports a gap and preserves the sequence', (t) => {
  const opts = fixture(t)
  const j = new Journal(opts, new Date(time))
  j.write([open, edit])
  j.release()
  const restarted = new Journal(opts, new Date(time + 25))
  restarted.close(new Date(time + 35))
  const all = [...rows(opts.directory)]
  assert.ok(all.some((e) => e.kind === 'gap' && e.reason === 'unclean_stop'))
  assert.equal(inspect(opts, true).seq, all.length)
})

test('rejects an unmarked commitment replacement and truncated JSON', (t) => {
  const opts = fixture(t),
    j = new Journal(opts, new Date(time))
  j.write([open])
  j.close(new Date(time))
  const entries = [...rows(opts.directory)],
    f = path.join(opts.directory, days(opts.directory)[0])
  entries[1].path = entries[1].path!.commit as unknown as Proof
  fs.writeFileSync(f, entries.map((e) => JSON.stringify(e) + '\n').join(''))
  assert.throws(() => inspect(opts), /unmarked path redaction/)
  fs.writeFileSync(f, '{"half":')
  assert.throws(() => inspect(opts), /truncated/)
})

test('a Windows junction records the link target and excludes linked document text', (t) => {
  const opts = fixture(t)
  const folder = path.join(opts.project, 'linked')
  const target = path.join(opts.project, 'example')
  fs.mkdirSync(target)
  fs.symlinkSync(target, folder, 'junction')
  const j = new Journal(opts, new Date(time))
  const linked = 'linked/a.txt'
  j.write([
    { ...open, path: linked, text: 'SYNTHETIC-LINK-TEXT' },
    { ...edit, path: linked },
    { ...checkpoint, path: linked },
  ])
  j.close(new Date(time))
  const events = [...rows(opts.directory)]
  assert.ok(events.some((r) => r.kind === 'link'))
  assert.ok(events.every((r) => !['open', 'baseline', 'edit', 'doc_checkpoint'].includes(r.kind)))
  assert.ok(inspect(opts, true).count)
})

test('delete and recreation get distinct file IDs, replay observes the deletion', (t) => {
  const opts = fixture(t)
  const j = new Journal(opts, new Date(time))
  j.write([open, { kind: 'delete', time: time + 1, path: file }, { ...open, time: time + 2, text: 'new' }])
  j.close(new Date(time + 3))
  const events = [...rows(opts.directory)]
  const ids = events.filter((r) => r.kind === 'open').map((r) => r.file_id)
  assert.notEqual(ids[0], ids[1])
  assert.throws(() => inspect(opts, true, { path: file, through: 4 }), /No document/)
  assert.equal(inspect(opts, true, { path: file, through: 7 }).result, 'new')
})

function projectFixture(t: import('node:test').TestContext) {
  const temp = fixture(t)
  const project = path.join(temp.project, 'Project Ω')
  const selected = path.join(temp.project, 'External Store')
  const checkpoints = path.join(temp.project, 'Checkpoints')
  fs.mkdirSync(project)
  fs.mkdirSync(selected)
  const prefs = { ...initialLocations(), selected, known: [selected] }
  const external = activeOptions(project, checkpoints, prefs)
  const local = optionsFor(project, checkpoints, prefs)
  return { project, selected, checkpoints, prefs, external, local }
}

test('canonical project storage, exclusive project writer and no project metadata for external storage', (t) => {
  const { project, selected, external, local } = projectFixture(t)
  const expected = hash(fs.realpathSync.native(project).replaceAll('\\', '/').toLowerCase())
  assert.equal(projectId(project), expected)
  assert.equal(canonical('\\\\?\\' + project), canonical(project))
  assert.equal(external.directory, path.join(selected, 'naimov', expected.slice(0, 24), 'vscode'))
  const j = new Journal(external, new Date(time))
  assert.equal(fs.existsSync(path.join(project, '.gitignore')), false)
  assert.equal(fs.existsSync(path.join(project, '.naimov')), false)
  assert.throws(() => new Journal(local, new Date(time)), /writer/)
  j.write([open, edit, checkpoint])
  j.close(new Date(time + 5))
  assert.equal(readHistory(external, true, { path: file, through: 100 }).result, checkpoint.text)
})

test('fallback must be explicit, preserves independent chains and verifies cross-store references', (t) => {
  const { project, checkpoints, prefs, external } = projectFixture(t)
  const first = new Journal(external, new Date(time))
  first.write([open])
  first.close(new Date(time + 5))
  const before = readHistory(external, true)
  const config = { ...prefs, selected: prefs.selected + ' unavailable', last: external.directory }
  assert.throws(() => activeOptions(project, checkpoints, config), /Fallback is disabled/)
  const fallback = activeOptions(project, checkpoints, { ...config, automaticFallback: true })
  assert.equal(fallback.storage?.kind, 'fallback')
  const second = new Journal(fallback, new Date(time + 15))
  second.write([{ ...open, text: 'net-new', time: time + 20 }])
  second.close(new Date(time + 30))
  const previous = [...rows(fallback.directory)].find((row) => row.kind === 'storage_start')!
  assert.equal(previous.previous_head, before.head)
  assert.equal(previous.previous_seq, before.seq)
  assert.equal(readHistory(fallback, true, { path: file, through: 100 }).result, 'net-new')
  assert.equal(readHistory(external, true).head, before.head)
  const anchor = anchorFile(external)
  const lines = fs.readFileSync(anchor, 'utf8').trim().split('\n')
  const last = JSON.parse(lines.pop()!)
  last.hash = '1'.repeat(64)
  fs.writeFileSync(anchor, [...lines, JSON.stringify(last)].join('\n') + '\n')
  assert.throws(
    () => readHistory(fallback, true, { path: file, through: 100 }),
    /previous store checkpoint mismatch/
  )
  assert.throws(() => readHistory(external, true), /independent checkpoint mismatch/)
})

test('never adopt a nonempty external store, linked folder, wrong owner or internal destination', (t) => {
  const { project, selected, external } = projectFixture(t)
  assert.throws(() => validateBase(project, project), /outside/)
  const junction = path.join(path.dirname(project), 'alias')
  fs.symlinkSync(selected, junction, 'junction')
  assert.throws(() => validateBase(project, junction), /real directory/)
  fs.mkdirSync(external.directory, { recursive: true })
  const marker = path.join(external.directory, 'do-not-touch')
  fs.writeFileSync(marker, 'KEEP')
  assert.throws(() => new Journal(external), /unowned/)
  assert.equal(fs.readFileSync(marker, 'utf8'), 'KEEP')
  fs.writeFileSync(path.join(external.directory, 'owner.json'), JSON.stringify({ tool: 'other' }))
  assert.throws(() => new Journal(external), /different project/)
  assert.equal(fs.existsSync(path.join(external.directory, 'writer.lock')), false)
  const other = path.join(path.dirname(project), 'second')
  fs.mkdirSync(other)
  assert.notEqual(externalPath(selected, projectId(other)), external.directory)
})

test('a changed owner blocks tick rotation, diagnostics and removal of the external lock', (t) => {
  const { external, checkpoints } = projectFixture(t)
  const writer = new Journal(external, new Date(time))
  writer.write([open])
  const dir = external.directory
  const owner = path.join(dir, 'owner.json')
  const original = fs.readFileSync(owner)
  const head = fs.readFileSync(anchorFile(external))
  const logfile = path.join(dir, days(dir)[0])
  const before = fs.readFileSync(logfile)
  fs.writeFileSync(owner, JSON.stringify({ tool: 'different' }))
  const tomorrow = new Date(time + 61000)
  assert.throws(() => writer.tick(tomorrow), /different project/)
  assert.throws(() => writer.log('untrusted'), /different project/)
  assert.throws(() => writer.close(tomorrow), /different project/)
  assert.deepEqual(fs.readFileSync(logfile), before)
  assert.deepEqual(fs.readFileSync(anchorFile(external)), head)
  assert.equal(fs.existsSync(path.join(dir, 'tool.log')), false)
  assert.equal(fs.existsSync(path.join(dir, 'writer.lock')), true)
  assert.equal(
    fs.existsSync(path.join(checkpoints, 'project-' + external.storage!.projectId + '.lock')),
    false
  )
  fs.writeFileSync(owner, original)
  const recovered = new Journal(external, tomorrow)
  recovered.close(tomorrow)
  assert.equal(readHistory(external, true).lastKind, 'tool_stop')
})

test('replaced locks survive cleanup even when their PID is unchanged', (t) => {
  const { external, checkpoints } = projectFixture(t)
  const writer = new Journal(external, new Date(time))
  const lock = path.join(external.directory, 'writer.lock')
  const projectLock = path.join(checkpoints, 'project-' + external.storage!.projectId + '.lock')
  const replace = (filename: string) => {
    fs.renameSync(filename, filename + '.old')
    fs.writeFileSync(filename, String(process.pid), { flag: 'wx' })
  }
  replace(lock)
  assert.throws(() => writer.tick(new Date(time + 61000)), /writer lock/)
  assert.throws(() => writer.write([open]), /writer lock/)
  assert.throws(() => writer.log('untrusted'), /writer lock/)
  assert.equal(fs.existsSync(path.join(external.directory, 'tool.log')), false)
  replace(projectLock)
  writer.release()
  writer.release()
  for (const filename of [lock, projectLock])
    assert.equal(fs.readFileSync(filename, 'utf8'), String(process.pid))
})

test('missing store checkpoint and modified content block replay and further writes, without rollover', (t) => {
  const { external } = projectFixture(t)
  const j = new Journal(external, new Date(time))
  j.write([open, edit, checkpoint])
  j.close(new Date(time + 8))
  const fileLog = path.join(external.directory, days(external.directory)[0])
  const initial = fs.readFileSync(fileLog, 'utf8')
  const anchors = fs.readFileSync(anchorFile(external), 'utf8')
  fs.unlinkSync(anchorFile(external))
  assert.throws(() => readHistory(external, true, { path: file, through: 50 }), /checkpoint is missing/)
  assert.throws(() => new Journal(external), /checkpoint is missing/)
  fs.writeFileSync(anchorFile(external), anchors)
  const changed = initial.replace('tool_start', 'forged_start')
  fs.writeFileSync(fileLog, changed)
  assert.throws(() => new Journal(external), /record hash/)
  assert.equal(fs.readFileSync(fileLog, 'utf8'), changed)
  assert.ok(!fs.readdirSync(external.directory).some((f) => f.startsWith('damaged-')))
})

test('default storage recognizes the prior release without migration', (t) => {
  const { local } = projectFixture(t)
  const legacy = new Journal({ ...local, storage: undefined, requireAnchors: false }, new Date(time))
  legacy.write([open])
  legacy.close(new Date(time + 9))
  const last = inspect(local, true)
  const next = new Journal(local, new Date(time + 50))
  next.close(new Date(time + 60))
  assert.equal(readHistory(local, true, { path: file, through: last.seq }).result, open.text)
  assert.ok(readHistory(local, true).seq > last.seq)
})

test('both generations of private recovery files are excluded from editor and disk capture', () => {
  for (const f of [
    'private.pavua-key',
    'folder/team.NAIMOV-KEY',
    'dir/mine.PaVuA-kEy',
    'folder/keys.pavua-key/sub',
    'secret.naimov-key. ',
  ]) {
    assert.ok(exclude(f))
    assert.ok(!allowedName(f))
  }
  assert.ok(allowedName('example/pavua-keyboard.ts'))
})
