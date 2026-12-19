import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32, deflateRawSync } from 'node:zlib'

type Entry = { path: string; size: number; read(): Promise<Uint8Array> }
const { zipEntries }: { zipEntries(file: Blob): Promise<Entry[]> } = require('../web/offline.zip.js')

type Item = {
  path: string
  text?: string
  method?: number
  flags?: number
  mode?: number
  declared?: number
  badCRC?: boolean
  descriptor?: boolean
  extra?: Buffer
}

// Small in-memory archives make malformed inputs reproducible on all platforms.
function zip(items: Item[]) {
  const chunks = []
  const directory = []
  let offset = 0
  for (const item of items) {
    const { path, method = 8, descriptor = false, extra = Buffer.alloc(0) } = item
    const name = Buffer.from(path)
    const data = Buffer.from(item.text ?? '')
    const packed = method === 8 ? deflateRawSync(data) : data
    const flags = (item.flags ?? 0x800) | (descriptor ? 8 : 0)
    const size = item.declared ?? data.length
    const checksum = (crc32(data) + (item.badCRC ? 1 : 0)) >>> 0
    const values = Buffer.alloc(12)
    values.writeUInt32LE(checksum)
    values.writeUInt32LE(packed.length, 4)
    values.writeUInt32LE(size, 8)
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(flags, 6)
    head.writeUInt16LE(method, 8)
    if (!descriptor) values.copy(head, 14)
    head.writeUInt16LE(name.length, 26)
    head.writeUInt16LE(extra.length, 28)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50)
    entry.writeUInt16LE(0x0314, 4)
    head.copy(entry, 6, 4)
    values.copy(entry, 16)
    entry.writeUInt16LE(item.mode ?? (path.endsWith('/') ? 0x41ed : 0x81a4), 40)
    entry.writeUInt32LE(offset, 42)
    directory.push(entry, name, extra)
    const footer = descriptor ? Buffer.concat([Buffer.from('504b0708', 'hex'), values]) : Buffer.alloc(0)
    chunks.push(head, name, extra, packed, footer)
    offset += head.length + name.length + extra.length + packed.length + footer.length
  }
  const cd = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(items.length, 8)
  end.writeUInt16LE(items.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, cd, end])
}
function open(data: Buffer) {
  return zipEntries(new File([Uint8Array.from(data)], 'project.zip'))
}

test('ZIP returns only regular files with lazy byte-exact stored and deflated contents', async () => {
  const entries = await open(
    zip([
      { path: 'project/', method: 0 },
      { path: 'project/lib/空.txt', method: 0, text: 'hi\n\0' },
      { path: 'project/index.ts', text: 'αβ\r\n'.repeat(8000), descriptor: true },
      { path: 'project/empty.bin', method: 8 },
      { path: 'project/extra.bin', badCRC: true },
    ])
  )
  assert.deepEqual(
    entries.map((e) => e.path),
    ['project/lib/空.txt', 'project/index.ts', 'project/empty.bin', 'project/extra.bin']
  )
  assert.equal(entries[0].size, 4)
  assert.equal(Buffer.from(await entries[0].read()).toString(), 'hi\n\0')
  assert.equal(Buffer.from(await entries[1].read()).toString(), 'αβ\r\n'.repeat(8000))
  assert.equal((await entries[2].read()).length, 0)
  await assert.rejects(entries[3].read(), /checksum/)
  assert.deepEqual(await open(zip([])), [])
})

test('ZIP rejects unsafe paths, ambiguous names, links, unsupported or encrypted entries', async () => {
  for (const path of [
    '../a',
    'a/../b',
    'a/./b',
    'a//b',
    '/absolute',
    'x\\y',
    'C:/a',
    '//server/file',
    'x:stream',
    'a\0b',
    'trailing.',
  ]) {
    await assert.rejects(open(zip([{ path }])), /Unsafe ZIP/)
  }
  for (const paths of [
    ['a', 'a'],
    ['X', 'x'],
    ['a', 'a/'],
    ['a', 'a/file'],
    ['é', 'e\u0301'],
  ])
    await assert.rejects(open(zip(paths.map((path) => ({ path })))), /Duplicate|Conflicting/)
  for (const item of [
    { mode: 0xa1ff },
    { flags: 1 },
    { method: 12 },
    { extra: Buffer.from('01000000', 'hex') },
  ])
    await assert.rejects(open(zip([{ path: 'file', ...item }])), /ZIP|Links/)
})

test('ZIP validates boundaries, local names and streaming descriptors before comparison', async () => {
  const input = zip([{ path: 'a', text: 'one', descriptor: true }])
  await assert.rejects(open(input.subarray(0, -1)), /ZIP/)
  for (const pos of [0, 30, input.length - 22 - 47 - 4, input.length - 6]) {
    const data = Buffer.from(input)
    data[pos] ^= 1
    await assert.rejects(open(data), /ZIP/)
  }
  const many = zip([])
  many.writeUInt16LE(10001, 8)
  many.writeUInt16LE(10001, 10)
  await assert.rejects(open(many), /10,000/)
})

test('ZIP checks output size before and during expansion, independent of header claims', async () => {
  const items = await open(
    zip([
      { path: 'oversize', declared: 16 * 1024 * 1024 + 1 },
      { path: 'small', declared: 3, text: '!'.repeat(300000) },
      { path: 'large', declared: 300000, text: 'abc' },
    ])
  )
  await assert.rejects(items[0].read(), /limit/)
  await assert.rejects(items[1].read(), /ZIP/)
  await assert.rejects(items[2].read(), /size/)
})
