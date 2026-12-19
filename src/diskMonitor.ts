import * as path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { Activity, OpenOptions } from './model'
import type { DiskCommand, FromWatcher, ToWatcher } from './diskTypes'

export class DiskMonitor {
  private worker?: Worker
  private issue?: string
  private active = false
  private restart?: NodeJS.Timeout
  private next = 0
  private controls = new Map<number, (error?: string) => void>()
  constructor(
    private options: OpenOptions,
    private emit: (items: Activity[]) => void | Promise<void>,
    private health: (issue?: string) => void
  ) {}

  private status(message?: string) {
    if (this.issue !== message) {
      this.issue = message
      this.health(message)
    }
  }
  private lost(worker: Worker | undefined, message: string) {
    if (worker !== this.worker) return
    this.worker = undefined
    for (const finish of this.controls.values()) finish(message)
    this.controls.clear()
    void worker?.terminate()
    if (this.active) {
      this.status(message + ' Retrying filesystem capture.')
      clearTimeout(this.restart)
      this.restart = setTimeout(() => void this.open('resume'), 1200)
    }
  }
  private request(worker: Worker, command: DiskCommand) {
    const id = ++this.next
    return new Promise<void>((resolve, reject) => {
      // VS Code gives extensions a short window to drain on shutdown.
      const timer = setTimeout(
        () => {
          this.controls.delete(id)
          reject(Error('Filesystem ' + command + ' timed out. Reconciling at next start.'))
        },
        command === 'close' ? 2300 : 10000
      )
      this.controls.set(id, (error) => {
        clearTimeout(timer)
        this.controls.delete(id)
        if (error) reject(Error(error))
        else resolve()
      })
      worker.postMessage({ type: 'request', id, command } satisfies ToWatcher)
    })
  }
  private async open(command: 'start' | 'resume') {
    if (!this.active || this.worker || !this.options.project) return
    let worker: Worker | undefined
    try {
      const current = new Worker(path.join(__dirname, 'diskWorker.js'), {
        workerData: { project: this.options.project },
      })
      worker = this.worker = current
      current.on('message', async (message: FromWatcher) => {
        if (this.worker !== current) return
        if (message.type === 'reply') {
          this.controls.get(message.id)?.(message.error)
        } else if (message.type === 'failed') {
          this.lost(current, message.issue)
        } else if (message.type === 'health') {
          this.status(message.issue)
        } else {
          let error: string | undefined
          try {
            await this.emit(message.items)
          } catch (e) {
            error = (e as Error).message || 'Filesystem journal write failed'
          }
          if (this.worker === current) current.postMessage({ type: 'ack', error } satisfies ToWatcher)
        }
      })
      current.on('error', (e) => this.lost(current, String(e)))
      current.on('exit', (code) => this.lost(current, 'Filesystem worker exited (' + code + ').'))
      await this.request(current, command)
    } catch (e) {
      this.lost(worker, (e as Error).message)
    }
  }
  async start() {
    this.active = true
    await this.open('start')
  }
  async resume() {
    this.active = true
    await this.open('resume')
  }
  async pause() {
    // A pause is a privacy boundary. Do not do a final filesystem read here.
    // The next worker reconciles the settled state when recording resumes.
    this.active = false
    clearTimeout(this.restart)
    const worker = this.worker
    this.worker = undefined
    for (const finish of this.controls.values()) finish()
    this.controls.clear()
    if (worker) await worker.terminate()
  }
  async close() {
    this.active = false
    clearTimeout(this.restart)
    const worker = this.worker
    if (!worker) return
    try {
      await this.request(worker, 'close')
    } finally {
      if (this.worker === worker) {
        this.worker = undefined
        await worker.terminate()
      }
    }
  }
}
