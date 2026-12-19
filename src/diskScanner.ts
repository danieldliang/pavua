import { previous } from './compat'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setImmediate as yieldTurn, setTimeout as sleep } from 'node:timers/promises'
import { blake3 } from '@noble/hashes/blake3.js'
import { hash } from './chain'
import type { Activity } from './model'
import {
  allowedName,
  CHUNK_SIZE,
  diskKey,
  SINGLE_BLOB_LIMIT,
  type DiskReason,
  type DiskUpdate,
  type FileStamp,
} from './diskTypes'

type File = { name: string; meta: FileStamp; stamp: string }
type Delivery = (items: Activity[]) => Promise<void>
export class DeliveryError extends Error {}

// File names in the journal always preserve the spelling in the actual directory.
function inspect(name: string, st: fs.BigIntStats): File {
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || st.size > BigInt(Number.MAX_SAFE_INTEGER))
    throw Error('Not a regular single-link file')
  const identity = st.ino && st.birthtimeNs ? [st.dev, st.ino, st.birthtimeNs].join(':') : undefined
  return {
    name,
    meta: { identity, size: Number(st.size), mtime_ns: String(st.mtimeNs), mode: Number(st.mode) },
    stamp: [identity, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(':'),
  }
}
function physical(file: string) {
  if (path.relative(fs.realpathSync.native(file), file)) throw Error('Refusing a redirected project path')
}
function read(fd: number, size: number) {
  const data = Buffer.alloc(size)
  for (let offset = 0; offset < size;) {
    const count = fs.readSync(fd, data, offset, size - offset, null)
    if (!count) throw Error('File changed while being read')
    offset += count
  }
  return data
}

class Packet {
  private items: Activity[] = []
  private started = Date.now()
  private bytes = 0
  constructor(private deliver: Delivery) {}
  async add(disk: DiskUpdate) {
    this.items.push({ kind: 'disk', time: Date.now(), disk })
    if ('bytes' in disk) this.bytes += disk.bytes.byteLength
    if (this.bytes >= 256 * 1024 || this.items.length >= 16 || Date.now() - this.started >= 20)
      await this.flush()
  }
  async flush() {
    if (!this.items.length) return
    const packet = this.items
    this.items = []
    this.bytes = 0
    try {
      await this.deliver(packet)
    } catch (error) {
      throw new DeliveryError((error as Error).message)
    }
    this.started = Date.now()
  }
}

export class DiskScanner {
  private known = new Map<string, File>()
  private initial = true
  private identity?: string
  private retry = new Set<string>()
  constructor(
    readonly root: string,
    private deliver: Delivery
  ) {}

  checkRoot() {
    const st = fs.lstatSync(this.root, { bigint: true })
    if (!st.isDirectory() || st.isSymbolicLink()) throw Error('Project root is not a regular directory')
    physical(this.root)
    const id = [st.dev, st.ino, st.birthtimeNs].join(':')
    if (this.identity && this.identity !== id)
      throw Error('Project directory was replaced. Reopen it before recording.')
    this.identity = id
  }

