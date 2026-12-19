import { GitHubApi } from './githubApi'
import { checkTarget, confirmWitness, receiptCode, shareTag } from './githubWitness'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { inspect, plain } from './chain'
import { setSecret, parseRecovery } from './secure'
import { MAX_PUBLICATION_BYTES, MAX_SNAPSHOT_BYTES } from './publication'
import { verificationReport } from './verificationReport'
import { verifyPortable, MAX_PORTABLE_BYTES } from './portable'

export { Journal } from './journal'
export { centralOptions, initialLocations } from './storage'
export { inspect } from './chain'

function readBounded(file: string, max: number) {
  plain(file)
  const n = fs.statSync(file).size
  if (n > max) throw Error('Input is too large.')
  const data = fs.readFileSync(file)
  if (data.length !== n) throw Error('Input changed while reading.')
  return data
}
async function checkShare(file: string, args: string[]) {
  let github: string | undefined,
    manifest: string | undefined,
    ownerId: number | undefined,
    repoId: number | undefined
  let strict = false
  let key: string | undefined, receipt: string | undefined
  const files: Record<string, Uint8Array> = Object.create(null)
  const seen = new Set<string>()
  let budget = MAX_PUBLICATION_BYTES
  while (args.length) {
    if (args[0] === '--require-verified') {
      strict = true
      args.shift()
      continue
    }
    const option = args.shift(),
      arg = args.shift()
    if (!arg) throw Error('A verification argument is missing.')
    if (option === '--key' && key === undefined) key = arg.trim().toLowerCase()
    else if (option === '--receipt' && receipt === undefined) receipt = arg.trim().toLowerCase()
    else if (option === '--manifest' && manifest === undefined) manifest = arg.trim().toLowerCase()
    else if (option === '--owner-id' && ownerId === undefined) ownerId = Number(arg)
    else if (option === '--repo-id' && repoId === undefined) repoId = Number(arg)
    else if (option === '--github' && !github) github = arg
    else if (option === '--file' && args.length && !seen.has(arg.toLowerCase())) {
      seen.add(arg.toLowerCase())
      files[arg] = readBounded(args.shift()!, Math.min(budget, MAX_SNAPSHOT_BYTES))
      budget -= files[arg].length
    } else
      throw Error(
        'Invalid or repeated verification option. Use --key <fingerprint> --receipt <cutoff> --github <public-receipt> or --file <recorded/path> <local-file>.'
      )
  }
  const bytes = readBounded(file, MAX_PORTABLE_BYTES)
  const verifiedShare = await verifyPortable(bytes, {
    manifest,
    ownerId,
    repoId,
    key,
    receipt,
    files: seen.size ? files : undefined,
  })
  const { verified: result, report, events } = verifiedShare
  const summary = verificationReport(
    verifiedShare,
    Object.keys(files).map((path) => ({ path, matches: true }))
  )
  const tag = shareTag(bytes)
  let checkpoint
  if (github) {
    const target = checkTarget(github, tag)
    const found = await confirmWitness(new GitHubApi(), target, tag)
    checkpoint = {
      publishedAt: found.publishedAt,
      url: found.url,
      idsPinned: target.releaseId !== undefined,
      receipt: receiptCode(found),
    }
  }
  console.log(
    JSON.stringify(
      {
        ...result,
        report,
        verificationReport: summary,
        events,
        matchedFiles: [...seen],
        shareTag: tag,
        github: checkpoint,
      },
      null,
      2
    )
  )
  if (report.state === 'conflict' || (strict && report.state !== 'verified')) process.exitCode = 2
}
async function main() {
  const [command, directory, ...args] = process.argv.slice(2)
  if (!directory || !['verify-share', 'verify', 'replay'].includes(command))
    throw Error(
      'Use verify-share <file.pavua-share> [--key <fingerprint>] [--receipt <receipt>] [--manifest <digest>] [--require-verified] [--file <relative/path> <file>], verify <directory> [--full] or replay <directory> <relative/path> <seq-or-ISO-date> <new-output-file>.'
    )
  if (command === 'verify-share') return checkShare(directory, args)
  const recovery = args.indexOf('--recovery-key')
  if (recovery !== -1) {
    const [, file] = args.splice(recovery, 2)
    if (!file) throw Error('Provide the path to your private .pavua-key file.')
    const bytes = readBounded(file, 2048)
    try {
      setSecret(parseRecovery(bytes.toString('utf8')).secret)
    } finally {
      bytes.fill(0)
    }
  }
  const opts = {
    directory: path.resolve(directory),
    requireAnchors: true,
    checkpoints: path.join(process.env.LOCALAPPDATA!, 'naimov', 'checkpoints', 'vscode'),
  }
  if (command === 'verify') {
    if (args.length > 1 || (args.length === 1 && args[0] !== '--full'))
      throw Error('Unexpected verify arguments.')
    const { seq, head, anchored, count, lastKind, privacy, receipt } = inspect(opts, args.includes('--full'))
    if (!count) throw Error('No history')
    console.log(JSON.stringify({ seq, head, anchored, count, lastKind, signedFrom: privacy?.first, receipt }))
    if (!anchored) console.warn('No independent checkpoint found. Internal verification only.')
  } else {
    if (args.length !== 3) throw Error('Provide the recorded path, point and a new output file.')
    const [rel, through, destination] = args
    const { result } = inspect(opts, true, {
      path: rel.replaceAll('\\', '/'),
      through: /^\d+$/.test(through) ? Number(through) : through,
    })
    fs.writeFileSync(destination, result!, { flag: 'wx' })
    console.log('Replayed history as UTF-8 to ' + destination)
  }
}
if (require.main === module) {
  void main()
    .catch((e: Error) => {
      console.error(e.message)
      process.exitCode = 1
    })
    .finally(() => setSecret())
}
