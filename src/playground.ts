import * as fs from 'node:fs'
import * as path from 'node:path'
import { Journal } from './journal'
import { inspect, plain, hash, rows } from './chain'
import { makeNote, type TimelineNote } from './timelineNotes'
import { canonical, centralOptions, folderIdentity, initialLocations, isInside } from './storage'
import type { Activity } from './model'
import { hasSecret } from './secure'
import type {} from './diskTypes'

// The separately launched Playground uses its own SecretStorage. Only fixed,
// simulated data is replayed. Never write a workspace file or opt into capture.
export function seedExample(
  root: string,
  project: string,
  home: string,
  profile: string,
  notes?: TimelineNote[]
) {
  if (
    !hasSecret() ||
    !path.isAbsolute(root) ||
    !/^pavua-070-[a-f0-9]{16}$/.test(path.basename(root)) ||
    canonical(project) !== canonical(path.join(root, 'Playground')) ||
    canonical(home) !== canonical(path.join(root, 'local')) ||
    !isInside(path.join(root, 'profile'), profile)
  )
    return false
  for (const dir of [root, project, home, path.join(project, '.pavua')]) folderIdentity(dir)
  const options = centralOptions(
    project,
    path.join(home, 'pavua', 'checkpoints', 'vscode'),
    initialLocations()
  )
  if (fs.lstatSync(options.directory, { throwIfNoEntry: false })) return false
  const name = 'hello.txt'
  const file = path.join(project, name)
  const flag = path.join(project, '.pavua', 'playground-v1')
  const expected = 'Hello, Playground!\r\n\r\nThe sky is gold.\r\nClouds at sunset.\r\nTry a new ending!'
  plain(flag)
  plain(file)
  if (
    fs.statSync(flag).size !== Buffer.byteLength('pavua-playground-v1') ||
    fs.readFileSync(flag, 'utf8') !== 'pavua-playground-v1' ||
    fs.statSync(file).size !== expected.length ||
    fs.readFileSync(file, 'utf8') !== expected
  )
    return false
  const stat = fs.statSync(file, { bigint: true })
  let text = 'Hello, Playground!\r\n\r\nThe sky is blue.\r\n',
    time = Date.now() - 25000
  const activities: Activity[] = []
  const stamp = (delay = 125) => (time += delay)
  const enqueue = (kind: string, data: Partial<Activity> = {}, delay = 100) =>
    activities.push({ kind, time: stamp(delay), ...data })
  const start = new Date(time)
  enqueue('playground_example')
  const disk = (id: string) => {
    const batch = { id: 'example-' + id, reason: 'change' as const, multiple: false }
    const meta = {
      size: Buffer.byteLength(text),
      mtime_ns: String(stat.mtimeNs),
      mode: Number(stat.mode),
      identity: [stat.dev, stat.ino, stat.birthtimeNs].join(':'),
    }
    enqueue('disk', { disk: { op: 'file', path: name, meta, batch, bytes: Buffer.from(text) } }, 50)
  }
  function edit(index: number, length: number, insert: string, intent = 'typed') {
    const pos = (n: number) => {
      const parts = text.slice(0, n).split('\r\n')
      return [parts.length - 1, parts.at(-1)!.length]
    }
    const [line, column] = pos(index),
      [end_line, end_column] = pos(index + length)
    text = text.slice(0, index) + insert + text.slice(index + length)
    const cursor = pos(index + insert.length)
    enqueue(
      'edit',
      {
        path: name,
        fields: {
          dirty: true,
          intent,
          confidence: 'certain',
          intent_source: 'example',
          evidence: 'Simulated Playground example',
          selections: [{ anchor: cursor, active: cursor }],
        },
        changes: [
          { line, column, end_line, end_column, rangeOffset: index, rangeLength: length, text: insert },
        ],
      },
      intent === 'typed' ? 130 : 460
    )
  }
  function save(id: string) {
    enqueue('save', { path: name, text, fields: { reason: 'save', dirty: false } }, 480)
    disk(id)
  }
  disk('initial')
  enqueue('open', { path: name, text, fields: { dirty: false } })
  let at = text.indexOf('blue')
  edit(at, 4, '', 'backspace')
  for (const char of 'green') edit(at++, 0, char)
  save('green')
  edit(text.length, 0, 'Clouds at sunset.\r\n', 'pasted')
  save('sunset')
  at = text.indexOf('green')
  edit(at, 5, 'gold', 'pasted')
  edit(at, 4, 'green', 'undo')
  edit(at, 5, 'gold', 'redo')
  for (const char of 'Try a new ending!') edit(text.length, 0, char)
  save('final')
  enqueue('close', { path: name })
  if (text !== expected) throw Error('Example text does not match.')
  const writer = new Journal(options, start)
  try {
    writer.write(activities)
  } finally {
    writer.close(new Date(stamp()))
  }
  const state = inspect(options, true)
  if (!state.receipt || state.anchored !== state.seq) throw Error('Could not verify the example.')
  if (notes) {
    const entries = [...rows(options.directory)]
    const saves = entries.filter((r) => r.kind === 'save')
    const initial = entries.find(
      (r) => r.kind === 'baseline' && r.channel !== 'watch' && r.path?.data === name
    )
    if (!initial || saves.length !== 3) throw Error('Missing sample revision.')
    const id = hash(canonical(options.directory)).slice(0, 24)
    for (const [event, title, note] of [
      [
        initial,
        'The opening line',
        'Blue is the first draft. I wanted a less predictable color for the sky.',
      ],
      [
        saves[0],
        'A change of mood',
        'I tried green for a moment of unease.\nThis is the version I sent for review.',
      ],
      [
        saves[2],
        'The final scene',
        'The clouds suggested sunset, so I chose gold. Where would you take the story next?',
      ],
    ] as const) {
      notes.push(
        makeNote(
          {
            event: id + ':' + event.seq,
            recordHash: event.hash,
            seq: event.seq,
            time: Date.parse(event.t),
            file: name,
          },
          title,
          note
        )
      )
    }
  }
  return true
}
