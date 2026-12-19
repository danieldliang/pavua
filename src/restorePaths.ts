import { privatePart, namespaces } from './compat'
import * as fs from 'node:fs/promises'
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs'
import * as path from 'node:path'
import { isInside } from './storage'

// Check Win32 spelling *before* normalization. In particular, an ADS or a
// trimmed device name must never be interpreted as an ordinary recorded file.
function component(name: string) {
  if (
    !name ||
    /[\x00-\x1f<>:"/\\|?*\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]/u.test(name) ||
    /[. ]$/.test(name) ||
    /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name) ||
    privatePart(name) ||
    ['.GIT', '.JJ', '.SVN', '.HG'].includes(name.toUpperCase())
  )
    throw Error('Unsafe or protected path component ' + JSON.stringify(name))
}

export function localPath(input: string, safety = false) {
  if (
    !path.isAbsolute(input) ||
    /^[\\/]{2}/.test(input) ||
    (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(input))
  )
    throw Error('Choose an absolute local path without network or device prefixes.')
  const drive = path.parse(input).root
  const body = input.slice(drive.length).replace(/[\\/]$/, '')
  if (body) body.split(/[\\/]/).forEach(component)
  const file = path.resolve(input)
  const homes = [process.env.LOCALAPPDATA, process.env.PAVUA_LOCAL]
  if (
    file
      .split(/[\\/]/)
      .some(
        (part, i, parts) =>
          namespaces.includes(part.toLowerCase()) && /^[a-f0-9]{24}$/i.test(parts[i + 1] || '')
      ) ||
    (!safety && homes.some((base) => base && namespaces.some((n) => isInside(path.resolve(base, n), file))))
  )
    throw Error('Refusing a pavua storage location.')
  return file
}

export function relativeNames(root: string, changes: readonly { path: string }[]) {
  const seen = new Set<string>()
  const names = changes.map(({ path: name }) => {
    const parts = name.split(/[\\/]/)
    parts.forEach(component)
    const rel = parts.join('/')
    const key = rel.toUpperCase()
    if (seen.has(key)) throw Error('Duplicate or case-aliased target ' + rel)
    seen.add(key)
    const full = localPath(path.join(root, ...parts))
    if (!isInside(root, full)) throw Error('Unsafe path ' + rel)
    return rel
  })
  for (const name of seen) {
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) {
      if (seen.has(name.slice(0, i))) throw Error('Conflicting file and directory targets ' + name)
    }
  }
  return names
}

async function stat(file: string) {
  try {
    return await fs.lstat(file, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return null
  }
}

async function physical(file: string) {
  const actual = await fs.realpath(file)
  if (path.relative(actual, file) !== '') throw Error('Linked or aliased path ' + file)
}

// mkdir({recursive:true}) can walk through a junction before the caller checks it.
// Instead inspect each existing component and create missing ones one at a time.
export async function directory(dir: string, created?: string[]) {
  const drive = path.parse(dir).root
  let cursor = drive
  for (const part of dir.slice(drive.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    let info = await stat(cursor)
    if (!info) {
      if (!created) return false
      await physical(path.dirname(cursor))
      await fs.mkdir(cursor, { mode: 0o700 })
      created.push(cursor)
      info = await stat(cursor)
    }
    if (!info?.isDirectory() || info.isSymbolicLink()) throw Error('Linked or invalid directory ' + cursor)
  }
  await physical(dir)
  return true
}

export async function fileInfo(file: string) {
  if (!(await directory(path.dirname(file)))) return null
  const info = await stat(file)
  if (info) {
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1n)
      throw Error('Expected a regular unlinked file at ' + file)
    await physical(file)
  }
  return info
}

function matches(expected: BigIntStats, current: BigIntStats | undefined | null) {
  return (
    current &&
    current.isFile() &&
    current.nlink === 1n &&
    current.dev === expected.dev &&
    current.ino === expected.ino &&
    current.size === expected.size &&
    current.ctimeNs === expected.ctimeNs &&
    current.mtimeNs === expected.mtimeNs
  )
}

// Check once more after hashing, directly adjacent to rename/unlink. There is
// no Node compare-and-replace syscall for a hostile concurrent filesystem.
export function checkStamp(file: string, expected: BigIntStats) {
  const info = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!matches(expected, info) || path.relative(realpathSync.native(file), file) !== '')
    throw Error('File changed before writing ' + file)
}

export const previewLimit = 256 * 1024 * 1024
export function checkBudget(bytes: number) {
  if (bytes < 0) throw Error('Safety preview exceeds 256 MiB. Choose a smaller set of files.')
}

// Cross-check the open handle against the name both before and after the read.
export async function readSafe(file: string, budget = previewLimit) {
  const expected = await fileInfo(file)
  if (!expected) return null
  checkBudget(budget - Number(expected.size))
  const fd = await fs.open(file, 'r')
  try {
    if (!matches(expected, await fd.stat({ bigint: true }))) throw Error('File changed while opening ' + file)
    const data = await fd.readFile()
    if (!matches(expected, await fileInfo(file)) || BigInt(data.length) !== expected.size)
      throw Error('File changed while reading ' + file)
    return { data, mode: Number(expected.mode & 0o777n), stamp: expected }
  } finally {
    await fd.close()
  }
}

// Exclusive creation also works on external filesystems without hard links.
// A failed write must never remove a competing writer's replacement.
export async function writeNew(file: string, data: Uint8Array, mode = 0o600) {
  if (!(await directory(path.dirname(file)))) throw Error('Missing directory for ' + file)
  const fd = await fs.open(file, 'wx', mode)
  let own: BigIntStats | undefined
  try {
    try {
      own = await fd.stat({ bigint: true })
      await fd.writeFile(data)
      await fd.sync()
    } finally {
      await fd.close()
    }
  } catch (error) {
    const info = await fileInfo(file)
    if (own && info && info.dev === own.dev && info.ino === own.ino) await fs.unlink(file)
    throw error
  }
  const written = await fileInfo(file)
  if (!written || written.dev !== own.dev || written.ino !== own.ino || written.size !== BigInt(data.length))
    throw Error('File changed during write ' + file)
  return written
}
