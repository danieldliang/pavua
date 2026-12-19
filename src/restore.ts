import { opaqueName, seal, unseal, isSealed } from './secure'
import * as fs from 'node:fs/promises'
import { renameSync, unlinkSync } from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { hash, HASH } from './chain'
import { canonical, isInside } from './storage'
import {
  checkBudget,
  checkStamp,
  directory,
  fileInfo,
  localPath,
  previewLimit,
  readSafe,
  relativeNames,
  writeNew,
} from './restorePaths'

export interface RestoreChange {
  path: string
  /** null means an explicitly recorded deletion. Omitted paths are never touched. */
  data: Uint8Array | null
  expectedHash?: string | null
}

interface Image {
  data: Buffer
  size: number
  hash: string
  mode: number
}
interface Target {
  path: string
  before: Image | null
  after: Image | null
}
export interface RestorePlan {
  root: string
  changes: Target[]
}

const plans = new WeakSet<RestorePlan>()
// Win32 reports writable regular files as 0666 regardless of the creation mask.
const creationMode = process.platform === 'win32' ? 0o666 : 0o600
const digest = (image: Image | null) => image?.hash ?? null
const image = (data: Buffer, mode: number): Image =>
  Object.freeze({ data, hash: hash(data), size: data.length, mode })

async function projectRoot(input: string) {
  const root = localPath(input)
  if (!(await directory(root))) throw Error('Missing root folder ' + root)
  return root
}

function stale(name: string): never {
  throw Error('The file changed since preview or restore. Review the current version first. ' + name)
}

async function prepare(root: string, changes: readonly RestoreChange[], undoModes?: number[]) {
  const names = relativeNames(root, changes)
  const targets: Target[] = []
  let remaining = previewLimit
  checkBudget(previewLimit - changes.reduce((sum, change) => sum + (change.data?.byteLength ?? 0), 0))
  for (const [i, change] of changes.entries()) {
    const name = names[i]
    const current = await readSafe(path.join(root, name), remaining)
    remaining -= current?.data.length ?? 0
    const before = current && image(current.data, current.mode)
    const after =
      change.data === null
        ? null
        : image(Buffer.from(change.data), undoModes?.[i] ?? before?.mode ?? creationMode)
    // A crash can leave some paths already at their preimage. An undo may
    // safely omit those, but it must refuse every divergent third version.
    if (undoModes && digest(before) === digest(after)) continue
    if (change.expectedHash !== undefined && digest(before) !== change.expectedHash) stale(name)
    if (digest(before) === digest(after)) continue
    if (before && !(before.mode & 0o200)) throw Error('Refusing a read-only target ' + name)
    targets.push(Object.freeze({ path: name, before, after }))
  }
  const plan = { root, changes: targets }
  Object.freeze(targets)
  plans.add(plan)
  return Object.freeze(plan)
}

export async function previewRestore(root: string, changes: readonly RestoreChange[]): Promise<RestorePlan> {
  return prepare(await projectRoot(root), changes)
}

interface RecordEntry {
  path: string
  before: { hash: string; size: number; mode: number } | null
  after: string | null
}
interface Manifest {
  v: 1
  nonce: string
  root: string
  created: string
  files: RecordEntry[]
}
export interface SafetySnapshot {
  id: string
  created: string
  paths: string[]
}

function snapshotHome(root: string, safetyDir: string) {
  const base = localPath(safetyDir, true)
  if (isInside(root, base) || isInside(base, root))
    throw Error('Choose a separate safety folder outside the project.')
  return path.join(base, hash(canonical(root)))
}

async function saveSnapshot(plan: RestorePlan, safetyDir: string) {
  const manifest: Manifest = {
    v: 1,
    nonce: randomUUID(),
    root: canonical(plan.root),
    created: new Date().toISOString(),
    files: plan.changes.map(({ path, before, after }) => ({
      path,
      before: before && { hash: before.hash, size: before.size, mode: before.mode },
      after: digest(after),
    })),
  }
  const bytes = Buffer.from(JSON.stringify(manifest) + '\n')
  const id = hash(bytes)
  const home = snapshotHome(plan.root, safetyDir)
  await directory(home, [])
  const folder = path.join(home, id)
  await fs.mkdir(folder, { mode: 0o700 })
  // A complete, flushed manifest only appears after every preimage is durable.
  const saved = new Set<string>()
  for (const { before } of plan.changes) {
    if (!before || saved.has(before.hash)) continue
    const payload = Buffer.from(before.data)
    if (hash(payload) !== before.hash) throw Error('Modified restore preview.')
    await writeNew(
      path.join(folder, opaqueName(before.hash) + '.bin'),
      seal(payload, 'safety/' + id + '/' + before.hash)
    )
    saved.add(before.hash)
  }
  const pending = path.join(folder, 'pending')
  await writeNew(pending, seal(bytes, 'safety/manifest/' + id))
  await fs.rename(pending, path.join(folder, 'manifest.json'))
  return { id, folder }
}

