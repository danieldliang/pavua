import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test, type TestContext } from 'node:test'
import * as assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { anchorFile, hash, proof, recordHash, ZERO, type Entry } from '../src/chain'
import { Journal } from '../src/journal'
import { Reader } from '../src/reader'
import type { Source, Store } from '../src/browserModel'
import { projectId } from '../src/storage'

function fixture(t: TestContext, source: Source, external = false, epoch = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'naimov-reader-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
  const project = path.join(home, 'project'),
    cache = path.join(home, 'index')
  fs.mkdirSync(project)
  const prefix = projectId(project).slice(0, 24)
  const root = external
    ? path.join(home, 'external', 'naimov', prefix, source)
    : path.join(project, '.naimov', source)
  const tag = epoch ? randomUUID() : 'original'
  const directory = epoch ? path.join(root, tag) : root
  const checkpoints = path.join(home, 'pins', source)
  fs.mkdirSync(checkpoints, { recursive: true })
  fs.mkdirSync(directory, { recursive: true })
  const store: Store = { project, directory, checkpoints, id: source, label: source, source }
  const owner = randomUUID()
  const exact = path.toNamespacedPath(fs.realpathSync.native(root))
  const identity =
    path.toNamespacedPath(fs.realpathSync.native(project)).toLowerCase() +
    (external ? '\0' + exact.toLowerCase() : '')
  const receipt = path.join(checkpoints, prefix + '-' + hash(exact) + '.receipt')
  if (external && source !== 'vscode') {
    fs.writeFileSync(path.join(root, 'owner.uuid'), owner)
    fs.writeFileSync(receipt, owner)
  }
  const file = path.join(directory, 'log-2026-01-01.jsonl')
  const anchor =
    source === 'vscode' ? anchorFile(store) : path.join(checkpoints, hash(identity) + '-' + tag + '.jsonl')
  const reader = new Reader(store, cache)
  let head = ZERO,
    seq = 0
  function append(kind: string, fields: Record<string, unknown> = {}) {
    const row = {
      v: 1,
      tool: source,
      kind,
      t: '2026-01-01T12:00:00.000Z',
      tz: '+00:00',
      seq: ++seq,
      class: 'confirmed',
      prev: head,
      hash: '',
      ...fields,
    }
    row.hash = head = recordHash(row as Entry)
    fs.appendFileSync(file, JSON.stringify(row) + '\n')
    fs.appendFileSync(anchor, JSON.stringify({ seq, hash: head }) + '\n')
    return row
  }
  function blob(data: Buffer) {
    const id = hash(data)
    const parent = path.join(directory, 'blobs', id.slice(0, 2))
    fs.mkdirSync(parent, { recursive: true })
    fs.writeFileSync(path.join(parent, id + '.zst'), zstdCompressSync(data))
    return proof(id)
  }
  return { reader, cache, store, owner, receipt, file, anchor, append, blob }
}
function verified(reader: Reader, full = true) {
  const report = reader.refresh(full)
  assert.equal(report.issue, undefined)
  assert.equal(report.count, reader.events.length)
  return reader.events
}

test('VS Code reader follows UTF-16 edits across archives and live appends, including a cold index reopen', (t) => {
  const { store, reader, cache } = fixture(t, 'vscode')
  const now = new Date(2026, 0, 1, 12),
    time = now.getTime()
  const journal = new Journal(store, now)
  const text = '🪐x\r\none',
    name = 'notes.md',
    big = '界'.repeat(4097)
  journal.write([{ kind: 'open', path: name, text, time }])
  const first = verified(reader, false).find((e) => e.kind === 'baseline')!
  assert.equal(reader.revision(first).data?.toString(), text)
  journal.write([
    {
      kind: 'edit',
      path: name,
      time,
      fields: {
        intent: 'paste',
        dirty: true,
        confidence: 'high',
        selections: [{ anchor: [1, 0], active: [1, 3] }],
      },
      changes: [
        { rangeOffset: 5, rangeLength: 3, line: 1, column: 0, end_line: 1, end_column: 3, text: big },
        { rangeOffset: 2, rangeLength: 1, line: 0, column: 2, end_line: 0, end_column: 3, text: '!' },
      ],
    },
  ])
  const edit = verified(reader, false).find((e) => e.kind === 'edit')!
  assert.deepEqual(reader.changes(edit), { inserted: '!' + big, deleted: 'xone' })
  assert.equal(edit.meta?.dirty, true)
  assert.equal(edit.intent, 'paste')
  assert.equal(edit.added, big.length + 1)
  assert.equal(edit.removed, 4)
  assert.equal(edit.recordHash?.length, 64)
  assert.equal(edit.selections?.[0].active[1], 3)
  const final = '🪐!\r\n' + big
  assert.equal(reader.revision(edit).data?.toString(), final)
  const later = new Date(2026, 0, 2, 12)
  journal.write([
    { kind: 'rename', from: name, path: 'new.md', time: later.getTime() },
    {
      kind: 'save',
      path: 'new.md',
      text: final,
      time: later.getTime(),
      fields: { reason: 'save', dirty: false },
    },
    {
      kind: 'visible_ranges',
      path: 'new.md',
      time: later.getTime(),
      fields: {
        ranges: [
          [
            [0, 0],
            [3, 4],
          ],
        ],
      },
    },
  ])
  journal.close(later)
  const events = verified(reader, false)
  for (const kind of ['save', 'rename', 'doc_checkpoint', 'visible_ranges']) {
    const event = events.find((e) => e.kind === kind)!
    assert.equal(reader.revision(event).data?.toString(), final)
    assert.equal(event.fileId, first.fileId)
  }
  assert.equal(events.find((e) => e.kind === 'save')?.after, hash(final))
  assert.deepEqual(events.find((e) => e.kind === 'visible_ranges')?.visible, [{ start: 0, end: 3 }])
  reader.close()
  assert.equal(fs.readdirSync(cache).length, 1)
  const next = new Reader(store, cache)
  const save = verified(next, false).find((e) => e.kind === 'save')!
  assert.equal(next.revision(save).data?.toString(), final)
  const replay = verified(next).filter((e) => e.kind === 'edit')
  assert.deepEqual(
    replay.map((e) => e.after),
    [hash(final)]
  )
  assert.equal(replay[0].recordHash, edit.recordHash)
  next.close()
})

