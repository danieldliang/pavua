import * as fs from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'
import { DiskScanner, DeliveryError } from './diskScanner'
import { allowedName, diskKey, type FromWatcher, type ToWatcher, type DiskReason } from './diskTypes'

const port = parentPort!
const reply = (msg: FromWatcher) => port.postMessage(msg)
let delivered: ((error?: string) => void) | undefined
const scanner = new DiskScanner(
  workerData.project,
  (items) =>
    new Promise<void>((resolve, reject) => {
      // Backpressure extends all the way through the journal worker's durable append.
      delivered = (error) => (error ? reject(Error(error)) : resolve())
      reply({ type: 'items', items })
    })
)

const interval = 15_000
const hour = 60 * 60_000
let watch: fs.FSWatcher | undefined
let queue = new Set<string>(),
  overflow = false,
  structural = false,
  busy = false
let firstHint = 0,
  lastHint = 0,
  nextWalk = 0,
  nextAudit = 0,
  retryWatch = 0
let startup: 'startup' | 'resume' | undefined, final: { id: number; reason: 'shutdown' } | undefined
let lastIssue: string | null | undefined = null
let timer: NodeJS.Timeout | undefined
const health = (issue?: string) => {
  if (issue !== lastIssue) {
    lastIssue = issue
    reply({ type: 'health', issue })
  }
}
function attach() {
  if (watch || final || Date.now() < retryWatch) return
  try {
    scanner.checkRoot()
    watch = fs.watch(scanner.root, { recursive: true }, (kind, file) => {
      if (final) return
      const name = file?.replaceAll('\\', '/')
      if (name && !allowedName(name)) return
      if (!name || queue.size >= 16_384) {
        overflow = true
      } else {
        queue.add(diskKey(name))
        if (kind === 'rename') structural = true
      }
      const t = Date.now()
      firstHint ||= t
      lastHint = t
      schedule()
    })
    watch.on('error', () => {
      watch?.close()
      watch = undefined
      retryWatch = Date.now() + 3000
      nextWalk = Date.now()
      health('Filesystem notifications unavailable. Retrying with periodic scans.')
      schedule()
    })
  } catch {
    retryWatch = Date.now() + 3000
  }
}
function deadline() {
  if (startup || final) return 0
  return Math.min(nextWalk, ...(firstHint ? [firstHint + 500, lastHint + 75] : []))
}
function schedule() {
  if (busy) return
  clearTimeout(timer)
  timer = setTimeout(() => void run(), Math.max(0, deadline() - Date.now()))
}
async function run() {
  if (busy) return
  busy = true
  const ending = final
  const reason: DiskReason = ending?.reason ?? startup ?? (firstHint ? 'change' : 'rescan')
  const now = Date.now()
  const full = !!ending || !!startup || structural || overflow || now >= nextWalk
  const audit = overflow || now >= nextAudit
  const forced = queue
  queue = new Set()
  structural = overflow = false
  firstHint = lastHint = 0
  startup = undefined
  if (full) nextWalk = now + interval
  if (audit) nextAudit = now + hour
  let error: string | undefined
  try {
    attach()
    const missed = await scanner.scan(reason, forced, full, audit)
    if (!watch) nextWalk = Math.min(nextWalk, Date.now() + 1000)
    health(
      missed
        ? missed + ' inaccessible or changing filesystem path(s). Retrying safely.'
        : !watch && !final
          ? 'Filesystem notifications unavailable. Retrying with periodic scans.'
          : undefined
    )
  } catch (e) {
    error = (e as Error).message
    health('Filesystem capture interrupted. ' + error)
    if (e instanceof DeliveryError) {
      // Recreate all scanner state against the last committed journal after
      // a failed acknowledgement. Do not infer deletions from partial delivery.
      if (!ending && !final) {
        watch?.close()
        reply({ type: 'failed', issue: error })
        return
      }
    }
    nextWalk = Date.now() + 1000
    nextAudit = 0
  } finally {
    busy = false
    if (ending) {
      reply({ type: 'reply', id: ending.id, error })
    } else schedule()
  }
}
port.on('message', (message: ToWatcher) => {
  if (message.type === 'ack') {
    const complete = delivered
    delivered = undefined
    complete?.(message.error)
    return
  }
  if (message.command === 'start' || message.command === 'resume') {
    startup = message.command === 'start' ? 'startup' : 'resume'
    attach()
    reply({ type: 'reply', id: message.id })
  } else {
    final = { id: message.id, reason: 'shutdown' }
    watch?.close()
    watch = undefined
  }
  schedule()
})
