import * as path from 'node:path'
import * as fs from 'node:fs'
import { discover, type Home } from './discovery'
import { canonical, externalPath, isInside, projectId, type Locations } from './storage'
import { dayPattern, HASH, hash, plain, openRecord, privatePayload, readBlob, readPrivacy } from './chain'
import { readFile, decompress } from './readerCodec'
import { Reader } from './reader'
import { exclusive } from './vaultMigration'
import type { Store } from './browserModel'
import type { Survey, Usage } from './vault'

function real(dir: string) {
  const st = fs.lstatSync(dir)
  if (!st.isDirectory() || st.isSymbolicLink() || canonical(fs.realpathSync.native(dir)) !== canonical(dir))
    throw Error('Refusing linked storage directory.')
}

function tree(dir: string, visit?: (file: string, size: number) => void) {
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return 0
  real(dir)
  let total = 0
  for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, child.name)
    if (child.isSymbolicLink()) throw Error('Storage contains a link.')
    if (child.isDirectory()) total += tree(file, visit)
    else if (child.isFile()) {
      plain(file)
      const size = fs.statSync(file).size
      total += size
      visit?.(file, size)
    }
  }
  return total
}

// Count the logical size of actual blob references, not inferred text saved
// by the delta algorithm. Separating the two avoids double counting.
function measure(usage: Usage) {
  const { directory } = usage.store
  const privacy = readPrivacy(directory)
  usage.protection = !privacy
    ? 'Legacy'
    : privacy.first === 1 || privacy.protectedLegacy
      ? 'Encrypted'
      : 'Mixed'
  const refs = new Map<string, { id: string; encrypted: boolean; n: number }>()
  function count(value: unknown, encrypted: boolean) {
    if (
      !value ||
      typeof value !== 'object' ||
      !('data' in value) ||
      typeof value.data !== 'string' ||
      !HASH.test(value.data)
    )
      return
    const key = encrypted ? 'private/' + value.data : value.data
    const prior = refs.get(key)
    if (prior) prior.n++
    else refs.set(key, { id: value.data, encrypted, n: 1 })
  }
  const bytes = tree(directory, (file, size) => {
    if (path.dirname(file) !== directory || !dayPattern.test(path.basename(file))) return
    const packed = readFile(file, 384 * 1024 ** 2)
    const raw = file.endsWith('.zst') ? decompress(packed, 384 * 1024 ** 2) : packed
    for (let i = 0; i < raw.length;) {
      const end = raw.indexOf(10, i)
      if (end === -1) throw Error('Incomplete journal record. Refresh when the writer finishes.')
      const row = openRecord(raw.subarray(i, end), privacy)
      const encrypted = privatePayload(row)
      count(row.content?.blob, encrypted)
      count(row.blob, encrypted)
      if (Array.isArray(row.chunks)) row.chunks.forEach((entry) => count(entry, encrypted))
      if (Array.isArray(row.hunks))
        for (const h of row.hunks) {
          if ('blob' in h.inserted) count(h.inserted.blob, encrypted)
          if ('blob' in h.deleted) count(h.deleted.blob, encrypted)
        }
      i = end + 1
      usage.records++
    }
    if (!size) throw Error('Empty journal day.')
  })
  usage.disk = bytes
  for (const { id, n, encrypted } of refs.values()) {
    const { compressed, size } = readBlob(directory, id, encrypted)
    const data = decompress(compressed, 256 * 1024 ** 2)
    if (hash(data) !== id) throw Error('Stored content hash mismatch.')
    usage.blobs++
    usage.raw += data.length
    usage.logical += data.length * n
    usage.packed += size
  }
}

function cacheBytes(project: string, home: string, remove = false) {
  const cache = path.join(home, 'naimov', 'browser', 'index', projectId(project).slice(0, 24))
  if (isInside(project, cache)) throw Error('Index folder overlaps the project.')
  if (!fs.lstatSync(cache, { throwIfNoEntry: false })) return 0
  real(cache)
  const files: string[] = []
  let total = 0
  for (const name of fs.readdirSync(cache)) {
    if (!/^[0-9a-f]{64}\.index\.zst$/.test(name)) continue
    const file = path.join(cache, name)
    plain(file)
    files.push(file)
    total += fs.statSync(file).size
  }
  if (remove)
    for (const file of files) {
      real(cache)
      plain(file)
      fs.unlinkSync(file)
    }
  return total
}

const empty = (store: Store): Usage => ({
  store,
  records: 0,
  anchored: 0,
  disk: 0,
  raw: 0,
  packed: 0,
  logical: 0,
  blobs: 0,
})

export async function survey(
  project: string,
  config: Locations,
  home: Home,
  extra: string[] = [],
  action: 'survey' | 'verify' | 'clean' = 'survey'
): Promise<Survey> {
  const cp = path.join(home.local, 'naimov', 'checkpoints', 'vscode')
  let reclaimed = 0
  if (action === 'clean')
    reclaimed = await exclusive(project, cp, async () => cacheBytes(project, home.local, true))
  const found = await discover(project, config, extra, home)
  const stores: Usage[] = found.notices.map((r) => ({ ...empty(r.store), issue: r.issue }))
  for (const store of found.stores) {
    const usage = empty(store)
    try {
      const reader = new Reader(store, '')
      try {
        const status = reader.refresh(action === 'verify')
        usage.issue = status.issue
        usage.anchored = status.anchored
        if (status.issue) {
          usage.records = status.count
          usage.disk = tree(store.directory)
        } else measure(usage)
      } finally {
        reader.close()
      }
    } catch (err) {
      usage.issue = (err as Error).message
    }
    stores.push(usage)
  }
  // The destination may have only an owner and a verified copy, before
  // its first recording. Count it even when there is no new journal yet.
  const visited = new Set<string>()
  let archiveBytes = 0
  for (const base of [home.local, ...config.known, config.selected]) {
    if (!base || visited.has(canonical(base))) continue
    visited.add(canonical(base))
    const parent = path.dirname(externalPath(base, projectId(project)))
    if (isInside(project, parent)) continue
    const root = path.join(parent, 'archives')
    try {
      const bytes = tree(root)
      const primary = stores
        .filter((item) => item.store.origin && isInside(root, item.store.directory))
        .reduce((sum, item) => sum + item.disk, 0)
      archiveBytes += Math.max(0, bytes - primary)
    } catch {
      /* An unavailable or linked drive cannot contribute to the accessible total. */
    }
  }
  return {
    stores,
    archiveBytes,
    cache: cacheBytes(project, home.local),
    reclaimed,
    verified: action === 'verify',
  }
}