test('Rust raw Zstandard dictionary, speculative edit, chunks, rename and deletion replay against the confirmed branch', (t) => {
  const { reader, append, blob } = fixture(t, 'watch')
  const original = Buffer.alloc(60001)
  let v = 1
  for (let i = 1; i < original.length; i++) {
    v = Math.imul(v, 1664525) + 1013904223
    original[i] = v >>> 24
  }
  const identity = { path: proof('a.bin'), file_id: 'x' }
  const before = hash(original)
  append('baseline', { ...identity, before: null, after: before, blob: blob(original) })
  const changed = Buffer.from(original)
  changed[20001] ^= 65
  // Generated by naimov-watch 0.2.0 for exactly the bytes above.
  const patch = Buffer.from('KLUv/WBh6XUAAAjEAgA8HKCLh0Om3gcQ', 'base64')
  append('binary_delta', {
    ...identity,
    class: 'speculative',
    mode: 'zstd-dict',
    size: changed.length,
    blob: blob(patch),
    before,
    after: hash(changed),
  })
  const next = Buffer.from('confirmed')
  append('binary_delta', {
    ...identity,
    mode: 'chunks',
    chunks: [blob(next.subarray(0, 3)), blob(next.subarray(3))],
    before,
    after: hash(next),
  })
  append('superseded', { ...identity, seqs: [2] })
  const rename = { path: proof('b.bin'), file_id: 'x', before: hash(next) }
  append('rename', { ...rename, from: identity.path, after: hash(next) })
  append('metadata', { ...rename, after: hash(next), meta: { size: 9 } })
  append('delete', { ...rename, after: null })
  const events = verified(reader)
  assert.deepEqual(reader.revision(events[1]).data, changed)
  assert.equal(events[1].speculative, true)
  assert.deepEqual(reader.revision(events[4]).data, next)
  assert.deepEqual(reader.revision(events[5]).data, next)
  assert.equal(reader.revision(events[6]).data, null)
})

test('Legacy Watch replays UTF-16BE byte deltas', (t) => {
  const { reader, append, blob } = fixture(t, 'watch')
  const a = Buffer.from('\ufeffaé', 'utf16le').swap16()
  const b = Buffer.from('\ufeffa🪐', 'utf16le').swap16()
  const id = { path: proof('docs/a.txt'), file_id: 'file' }
  const start = {
    ...id,
    before: null,
    after: hash(a),
    blob: blob(a),
    batch_id: 'first',
  }
  append('baseline', start)
  const edit = {
    ...id,
    before: hash(a),
    after: hash(b),
    encoding: 'utf16be',
    hunks: [{ offset: 4, deleted: proof('é'), inserted: proof('🪐') }],
  }
  append('edit', edit)
  const events = verified(reader)
  assert.deepEqual(reader.revision(events[1]).data, b)
})

