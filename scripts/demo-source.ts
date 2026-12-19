// Deliberately generated from invented content in an isolated temporary profile.
// This example uses real local signatures and no external witness receipts.
import * as fs from 'node:fs'
import { join } from 'node:path'
import { newSecret, setSecret } from '../src/secure'
import { centralOptions, initialLocations } from '../src/storage'
import { Journal } from '../src/journal'
import { rows } from '../src/chain'
import { exportPublication } from '../src/publication'
import { preparePortable } from '../src/portableWriter'
import { verifyPortable } from '../src/portable'
import { strict as assert } from 'node:assert'
async function main() {
  const root = process.cwd()
  const home = join(root, 'home'),
    project = join(root, 'demo')
  for (const d of [home, project]) fs.mkdirSync(d, { recursive: true })
  setSecret(newSecret())
  const checkpoints = join(home, 'naimov', 'checkpoints', 'vscode')
  const opt = centralOptions(project, checkpoints, initialLocations())
  const store = {
    id: 'example',
    label: 'Synthetic example',
    directory: opt.directory,
    project,
    checkpoints,
    source: 'vscode' as const,
  }
  const start = Date.UTC(2026, 11, 18, 15, 32)
  const path = 'sky.js'
  const j = new Journal(opt, new Date(start))
  const frames = [
    'const sky = "blue"\n',
    'function sky(hour) {\n  return "blue"\n}\n',
    'function sky(hour) {\n  if (hour < 6) return "midnight"\n  return "blue"\n}\n',
    'function sky(hour) {\n  if (hour < 6) return "midnight"\n  if (hour < 8) return "rose"\n  return "blue"\n}\n',
    'function sky(hour) {\n  if (hour < 6) return "midnight"\n  if (hour < 8) return "rose"\n  if (hour < 17) return "blue"\n  return "gold"\n}\n',
    'function sky(hour) {\n  if (hour < 6 || hour >= 20) return "midnight"\n  if (hour < 8) return "rose"\n  if (hour < 17) return "blue"\n  return "gold"\n}\n',
  ]
  frames.push(frames.at(-1)! + '\nconsole.log(sky(18))  // gold\n')
  j.write([{ kind: 'open', path, text: frames[0], time: start + 50 }])
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1],
      text = frames[i],
      time = start + i * 2000
    if (i === 3) j.write([{ kind: 'open', path: 'draft.txt', text: 'OMIT_THIS_TEXT', time: time - 500 }])
    j.write([
      {
        kind: 'edit',
        path,
        text,
        time,
        changes: [
          {
            text,
            line: 0,
            column: 0,
            end_line: prev.split('\n').length - 1,
            end_column: 0,
            rangeOffset: 0,
            rangeLength: prev.length,
          },
        ],
      },
    ])
  }
  j.write([
    {
      kind: 'save',
      path,
      text: frames.at(-1)!,
      time: start + 13000,
      fields: { dirty: false, reason: 'save' },
    },
  ])
  j.close(new Date(start + 13100))
  const list = [...rows(store.directory)]
  const through = list.find((r) => r.kind === 'save')!.seq
  const notes = [
    {
      seq: list.find((r) => r.kind === 'baseline')!.seq,
      title: 'A blue sky',
      note: 'This synthetic example starts with one color. Scrub forward to see how it changes with the time of day.',
    },
    {
      seq: list.filter((r) => r.kind === 'edit')[4].seq,
      title: 'After sunset',
      note: 'The first draft stayed gold all night. After 8 pm the sky now returns to midnight.',
    },
    {
      seq: through,
      title: 'Ready to share',
      note: 'Only sky.js is disclosed. A separate draft is hidden from this example.',
    },
  ]
  const signed = exportPublication(store, { through, paths: [path], notes })
  const bytes = preparePortable(Buffer.from(JSON.stringify(signed)), []).finish()
  const result = await verifyPortable(bytes, { files: { [path]: Buffer.from(frames.at(-1)!) } })
  for (const s of [root, 'OMIT_THIS_TEXT', 'draft.txt']) assert(!bytes.includes(s))
  assert.equal(result.proof.notes?.length, 3)
  assert.equal(result.report.state, 'local')
  fs.writeFileSync(process.argv[2], bytes, { flag: 'wx' })
}
main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => setSecret())
