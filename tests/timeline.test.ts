import { test } from 'node:test'
import assert from 'node:assert/strict'
import { analytics, buildTimeline, treeAt, correlations, type TimelineAdapter } from '../src/timeline'
import type { HistoryEvent, Source } from '../src/browserModel'

const make = (
  source: Source,
  seq: number,
  time: number,
  kind: string,
  extra: Partial<HistoryEvent> = {}
): HistoryEvent => {
  const store = extra.store ?? source
  return { source, store, seq, time, id: store + ':' + seq, kind, path: 'app.ts', fileId: 'abc', ...extra }
}
const watch = (n: number, t: number, k: string, extra: Partial<HistoryEvent> = {}) =>
  make('watch', n, t, k, extra)
const ed = (n: number, t: number, k: string, extra: Partial<HistoryEvent> = {}) =>
  make('vscode', n, t, k, extra)
const points = (events: HistoryEvent[]) => buildTimeline(events).map((p) => p.event.id)

test('deterministic chronological order with same-millisecond editor changes and no input mutation', () => {
  const a = ed(2, 110, 'edit'),
    b = ed(3, 110, 'edit'),
    other = watch(1, 10, 'create')
  const input = [b, a, other]
  assert.deepEqual(points(input), [other.id, a.id, b.id])
  assert.deepEqual(input, [b, a, other])
  assert.deepEqual(treeAt(input, 0), [])
  assert.equal(treeAt(input, 110, [], a)[0].event, a)
  assert.equal(treeAt(input, 110)[0].event, b)
  assert.equal(treeAt(input, 110, ['watch'])[0].event, other)
  assert.equal(treeAt(input, 5).length, 0)
  input.push(ed(4, 120, 'edit'))
  assert.equal(treeAt(input, 120)[0].event, input[3])
})

test('save evidence retains raw observations and editor checkpoint', () => {
  const change = ed(1, 100, 'edit', { intent: 'typed' })
  const check = ed(2, 120, 'doc_checkpoint', { after: 'abc', meta: { reason: 'save' } })
  const save = ed(3, 121, 'save')
  const disk = watch(1, 130, 'edit', { after: 'abc' })
  const events = [change, check, save, disk]
  const all = buildTimeline(events)
  assert.equal(all.length, 2)
  assert.equal(all[1].event, save)
  assert.deepEqual(all[1].members, events.slice(1))
  assert.deepEqual(
    buildTimeline(events, { merged: false }).map((p) => p.event),
    events
  )
  assert.equal(buildTimeline(events, { granularity: 'save' }).length, 1)
  assert.deepEqual(buildTimeline(events, { sources: ['watch'] }), [{ event: disk, members: [disk] }])
  assert.deepEqual(buildTimeline(events, { sources: [], kinds: [], intents: [], query: '' }), all)
})

test('unrelated versions, repeated writes, path collisions and speculative changes stay distinct', () => {
  const input = [
    watch(1, 10, 'edit', { after: 'A' }),
    watch(2, 20, 'edit', { after: 'A' }),
    ed(1, 30, 'save', { after: 'B' }),
    ed(2, 40, 'save', { path: 'other.ts', after: 'A' }),
    ed(3, 50, 'save', { after: 'A', speculative: true }),
    ed(4, 2000, 'save', { after: 'A' }),
  ]
  assert.equal(points(input).length, input.length)
  assert.equal(buildTimeline(input, { granularity: 'save' }).length, 5)
  assert.equal(buildTimeline(input, { kinds: ['@speculative'] })[0].event, input[4])
  assert.equal(
    buildTimeline([watch(1, 1, 'edit', { after: 'a' }), ed(1, 1501, 'save', { after: 'a' })]).length,
    1
  )
  assert.equal(
    buildTimeline([watch(1, 1, 'edit', { after: 'a' }), ed(1, 1502, 'save', { after: 'a' })]).length,
    2
  )
  assert.equal(buildTimeline([watch(1, 1, 'edit'), ed(1, 2, 'save')]).length, 2)
})

