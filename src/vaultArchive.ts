import { unseal } from './secure'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { HASH, hash } from './chain'
import type { Store } from './browserModel'
import { baseForStore, canonical, isInside, projectId, storeId } from './storage'
import { directory, fileInfo } from './restorePaths'

export interface Receipt {
  v: 1
  origin: string
  project: string
  seq: number
  head: string
}

export function archiveRoot(destination: string, origin: string) {
  return path.join(path.dirname(destination), 'archives', storeId(origin))
}

export function archiveStore(directory: string, project: string, checkpoints: string, origin: string): Store {
  return {
    directory,
    project,
    checkpoints,
    origin,
    source: 'vscode',
    id: hash(canonical(origin)).slice(0, 24),
    label: 'Verified migration',
  }
}

export async function readReceipt(
  file: string,
  project: string,
  origin: string
): Promise<Receipt | undefined> {
  const info = await fileInfo(file)
  if (!info) return
  if (info.size > 16384n) throw Error('Oversize migration receipt.')
  const value = JSON.parse(unseal(await fs.readFile(file), 'migration/receipt').toString('utf8'))
  if (
    value?.v !== 1 ||
    value.project !== projectId(project) ||
    !Number.isSafeInteger(value.seq) ||
    value.seq < 1 ||
    typeof value.origin !== 'string' ||
    canonical(value.origin) !== canonical(origin) ||
    typeof value.head !== 'string' ||
    !HASH.test(value.head)
  )
    throw Error('Migration receipt mismatch.')
  return value
}

// Compare the original independent checkpoint, never a copy in the archive.
// Full file contents are checked by the history reader.
async function currentPin(file: string, receipt: Receipt) {
  const info = await fileInfo(file)
  if (!info || !info.size || info.size > 64n * 1024n * 1024n) return false
  const handle = await fs.open(file, 'r')
  try {
    const length = Math.min(Number(info.size), 2048)
    const bytes = Buffer.alloc(length)
    const result = await handle.read(bytes, 0, length, Number(info.size) - length)
    if (result.bytesRead !== length || bytes[length - 1] !== 10) return false
    const last = JSON.parse(bytes.toString().trimEnd().split('\n').at(-1)!)
    return last.seq === receipt.seq && last.hash === receipt.head
  } finally {
    await handle.close()
  }
}

// The destination must be an approved project location. Resolve only the
// requested origin's exact directory. A receipt cannot supply an arbitrary path.
export async function findArchive(project: string, checkpoints: string, destination: string, origin: string) {
  if (canonical(destination) === canonical(origin)) return
  const base = baseForStore(project, destination)
  if (!base || isInside(project, destination)) return
  const root = archiveRoot(destination, origin)
  if (!(await directory(root))) return
  const receipt = await readReceipt(path.join(root, 'current.json'), project, origin)
  if (!receipt || !(await currentPin(path.join(checkpoints, storeId(origin) + '.jsonl'), receipt))) return
  const frozen = path.join(root, receipt.head)
  if (!(await directory(frozen))) throw Error('Missing migrated history.')
  const seal = await readReceipt(path.join(frozen, 'receipt.json'), project, origin)
  if (!seal || seal.head !== receipt.head || seal.seq !== receipt.seq)
    throw Error('Unexpected migrated history identity.')
  return { store: archiveStore(frozen, project, checkpoints, origin), receipt }
}
