import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { profile, backup, summarizeDelta } from '../src/companionProfile'
import { Recorder, serve } from '../src/companionServer'
import { setSecret, parseRecovery, fingerprint } from '../src/secure'
import { verifyPortable } from '../src/portable'
import { previous } from '../src/compat'
import { exclude } from '../src/model'
import { allowedName } from '../src/diskTypes'
import type { Timeline } from '../src/savedTimeline'
import { tmpdir } from 'node:os'
import { connect } from 'node:net'
import { once } from 'node:events'

test('current and prior stores and recovery keys are excluded', () => {
  for (const name of [previous, 'pavua']) {
    for (const relative of ['.' + name + '/private.v1', 'hidden.' + name.toUpperCase() + '-key']) {
      assert.equal(allowedName(relative), false)
      assert.equal(exclude(relative), true)
    }
  }
})
test('Delta counts matching line origins once and rejects stale content or schema', () => {
  const input = {
    schema_version: 2,
    path: 'x',
    lines: [
      { line: 1, content: 'one', edits: [{ kind: 'user' }, { kind: 'user' }, { kind: 'acp' }] },
      { line: 2, content: 'two', edits: [] },
    ],
  }
  assert.equal(summarizeDelta(input, 'x', 'one\r\ntwo\n'), 'User 1 · ACP 1 · Unattributed 1')
  for (const args of [
    [input, 'y', 'one\ntwo'],
    [input, 'x', 'two'],
    [{ ...input, schema_version: 1 }, 'x', 'one\ntwo'],
  ] as const)
    assert.throws(() => summarizeDelta(args[0], args[1], args[2]))
})
test(
  'Windows companion requires the session token and origin, records on request and exports a verified prefix',
  { skip: process.platform !== 'win32', timeout: 60000 },
  async (t) => {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'pavua-companion-'))
    const project = path.join(temp, 'checkout')
    const file = path.join(project, 'hello.txt')
    const original = process.env.LOCALAPPDATA
    process.env.LOCALAPPDATA = path.join(temp, 'profile')
    fs.mkdirSync(project)
    fs.writeFileSync(file, 'one\n')
    t.after(() => {
      setSecret()
      process.env.LOCALAPPDATA = original
      fs.rmSync(temp, { recursive: true, force: true })
    })
    await assert.rejects(profile(temp), /outside/)
    const { opts, stamp } = await profile(project)
    const id = fingerprint()
    const copy = path.join(temp, 'offline.pavua-key')
    await backup(copy, opts)
    await assert.rejects(backup(copy, opts))
    assert.equal(parseRecovery(fs.readFileSync(copy, 'utf8')).fingerprint, id)
    setSecret()
    await profile(project)
    assert.equal(fingerprint(), id)
    assert.equal(fs.existsSync(opts.directory), false)
    const recorder = new Recorder(opts, stamp)
    const service = await serve(recorder, __dirname)
    try {
      const url = new URL(service.url)
      const auth = 'Bearer ' + url.hash.slice(1)
      const request = (input: object, authorization = auth, origin = url.origin) =>
        fetch(url.origin + '/api', {
          method: 'POST',
          headers: { authorization, origin, 'content-type': 'application/json' },
          body: JSON.stringify(input),
        })
      assert.equal((await request({ action: 'start' }, 'wrong')).status, 403)
      assert.equal((await request({ action: 'start' }, auth, 'https://example.com')).status, 403)
      assert.equal(fs.existsSync(opts.directory), false)
      assert.equal((await request({ action: 'start' })).status, 200)
      async function waitForFrame(min: number) {
        for (let i = 0; i < 80; i++) {
          const data = (await (await request({ action: 'status' })).json()) as { view: Timeline }
          if (data.view.frames.length >= min) return data.view.frames.at(-1)!
          await sleep(150)
        }
        throw Error('No saved revision')
      }
      const initial = await waitForFrame(1)
      fs.writeFileSync(file, 'two\n')
      const second = await waitForFrame(2)
      assert.ok(second.seq > initial.seq)
      assert.equal((await request({ action: 'share', ...second })).status, 400)
      assert.equal((await request({ action: 'pause' })).status, 200)
      fs.writeFileSync(file, 'private')
      await sleep(250)
      fs.writeFileSync(file, 'three\n')
      assert.equal((await request({ action: 'resume' })).status, 200)
      await waitForFrame(3)
      const stopped = (await (await request({ action: 'stop' })).json()) as { view: Timeline }
      assert.equal(stopped.view.frames.length, 3)
      assert.ok(stopped.view.gaps >= 1)
      assert.deepEqual(await (await request({ action: 'frame', ...initial })).json(), { text: 'one\n' })
      assert.equal((await request({ action: 'frame', ...initial, hash: '0'.repeat(64) })).status, 400)
      const response = await request({
        action: 'share',
        ...second,
        note: 'revision',
        from: initial.seq,
        to: initial.seq,
      })
      assert.equal(response.status, 200)
      const result = await verifyPortable(new Uint8Array(await response.arrayBuffer()))
      assert.equal(result.proof.through, second.seq)
      assert.equal(result.verified.notes[0].note, 'revision')
      assert.equal(result.proof.rows.filter((r) => r.disclosure).length, 1)
      assert.equal(result.proof.fingerprint, id)
      const key = path.join(
        process.env.LOCALAPPDATA!,
        'pavua',
        'companion',
        opts.storage!.projectId + '.dpapi'
      )
      fs.unlinkSync(key)
      await assert.rejects(profile(project), /key missing/)
      await profile(project, undefined, copy)
      assert.equal(fingerprint(), id)
      const idle = connect(Number(url.port), '127.0.0.1')
      try {
        await once(idle, 'connect')
        const closed = once(idle, 'close', { signal: AbortSignal.timeout(3000) })
        await service.shutdown()
        await closed
      } finally {
        idle.destroy()
      }
    } finally {
      await service.shutdown()
    }
  }
)