test('Legacy Watch independent epoch receipt and cross-storage pin are verified, even with warm cache', (t) => {
  const { reader, append, blob, owner, store, receipt } = fixture(t, 'watch', true, true)
  const anchor = 'a'.repeat(64) + '-original.jsonl',
    prior = path.join(store.checkpoints, anchor)
  const pin = { seq: 84, hash: hash('prior') }
  fs.writeFileSync(prior, JSON.stringify(pin) + '\n')
  append('storage_transition', { store: owner, previous_checkpoint: { anchor, ...pin } })
  const raw = Buffer.from('body'),
    props = {
      path: proof('doc.txt'),
      file_id: 'f',
      via: 'history',
    }
  append('baseline', { ...props, before: null, after: hash(raw), blob: blob(raw) })
  let events = verified(reader)
  assert.deepEqual(reader.revision(events[1]).data, raw)
  reader.close()
  fs.writeFileSync(prior, JSON.stringify({ ...pin, hash: ZERO }) + '\n')
  assert.equal(reader.refresh().brokenAt, 1)
  fs.writeFileSync(prior, JSON.stringify(pin) + '\n')
  events = verified(reader)
  assert.equal(events.length, 2)
  fs.writeFileSync(receipt, randomUUID())
  assert.match(reader.refresh().issue!, /receipt/)
  fs.writeFileSync(receipt, owner)
  append('edit', {
    ...props,
    before: hash(raw),
    after: hash('different'),
    encoding: 'utf8',
    hunks: [],
  })
  assert.equal(reader.refresh(true).brokenAt, 3)
  assert.equal(reader.events.length, 2)
})

test('A damaged live tail keeps its verified prefix and refreshes after repair, including independent pin changes', (t) => {
  const { reader, append, anchor, file, cache, store } = fixture(t, 'watch')
  append('tool_start')
  append('pause')
  const pin = fs.readFileSync(anchor)
  const good = fs.readFileSync(file)
  verified(reader)
  reader.close()
  const cached = new Reader(store, cache)
  fs.appendFileSync(file, '{"fragment"')
  assert.equal(cached.refresh().brokenAt, 3)
  assert.equal(cached.events.length, 2)
  fs.writeFileSync(file, good)
  verified(cached, false)
  fs.writeFileSync(file, good.toString().replace('pause', 'other'))
  assert.equal(cached.refresh().brokenAt, 2)
  assert.equal(cached.events.length, 1)
  fs.writeFileSync(file, good)
  fs.writeFileSync(anchor, pin.toString().replace(/"hash":"[a-f0-9]{64}"/, '"hash":"' + ZERO + '"'))
  assert.equal(cached.refresh().brokenAt, 1)
  fs.writeFileSync(anchor, pin)
  verified(cached, false)
  fs.unlinkSync(anchor)
  assert.match(cached.refresh().issue!, /checkpoint/)
})

test('Full verification reopens cached blobs and stops at the first missing payload', (t) => {
  const { reader, store, append, blob } = fixture(t, 'watch')
  append('tool_start')
  const payload = blob(Buffer.from('sensitive'))
  append('baseline', { path: proof('item'), file_id: 'f', before: null, after: payload.data, blob: payload })
  const events = verified(reader)
  const data = reader.revision(events[1]).data!
  data.fill(0)
  assert.equal(reader.revision(events[1]).data?.toString(), 'sensitive')
  fs.unlinkSync(path.join(store.directory, 'blobs', payload.data.slice(0, 2), payload.data + '.zst'))
  const report = reader.refresh(true)
  assert.equal(report.brokenAt, 2)
  assert.equal(report.count, 1)
  assert.equal(report.anchored, 1)
})

test('Unsafe paths, unsealed digest substitutions and invalid blob keys cannot become browser revisions', (t) => {
  for (const props of [{ path: proof('../escaped') }, { path: hash('a') }, { blob: proof('../escape') }]) {
    const { reader, append, blob } = fixture(t, 'watch')
    const p = blob(Buffer.from('value'))
    append('baseline', { path: proof('safe'), file_id: 'f', before: null, after: p.data, blob: p, ...props })
    assert.equal(reader.refresh().brokenAt, 1)
    assert.equal(reader.events.length, 0)
  }
})

test('VS Code restart and preserved damaged chain keep distinct anchors and use the same blob directory', (t) => {
  const { reader, cache, store } = fixture(t, 'vscode')
  const day = new Date(2026, 1, 3, 12)
  const first = new Journal(store, day)
  first.write([{ kind: 'open', time: day.getTime(), path: 'a.ts', text: 'original' }])
  first.close(day)
  const log = path.join(
    store.directory,
    fs.readdirSync(store.directory).find((n) => n.startsWith('log-'))!
  )
  fs.appendFileSync(log, '{"truncated":')
  const second = new Journal(store, day)
  second.write([{ kind: 'open', time: day.getTime(), path: 'a.ts', text: 'restarted' }])
  second.close(day)
  const active = verified(reader)
  assert.equal(active[0].kind, 'chain_restart')
  assert.ok(active[0].seq > 1)
  assert.equal(reader.revision(active.find((e) => e.kind === 'baseline')!).data?.toString(), 'restarted')
  const old = path.join(store.directory, String(active[0].meta?.archive))
  const historical = new Reader({ ...store, id: 'prior', directory: old }, cache)
  const report = historical.refresh(true)
  assert.equal(report.anchored, 4)
  assert.equal(report.brokenAt, 5)
  assert.equal(
    historical.revision(historical.events.find((e) => e.kind === 'baseline')!).data?.toString(),
    'original'
  )
})

