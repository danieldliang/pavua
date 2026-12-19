import * as fs from 'node:fs'
import { plain } from './chain'

export type Lock = { file: string; identity: fs.BigIntStats }

// An unplugged volume can be replaced under the same drive letter. The PID
// alone cannot identify a lock file, even when it matches this process.
export function matches(lock: Lock) {
  const current = fs.lstatSync(lock.file, { bigint: true, throwIfNoEntry: false })
  return (
    !!current &&
    current.isFile() &&
    current.nlink === 1n &&
    current.dev === lock.identity.dev &&
    current.ino === lock.identity.ino &&
    current.birthtimeNs === lock.identity.birthtimeNs
  )
}

export function unlock(lock: Lock) {
  if (matches(lock) && fs.readFileSync(lock.file, 'utf8') === String(process.pid)) fs.unlinkSync(lock.file)
}

export function acquire(file: string, recoverSameHost = false): Lock {
  plain(file, true)
  if (fs.existsSync(file)) {
    const previous = { file, identity: fs.lstatSync(file, { bigint: true }) }
    const pid = Number(fs.readFileSync(file, 'utf8'))
    if (!Number.isSafeInteger(pid) || pid < 1) throw Error('Invalid writer lock ' + file)
    // A disconnected drive can retain its old lock after the worker shuts down.
    // Recovery is restricted to this host after it reacquires the project-wide lock.
    if (!recoverSameHost || pid !== process.pid) {
      try {
        process.kill(pid, 0)
        throw Error('A writer is already open in process ' + pid)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
      }
    }
    if (!matches(previous)) throw Error('The writer lock changed during recovery.')
    fs.unlinkSync(file)
  }
  const handle = fs.openSync(file, 'wx')
  try {
    fs.writeFileSync(handle, String(process.pid))
    return { file, identity: fs.fstatSync(handle, { bigint: true }) }
  } finally {
    fs.closeSync(handle)
  }
}
