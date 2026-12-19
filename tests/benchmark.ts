import * as fs from 'node:fs'
import * as path from 'node:path'
import assert from 'node:assert/strict'
import { Session } from '../src/session'
import { inspect } from '../src/chain'
import { setTimeout } from 'node:timers/promises'

const sleep = setTimeout
const ms = (start: number) => Math.round((performance.now() - start) * 100) / 100
function bytesIn(dir: string) {
  let total = 0
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, f.name)
    total += f.isDirectory() ? bytesIn(file) : fs.statSync(file).size
  }
  return total
}

async function main() {
  const base = path.join(__dirname, '..', '.test')
  fs.mkdirSync(base, { recursive: true })
  const project = fs.mkdtempSync(path.join(base, 'bench-'))
  const options = {
    project,
    directory: path.join(project, '.naimov', 'vscode'),
    checkpoints: path.join(project, 'external'),
  }
  const s = new Session(
    options,
    (e) => {
      throw e
    },
    (message) => console.warn(message)
  )
  try {
    await s.begin()
    const name = 'example.ts'
    const baseline = '// Test 🟢\r\n'.repeat(1024)
    s.queue({ kind: 'open', path: name, text: baseline, time: Date.now() })
    await s.verify()
    const idle = process.cpuUsage(),
      idleStart = performance.now()
    await sleep(2000)
    const cpu = process.cpuUsage(idle),
      idleMs = ms(idleStart)
    const start = performance.now()
    const n = 5000
    let expected = baseline
    for (let i = 0; i < n; i++) {
      const text = String(i % 10)
      s.queue({
        kind: 'edit',
        path: name,
        time: Date.now(),
        fields: { intent: 'typed', intent_source: 'heuristic', confidence: 'guess' },
        changes: [
          {
            rangeOffset: expected.length,
            rangeLength: 0,
            line: 1024,
            column: i,
            end_line: 1024,
            end_column: i,
            text,
          },
        ],
      })
      expected += text
    }
    const queued = ms(start)
    s.queue({ kind: 'doc_checkpoint', path: name, time: Date.now(), text: expected })
    await s.close()
    const durable = ms(start)
    const fastStart = performance.now()
    const summary = inspect(options)
    const verify = ms(fastStart)
    const fullStart = performance.now()
    const full = inspect(options, true, { path: name, through: summary.seq })
    assert.equal(full.result, expected)
    const replay = ms(fullStart)
    assert.equal(full.seq, n + 5)
    console.log(
      JSON.stringify(
        {
          synthetic_single_character_edits: n,
          records: full.count,
          queue_ms: queued,
          queue_and_persist_ms: durable,
          fast_verification_ms: verify,
          full_replay_ms: replay,
          stored_bytes: bytesIn(project),
          elapsed_idle_ms: idleMs,
          idle_process_cpu_ms: (cpu.user + cpu.system) / 1000,
          peak_process_rss_kib: process.resourceUsage().maxRSS,
          replay_exact: true,
        },
        null,
        2
      )
    )
  } finally {
    await s.close()
    assert.ok(path.dirname(project) === base && path.basename(project).startsWith('bench-'))
    fs.rmSync(project, { recursive: true, force: true })
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
