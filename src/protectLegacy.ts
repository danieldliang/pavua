import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { dayPattern, hash, inspect, plain, readPrivacy, rows, startPrivacy } from './chain'
import { isSealed, isSealedLine, openLine, opaqueName, seal, sealLine, unseal, hasSecret } from './secure'
import { baseForStore, canonical, checkStore, initialLocations, optionsFor } from './storage'
import { exclusive } from './vaultMigration'
import { directory } from './restorePaths'
import type { Store } from './browserModel'

const maxDay = 384 * 1024 ** 2
const maxBlob = 256 * 1024 ** 2
function physical(dir: string) {
  if (!fs.lstatSync(dir).isDirectory() || canonical(fs.realpathSync.native(dir)) !== canonical(dir))
    throw Error('Unexpected linked history folder.')
}
const checksum = (data: Buffer) => createHash('sha256').update(data).digest('hex')
function fingerprinted(file: string) {
  plain(file)
  const s = fs.lstatSync(file, { bigint: true })
  if (s.size > BigInt(maxDay)) throw Error('A journal file exceeds the conversion limit.')
  return [s.dev, s.ino, s.size, s.mtimeNs, checksum(fs.readFileSync(file))].join(':')
}
// Only the original writer's managed, nonlinked files may be replaced.
// Recovery epochs, unknown objects and active writers require separate care.
function inventory(root: string) {
  const files = new Map<string, string>()
  function visit(dir: string, depth: number) {
    physical(dir)
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name)
      if (
        item.isDirectory() &&
        ((depth === 0 && item.name === 'blobs') || (depth === 1 && /^[a-f0-9]{2}$/.test(item.name)))
      )
        visit(file, depth + 1)
      else if (
        item.isFile() &&
        ((depth === 0 &&
          (dayPattern.test(item.name) ||
            ['owner.json', 'private.v1', 'files.jsonl', 'last-sequence', 'tool.log'].includes(item.name))) ||
          (depth === 2 && /^[a-f0-9]{64}\.zst$/.test(item.name) && item.name.startsWith(path.basename(dir))))
      )
        files.set(path.relative(root, file), fingerprinted(file))
      else throw Error('Stop all writers. Only recognized, ordinary journal files can be converted.')
    }
  }
  visit(root, 0)
  return files
}
function unchanged(root: string, expected: Map<string, string>) {
  const actual = inventory(root)
  if (actual.size !== expected.size || [...expected].some(([name, id]) => actual.get(name) !== id))
    throw Error('Source changed during encryption. Original files retained.')
}
function discard(root: string, files: Map<string, string>) {
  unchanged(root, files)
  const dirs = new Set<string>()
  for (const [name, id] of files) {
    const file = path.join(root, name)
    physical(root)
    if (path.dirname(file) !== root) {
      physical(path.join(root, 'blobs'))
      physical(path.dirname(file))
      dirs.add(path.dirname(file))
    }
    if (fingerprinted(file) !== id) throw Error('Source changed. Stopping cleanup.')
    fs.unlinkSync(file)
  }
  for (const dir of dirs) fs.rmdirSync(dir)
  const blobs = path.join(root, 'blobs')
  if (fs.existsSync(blobs)) {
    for (const entry of fs.readdirSync(blobs)) {
      if (!/^[a-f0-9]{2}$/.test(entry)) throw Error('Unexpected item in previous history.')
      physical(path.join(blobs, entry))
      fs.rmdirSync(path.join(blobs, entry))
    }
    fs.rmdirSync(blobs)
  }
  fs.rmdirSync(root)
}
function writeChecked(file: string, data: Buffer) {
  fs.writeFileSync(file, data, { flag: 'wx', flush: true })
  plain(file)
  if (!fs.readFileSync(file).equals(data)) throw Error('Could not validate the staged copy.')
}
function convertLines(data: Buffer, domain: string) {
  const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(data)
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue
    if (isSealedLine(lines[i])) openLine(lines[i], domain, true)
    else lines[i] = sealLine(lines[i], domain)
  }
  const converted = Buffer.from(lines.join('\n'))
  if (converted.length > maxDay) throw Error('The converted journal would exceed the read limit.')
  return converted
}
function convertFile(root: string, stage: string, name: string) {
  const file = path.join(root, name)
  plain(file)
  const data = fs.readFileSync(file)
  if (name === 'private.v1') return
  if (name.startsWith('blobs' + path.sep)) {
    const wasEncrypted = isSealed(data)
    const id = path.basename(name, '.zst')
    const key = wasEncrypted ? id : opaqueName(id)
    const folder = path.join(stage, 'blobs', key.slice(0, 2))
    fs.mkdirSync(folder, { recursive: true })
    physical(path.dirname(folder))
    physical(folder)
    const dest = path.join(folder, key + '.zst')
    if (!wasEncrypted && hash(zstdDecompressSync(data, { maxOutputLength: maxBlob })) !== id)
      throw Error('Damaged earlier blob.')
    if (fs.existsSync(dest)) {
      plain(dest)
      const current = fs.readFileSync(dest)
      // An old and a new reference can point at identical content.
      if (wasEncrypted) {
        if (!isSealed(current)) throw Error('Unsafe blob collision.')
        return
      }
      if (hash(zstdDecompressSync(unseal(current, 'blob/' + id, true), { maxOutputLength: maxBlob })) !== id)
        throw Error('Blob identity collision.')
      return
    }
    writeChecked(dest, wasEncrypted ? data : seal(data, 'blob/' + id))
    return
  }
  const dest = path.join(stage, name)
  if (dayPattern.test(name)) {
    const packed = name.endsWith('.zst')
    const raw = packed ? zstdDecompressSync(data, { maxOutputLength: maxDay }) : data
    const next = convertLines(raw, 'journal')
    writeChecked(dest, packed ? zstdCompressSync(next) : next)
  } else if (name === 'files.jsonl' || name === 'tool.log') {
    writeChecked(dest, convertLines(data, name === 'files.jsonl' ? 'registry' : 'diagnostics'))
  } else writeChecked(dest, data)
}

