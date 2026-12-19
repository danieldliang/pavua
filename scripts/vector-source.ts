import { generateKeyPairSync } from 'node:crypto'
import * as fs from 'node:fs'
import { join } from 'node:path'
import { newSecret, setSecret } from '../src/secure'
import { centralOptions, initialLocations } from '../src/storage'
import { Journal } from '../src/journal'
import { rows } from '../src/chain'
import { exportPublication } from '../src/publication'
import { preparePortable } from '../src/portableWriter'
import { createCheckpoint, digest, streamId, ZERO } from '../src/continuity'
import { verificationReport } from '../src/verificationReport'
import { verifyPortable } from '../src/portable'
import { strict as assert } from 'node:assert'
async function main() {
  const root = process.cwd()
  const out = process.argv[2]
  const home = join(root, 'empty-home'),
    project = join(root, 'demo')
  for (const d of [out, home, project]) fs.mkdirSync(d, { recursive: true })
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
  const time = Date.UTC(2026, 11, 18, 15, 32, 0)
  const path = 'demo/hello.txt'
  const one = 'Hello, world!\n'
  const two = 'Hello, reviewer!\nThis is a synthetic example.\n'
  const j = new Journal(opt, new Date(time))
  j.write([
    { kind: 'playground_example', time },
    { kind: 'open', path: 'withheld.txt', text: 'WITHHELD_EXAMPLE', time: time + 10 },
    { kind: 'open', path, text: one, time: time + 20 },
    {
      kind: 'edit',
      path,
      text: two,
      time: time + 1200,
      changes: [
        {
          text: two,
          line: 0,
          column: 0,
          end_line: 1,
          end_column: 0,
          rangeOffset: 0,
          rangeLength: one.length,
        },
      ],
    },
    { kind: 'save', path, text: two, time: time + 1500, fields: { dirty: false, reason: 'save' } },
    { kind: 'gap', time: time + 1550, fields: { reason: 'paused' } },
    { kind: 'open', path: 'later.txt', text: 'FUTURE_EXAMPLE', time: time + 2000 },
  ])
  j.close(new Date(time + 2200))
  const all = [...rows(store.directory)]
  const through = all.find((r) => r.kind === 'save')!.seq
  const gap = all.find((r) => r.kind === 'gap' && r.seq > through)!.seq
  const notes = [
    { seq: through, title: 'Revision', note: 'Synthetic review note. Treat <b>this</b> as literal text.' },
  ]
  const regular = exportPublication(store, { through, paths: [path], notes })
  const encode = (o: unknown) => Buffer.from(JSON.stringify(o))
  const device = generateKeyPairSync('ed25519').privateKey
  const first = {
    stream: streamId(regular.journalId),
    index: 1,
    prev: ZERO,
    seq: regular.first,
    receipt: regular.rows[0].receipt,
    at: time,
    notes: ZERO,
    kind: 'start' as const,
    milestone: true,
    delayed: false,
    fork: ZERO,
  }
  const start = createCheckpoint(first, device)
  const last = createCheckpoint(
    {
      ...first,
      index: 2,
      prev: digest(start),
      seq: through,
      receipt: regular.rows.at(-1)!.receipt,
      at: time + 1500,
      kind: 'share',
    },
    device
  )
  const points = [
    { doc: start, proof: {} },
    { doc: last, proof: {} },
  ]
  const binary = encode(regular)
  const portable = preparePortable(binary, points).finish()
  const cases: any[] = []
  async function add(name: string, bytes: Buffer, status: string) {
    const file = name + '.pavua-share'
    for (const term of ['WITHHELD_EXAMPLE', 'withheld.txt', 'later.txt', 'FUTURE_EXAMPLE', root])
      assert(!bytes.includes(term))
    let report
    if (status === 'invalid') await assert.rejects(verifyPortable(bytes))
    else {
      const checked = await verifyPortable(bytes)
      report = verificationReport(checked)
      assert.equal(report.status, status)
      if (name === 'signed-prefix') {
        await verifyPortable(bytes, { files: { [path]: Buffer.from(two) } })
        await assert.rejects(verifyPortable(bytes, { files: { [path]: Buffer.from(one) } }))
      }
    }
    fs.writeFileSync(join(out, file + '.json'), bytes)
    cases.push({
      file,
      status,
      sha256: digest(bytes),
      through: report?.through,
      hidden: report?.hidden,
      gaps: report?.gaps,
    })
  }
  await add('signed-prefix', portable, 'unverified')
  await add('legacy-signed', binary, 'unverified')
  await add(
    'recording-gap',
    preparePortable(
      encode(exportPublication(store, { through: gap, paths: [path], notes })),
      points
    ).finish(),
    'unverified'
  )
  await add(
    'redacted-endpoint',
    preparePortable(
      encode(exportPublication(store, { through, paths: [path], hidden: [[through, through]] })),
      points
    ).finish(),
    'unverified'
  )
  await add('signed-conflict', preparePortable(binary, points, null, true).finish(), 'conflict')
  for (const [name, mutate] of [
    ['changed-note', (p: any) => (p.publication.notes[0].note += '!')],
    [
      'changed-file',
      (p: any) => (p.publication.rows.find((r: any) => r.disclosure).disclosure.snapshot = 'QQ=='),
    ],
    ['changed-cutoff', (p: any) => p.manifest.through--],
    ['missing-link', (p: any) => p.checkpoints.shift()],
    ['unexpected-root', (p: any) => (p.roots = ['untrusted'])],
    ['unsigned-extra', (p: any) => (p.publication.rows[0].executable = 'disallowed')],
    ['altered-seal', (p: any) => (p.seal.tsa = { response: 'AA==', nonce: 'ab'.repeat(16) })],
  ] as const) {
    const clone = JSON.parse(portable.toString())
    mutate(clone)
    await add(name, encode(clone), 'invalid')
  }
  await add(
    'broken-predecessor',
    preparePortable(binary, [
      points[0],
      { doc: createCheckpoint({ ...first, index: 2, prev: digest('different') }, device), proof: {} },
    ]).finish(),
    'invalid'
  )
  await add('duplicate-field', Buffer.from('{"format":"x",' + binary.toString().slice(1)), 'invalid')
  fs.writeFileSync(
    join(out, 'manifest.json'),
    JSON.stringify(
      {
        format: 'pavua-vectors-v1',
        cases,
        comparison: {
          share: 'signed-prefix.pavua-share',
          path,
          match: 'matching.txt',
          mismatch: 'different.txt',
        },
      },
      null,
      2
    ) + '\n'
  )
  fs.writeFileSync(join(out, 'matching.txt'), two)
  fs.writeFileSync(join(out, 'different.txt'), one)
  console.log('Created', cases.length, 'signed and negative synthetic vectors.')
}
main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => setSecret())
