import { profile, backup, launch, pickFolder } from './companionProfile'
import { Recorder, serve } from './companionServer'
import { setSecret } from './secure'

async function main() {
  const args = process.argv.slice(2)
  const project = args[0] && !args[0].startsWith('--') ? args.shift()! : pickFolder()
  let storage: string | undefined, save: string | undefined, restore: string | undefined
  const manual = args.includes('--no-browser')
  while (args.length) {
    const flag = args.shift()
    if (flag === '--no-browser') continue
    const value = args.shift()
    if (!value) throw Error('Supply a file or folder for ' + flag)
    if (flag === '--storage') storage = value
    else if (flag === '--backup') save = value
    else if (flag === '--restore') restore = value
    else throw Error('Unexpected option.')
  }
  const { opts, stamp } = await profile(project, storage, restore)
  if (save) {
    await backup(save, opts)
    setSecret()
    console.log('Private recovery key saved. Keep it offline.')
    return
  }
  const { url, shutdown } = await serve(new Recorder(opts, stamp), __dirname)
  process.once('SIGINT', () => void shutdown())
  process.once('SIGTERM', () => void shutdown())
  console.log('pavua · ' + project + '\nKeep this window open. Press Ctrl+C to exit.')
  if (!manual) {
    try {
      launch(url)
      return
    } catch {}
  }
  console.log('Open this private link only on this PC. Do not share it.\n' + url)
}
void main().catch((err: Error) => {
  console.error(err.message)
  process.exitCode = 1
})