export async function protectLegacy(store: Store) {
  if (
    !hasSecret() ||
    store.origin ||
    !store.project ||
    store.source !== 'vscode' ||
    path.basename(store.directory) !== 'vscode'
  )
    throw Error('Choose an original editor or unified history and unlock its profile.')
  const { project, checkpoints, directory: root } = store
  const opts = optionsFor(project, checkpoints, initialLocations(), baseForStore(project, root))
  if (canonical(opts.directory) !== canonical(root) || !(await directory(root)))
    throw Error('Unexpected history directory.')
  return exclusive(project, checkpoints, async () => {
    checkStore(opts, 'read')
    const prior = readPrivacy(root)
    if (prior && (prior.first === 1 || prior.protectedLegacy))
      throw Error('This history is already encrypted.')
    const files = inventory(root)
    const state = inspect(opts, true)
    if (!state.seq || state.anchored !== state.seq || state.lastKind !== 'tool_stop')
      throw Error('Close recording cleanly before converting older records.')
    const capacity = fs.statfsSync(root)
    const total = [...files.keys()].reduce((n, name) => n + fs.statSync(path.join(root, name)).size, 0)
    if (capacity.bavail * capacity.bsize < 2 * 1024 ** 3 + total * 2)
      throw Error('Insufficient space to safely stage a verified encrypted copy.')
    const stage = root + '.encrypted-' + randomUUID()
    const previous = root + '.earlier-' + randomUUID()
    fs.mkdirSync(stage, { mode: 0o700 })
    physical(stage)
    if (prior)
      writeChecked(
        path.join(stage, 'private.v1'),
        seal(JSON.stringify({ ...prior, protectedLegacy: true }), 'private.v1')
      )
    else startPrivacy(stage, state.seq + 1, true)
    // Preserve an already authenticated encrypted blob if an older clear
    // copy exists too. The clear copy is checked against it on collision.
    const names = [...files.keys()]
    const legacyBlobs = names.filter(
      (name) => name.startsWith('blobs' + path.sep) && !isSealed(fs.readFileSync(path.join(root, name)))
    )
    const deferred = new Set(legacyBlobs)
    for (const name of [...names.filter((n) => !deferred.has(n)), ...legacyBlobs])
      convertFile(root, stage, name)
    const after = rows(stage)
    for (const row of rows(root)) {
      const next = after.next()
      if (next.done || JSON.stringify(row) !== JSON.stringify(next.value))
        throw Error('Encrypted history changed a record.')
    }
    if (!after.next().done) throw Error('Unexpected extra record in the encrypted copy.')
    unchanged(root, files)
    checkStore(opts, 'read')
    fs.renameSync(root, previous)
    let promoted = false
    try {
      fs.renameSync(stage, root)
      promoted = true
      checkStore(opts, 'read')
      const verified = inspect(opts, true)
      if (
        verified.seq !== state.seq ||
        verified.head !== state.head ||
        verified.anchored !== state.anchored ||
        verified.receipt !== state.receipt
      )
        throw Error('The encrypted store did not reproduce the original checkpoints.')
    } catch (error) {
      if (promoted) fs.renameSync(root, stage)
      fs.renameSync(previous, root)
      throw error
    }
    try {
      discard(previous, files)
    } catch {
      throw Error('New encrypted history verified. Cleanup interrupted. Earlier files remain at ' + previous)
    }
    return { records: state.count, head: state.head }
  })
}