  private async inventory(unreadable: string[]) {
    const files = new Map<string, File>()
    const dirs = ['']
    let last = Date.now()
    while (dirs.length) {
      const parent = dirs.pop()!
      const dir = path.join(this.root, parent)
      let entries: fs.Dirent[]
      try {
        if (!fs.lstatSync(dir).isDirectory()) throw Error('Not a regular directory')
        physical(dir)
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch (error) {
        if (!parent) throw error
        unreadable.push(parent)
        continue
      }
      for (const entry of entries) {
        if (Date.now() - last > 15) {
          await yieldTurn()
          last = Date.now()
        }
        const name = parent ? parent + '/' + entry.name : entry.name
        if (!allowedName(name) || entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          if (!(
            /^[a-f0-9]{24}$/i.test(entry.name) &&
            ['pavua', previous].includes(parent.split('/').at(-1)!.toLowerCase())
          ))
            dirs.push(name)
          continue
        }
        if (!entry.isFile()) continue
        const key = diskKey(name)
        try {
          const current = inspect(name, fs.lstatSync(path.join(this.root, name), { bigint: true }))
          if (files.has(key)) throw Error('Case-aliased project paths')
          files.set(key, current)
        } catch {
          unreadable.push(name)
          files.delete(key)
        }
      }
    }
    this.checkRoot()
    return files
  }

  private async capture(name: string, packet: Packet) {
    const file = path.join(this.root, name)
    physical(file)
    const before = inspect(name, fs.lstatSync(file, { bigint: true }))
    const fd = fs.openSync(file, 'r')
    try {
      const verify = () => {
        if (
          before.stamp !== inspect(name, fs.fstatSync(fd, { bigint: true })).stamp ||
          before.stamp !== inspect(name, fs.lstatSync(file, { bigint: true })).stamp
        )
          throw Error('File changed during capture')
        physical(file)
      }
      verify()
      if (before.meta.size <= SINGLE_BLOB_LIMIT) {
        const bytes = read(fd, before.meta.size)
        verify()
        return { current: before, payload: { bytes } }
      }
      // Only one MiB crosses the worker boundary at a time. A chunk is
      // content-addressed and does not commit a version until the final stat.
      const digest = blake3.create(),
        chunks: string[] = [],
        sent = new Set<string>()
      for (let offset = 0; offset < before.meta.size; offset += CHUNK_SIZE) {
        const bytes = read(fd, Math.min(CHUNK_SIZE, before.meta.size - offset))
        digest.update(bytes)
        const key = hash(bytes)
        chunks.push(key)
        if (!sent.has(key)) {
          sent.add(key)
          await packet.add({ op: 'chunk', key, bytes })
        } else await yieldTurn()
      }
      verify()
      return { current: before, payload: { chunks, digest: Buffer.from(digest.digest()).toString('hex') } }
    } finally {
      fs.closeSync(fd)
    }
  }

  async scan(reason: DiskReason, forced = new Set<string>(), full = true, audit = false) {
    this.checkRoot()
    const unreadable: string[] = []
    const packet = new Packet(this.deliver)
    if ([...forced].some((name) => !this.known.has(name))) full = true
    const all = full ? await this.inventory(unreadable) : this.known
    const changed = full
      ? [...all].filter(
          ([key, file]) =>
            audit ||
            forced.has(key) ||
            this.retry.has(key) ||
            this.known.get(key)?.stamp !== file.stamp ||
            this.known.get(key)?.name !== file.name
        )
      : [...forced].map((key) => [key, all.get(key)!] as const)
    const missing = full ? [...this.known.keys()].filter((key) => !all.has(key)) : []
    const reconcile = full && (this.initial || missing.length > 0 || this.retry.size > 0)
    const batch = { id: randomUUID(), reason, multiple: changed.length + missing.length > 1 }
    if (reconcile) {
      await packet.add({ op: 'inventory', batch, names: [...all.keys()], unreadable })
    }
    const pending = full ? new Set<string>() : new Set(this.retry)
    if (full) for (const name of unreadable) pending.add(diskKey(name))
    for (const [key, file] of changed) {
      for (const delay of [0, 25, 75]) {
        if (delay) await sleep(delay)
        try {
          const { current, payload } = await this.capture(file.name, packet)
          await packet.add({ op: 'file', path: file.name, meta: current.meta, batch, ...payload })
          all.set(key, current)
          pending.delete(key)
          break
        } catch (err) {
          if (err instanceof DeliveryError) throw err
          pending.add(key)
        }
      }
    }
    if (reconcile) {
      this.checkRoot()
      await packet.add({ op: 'finish', batch })
    }
    await packet.flush()
    this.known = all
    this.initial = false
    this.retry = pending
    return pending.size
  }
}
