import { workerSecret } from './secure'
import * as path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { OpenOptions } from './model'
import type { Store } from './browserModel'
import type { Locations } from './storage'
import type { Home } from './discovery'

export interface Usage {
  store: Store
  disk: number
  raw: number
  logical: number
  packed: number
  blobs: number
  records: number
  anchored: number
  issue?: string
  protection?: 'Encrypted' | 'Mixed' | 'Legacy'
}
export interface Survey {
  archiveBytes: number
  stores: Usage[]
  cache: number
  reclaimed: number
  verified: boolean
}
export interface Migration {
  origin: string
  archive: string
  records: number
  bytes: number
  head: string
}
export type VaultRequest =
  | { type: 'protect'; store: Store }
  | { type: 'migrate'; target: OpenOptions; origin: string }
  | { type: 'survey' | 'verify' | 'clean'; project: string; config: Locations; home: Home; extra: string[] }

export function protectHistory(store: Store) {
  return task<{ records: number; head: string }>({ type: 'protect', store })
}
export function migrateVault(target: OpenOptions, origin: string): Promise<Migration> {
  return task<Migration>({ type: 'migrate', target, origin })
}

export function reportVault(
  project: string,
  config: Locations,
  home: Home,
  extra: string[] = [],
  action: 'survey' | 'verify' | 'clean' = 'survey'
): Promise<Survey> {
  return task<Survey>({ type: action, project, config, home, extra })
}

// All scans, decompression, verification and disk transfers stay outside the
// extension host. One short-lived worker per explicit operation.
function task<T>(request: VaultRequest) {
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'vaultWorker.js'), {
      workerData: { ...request, secret: workerSecret() },
    })
    let settled = false
    worker.once('message', ({ answer, error }) => {
      settled = true
      if (error) reject(Error(error))
      else resolve(answer)
    })
    worker.once('error', (err) => {
      settled = true
      reject(err)
    })
    worker.once('exit', (code) => {
      if (!settled)
        reject(
          Error('Storage operation stopped unexpectedly (' + code + '). Original histories were retained.')
        )
    })
  })
}
