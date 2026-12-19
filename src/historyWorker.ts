import { setSecret } from './secure'
import { parentPort, workerData } from 'node:worker_threads'
import { HistoryEngine } from './historyEngine'
setSecret(workerData.secret)
const engine = new HistoryEngine(workerData.project, workerData.cache)
parentPort!.on('message', async ({ id, method, params }) => {
  try {
    parentPort!.postMessage({ id, result: await engine.handle(method, params) })
  } catch (err) {
    parentPort!.postMessage({ id, error: (err as Error).message || String(err) })
  }
})
parentPort!.on('close', () => engine.close())
