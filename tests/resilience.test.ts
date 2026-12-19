import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { days, inspect, rows, anchorFile, ZERO } from '../src/chain'
import { Journal } from '../src/journal'
import { Reader } from '../src/reader'
import { centralOptions, initialLocations } from '../src/storage'
import { DiskScanner } from '../src/diskScanner'

const cli = path.resolve(__dirname, 'cli.js')
const filename = 'Ω shared.txt'
const saved = 'Saved on disk.\r\n'
const edited = 'Editor draft 🌟'

// Run the actual bundled writer outside the test process. Only this child
// exits and it does so before closing either lock or writing a final pin.
const abrupt = String.raw`
const {Journal} = require(process.argv[1])
const fs = require('node:fs'), path = require('node:path')
const [options,name,text] = JSON.parse(process.argv[2])
const writer = new Journal(options)
const now = Date.now()
const bytes = fs.readFileSync(path.join(options.project,name))
writer.write([
  {kind:'open',time:now,path:name,text:'Editor'},
  {kind:'edit',time:now,path:name,changes:[{
    rangeOffset:6,rangeLength:0,line:0,column:6,end_line:0,end_column:6,text:text.slice(6)
  }]},
  {kind:'disk',time:now,disk:{
    op:'file',path:name,bytes,meta:{size:bytes.length,mode:0,mtime_ns:'1'},
    batch:{id:'test',reason:'change',multiple:false}
  }}
])
process.exit(73)
`

function interrupted(t: TestContext) {
  const base = path.resolve(__dirname, '..', '.test')
  fs.mkdirSync(base, { recursive: true })
  const root = fs.mkdtempSync(path.join(base, 'interrupted-writer-'))
  t.after(() => {
    assert.equal(path.dirname(root), base)
    assert.ok(path.basename(root).startsWith('interrupted-writer-'))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 125 })
  })
  const project = path.join(root, 'sample Ω'),
    local = path.join(root, 'local')
  fs.mkdirSync(project)
  fs.mkdirSync(local)
  fs.writeFileSync(path.join(project, filename), saved)
  const opts = centralOptions(
    project,
    path.join(local, 'naimov', 'checkpoints', 'vscode'),
    initialLocations()
  )
  const run = {
    cwd: root,
    env: { ...process.env, LOCALAPPDATA: local, NAIMOV_LOCAL: local },
    encoding: 'utf8' as const,
    windowsHide: true,
    timeout: 20000,
  }
  const child = spawnSync(
    process.execPath,
    ['-e', abrupt, cli, JSON.stringify([opts, filename, edited])],
    run
  )
  assert.ifError(child.error)
  assert.equal(child.status, 73, child.stderr)
  const locks = [
    path.join(opts.directory, 'writer.lock'),
    path.join(opts.checkpoints, 'project-' + opts.storage!.projectId + '.lock'),
  ]
  for (const file of locks) assert.equal(fs.readFileSync(file, 'utf8'), String(child.pid))
  const verify = () => spawnSync(process.execPath, [cli, 'verify', opts.directory, '--full'], run)
  return { opts, root, project, locks, verify }
}

// Independently reproduce the commitment projection rather than calling the
// implementation under test to calculate its own expected SHA-256 digest.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== 'object') return value
  const obj = value as Record<string, unknown>
  if ('commit' in obj) return obj.commit
  return Object.fromEntries(
    Object.keys(obj)
      .sort()
      .map((key) => [key, canonical(obj[key])])
  )
}

test('abrupt child exit preserves flushed editor and disk bytes, reclaims stale locks and extends the SHA-256 chain', async (t) => {
  const { opts, root, project, locks, verify } = interrupted(t)
  const state = inspect(opts, true)
  assert.ok(state.anchored > 0 && state.anchored < state.seq)
  assert.equal(inspect(opts, true, { path: filename, through: state.seq }).result, edited)
  const first = verify()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(JSON.parse(first.stdout).head, state.head)
  const changed = 'Changed during downtime'
  fs.writeFileSync(path.join(project, filename), changed)
  const writer = new Journal(opts)
  try {
    for (const lock of locks) assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid))
    assert.throws(() => new Journal(opts), /writer is already open/)
    const scanner = new DiskScanner(project, async (items) => writer.write(items))
    await scanner.scan('startup')
  } finally {
    writer.close()
  }
  for (const lock of locks) assert.ok(!fs.existsSync(lock))
  const all = [...rows(opts.directory)]
  assert.equal(all[state.seq].prev, state.head)
  assert.equal(all[state.seq].kind, 'gap')
  assert.equal(all[state.seq].reason, 'unclean_stop')
  let previous = ZERO
  for (const row of all) {
    const { hash, ...body } = row
    assert.equal(body.prev, previous)
    assert.equal(body.hash_algorithm, 'sha256')
    assert.equal(
      createHash('sha256')
        .update(JSON.stringify(canonical(body)))
        .digest('hex'),
      hash
    )
    previous = hash
  }
  const last = verify()
  assert.equal(last.status, 0, last.stderr)
  assert.equal(JSON.parse(last.stdout).anchored, all.length)
  const reader = new Reader(
    {
      id: 'test',
      source: 'vscode',
      label: 'Test',
      project,
      directory: opts.directory,
      checkpoints: opts.checkpoints,
    },
    path.join(root, 'cache')
  )
  try {
    assert.equal(reader.refresh(true).issue, undefined)
    const versions = reader.events.filter(
      (e) => e.source === 'watch' && e.path === filename && e.kind !== 'metadata'
    )
    assert.deepEqual(
      versions.map((e) => reader.revision(e).data?.toString()),
      [saved, changed]
    )
    const draft = reader.events.find((e) => e.source === 'vscode' && e.kind === 'edit')!
    assert.equal(reader.revision(draft).data?.toString(), edited)
  } finally {
    reader.close()
  }
})

test('a torn final append after child exit blocks verification and restart without overwriting the damaged bytes', (t) => {
  const { opts, locks, verify } = interrupted(t)
  const log = path.join(opts.directory, days(opts.directory).at(-1)!)
  const anchor = fs.readFileSync(anchorFile(opts))
  fs.appendFileSync(log, '{"v":1,"seq":')
  const partial = fs.readFileSync(log)
  assert.notEqual(verify().status, 0)
  assert.throws(() => new Journal(opts), /truncated/i)
  assert.deepEqual(fs.readFileSync(log), partial)
  assert.deepEqual(fs.readFileSync(anchorFile(opts)), anchor)
  assert.ok(locks.every((file) => !fs.existsSync(file)))
})

test('a missing flushed tail is detected by the independent sequence watermark after interruption', (t) => {
  const { opts } = interrupted(t)
  const log = path.join(opts.directory, days(opts.directory).at(-1)!)
  const lines = fs.readFileSync(log, 'utf8').trimEnd().split('\n')
  assert.equal(JSON.parse(lines.pop()!).channel, 'watch')
  fs.writeFileSync(log, lines.join('\n') + '\n')
  assert.throws(() => inspect(opts, true), /watermark/)
  assert.throws(() => new Journal(opts), /watermark/)
})
