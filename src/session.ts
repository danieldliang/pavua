import { workerSecret } from './secure'
import * as path from 'node:path'
import { DiskMonitor } from './diskMonitor'
import { Worker } from 'node:worker_threads'
import type { Activity, Answer, Message, OpenOptions, WitnessFeed } from './model'
import type { Privacy } from './chain'

type Call = { resolve(value: unknown): void; reject(error: Error): void }
type Inspection = {
  seq: number
  count: number
  anchored: number
  head: string
  result?: string
  receipt?: string
  privacy?: Privacy
}

export class Session {
  private readonly worker = new Worker(path.join(__dirname, 'worker.js'), {
    workerData: { secret: workerSecret() },
  })
  private readonly calls = new Map<number, Call>()
  private pending: Activity[] = []
  private id = 0
  private batches = 0
  private timer?: NodeJS.Timeout
  private closing = false
  private failed = false
  private witnessWarning = false
  private scheduled?: NodeJS.Immediate
  private disk?: DiskMonitor
  private diskOps: Promise<void> = Promise.resolve()
  // During a drive switch the old writer must release its project lock before
  // the destination can be verified. Keep receiving editor events meanwhile.
  private handoff?: { since: number; events: Activity[]; bytes: number; overflow: boolean }
  get switching() {
    return !!this.handoff
  }
  hold() {
    this.handoff = { since: Date.now(), events: [], bytes: 0, overflow: false }
  }
  transferTo(next: Session) {
    const pending = this.handoff
    if (!pending) return false
    const time = Date.now()
    next.queue({
      kind: 'gap',
      time,
      fields: {
        reason: 'storage_switch',
        started_at: pending.since,
        ended_at: time,
        editor_buffer_overflow: pending.overflow,
        editor_events: pending.events.length,
      },
    })
    // Use append time for daily rotation. Retain observation times even if
    // copying and verification crossed a day boundary.
    for (const item of pending.events)
      next.queue({ ...item, time, fields: { ...item.fields, observed_at: item.time } })
    this.handoff = undefined
    if (pending.overflow)
      this.warn('Editor buffer filled during storage migration. Capturing the current state.')
    return !pending.overflow
  }
  private suspended = false
  issue?: string
  get paused() {
    return this.suspended
  }
  set paused(value: boolean) {
    if (this.suspended === value) return
    this.suspended = value
    this.flush()
    this.control(async () => {
      if (value) await this.disk?.pause()
      else if (this.disk) await this.disk.resume()
      else await this.attach()
    })
  }
  get editor() {
    return this.options.capture !== 'disk'
  }
  private control(op: () => Promise<void>) {
    this.diskOps = this.diskOps.then(op).catch((e) => this.health(String(e.message || e)))
  }
  private health(issue?: string) {
    if (this.closing || this.failed) return
    if (this.issue !== issue) {
      this.issue = issue
      this.state()
      if (issue) this.warn('Filesystem recording degraded. ' + issue)
      this.queue({
        kind: 'capture_status',
        time: Date.now(),
        fields: { source: 'filesystem', reason: issue ? 'degraded' : 'recovered' },
      })
    }
  }
  private async attach() {
    if (
      !this.options.project ||
      !this.options.capture ||
      this.options.capture === 'editor' ||
      this.closing ||
      this.failed ||
      this.paused
    )
      return
    const disk: DiskMonitor = new DiskMonitor(
      this.options,
      async (items) => {
        if (this.failed || this.disk !== disk || this.suspended) return
        this.flush()
        try {
          await this.send({ type: 'batch', items })
          this.written()
        } catch (e) {
          this.fail(e as Error)
        }
      },
      (issue) => {
        if (this.disk === disk) this.health(issue)
      }
    )
    this.disk = disk
    await disk.start()
  }

