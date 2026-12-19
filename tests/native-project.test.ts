import * as assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { tmpdir } from 'node:os'
import { blake3 } from '@noble/hashes/blake3.js'
import { compareSelection } from '../src/projectInput'
import type { VerifiedFile } from '../src/publication'

const expected: VerifiedFile = {
  path: 'src/example.txt',
  seq: 7,
  status: 'verified',
  digest: Buffer.from(blake3(Buffer.from('Hello!\n'))).toString('hex'),
}

function local(t: TestContext) {
  const temp = fs.realpathSync.native(tmpdir())
  const scratch = fs.mkdtempSync(path.join(temp, 'pavua-native-'))
  t.after(() => {
    assert.equal(path.dirname(scratch), temp)
    assert.ok(path.basename(scratch).startsWith('pavua-native-'))
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const dir = path.join(scratch, 'private-folder')
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  const file = path.join(dir, 'src', 'example.txt')
  fs.writeFileSync(file, 'Hello!\n')
  return { scratch, dir, file }
}

test('native folder uses exact bytes and only reports paths disclosed in the history', async (t) => {
  const { dir, file } = local(t)
  const first = await compareSelection([expected], 'folder', dir)
  assert.equal(first.report.outcome, 'matched')
  assert.equal(first.report.counts.matched, 1)
  fs.writeFileSync(file, 'Hello!\r\n')
  fs.writeFileSync(path.join(dir, 'private-note.txt'), 'private contents')
  const second = await compareSelection([expected, { ...expected, path: 'another.txt' }], 'folder', dir)
  assert.equal(second.report.outcome, 'mismatch')
  assert.equal(second.report.counts.different, 1)
  assert.equal(second.report.counts.missing, 1)
  assert.equal(second.report.counts.extra, 1)
  assert.deepEqual(second.extras, ['private-note.txt'])
  assert.doesNotMatch(JSON.stringify(second.report), /private/)
})

test('native ZIP reads a wrapped Deflate entry on demand and never extracts', async (t) => {
  const { scratch } = local(t)
  const file = path.join(scratch, 'private-input.zip')
  // One Deflate entry named private-wrapper/src/example.txt containing Hello! and LF.
  const bytes = Buffer.from(
    'UEsDBBQAAAAIAAAAIQCe2EKwCQAAAAcAAAAfAAAAcHJpdmF0ZS13cmFwcGVyL3NyYy9leGFtcGxlLnR4dPNIzcnJV+QCAFBLAQIUABQAAAAIAAAAIQCe2EKwCQAAAAcAAAAfAAAAAAAAAAAAAACAAQAAAABwcml2YXRlLXdyYXBwZXIvc3JjL2V4YW1wbGUudHh0UEsFBgAAAAABAAEATQAAAEYAAAAAAA==',
    'base64'
  )
  fs.writeFileSync(file, bytes)
  const result = await compareSelection([expected], 'zip', file)
  assert.equal(result.report.outcome, 'matched')
  assert.equal(result.report.wrapped, true)
  assert.equal(result.root, 'private-wrapper/')
  assert.doesNotMatch(JSON.stringify(result.report), /private/)
  assert.equal(fs.existsSync(path.join(scratch, 'private-wrapper')), false)
  fs.writeFileSync(file, bytes.subarray(0, 42))
  await assert.rejects(
    compareSelection([expected], 'zip', file),
    (e) => e instanceof Error && !e.message.includes('private')
  )
})

test('native selection refuses linked files and junctions, including linked parents', async (t) => {
  const { dir, file, scratch } = local(t)
  const link = path.join(scratch, 'alias')
  fs.symlinkSync(dir, link, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(compareSelection([expected], 'folder', link))
  await assert.rejects(compareSelection([expected], 'folder', path.join(link, 'src')))
  fs.symlinkSync(
    path.join(dir, 'src'),
    path.join(dir, 'other'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  await assert.rejects(compareSelection([expected], 'folder', dir))
  fs.unlinkSync(path.join(dir, 'other'))
  fs.linkSync(file, path.join(scratch, 'link.zip'))
  await assert.rejects(compareSelection([expected], 'folder', dir))
  await assert.rejects(compareSelection([expected], 'zip', path.join(scratch, 'link.zip')))
})

test('native comparisons discard results on changes or cancellation, and redact errors', async (t) => {
  const { dir, file } = local(t)
  await assert.rejects(
    compareSelection([expected], 'folder', dir, () => fs.writeFileSync(file, 'changed size'))
  )
  await assert.rejects(
    compareSelection([expected], 'folder', dir, undefined, () => {
      throw Error('private location')
    }),
    (e) => e instanceof Error && !e.message.includes('private')
  )
  await assert.rejects(
    compareSelection([expected], 'folder', path.join(dir, 'private-missing')),
    (e) => e instanceof Error && !e.message.includes('private')
  )
  await assert.rejects(compareSelection([expected], 'folder', path.parse(dir).root))
  await assert.rejects(compareSelection([expected], 'folder', 'relative-folder'))
  await assert.rejects(compareSelection([], 'folder', dir))
})
