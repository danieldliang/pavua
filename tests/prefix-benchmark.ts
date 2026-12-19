import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import assert from 'node:assert/strict'
import * as path from 'node:path'
import { Journal } from '../src/journal'
import { centralOptions, initialLocations } from '../src/storage'
import { rows } from '../src/chain'
import { newSecret, setSecret } from '../src/secure'
import { exportPublication, verifyPublication } from '../src/publication'
import type { Activity } from '../src/model'

const base = path.resolve(__dirname, '..', '.test')
mkdirSync(base, { recursive: true })
const root = mkdtempSync(path.join(base, 'prefix-check-'))
try {
  const start = performance.now()
  const project = path.join(root, 'project'),
    local = path.join(root, 'device')
  mkdirSync(project)
  mkdirSync(local)
  const checkpoints = path.join(local, 'naimov', 'checkpoints', 'vscode')
  const opts = centralOptions(project, checkpoints, initialLocations())
  const name = 'counter.txt'
  const at = (n: number) => 'value ' + String(n).padStart(5, '0')
  setSecret(newSecret())
  const writer = new Journal(opts)
  try {
    writer.write([{ kind: 'open', path: name, time: Date.now(), text: at(0) }])
    const batch: Activity[] = []
    for (let i = 1; i <= 10000; i++) {
      batch.push({
        time: Date.now(),
        kind: 'edit',
        path: name,
        fields: { intent: 'programmatic', dirty: true },
        changes: [
          {
            line: 0,
            column: 6,
            end_line: 0,
            end_column: 11,
            rangeOffset: 6,
            rangeLength: 5,
            text: at(i).slice(6),
          },
        ],
      })
      if (batch.length === 100) writer.write(batch.splice(0))
    }
  } finally {
    writer.close()
  }
  const written = performance.now()
  const changes = [...rows(opts.directory)].filter((r) => r.kind === 'edit')
  assert.equal(changes.length, 10000)
  const target = changes[7999]
  const pub = exportPublication(
    { id: 'test', project, checkpoints, directory: opts.directory, source: 'vscode', label: 'Test' },
    {
      through: target.seq,
      expectedHash: target.hash,
      paths: [name],
      hidden: [[changes[47].seq, changes[49].seq]],
    }
  )
  const output = Buffer.from(JSON.stringify(pub))
  const exported = performance.now()
  setSecret()
  const pins = { key: pub.fingerprint, receipt: pub.receipt }
  const check = (n: number) => verifyPublication(output, { ...pins, files: { [name]: Buffer.from(at(n)) } })
  assert.ok(check(8000).pinned)
  assert.throws(() => check(10000), /differs/)
  assert.equal(pub.rows.filter((r) => r.disclosure?.kind === 'edit').length, 7997)
  assert.equal(pub.rows.at(-1)!.seq, target.seq)
  assert.ok(!output.includes(changes.at(-1)!.hash))
  console.log(
    JSON.stringify({
      edits: changes.length,
      sharedThroughEdit: 8000,
      cutoffRecord: target.seq,
      hiddenEdits: 3,
      disclosedEdits: 7997,
      matched8000: true,
      rejected10000: true,
      shareBytes: output.length,
      recordMs: Math.round(written - start),
      exportAndReadMs: Math.round(exported - written),
      twoVerificationsMs: Math.round(performance.now() - exported),
    })
  )
} finally {
  setSecret()
  assert.equal(path.dirname(root), base)
  assert.ok(path.basename(root).startsWith('prefix-check-'))
  rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 180 })
}