async function readManifest(root: string, safetyDir: string, id: string) {
  if (!HASH.test(id)) throw Error('Invalid safety snapshot ID.')
  const folder = path.join(snapshotHome(root, safetyDir), id)
  if (await fileInfo(path.join(folder, 'rolled-back'))) return null
  const bytes = await readSafe(path.join(folder, 'manifest.json'))
  if (!bytes) return null
  const encrypted = isSealed(bytes.data)
  const data = unseal(bytes.data, 'safety/manifest/' + id)
  if (hash(data) !== id) throw Error('Damaged safety manifest ' + id)
  const manifest: Manifest = JSON.parse(data.toString('utf8'))
  if (manifest.v !== 1 || manifest.root !== canonical(root) || !Array.isArray(manifest.files))
    throw Error('Unexpected project or safety manifest version.')
  relativeNames(root, manifest.files)
  for (const { before, after } of manifest.files) {
    if (
      (after !== null && !HASH.test(after)) ||
      (before !== null &&
        (!HASH.test(before.hash) ||
          !Number.isSafeInteger(before.size) ||
          !Number.isInteger(before.mode) ||
          before.mode < 0 ||
          before.mode > 0o777))
    )
      throw Error('Invalid safety record.')
  }
  return { manifest, folder, encrypted }
}

export async function listSnapshots(root: string, safetyDir: string): Promise<SafetySnapshot[]> {
  root = await projectRoot(root)
  const home = snapshotHome(root, safetyDir)
  if (!(await directory(home))) return []
  const snapshots: SafetySnapshot[] = []
  for (const id of await fs.readdir(home)) {
    if (!HASH.test(id)) continue
    const saved = await readManifest(root, safetyDir, id)
    if (saved)
      snapshots.push({
        id,
        created: saved.manifest.created,
        paths: saved.manifest.files.map((f) => f.path),
      })
  }
  return snapshots.sort((a, b) => b.created.localeCompare(a.created))
}

export async function previewUndo(root: string, safetyDir: string, id: string): Promise<RestorePlan> {
  root = await projectRoot(root)
  const saved = await readManifest(root, safetyDir, id)
  if (!saved) throw Error('Missing or incomplete safety snapshot.')
  const changes: RestoreChange[] = []
  const modes: number[] = []
  let remaining = previewLimit
  for (const { path: name, before, after } of saved.manifest.files) {
    let data: Buffer | null = null
    if (before) {
      const file = await readSafe(
        path.join(saved.folder, (saved.encrypted ? opaqueName(before.hash) : before.hash) + '.bin'),
        remaining + 64
      )
      const decoded =
        file && (saved.encrypted ? unseal(file.data, 'safety/' + id + '/' + before.hash, true) : file.data)
      if (!decoded || decoded.length !== before.size || hash(decoded) !== before.hash)
        throw Error('Missing or damaged safety data for ' + name)
      data = decoded
      remaining -= data.length
    }
    changes.push({ path: name, data, expectedHash: after })
    modes.push(before?.mode ?? creationMode)
  }
  return prepare(root, changes, modes)
}

async function checkCurrent(file: string, before: Image | null) {
  if (!before) {
    if (await fileInfo(file)) stale(file)
    return
  }
  const current = await readSafe(file)
  if (!current || current.mode !== before.mode || hash(current.data) !== before.hash) stale(file)
  return current.stamp
}

// Stage replacements on the same volume. Never rename over a path that was
// absent in the preview. Exclusive creation protects against last-minute races.
async function update(root: string, entry: Target, made: string[], checkDirty?: () => void) {
  const file = path.join(root, entry.path)
  const { before, after } = entry
  if (!(await directory(root))) stale(root)
  if (!before) await directory(path.dirname(file), made)
  const content = after && Buffer.from(after.data)
  if (content && hash(content) !== after!.hash) throw Error('Modified restore preview.')
  if (before && after && content) {
    const staged = path.join(path.dirname(file), '.naimov-restore-' + randomUUID() + '.tmp')
    const created = await writeNew(staged, content, after.mode)
    try {
      const original = await checkCurrent(file, before)
      checkDirty?.()
      checkStamp(staged, created)
      checkStamp(file, original!)
      renameSync(staged, file)
    } catch (error) {
      checkStamp(staged, created)
      unlinkSync(staged)
      throw error
    }
  } else {
    const original = await checkCurrent(file, before)
    checkDirty?.()
    if (after && content) await writeNew(file, content, after.mode)
    else if (original) {
      checkStamp(file, original)
      unlinkSync(file)
    }
  }
}