test('External extension store verifies owner, transition and prior pin, with display-only URI metadata', (t) => {
  const local = fixture(t, 'vscode')
  const now = new Date()
  const original = new Journal(local.store, now)
  original.close(now)
  const folder = path.join(local.cache, 'external')
  fs.mkdirSync(folder, { recursive: true })
  const id = projectId(local.store.project)
  const external = {
    ...local.store,
    id: 'external',
    directory: path.join(folder, 'naimov', id.slice(0, 24), 'vscode'),
  }
  const journal = new Journal(
    {
      ...external,
      storage: { kind: 'external', projectId: id, base: folder, previousDirectory: local.store.directory },
    },
    now
  )
  journal.write([
    {
      kind: 'selection',
      path: 'untitled:Untitled-1',
      time: now.getTime(),
      fields: { selections: [{ anchor: [0, 0], active: [0, 0] }] },
    },
  ])
  journal.close(now)
  const reader = new Reader(external, path.join(local.cache, 'indexes'))
  const selection = verified(reader).find((e) => e.kind === 'selection')!
  assert.equal(selection.path, undefined)
  assert.equal(reader.revision(selection).data, null)
  fs.unlinkSync(local.anchor)
  assert.equal(reader.refresh().brokenAt, 2)
})

test('Linked log files, corrupt cache and unsafe cache parents fail safely without writing through links', (t) => {
  const { reader, append, store, file, cache } = fixture(t, 'watch')
  append('tool_start')
  verified(reader)
  reader.close()
  fs.writeFileSync(path.join(cache, fs.readdirSync(cache)[0]), 'broken')
  assert.equal(verified(reader, false).length, 1)
  const alias = path.join(cache, 'indirect')
  fs.symlinkSync(store.project, alias, 'junction')
  const redirected = new Reader(store, path.join(alias, 'do-not-write'))
  assert.equal(verified(redirected, false).length, 1)
  assert.equal(fs.existsSync(path.join(store.project, 'do-not-write')), false)
  fs.linkSync(file, path.join(cache, 'linked-log'))
  assert.equal(reader.refresh().brokenAt, 1)
})
test('Terminal contents stay out of indexed metadata and full replay detects missing terminal data', (t) => {
  const { reader, store, cache } = fixture(t, 'vscode')
  const now = new Date()
  const journal = new Journal(store, now)
  const command = 'terminal-command-sentinel'
  const output = 'terminal-output-sentinel'
  journal.write([
    {
      kind: 'terminal_start',
      time: now.getTime(),
      text: command,
      fields: { output_enabled: true, execution_id: 'example', cwd: 'private-folder' },
    },
    { kind: 'terminal_output', time: now.getTime(), text: output, fields: { execution_id: 'example' } },
    { kind: 'terminal_end', time: now.getTime(), fields: { execution_id: 'example', exit_code: 0 } },
  ])
  journal.close(now)
  const item = verified(reader).find((e) => e.kind === 'terminal_output')!
  assert.equal(item.meta?.execution_id, 'example')
  assert.equal(reader.revision(item).data, null)
  reader.close()
  const raw = fs.readFileSync(path.join(cache, fs.readdirSync(cache)[0]))
  const indexed = zstdDecompressSync(raw.subarray(64)).toString()
  for (const secret of [command, output, 'private-folder']) assert.equal(indexed.includes(secret), false)
  const key = hash(output)
  fs.unlinkSync(path.join(store.directory, 'blobs', key.slice(0, 2), key + '.zst'))
  assert.equal(reader.refresh(true).brokenAt, item.seq)
})

test('Corrupt later archives preserve earlier events, and an empty store reports its missing prefix', (t) => {
  const { reader, store, append } = fixture(t, 'watch')
  assert.equal(reader.refresh().brokenAt, 1)
  append('tool_start')
  append('gap')
  fs.writeFileSync(path.join(store.directory, 'log-2026-01-02.jsonl.zst'), 'incomplete compressed data')
  const status = reader.refresh(true)
  assert.equal(status.count, 2)
  assert.equal(status.brokenAt, 3)
  assert.equal(status.anchored, 2)
})
