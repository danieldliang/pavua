import { workerSecret } from './secure'
import { Worker } from 'node:worker_threads'
import * as path from 'node:path'

// One worker per open folder. Never run user-supplied patterns in the editor thread.
export class HistoryClient {
  private next = 0
  private worker?: Worker
  private pending = new Map<
    number,
    { resolve: (x: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >()
  constructor(
    readonly project: string,
    readonly cache: string
  ) {}
  get active() {
    return !!this.worker
  }
  private fail(err: Error) {
    const worker = this.worker
    this.worker = undefined
    for (const item of this.pending.values()) {
      clearTimeout(item.timer)
      item.reject(err)
    }
    this.pending.clear()
    if (worker) void worker.terminate()
  }
  async call<T = any>(method: string, params: any = {}): Promise<T> {
    if (!this.worker) {
      if (method !== 'scan') throw Error('History reader was stopped. Refresh history.')
      const w = (this.worker = new Worker(path.join(__dirname, 'historyWorker.js'), {
        workerData: { project: this.project, cache: this.cache, secret: workerSecret() },
      }))
      w.on('message', ({ id, result, error }) => {
        if (this.worker !== w) return
        const item = this.pending.get(id)
        if (!item) return
        this.pending.delete(id)
        clearTimeout(item.timer)
        if (error) item.reject(Error(error))
        else item.resolve(result)
      })
      w.on('error', (err) => {
        if (this.worker === w) this.fail(err instanceof Error ? err : Error(String(err)))
      })
      w.on('exit', () => {
        if (this.worker === w) this.fail(Error('History worker stopped'))
      })
    }
    const w = this.worker
    const id = ++this.next
    return new Promise<T>((resolve, reject) => {
      const regex = method === 'timeline' && params.options?.regex && params.options.query
      const timer = setTimeout(
        () =>
          this.fail(
            Error(
              regex
                ? 'Pattern search timed out. Use a narrower pattern and refresh.'
                : 'History operation timed out. Refresh and try a narrower selection.'
            )
          ),
        regex ? 6000 : 300000
      )
      this.pending.set(id, { resolve, reject, timer })
      w.postMessage({ id, method, params })
    })
  }
  dispose() {
    this.fail(Error('History browser closed'))
  }
}