// Multi-file operations are compensating transactions. If a concurrent edit
// prevents rollback, preserve it and identify the durable recovery directory.
async function execute(plan: RestorePlan, safety?: string, checkDirty?: () => void) {
  const done: Target[] = []
  const made: string[] = []
  try {
    for (const entry of plan.changes) {
      await update(plan.root, entry, made, checkDirty)
      done.push(entry)
    }
  } catch (error) {
    const failures: unknown[] = []
    for (const { path, before, after } of done.reverse()) {
      try {
        await update(plan.root, { path, before: after, after: before }, made)
      } catch (failure) {
        failures.push(failure)
      }
    }
    for (const dir of made.reverse()) {
      try {
        if (await directory(dir)) await fs.rmdir(dir)
      } catch {
        // Never recursively remove a folder. A concurrent writer may be using it.
      }
    }
    if (failures.length)
      throw new AggregateError(
        [error, ...failures],
        'Rollback incomplete. Inspect ' + (safety ?? plan.root) + '. ' + String(failures[0])
      )
    if (safety) await writeNew(path.join(safety, 'rolled-back'), Buffer.alloc(0))
    throw error
  }
}

export async function applyRestore(
  plan: RestorePlan,
  safetyDir: string,
  checkDirty?: () => void
): Promise<string> {
  if (!plans.has(plan) || !plan.changes.length) throw Error('Preview a nonempty restore first.')
  await projectRoot(plan.root)
  for (const { path: name, before } of plan.changes) await checkCurrent(path.join(plan.root, name), before)
  const saved = await saveSnapshot(plan, safetyDir)
  await execute(plan, saved.folder, checkDirty)
  return saved.id
}

export async function exportFiles(root: string, changes: readonly RestoreChange[]): Promise<void> {
  root = await projectRoot(root)
  const names = relativeNames(root, changes)
  checkBudget(previewLimit - changes.reduce((sum, change) => sum + (change.data?.byteLength ?? 0), 0))
  const targets: Target[] = []
  for (const [i, { data }] of changes.entries()) {
    const name = names[i]
    if (data === null) throw Error('Cannot export a deletion. Select a version with content first.')
    if (await fileInfo(path.join(root, name))) throw Error('Refusing to overwrite ' + name)
    targets.push({ path: name, before: null, after: image(Buffer.from(data), creationMode) })
  }
  await execute({ root, changes: targets })
}

export async function exportFile(absolutePath: string, data: Uint8Array): Promise<void> {
  if (/[\\/]$/.test(absolutePath)) throw Error('Choose a file name for export.')
  const file = localPath(absolutePath)
  await exportFiles(path.dirname(file), [{ path: path.basename(file), data }])
}

/** One-based inclusive editor lines. The final empty line after a line break counts. */
export interface LineRange {
  start: number
  end: number
}

function text(data: Uint8Array) {
  if (data.includes(0)) throw Error('Line restore requires UTF-8 text without NUL bytes.')
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  } catch {
    throw Error('Line restore requires valid UTF-8 text.')
  }
}

function offsets(value: string, range: LineRange) {
  if (
    !Number.isSafeInteger(range.start) ||
    !Number.isSafeInteger(range.end) ||
    range.start < 1 ||
    range.end < range.start
  )
    throw Error('Line range must be one-based and inclusive.')
  let line = 1
  let start = 0
  for (const match of value.matchAll(/\r\n|\r|\n/g)) {
    if (line === range.end) return { start, end: match.index }
    if (++line === range.start) start = match.index + match[0].length
  }
  if (line !== range.end) throw Error('Line range exceeds the document.')
  return { start, end: value.length }
}

export function replaceLines(
  current: Uint8Array,
  historical: Uint8Array,
  source: LineRange,
  destination: LineRange
): Buffer {
  const initial = text(current)
  const bom = initial.startsWith('\uFEFF') ? '\uFEFF' : ''
  const into = initial.slice(bom.length)
  const from = text(historical).replace(/^\uFEFF/, '')
  const selected = offsets(from, source)
  const replaced = offsets(into, destination)
  const eol = into.match(/\r\n|\r|\n/)?.[0] ?? '\n'
  const part = from.slice(selected.start, selected.end).replace(/\r\n|\r|\n/g, eol)
  return Buffer.from(bom + into.slice(0, replaced.start) + part + into.slice(replaced.end))
}

export async function previewLines(
  root: string,
  name: string,
  historical: Uint8Array,
  source: LineRange,
  destination: LineRange
): Promise<RestorePlan> {
  root = await projectRoot(root)
  const [relative] = relativeNames(root, [{ path: name }])
  const current = await readSafe(path.join(root, relative))
  if (!current) throw Error('Line restore requires an existing destination file.')
  const data = replaceLines(current.data, historical, source, destination)
  return prepare(root, [{ path: relative, data, expectedHash: hash(current.data) }])
}
