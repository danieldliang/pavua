import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import type { HistoryEvent } from '../src/browserModel'
import { HistoryEngine } from '../src/historyEngine'
import { hash } from '../src/chain'
import { setSecret, newSecret } from '../src/secure'
import {
  readMarkers,
  encodeMarkers,
  eligibleNotes,
  publicNote,
  makeNote,
  type TimelineNote,
} from '../src/timelineNotes'
import * as path from 'node:path'

const make = (seq = 4) =>
  makeNote(
    {
      event: 'a:' + seq,
      seq,
      recordHash: hash('journal-a/' + seq),
      file: 'src/welcome.ts',
      time: 100,
    },
    'Why this edit?',
    'Demo text.\r\nSecond line. 👩🏾‍💻'
  )

test('private notes and earlier bookmarks coexist in encrypted storage, never promoted from plaintext', (t) => {
  const domain = 'history.markers.' + randomUUID()
  const older = [{ id: 'bookmark', title: 'private bookmark', note: 'private text', time: 10, end: 20 }]
  const note = make()
  assert.equal(note.note, 'Demo text.\nSecond line. 👩🏾‍💻')
  const combined = [...older, note]
  assert.deepEqual(readMarkers(older, domain), older)
  assert.throws(() => readMarkers(combined, domain))
  assert.throws(() => encodeMarkers(combined, domain))
  setSecret(newSecret())
  t.after(() => setSecret())
  const encrypted = encodeMarkers(combined, domain)
  for (const entry of ['private bookmark', 'Demo text.', note.recordHash, note.file!])
    assert.ok(!encrypted.includes(entry))
  assert.deepEqual(readMarkers(encrypted, domain), combined)
  assert.throws(() => readMarkers(encrypted, 'another'))
  setSecret(newSecret())
  assert.throws(() => readMarkers(encrypted, domain))
})

test('notes validate input and keep private anchor details out of exported commentary', () => {
  const n = make()
  const edit = makeNote(n, 'Updated', 'Body', n.id)
  assert.equal(edit.id, n.id)
  assert.equal(edit.recordHash, n.recordHash)
  assert.deepEqual(publicNote(edit), { seq: n.seq, title: 'Updated', note: 'Body' })
  for (const bad of ['', null, {}, 'x'.repeat(3001), '\u202eInvisible direction', 'Unsafe\0', '\n\t']) {
    assert.throws(() => makeNote(n, 'Good', bad))
    assert.throws(() => makeNote(n, bad, 'Good'))
  }
  assert.throws(() => makeNote(n, 'two\nlines', 'text'))
  assert.throws(() => makeNote(n, 'x'.repeat(121), 'text'))
})

test('sharing suppresses notes on redactions, undisclosed files, different journals, future records and hidden rename sources', () => {
  const n = make(),
    later = make(8)
  const candidates = [{ seq: n.seq, recordHash: n.recordHash, path: n.file!, from: null }]
  const other = { ...n, recordHash: hash('journal-b/' + n.seq) }
  const notes = [other, later, n]
  assert.deepEqual(eligibleNotes(notes, candidates, [n.file!], []), [n])
  assert.deepEqual(eligibleNotes(notes, candidates, [], []), [])
  assert.deepEqual(eligibleNotes(notes, candidates, [n.file!.toUpperCase()], []), [])
  assert.deepEqual(eligibleNotes(notes, candidates, [n.file!], [[3, 4]]), [])
  const renamed = [{ ...candidates[0], from: 'old.ts' }]
  assert.deepEqual(eligibleNotes(notes, renamed, [n.file!], []), [])
  assert.deepEqual(eligibleNotes(notes, renamed, [n.file!, 'old.ts'], []), [n])
})

test('same-time point notes follow exact recorded edits across grouping, filters and relocated copies', () => {
  const engine = new HistoryEngine(path.resolve('sample'), path.resolve('cache'))
  const a = make(),
    b = make(5)
  const event = (m: TimelineNote): HistoryEvent => ({
    kind: 'edit',
    store: 'a',
    source: 'vscode',
    intent: 'typed',
    seq: m.seq,
    id: m.event,
    recordHash: m.recordHash,
    time: m.time,
    path: m.file,
    after: hash(m.event),
    fileId: 'file',
    added: 1,
    removed: 0,
  })
  const model = engine as unknown as { all: HistoryEvent[] }
  model.all = [event(a), event(b)]
  const stale = { ...a, id: 'stale', recordHash: hash('stale') }
  const notes = [a, b, stale]
  const all = engine.timeline({}, undefined, undefined, notes)
  assert.deepEqual(all.notePositions, [
    [a.id, 0],
    [b.id, 1],
  ])
  assert.deepEqual(engine.timeline({ granularity: 'burst' }, undefined, undefined, notes).notePositions, [
    [a.id, 0],
    [b.id, 0],
  ])
  engine.timeline({})
  const current = { index: 1, id: b.event, recordHash: b.recordHash }
  assert.equal(engine.noteAnchor(current).seq, b.seq)
  assert.throws(() => engine.noteAnchor({ ...current, recordHash: a.recordHash }))
  assert.throws(() => engine.noteAnchor({ ...current, id: a.event }))
  assert.deepEqual(engine.timeline({ kinds: ['save'] }, undefined, undefined, notes).notePositions, [])
  model.all = [{ ...event(b), id: 'moved:5', store: 'moved' }]
  assert.deepEqual(engine.timeline({}, undefined, undefined, notes).notePositions, [[b.id, 0]])
  model.all = [{ ...event(a), speculative: true }]
  engine.timeline({})
  assert.throws(() => engine.noteAnchor({ index: 0, id: a.event, recordHash: a.recordHash }))
  engine.close()
})
