import { protectLegacy } from './protectLegacy'
import { setSecret } from './secure'
import { parentPort, workerData } from 'node:worker_threads'
import type { VaultRequest } from './vault'
import { migrate } from './vaultMigration'
import { survey } from './vaultSurvey'

async function run(r: VaultRequest) {
  if (r.type === 'protect') return protectLegacy(r.store)
  if (r.type === 'migrate') return migrate(r.target, r.origin)
  return survey(r.project, r.config, r.home, r.extra, r.type)
}
setSecret(workerData.secret)
delete workerData.secret
run(workerData).then(
  (answer) => parentPort!.postMessage({ answer }),
  (err) => parentPort!.postMessage({ error: err instanceof Error ? err.message : String(err) })
)