test('per-file filtering follows renames across tools but does not absorb later reused aliases', () => {
  const first = watch(1, 10, 'create', { path: 'old/a.ts' })
  const peer = ed(1, 20, 'edit', { path: 'old/a.ts', fileId: 'peer' })
  const rename = watch(2, 30, 'rename', { from: 'old/a.ts', path: 'main.ts' })
  const edit = watch(3, 40, 'edit', { path: 'main.ts' })
  const reused = watch(4, 50, 'create', { path: 'old/a.ts', fileId: 'replacement' })
  const other = ed(2, 55, 'selection', { fileId: 'other', path: 'x.ts' })
  const input = [first, peer, rename, edit, reused, other]
  assert.deepEqual(
    buildTimeline(input, { path: 'MAIN.ts' }).map((p) => p.event),
    [first, peer, rename, edit]
  )
  assert.deepEqual(
    buildTimeline(input, { path: 'main.ts', sources: ['vscode'] }).map((p) => p.event),
    [peer]
  )
  assert.equal(buildTimeline(input, { path: 'OLD\\A.TS' }).length, 5)
  assert.equal(buildTimeline(input, { query: 'old/', search: 'path' }).length, 4)
  assert.equal(buildTimeline(input, { query: '^old/a', regex: true, search: 'path' })[2].event, rename)
})

test('activity categories and intents remain selectable individually and in combination', () => {
  const a = ed(1, 10, 'edit', { intent: 'pasted' }),
    b = ed(2, 30, 'selection')
  const c = ed(3, 40, 'edit', { intent: 'typed' }),
    d = ed(4, 50, 'editor_command', { intent: 'pasted' })
  const e = ed(5, 60, 'window_focus', { path: undefined }),
    f = ed(6, 70, 'task_start', { path: undefined })
  const g = ed(7, 80, 'tool_stop', { path: undefined })
  const h = ed(8, 85, 'custom_event')
  const all = [a, b, c, d, e, f, g, h]
  assert.deepEqual(
    buildTimeline(all, { kinds: ['@content'] }).map((p) => p.event),
    [a, c]
  )
  assert.deepEqual(
    buildTimeline(all, { kinds: ['@cursor', '@focus', '@tasks'] }).map((p) => p.event),
    [b, e, f]
  )
  assert.deepEqual(
    buildTimeline(all, { kinds: ['edit'], intents: ['pasted'] }).map((p) => p.event),
    [a]
  )
  assert.deepEqual(
    buildTimeline(all, { intents: ['pasted'] }).map((p) => p.event),
    [a, d]
  )
  assert.deepEqual(
    buildTimeline(all, { kinds: ['custom_event'] }).map((p) => p.event),
    [h]
  )
  assert.deepEqual(
    buildTimeline(all, { kinds: ['@system'] }).map((p) => p.event),
    [g, h]
  )
})

test('1.5 second bursts preserve every edit and end on saves, pauses and other files', () => {
  const a = ed(1, 10, 'edit'),
    cursor = ed(2, 20, 'selection'),
    b = ed(3, 1510, 'edit')
  const c = ed(4, 3011, 'edit'),
    saved = ed(5, 3100, 'save')
  const d = ed(6, 3200, 'edit'),
    other = ed(7, 3210, 'edit', { path: 'b.ts', fileId: 'b' }),
    e = ed(8, 3220, 'edit')
  const paused = ed(9, 3230, 'pause', { path: undefined }),
    f = ed(10, 3240, 'edit')
  const result = buildTimeline([a, cursor, b, c, saved, d, other, e, paused, f], { granularity: 'burst' })
  assert.deepEqual(
    result.map((p) => p.event),
    [cursor, b, c, saved, d, other, e, paused, f]
  )
  assert.deepEqual(result[1].members, [a, b])
  assert.equal(result.flatMap((p) => p.members).length, 10)
})

