import { seal } from './secure'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { anchorFile, atomic, dayPattern, days, hash, plain, readPrivacy } from './chain'
import {
  canonical,
  baseForStore,
  checkStore,
  initialLocations,
  isInside,
  optionsFor,
  projectId,
} from './storage'
import type { OpenOptions } from './model'
import { directory, fileInfo } from './restorePaths'
import { Reader } from './reader'
import { archiveRoot, archiveStore, readReceipt, type Receipt } from './vaultArchive'
import type { Store } from './browserModel'
import type { Migration } from './vault'

// The project-wide writer lock serializes promotion with activation in other
// windows. Use the writer's on-disk PID protocol and never break a live lock.
export async function exclusive<T>(project: string, checkpoints: string, operation: () => Promise<T>) {
  await directory(checkpoints, [])
  const lock = path.join(checkpoints, 'project-' + projectId(project) + '.lock')
  if (await fileInfo(lock)) {
    const pid = Number(fs.readFileSync(lock, 'utf8'))
    if (!Number.isSafeInteger(pid) || pid < 1)
      throw Error('Invalid recording lock. Check the storage location.')
    try {
      process.kill(pid, 0)
      throw Error('Stop recording in all windows before managing stored data.')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
    plain(lock)
    fs.unlinkSync(lock)
  }
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx', flush: true })
  const owner = fs.lstatSync(lock, { bigint: true })
  try {
    return await operation()
  } finally {
    const active = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false })
    if (active && active.ino === owner.ino && active.dev === owner.dev && active.nlink === 1n)
      fs.unlinkSync(lock)
  }
}

function physical(dir: string) {
  const st = fs.lstatSync(dir)
  if (!st.isDirectory() || st.isSymbolicLink() || canonical(fs.realpathSync.native(dir)) !== canonical(dir))
    throw Error('Unsafe migration directory ' + dir)
}

function files(root: string, archived = false) {
  physical(root)
  const list: string[] = []
  function visit(dir: string, depth: number) {
    physical(dir)
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = entry.name,
        file = path.join(dir, name)
      if (entry.isSymbolicLink()) throw Error('Refusing links during migration.')
      const folder = depth === 0 ? name === 'blobs' : depth === 1 && /^[a-f0-9]{2}$/.test(name)
      const accepted =
        depth === 0
          ? dayPattern.test(name) ||
            ['owner.json', 'files.jsonl', 'last-sequence', 'private.v1'].includes(name)
          : depth === 2 && /^[a-f0-9]{64}\.zst$/.test(name) && name.startsWith(path.basename(dir))
      if (entry.isDirectory() && folder) visit(file, depth + 1)
      else if (entry.isFile() && accepted) {
        plain(file)
        list.push(path.relative(root, file))
      } else if (archived && !(depth === 0 && name === 'receipt.json'))
        throw Error('Unexpected item in managed snapshot.')
    }
  }
  visit(root, 0)
  return list
}

function verified(store: Store, allowLiveTail = false) {
  // No persistent browser index is created when the cache path is empty.
  const reader = new Reader(store, '')
  try {
    const report = reader.refresh(true),
      last = reader.events.at(-1)
    if (report.issue || !last?.recordHash || (!allowLiveTail && last.seq !== report.anchored))
      throw Error(report.issue ?? 'Full verification requires a final independent checkpoint.')
    return { count: report.count, seq: last.seq, head: last.recordHash }
  } finally {
    reader.close()
  }
}

function copy(source: string, destination: string) {
  plain(source)
  const parent = path.dirname(destination)
  if (!fs.existsSync(parent)) {
    const blobs = path.dirname(parent)
    physical(path.dirname(blobs))
    if (!fs.existsSync(blobs)) fs.mkdirSync(blobs)
    physical(blobs)
    fs.mkdirSync(parent)
  }
  physical(parent)
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
  plain(destination)
  const handle = fs.openSync(destination, 'r+')
  try {
    fs.fsyncSync(handle)
  } finally {
    fs.closeSync(handle)
  }
}

// Only remove files that this migration wrote, or a previously published
// snapshot superseded by an extension of the same, still-retained original.
// An unexpected file, directory, link or missing seal cancels reclamation.
function discard(root: string, expected: string[]) {
  physical(root)
  const approved = new Set(expected)
  const actual = files(root, true)
  if (actual.length !== approved.size || actual.some((name) => !approved.has(name))) return
  const folders = new Set<string>()
  for (const item of actual) {
    const file = path.join(root, item)
    if (!isInside(root, file)) throw Error('Invalid generated path.')
    for (let p = path.dirname(file); p !== root; p = path.dirname(p)) folders.add(p)
    physical(path.dirname(file))
    plain(file)
    fs.unlinkSync(file)
  }
  for (const dir of [...folders].sort((a, b) => b.length - a.length)) fs.rmdirSync(dir)
  const marker = path.join(root, 'receipt.json')
  if (fs.existsSync(marker)) {
    plain(marker)
    fs.unlinkSync(marker)
  }
  fs.rmdirSync(root)
}

