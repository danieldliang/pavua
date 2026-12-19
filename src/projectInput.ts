import * as fs from 'node:fs'
import * as path from 'node:path'
import { MAX_SNAPSHOT_BYTES, type VerifiedFile } from './publication'
import { checkStamp, directory, fileInfo, localPath } from './restorePaths'
import type { VerificationReport } from './verificationReport'

export type ProjectSource = 'folder' | 'zip'
export type ProjectStatus =
  'matched' | 'different' | 'missing' | 'extra' | 'unverified' | 'deleted' | 'unexpected'
export interface ProjectReport {
  source: ProjectSource
  wrapped: boolean
  outcome: 'matched' | 'mismatch' | 'incomplete'
  counts: Record<ProjectStatus, number>
  files: { path: string; status: ProjectStatus; reason?: string }[]
}
export interface ProjectResult {
  report: ProjectReport
  extras: string[]
  root: string
}
type Entry = { path: string; size: number; read(): Promise<Uint8Array> }
type Progress = (done: number, total: number) => void
// The web reader and extension share both the ZIP parser and matching policy.
// Only the caller enumerates paths, never the signed evidence.
const common: {
  MAX_ENTRIES: number
  compareProject(
    files: VerifiedFile[],
    entries: Entry[],
    source: ProjectSource,
    progress: Progress
  ): Promise<ProjectResult>
  addProjectReport(
    report: VerificationReport,
    project: ProjectReport
  ): VerificationReport & { projectComparison: ProjectReport }
} = require('../web/offline.project.js')
const { zipEntries }: { zipEntries(blob: Blob): Promise<Entry[]> } = require('../web/offline.zip.js')
export const addProjectReport = common.addProjectReport

class SelectionError extends Error {}
const unstable = 'The project changed while being compared. Select it again.'
const unsafe = 'Choose a local project without links, aliases or special files.'

// Never forward a native I/O error to a webview or log. It can include real
// paths, other application names, or the recipient's account name.
function check(condition: unknown, message = unsafe): asserts condition {
  if (!condition) throw new SelectionError(message)
}

function checkDir(dir: string, expected: fs.BigIntStats) {
  const actual = fs.lstatSync(dir, { bigint: true })
  check(
    actual.isDirectory() &&
      !actual.isSymbolicLink() &&
      actual.dev === expected.dev &&
      actual.ino === expected.ino &&
      actual.mtimeNs === expected.mtimeNs &&
      actual.ctimeNs === expected.ctimeNs &&
      path.relative(fs.realpathSync.native(dir), dir) === '',
    unstable
  )
}

// Bounded reads from a single handle. The file can be replaced or grow
// between enumeration, opening and reading, even on a local drive.
async function readCandidate(file: string, stamp: fs.BigIntStats) {
  check(stamp.size <= BigInt(MAX_SNAPSHOT_BYTES), 'A file to compare exceeds 16 MiB.')
  checkStamp(file, stamp)
  const handle = await fs.promises.open(file, 'r')
  try {
    const verify = async () => {
      const current = await handle.stat({ bigint: true })
      check(
        current.isFile() &&
          current.nlink === 1n &&
          current.dev === stamp.dev &&
          current.ino === stamp.ino &&
          current.size === stamp.size &&
          current.ctimeNs === stamp.ctimeNs &&
          current.mtimeNs === stamp.mtimeNs,
        unstable
      )
    }
    await verify()
    const bytes = Buffer.alloc(Number(stamp.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      check(bytesRead > 0, unstable)
      offset += bytesRead
    }
    await verify()
    checkStamp(file, stamp)
    return bytes
  } finally {
    await handle.close()
  }
}

async function folder(root: string, active: () => void) {
  check(await directory(root))
  const dirs = [{ full: root, prefix: '', stamp: fs.lstatSync(root, { bigint: true }) }]
  const entries: Entry[] = []
  const readFiles = new Map<string, fs.BigIntStats>()
  let pathUnits = 0
  for (let cursor = 0; cursor < dirs.length; cursor++) {
    active()
    const current = dirs[cursor]
    checkDir(current.full, current.stamp)
    // opendir streams names, so the entry cap applies even to a single huge directory.
    for await (const item of await fs.promises.opendir(current.full)) {
      active()
      const name = item.name
      check(!item.isSymbolicLink() && !/[\\/:]|[ .]$|[\x00-\x1f]/u.test(name))
      const relative = current.prefix + name
      pathUnits += relative.length
      check(
        relative.length <= 4096 && pathUnits <= 4 * 1024 * 1024,
        'Choose a project with shorter or fewer paths.'
      )
      const full = path.join(current.full, name)
      const stamp = fs.lstatSync(full, { bigint: true })
      check(!stamp.isSymbolicLink())
      if (stamp.isDirectory()) {
        check(
          item.isDirectory() && dirs.length <= common.MAX_ENTRIES,
          'Choose a project with at most 10,000 directories.'
        )
        dirs.push({ full, prefix: relative + '/', stamp })
      } else {
        check(entries.length < common.MAX_ENTRIES, 'Choose a project with at most 10,000 files.')
        check(item.isFile() && stamp.isFile() && stamp.nlink === 1n)
        entries.push({
          path: relative,
          size: Number(stamp.size),
          read: () => {
            active()
            readFiles.set(full, stamp)
            return readCandidate(full, stamp)
          },
        })
      }
    }
    checkDir(current.full, current.stamp)
  }
  return {
    entries,
    finish: () => {
      for (const item of dirs) checkDir(item.full, item.stamp)
      for (const [file, stamp] of readFiles) checkStamp(file, stamp)
    },
  }
}

async function archive(file: string, active: () => void) {
  const stamp = await fileInfo(file)
  check(stamp && path.extname(file).toLowerCase() === '.zip', 'Choose a regular local ZIP file.')
  check(stamp.size <= 512n * 1024n * 1024n, 'ZIP files must be at most 512 MiB.')
  active()
  const blob = await fs.openAsBlob(file)
  checkStamp(file, stamp)
  const entries = await zipEntries(blob)
  return { entries, finish: () => checkStamp(file, stamp) }
}

export async function compareSelection(
  files: VerifiedFile[],
  source: ProjectSource,
  candidate: string,
  progress: Progress = () => {},
  active: () => void = () => {}
): Promise<ProjectResult> {
  try {
    check(files.length, 'This share has no disclosed file paths to compare.')
    check(source === 'folder' || source === 'zip')
    const selected = localPath(candidate)
    check(path.parse(selected).root !== selected, 'Select the project directory rather than an entire drive.')
    active()
    const selection = await (source === 'zip' ? archive : folder)(selected, active)
    active()
    const result = await common.compareProject(files, selection.entries, source, (done, total) => {
      active()
      progress(done, total)
    })
    active()
    selection.finish()
    return result
  } catch (e) {
    if (e instanceof SelectionError) throw e
    throw new SelectionError(
      source === 'zip'
        ? 'Cannot compare this ZIP. Choose a stable, unencrypted standard ZIP or the original project folder. Check for duplicate names and the 16 MiB per-file and 96 MiB combined comparison limits.'
        : 'Cannot compare this folder. Choose a stable, readable local folder without links or duplicate paths. Check the 16 MiB per-file and 96 MiB combined comparison limits.'
    )
  }
}