test('version text, deleted and inserted searches use callbacks, honor encoding and reject invalid regex', () => {
  const a = ed(1, 10, 'baseline'),
    b = ed(2, 20, 'edit'),
    c = ed(3, 30, 'selection')
  const d = watch(4, 40, 'binary_delta'),
    e = watch(5, 50, 'edit')
  const input = [a, b, c, d, e]
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('UTF16 Ω', 'utf16le')])
  let calls = 0
  const adapter: TimelineAdapter = {
    revision(event) {
      calls++
      return {
        event,
        path: event.path!,
        data:
          event === a
            ? Buffer.from('My line\nBright ☕')
            : event === b
              ? Buffer.from('different text')
              : event === d
                ? Buffer.from([0, 65, 66, 67])
                : utf16,
      }
    },
    changes(event) {
      assert.equal(event.kind, 'edit')
      return event === b ? { inserted: 'Fresh 456', deleted: 'Retired 123' } : { inserted: '', deleted: '' }
    },
  }
  assert.equal(buildTimeline(input, { search: 'path', query: 'app.ts' }, adapter).length, 5)
  assert.equal(buildTimeline(input, { search: 'deleted', query: 'retired' }, adapter)[0].event, b)
  assert.equal(
    buildTimeline(input, { search: 'inserted', query: 'Fresh [0-9]+', regex: true }, adapter)[0].event,
    b
  )
  assert.equal(calls, 0)
  assert.equal(
    buildTimeline(input, { search: 'content', query: '^Bright', regex: true }, adapter)[0].event,
    a
  )
  assert.equal(buildTimeline(input, { search: 'content', query: 'utf16 Ω' }, adapter)[0].event, e)
  assert.deepEqual(buildTimeline(input, { search: 'content', query: 'ABC' }, adapter), [])
  assert.equal(buildTimeline(input, { search: 'all', query: 'retired' }, adapter)[0].event, b)
  assert.deepEqual(
    buildTimeline(
      [watch(6, 60, 'create'), watch(7, 70, 'delete')],
      { search: 'inserted', query: 'fresh' },
      adapter
    ),
    []
  )
  assert.throws(() => buildTimeline(input, { query: '[bad', regex: true }, adapter), SyntaxError)
  assert.throws(() => buildTimeline(input, { query: 'x', search: 'deleted' }), /reader/)
})

test('tree prefers unsaved buffers, skips metadata and speculative noise and restores disk on close', () => {
  const saved = watch(1, 10, 'create', { after: 'a' }),
    editor = ed(1, 20, 'edit', { meta: { dirty: true } })
  const disk = watch(2, 30, 'edit', { after: 'external' }),
    cursor = ed(2, 40, 'selection')
  const draft = watch(3, 45, 'edit', { speculative: true }),
    closed = ed(3, 50, 'close')
  const removed = watch(4, 60, 'delete'),
    sentinel = watch(5, 70, 'superseded')
  const app = [saved, editor, disk, cursor, draft, closed, removed, sentinel]
  assert.equal(treeAt(app, 45)[0].event, editor)
  assert.equal(treeAt(app, 45, ['watch'])[0].event, disk)
  assert.equal(treeAt(app, 50)[0].event, disk)
  assert.deepEqual(treeAt(app, 90), [{ path: 'app.ts', event: removed, deleted: true, previous: disk }])
  assert.equal(treeAt(app, 25)[0].event, editor)
})

test('content-free create and link notices cannot replace replayable data in the tree', () => {
  const base = watch(1, 10, 'create', { after: 'a' })
  const creation = ed(1, 15, 'create'),
    link = ed(2, 18, 'link', { path: 'link.txt' })
  const events = [base, creation, link]
  assert.deepEqual(treeAt(events, 30), [{ event: base, path: 'app.ts', deleted: false }])
  assert.deepEqual(treeAt(events, 30, ['vscode']), [])
  assert.equal(buildTimeline(events, { sources: ['vscode'], kinds: ['@files'] }).length, 2)
})

test('rename leaves a recoverable tombstone, supports case-only rename and later recreation', () => {
  const base = watch(1, 10, 'baseline', { path: 'src/A.ts' }),
    move = watch(2, 20, 'rename', { from: 'src/A.ts', path: 'src/B.ts' })
  const casing = watch(3, 30, 'rename', { from: 'src/B.ts', path: 'src/b.ts' }),
    replace = watch(4, 40, 'create', { path: 'src/a.ts', fileId: 'new' })
  const all = [base, move, casing, replace]
  const result = treeAt(all, 35)
  assert.deepEqual(
    result.map((i) => [i.path, i.deleted]),
    [
      ['src/A.ts', true],
      ['src/b.ts', false],
    ]
  )
  assert.equal(result[0].previous, base)
  assert.equal(treeAt(all, 45)[0].event, replace)
  assert.equal(treeAt(all, 10)[0].event, base)
})