async function purgeOld(source: OpenOptions, root: string, current: Receipt, previous?: Receipt) {
  const project = source.project!,
    origin = source.directory
  if (!previous || previous.head === current.head || previous.seq >= current.seq) return
  const old = path.join(root, previous.head)
  const seal = await readReceipt(path.join(old, 'receipt.json'), project, origin)
  if (!seal || seal.head !== previous.head || seal.seq !== previous.seq) return
  // The caller has verified the new history against every original anchor.
  // Require the superseded head to be one of those independent anchors.
  const pin = anchorFile(source)
  plain(pin)
  if (
    !fs
      .readFileSync(pin, 'utf8')
      .trim()
      .split('\n')
      .some((line) => {
        const p = JSON.parse(line)
        return p.seq === previous.seq && p.hash === previous.head
      })
  )
    return
  const previousEntries = files(old, true)
  discard(old, previousEntries)
}

export async function migrate(target: OpenOptions, origin: string): Promise<Migration> {
  const { project, checkpoints, storage } = target
  if (!project || !storage?.base || !storage.projectId || !target.requireAnchors)
    throw Error('Choose a registered destination outside the workspace.')
  if (
    canonical(origin) === canonical(target.directory) ||
    isInside(origin, target.directory) ||
    isInside(target.directory, origin)
  )
    throw Error('Select two different storage locations.')
  const source = optionsFor(project, checkpoints, initialLocations(), baseForStore(project, origin))
  if (canonical(source.directory) !== canonical(origin)) throw Error('Unexpected migration origin.')
  return exclusive(project, checkpoints, async () => {
    checkStore(source, 'read')
    if (fs.existsSync(path.join(origin, 'writer.lock'))) throw Error('Stop recording before migration.')
    const original: Store = {
      directory: origin,
      project,
      checkpoints,
      id: hash(canonical(origin)).slice(0, 24),
      source: 'vscode',
      label: 'Original',
    }
    const v = verified(original)
    checkStore(target, 'start')
    // A previously disconnected writer can have an intact live tail. Honor
    // it only after checking the entire chain, every payload and its pins.
    if (days(target.directory).length)
      verified(
        { ...original, directory: target.directory, id: hash(canonical(target.directory)).slice(0, 24) },
        true
      )
    else if (fs.existsSync(anchorFile(target)))
      throw Error('The destination journal is missing. Reconnect the correct history drive.')
    const root = archiveRoot(target.directory, origin)
    await directory(root, [])
    const pointer = path.join(root, 'current.json')
    const previous = await readReceipt(pointer, project, origin)
    const receipt: Receipt = { v: 1, origin, project: projectId(project), seq: v.seq, head: v.head }
    const final = path.join(root, v.head)
    const list = files(origin)
    const bytes = list.reduce((n, file) => n + fs.statSync(path.join(origin, file)).size, 0)
    if (!fs.existsSync(final)) {
      const capacity = fs.statfsSync(root)
      if (capacity.bsize * capacity.bavail < bytes + 2 * 1024 ** 3)
        throw Error('Migration would leave less than 2 GiB available.')
      const stage = path.join(root, 'incoming-' + randomUUID())
      fs.mkdirSync(stage)
      const copied: string[] = []
      try {
        for (const relative of list) {
          copy(path.join(origin, relative), path.join(stage, relative))
          copied.push(relative)
        }
        fs.writeFileSync(
          path.join(stage, 'receipt.json'),
          seal(JSON.stringify(receipt) + '\n', 'migration/receipt'),
          {
            flag: 'wx',
            flush: true,
          }
        )
        const staged = verified(archiveStore(stage, project, checkpoints, origin))
        if (staged.seq !== v.seq || staged.head !== v.head || staged.count !== v.count)
          throw Error('Migrated data failed independent verification.')
        physical(root)
        fs.renameSync(stage, final)
      } catch (e) {
        try {
          discard(stage, copied)
        } catch {
          /* An interrupted copy stays unpublished. */
        }
        throw e
      }
    } else {
      if (JSON.stringify(readPrivacy(origin)) !== JSON.stringify(readPrivacy(final)))
        throw Error(
          'This destination contains an earlier copy with different encryption. Choose a fresh destination. The original was retained.'
        )
      const metadata = await readReceipt(path.join(final, 'receipt.json'), project, origin)
      if (metadata?.seq !== v.seq || metadata.head !== v.head)
        throw Error('Unexpected pre-existing snapshot.')
      const existing = verified(archiveStore(final, project, checkpoints, origin))
      if (existing.head !== v.head || existing.seq !== v.seq)
        throw Error('The existing migrated copy is damaged.')
    }
    // Atomic publication comes after full replay and checkpoint validation.
    // No source log, checkpoint or working file is moved or rewritten.
    checkStore(target, 'read')
    checkStore(source, 'read')
    physical(root)
    plain(pointer, true)
    atomic(pointer, seal(JSON.stringify(receipt) + '\n', 'migration/receipt'))
    if (previous) {
      try {
        await purgeOld(source, root, receipt, previous)
      } catch {
        /* keep the older copy if in doubt */
      }
    }
    return { origin, archive: final, records: v.count, bytes, head: v.head }
  })
}
