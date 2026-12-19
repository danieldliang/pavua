// Conformance corpus. Run from the standalone source kit after npm run build.
// Both libraries and the Node CLI are mandatory. The extension worker and
// a separately archived two-witness sample can be checked in the same run.
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { Worker } from 'node:worker_threads'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
const { values } = parseArgs({
  options: {
    dist: { type: 'string', default: 'dist' },
    vectors: { type: 'string', default: 'vectors' },
    worker: { type: 'string' },
    fixture: { type: 'string' },
  },
})
const dist = resolve(values.dist)
const dir = resolve(values.vectors)
const reader = join(dist, 'pavua-verify.cjs')
const worker = values.worker && resolve(values.worker)
const fixture = values.fixture && resolve(values.fixture)
const core = createRequire(import.meta.url)(join(dist, 'pavua-verifier.cjs'))
const browser = await import(pathToFileURL(join(dist, 'pavua-verifier.mjs')))
const corpus = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
assert.equal(corpus.format, 'pavua-vectors-v1')
const sample = corpus.comparison
const candidate = (file) => {
  assert.match(file, /^[a-z0-9-]+\.txt$/)
  return join(dir, file)
}
const read = (file) => readFileSync(candidate(file))
async function runWorker(file) {
  const w = new Worker(worker, { workerData: { kind: 'readShare', file, pins: {} } })
  try {
    return await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(Error('Timed out')), 30000)
      timer.unref()
      w.once('message', (r) => {
        clearTimeout(timer)
        done(r)
      })
      w.once('error', fail)
    })
  } finally {
    await w.terminate()
  }
}
function runCli(args) {
  // The only program Node runs is the built CLI. Fixture names, paths and
  // expectations are plain argument values and never passed to a shell.
  const p = spawnSync(process.execPath, [reader, ...args], {
    timeout: 60000,
    windowsHide: true,
    shell: false,
    env: { ...process.env, NODE_OPTIONS: '', GH_TOKEN: '', GITHUB_TOKEN: '' },
    encoding: 'utf8',
  })
  assert.ifError(p.error)
  assert.equal(p.signal, null)
  return p
}
function cli(file, options = [], strict = true) {
  const p = runCli(['--json', ...(strict ? ['--require-verified'] : []), ...options, file])
  return { code: p.status, data: JSON.parse(p.stdout) }
}
const help = runCli(['--help'])
assert.equal(help.status, 0)
assert.match(help.stdout, /--json/)
assert.match(help.stdout, /--require-verified/)
const version = runCli(['--version'])
assert.equal(version.status, 0)
assert.equal(version.stdout.trim(), core.verifierVersion)
let count = 0
for (const c of [
  ...corpus.cases.map((c) => ({ ...c, private: false })),
  ...(fixture ? [{ file: 'test.pavua-share', status: 'verified', private: true }] : []),
]) {
  assert.match(c.file, /^[a-z0-9-]+\.pavua-share$/)
  const file = join(c.private ? fixture : dir, c.file)
  const b = readFileSync(file)
  if (!c.private) assert.equal(createHash('sha256').update(b).digest('hex'), c.sha256, c.file)
  let ref
  for (const mod of [core, browser]) {
    if (c.status === 'invalid') await assert.rejects(mod.verifyEvidence(b))
    else {
      const { verificationReport: r } = await mod.verifyEvidence(b)
      assert.equal(r.status, c.status, c.file)
      if (!c.private) {
        assert.equal(r.shareSha256, c.sha256)
        assert.equal(r.through, c.through)
        assert.equal(r.hidden, c.hidden)
        assert.deepEqual(r.gaps, c.gaps)
      }
      assert.deepEqual(r.matched, [])
      if (ref) assert.deepEqual(r, ref)
      ref = r
      await assert.rejects(mod.verifyEvidence(b, { key: '0'.repeat(64) }))
      await assert.rejects(mod.verifyEvidence(b, { authority: {} }))
      if (c.file === sample.share) {
        const good = await mod.verifyEvidence(b, { files: { [sample.path]: read(sample.match) } })
        assert.equal(good.verificationReport.projectFiles, 'matched')
        await assert.rejects(mod.verifyEvidence(b, { files: { [sample.path]: read(sample.mismatch) } }))
      }
    }
  }
  if (worker) {
    const header = await runWorker(file)
    if (c.status === 'invalid') assert.equal(header.type, 'invalid', c.file)
    else {
      assert.equal(header.type, 'header')
      assert.deepEqual(header.verificationReport, ref, c.file)
    }
  }
  const { code, data } = cli(file)
  if (c.status === 'invalid') {
    assert.equal(code, 1, c.file)
    assert.equal(data.state, 'error', c.file)
  } else {
    const strictExit = c.status === 'verified' ? 0 : 2
    assert.equal(code, strictExit, c.file)
    assert.equal(data.state, ref.state, c.file)
    assert.deepEqual(data.verificationReport, JSON.parse(JSON.stringify(ref)), c.file)
    const ordinary = cli(file, [], false)
    assert.equal(ordinary.code, c.status === 'conflict' ? 2 : 0, c.file)
    assert.deepEqual(ordinary.data, data, c.file)
    if (c.file === sample.share) {
      const check = ['--file', sample.path, candidate(sample.match)]
      for (const options of [
        [...check, ...check],
        ['--file', '../hidden', candidate(sample.match)],
        ['--unknown'],
      ]) {
        const r = cli(file, options)
        assert.equal(r.code, 1, c.file)
        assert.equal(r.data.state, 'error', c.file)
      }
      for (const [local, matches] of [
        [sample.match, true],
        [sample.mismatch, false],
      ]) {
        const r = cli(file, ['--file', sample.path, candidate(local)])
        assert.equal(r.code, matches ? strictExit : 1, local)
        assert.equal(r.data.state, matches ? ref.state : 'error', local)
        assert.deepEqual(
          r.data.verificationReport,
          {
            ...data.verificationReport,
            projectFiles: matches ? 'matched' : 'mismatch',
            comparisons: [{ path: sample.path, matches }],
          },
          local
        )
      }
      for (const [flag, field, expected] of [
        ['--key', 'key', ref.signer],
        ['--receipt', 'receipt', ref.receipt],
        ['--manifest', 'manifest', ref.manifest],
      ]) {
        if (!expected) continue
        const ok = cli(file, [flag, expected])
        assert.equal(ok.code, strictExit, field)
        assert.deepEqual(ok.data.verificationReport, { ...data.verificationReport, matched: [field] })
        const wrong = (expected.startsWith('0') ? '1' : '0') + expected.slice(1)
        const rejected = cli(file, [flag, wrong])
        assert.equal(rejected.code, 1, field)
        assert.equal(rejected.data.state, 'error', field)
      }
    }
  }
  count++
}
console.log(
  'PASS',
  count,
  'evidence cases across Node and browser engines, Node CLI' + (worker ? ', VS Code worker' : '') + '.'
)