test('analytics coalesces matching evidence, tracks churn and reconstructs sessions and local activity', () => {
  const t = new Date(2026, 3, 10, 11).getTime()
  const a = ed(1, t, 'edit', { intent: 'typed', added: 4, removed: 2 })
  const b = ed(2, t + 1000, 'save', { after: 'x' })
  const c = watch(1, t + 1050, 'edit', { after: 'x', added: 4, removed: 2 })
  const d = ed(3, t + 1000 * 60 * 20, 'edit', { intent: 'pasted', added: 2, removed: 1 })
  const s = analytics([c, a, d, b])
  assert.equal(s.events, 3)
  assert.equal(s.edits, 2)
  assert.equal(s.saves, 1)
  assert.equal(s.activeMs, 1000)
  assert.equal(s.sessions.length, 2)
  assert.equal(s.files, 1)
  assert.equal(s.byFile[0].path, 'app.ts')
  assert.equal(s.added, 6)
  assert.equal(s.removed, 3)
  assert.equal(s.byIntent.pasted, 1)
  assert.equal(s.bySource.watch, 1)
  assert.equal(s.bySource.vscode, 3)
  assert.equal(s.heatmap[new Date(t).getDay()][11], 3)
  assert.deepEqual(s.activity, [{ date: '2026-04-10', events: 3, edits: 2 }])
  assert.equal(analytics([]).sessions.length, 0)
})

test('same-journal delayed save matches a disk update without merging repeated saves or intervening versions', () => {
  const disk = (seq: number, time: number, after: string) =>
    watch(seq, time, 'binary_delta', { store: 'vscode', fileId: 'disk:a', after })
  const save = ed(4, 200, 'save', { after: 'x' })
  const observed = disk(5, 15500, 'x')
  const list = [
    ed(1, 1, 'baseline', { after: 'o' }),
    watch(2, 2, 'baseline', { after: 'o', store: 'vscode', fileId: 'disk:a' }),
    ed(3, 50, 'edit'),
    save,
    observed,
  ]
  assert.equal(buildTimeline(list).length, 3)
  assert.deepEqual(buildTimeline(list)[2], { event: save, members: [save, observed] })
  assert.equal(correlations(list).external.length, 0)
  assert.equal(analytics(list).saves, 1)
  assert.equal(analytics(list).files, 1)
  assert.equal(analytics(list).edits, 1)
  assert.deepEqual(points([save, disk(6, 300, 'y'), observed]), [save.id, 'vscode:6', observed.id])
  assert.equal(points([save, ed(6, 350, 'save', { after: 'x' }), observed]).length, 2)
  assert.equal(points([save, ed(6, 210, 'pause', { path: undefined }), observed]).length, 3)
  assert.equal(points([save, disk(7, 50000, 'x')]).length, 2)
  assert.equal(points([save, watch(8, 250, 'create', { path: 'a.ts', after: 'x' })]).length, 2)
  assert.equal(points([save, disk(7, 180, 'x')]).length, 1)
})
test('a delayed observation of an earlier save does not flag a newer dirty buffer', () => {
  const save = ed(1, 100, 'save', { after: 'a' })
  const dirty = ed(2, 101, 'edit', { meta: { dirty: true } })
  const seen = watch(3, 103, 'edit', { after: 'a' })
  const external = watch(4, 104, 'edit', { after: 'z' })
  const next = ed(5, 106, 'selection')
  const index = correlations([
    save,
    dirty,
    seen,
    external,
    next,
    ed(6, 107, 'save', { after: 'x' }),
    ed(7, 110, 'edit'),
  ])
  assert.equal(index.conflicts.get(seen.id), undefined)
  assert.deepEqual(index.conflicts.get(external.id), { editor: dirty, disk: external })
  assert.deepEqual(index.conflicts.get(next.id), { editor: dirty, disk: external })
  assert.equal(index.conflicts.has('vscode:7'), false)
  assert.deepEqual(
    index.external.map((g) => g.events),
    [[external]]
  )
})
test('external groups exclude startup baselines and confirmed saves and keep deterministic batch membership', () => {
  const makeFile = (i: number, time: number, name: string, meta?: HistoryEvent['meta']) =>
    watch(i, time, 'create', { path: name, fileId: 'disk:' + i, meta })
  const row = [
    watch(1, 10, 'baseline'),
    makeFile(2, 30, 'a/a.ts'),
    makeFile(3, 800, 'a/b.ts'),
    makeFile(4, 1600, 'b/a.ts'),
    makeFile(5, 1601, 'b/b.ts', { batch_id: 'A' }),
    makeFile(6, 1602, 'c/a.ts', { batch_id: 'A' }),
    makeFile(7, 1603, 'c/b.ts', { batch_id: 'B' }),
    makeFile(8, 1605, 'c/c.ts', { reason: 'resume' }),
  ]
  const result = correlations(row).external
  assert.deepEqual(
    result.map((g) => g.events.map((item) => item.seq)),
    [[2, 3], [4], [5, 6], [7], [8]]
  )
  assert.equal(result[4].reason, 'reconcile')
  assert.equal(result[2].files.size, 2)
})
test('grouping bursts never mutates the source evidence used by later timeline queries', () => {
  const changes = [ed(1, 10, 'edit'), ed(2, 20, 'edit')]
  assert.equal(buildTimeline(changes, { granularity: 'burst' }).length, 1)
  assert.deepEqual(
    points(changes),
    changes.map((i) => i.id)
  )
  assert.equal(analytics(changes).edits, 2)
})