  constructor(
    readonly options: OpenOptions,
    private readonly fatal: (e: Error) => void,
    private readonly warn: (message: string) => void,
    private readonly written: () => void = () => {},
    private readonly state: () => void = () => {},
    private readonly witness?: (update: WitnessFeed) => void
  ) {
    this.worker.on('message', (ans: Answer) => {
      const call = this.calls.get(ans.id)
      if (!call) return
      this.calls.delete(ans.id)
      if (ans.witness) for (const update of ans.witness) this.deliver(update)
      if (ans.warning) this.warn(ans.warning)
      if (ans.error) call.reject(Error(ans.error))
      else call.resolve(ans.result)
    })
    this.worker.on('error', (e) => this.fail(e))
    this.worker.on('exit', (code) => {
      if (!this.closing || this.calls.size) this.fail(Error('Writer exited with code ' + code))
    })
  }
  private deliver(update: WitnessFeed) {
    if (!this.witness) return
    const failed = () => {
      if (this.witnessWarning) return
      this.witnessWarning = true
      this.warn('A witness update could not be queued. Local recording continues. Check witness status.')
    }
    // Deliver in writer order before resolving begin/close. Network latency or
    // a rejected witness task must never stall capture or kill the writer.
    try {
      void Promise.resolve(this.witness(update)).catch(failed)
    } catch {
      failed()
    }
  }
  private fail(e: Error) {
    if (this.failed) return
    this.failed = true
    clearImmediate(this.scheduled)
    void this.disk?.close().catch(() => {})
    clearInterval(this.timer)
    for (const call of this.calls.values()) call.reject(e)
    this.calls.clear()
    if (!this.closing) this.fatal(e)
    void this.worker.terminate()
  }
  private send(request: Message) {
    if (this.failed) return Promise.reject(new Error('History worker unavailable'))
    return new Promise<unknown>((resolve, reject) => {
      const id = ++this.id
      this.calls.set(id, { resolve, reject })
      this.worker.postMessage({ id, request })
    })
  }
  private static async read(request: Extract<Message, { type: 'read' | 'receipts' }>) {
    const reader = new Session(
      request.options,
      () => {},
      () => {}
    )
    try {
      return await reader.send(request)
    } finally {
      reader.closing = true
      await reader.worker.terminate()
    }
  }
  static async inspectStore(
    options: OpenOptions,
    full: boolean,
    target?: { path: string; through: number | string }
  ) {
    return (await Session.read({ type: 'read', options, full, target })) as Inspection
  }
  static async inspectReceipts(options: OpenOptions) {
    return (await Session.read({ type: 'receipts', options })) as {
      journalId: string
      first: number
      receipts: string[]
    }
  }
  async begin() {
    try {
      await this.send({ type: 'begin', options: this.options, witness: !!this.witness })
      this.control(() => this.attach())
      this.timer = setInterval(() => {
        if (this.calls.size === 0) void this.send({ type: 'tick' }).catch((e) => this.fail(e))
      }, 1000)
    } catch (e) {
      this.closing = true
      await this.worker.terminate()
      throw e
    }
  }
  queue(item: Activity) {
    if (this.handoff) {
      const buffer = this.handoff
      if (buffer.overflow || !this.editor || this.paused) return
      buffer.bytes += 2 * JSON.stringify(item).length
      if (buffer.events.length >= 10000 || buffer.bytes > 32 * 1024 * 1024) {
        buffer.events = []
        buffer.overflow = true
      } else buffer.events.push(item)
      return
    }
    if (this.closing || this.failed || this.paused) return
    if (!this.editor && !['pause', 'resume', 'gap', 'capture_status'].includes(item.kind)) return
    this.pending.push(item)
    if (!this.scheduled) this.scheduled = setImmediate(() => this.flush())
    if (this.pending.length >= 500) this.flush()
  }
  private flush() {
    clearImmediate(this.scheduled)
    this.scheduled = undefined
    if (!this.pending.length || this.failed) return
    const items = this.pending
    this.pending = []
    if (++this.batches > 100) {
      this.fail(Error('Writer overwhelmed. Resume after resolving disk pressure.'))
      return
    }
    void this.send({ type: 'batch', items })
      .then(() => this.written())
      .catch((e) => this.fail(e))
      .finally(() => this.batches--)
  }
  async savedTimeline() {
    this.flush()
    return (await this.send({ type: 'verify', full: false, timeline: true })) as import('./savedTimeline').Timeline
  }
  async verify(full = false) {
    this.flush()
    return (await this.send({ type: 'verify', full })) as Inspection
  }
  async replay(path: string, through: number | string) {
    this.flush()
    const verified = (await this.send({ type: 'verify', full: true, target: { path, through } })) as {
      result: string
    }
    return verified.result
  }
  async close() {
    if (this.closing || this.failed) return
    this.closing = true
    clearInterval(this.timer)
    try {
      this.flush()
      await this.diskOps
      try {
        await this.disk?.close()
      } catch (err) {
        this.warn('Filesystem close · ' + String(err))
      }
      this.flush()
      await this.send({ type: 'close' })
    } finally {
      await this.worker.terminate()
    }
  }
}