test('clean editor reloads corroborate disk changes without hiding them from external changes', () => {
  const disk = watch(1, 100, 'edit', { store: 'vscode', fileId: 'disk:1', after: 'x', added: 3 })
  const clean = ed(2, 101, 'edit', { after: 'x', meta: { dirty: false }, added: 3 })
  const dirty = ed(3, 102, 'edit', { after: 'x', meta: { dirty: true } })
  for (const input of [
    [disk, clean],
    [{ ...clean, time: 90 }, disk],
  ]) {
    const index = correlations(input)
    assert.deepEqual(index.points, [{ event: disk, members: input }])
    assert.deepEqual(index.external[0].events, [disk])
    assert.equal(index.conflicts.size, 0)
    const stats = analytics(input)
    assert.equal(stats.edits, 1)
    assert.equal(stats.added, 3)
    assert.equal(stats.saves, 1)
  }
  assert.equal(points([disk, dirty]).length, 2)
  assert.equal(points([disk, { ...clean, after: 'other' }]).length, 2)
  assert.equal(points([disk, ed(4, 8000, 'save', { after: 'x' })]).length, 2)
})

test('an editor open cannot convert external creation into an editor save', () => {
  const disk = watch(1, 100, 'create', { store: 'vscode', fileId: 'disk:new', after: 'a' })
  const opened = ed(2, 101, 'baseline', { after: 'a', meta: { dirty: false } })
  const created = ed(3, 102, 'create')
  assert.equal(correlations([disk, opened]).external.length, 1)
  assert.equal(correlations([disk, opened, created]).external.length, 0)
  assert.equal(correlations([{ ...created, time: 99 }, opened, { ...disk, time: 103 }]).external.length, 0)
})

test('worker batch IDs survive unrelated editor activity but never cross recording boundaries', () => {
  const disk = (seq: number) =>
    watch(seq, 100 + seq, 'edit', { path: 'dir/' + seq + '.ts', meta: { batch_id: 'x' } })
  const groups = correlations([
    disk(1),
    ed(2, 102, 'save'),
    disk(3),
    ed(4, 104, 'tool_stop'),
    disk(5),
  ]).external
  assert.deepEqual(
    groups.map((g) => g.events.map((e) => e.seq)),
    [[1, 3], [5]]
  )
})

test('old drafts remain recoverable but cannot hide disk changes across restarts or resume', () => {
  const saved = watch(1, 1, 'baseline', { after: 'a' })
  const draft = ed(2, 2, 'edit', { meta: { dirty: true } })
  const end = ed(3, 3, 'tool_stop', { path: undefined })
  const start = ed(4, 4, 'tool_start', { path: undefined })
  const update = watch(5, 5, 'edit', { after: 'b' })
  const restarted = [saved, draft, end, start, update]
  assert.equal(treeAt(restarted, 3)[0].event, draft)
  assert.equal(treeAt(restarted, 4)[0].event, saved)
  assert.equal(treeAt(restarted, 5)[0].event, update)
  assert.equal(correlations(restarted).conflicts.size, 0)
  const checkpoint = ed(5, 5, 'doc_checkpoint', { meta: { dirty: true, reason: 'resume' }, after: 'c' })
  const resumed = [
    saved,
    draft,
    { ...end, kind: 'pause' },
    { ...start, kind: 'resume' },
    checkpoint,
    { ...update, time: 6 },
  ]
  assert.equal(treeAt(resumed, 6)[0].event, checkpoint)
  assert.equal(correlations(resumed).conflicts.get(update.id)?.editor, checkpoint)
})
