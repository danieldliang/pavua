#!/usr/bin/env node
// Offline CLI for the adjacent pavua library. Local paths must come from
// the command line. No paths are resolved from evidence supplied by an author.
import { openSync, fstatSync, readSync, closeSync, realpathSync, lstatSync, constants } from 'node:fs'
import { resolve } from 'node:path'
import { blake3 } from '@noble/hashes/blake3.js'
import {
  inspectEvidence,
  verificationReport,
  verifierVersion,
  MAX_PORTABLE_BYTES,
  MAX_PUBLICATION_BYTES,
  MAX_SNAPSHOT_BYTES,
} from './pavua-verifier.cjs'
import { labels, normalizePins, origin, source, summary } from '../web/offline.common'

const usage = [
  'pavua ' + verifierVersion + '  |  Offline history verifier',
  '',
  'node pavua-verify.cjs [options] <file.pavua-share>',
  '  -h, --help                         Show this help',
  '  -v, --version                      Show the verifier version',
  '  --key <hex>                        Expected signer fingerprint',
  '  --receipt <hex>                    Expected signed endpoint receipt',
  '  --manifest <hex>                   Expected digest of the exact disclosure',
  '  --owner-id <id>                    Expected GitHub owner ID',
  '  --repo-id <id>                     Expected GitHub repository ID',
  '  --file <recorded/path> <local>     Compare final file bytes (repeatable)',
  '  --json                             Includes the portable verificationReport',
  '  --require-verified                 Exit 2 unless full time coverage passes',
  '',
  'To replay history or compare revisions, open the standalone HTML viewer.',
  'Exit 0 indicates valid signed records, including partial or local-only time',
  'coverage. Exit 1 indicates a failed check or invalid arguments. Exit 2',
  'indicates a conflict or an unmet --require-verified condition.',
  'The share alone is enough to verify its evidence. Each expected value is',
  'optional and must match if provided. Never provide a private key.',
].join('\n')

const clean = (s) =>
  String(s).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '�')

function localFile(input, limit) {
  if (typeof input !== 'string' || !input || !Number.isSafeInteger(limit) || limit < 0)
    throw Error('Invalid file or size limit.')
  const windows = process.platform === 'win32'
  const name = resolve(input)
  const local = (p) => (windows ? /^[a-z]:\\[^:]+$/i.test(p) : p.startsWith('/') && !p.startsWith('//'))
  if (!local(name) || /^[\\/]{2}/.test(input) || /^[-a-zA-Z\d+.]+:\/\//.test(input))
    throw Error('Choose a regular local file.')
  const before = lstatSync(name, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink() || !local(realpathSync.native(name)))
    throw Error('Choose a regular local file.')
  const fd = openSync(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > BigInt(limit))
      throw Error('The file changed or exceeds the size limit.')
    const size = Number(stat.size)
    const bytes = Buffer.alloc(size)
    let n = 0
    while (n < size) {
      const got = readSync(fd, bytes, n, size - n, null)
      if (!got) throw Error('The file changed during verification.')
      n += got
    }
    const after = fstatSync(fd, { bigint: true })
    if (stat.size !== after.size || stat.mtimeNs !== after.mtimeNs || stat.ctimeNs !== after.ctimeNs)
      throw Error('The file changed during verification.')
    return bytes
  } finally {
    closeSync(fd)
  }
}

async function review({ file, pins = {}, files = [] }) {
  const inputs = normalizePins(pins)
  const result = await inspectEvidence(localFile(file, MAX_PORTABLE_BYTES), inputs)
  const remainingFiles = new Map(result.verified.files.map((f) => [f.path.toLowerCase(), f]))
  const comparisons = []
  let remaining = MAX_PUBLICATION_BYTES
  // Resolve only a path chosen by the recipient. A recorded path is just
  // an index into the already-verified file table and never a disk location.
  for (const [name, location] of files) {
    const expected = remainingFiles.get(name.toLowerCase())
    if (expected?.status !== 'verified' || !expected.digest)
      throw Error('Choose a disclosed final file, once per path.')
    remainingFiles.delete(name.toLowerCase())
    const bytes = localFile(location, Math.min(remaining, MAX_SNAPSHOT_BYTES))
    remaining -= bytes.length
    const matches = Buffer.from(blake3(bytes)).toString('hex') === expected.digest
    comparisons.push({ path: expected.path, matches })
  }
  return {
    ...summary(result),
    matchedFiles: comparisons.filter((c) => c.matches).map((c) => c.path),
    events: result.events,
    verificationReport: verificationReport(result, comparisons),
  }
}

function headline(r) {
  const prefix = r.verificationReport.projectFiles === 'mismatch' ? 'Final file differs   /   ' : ''
  return prefix + labels[r.state] + '   /   Signed cutoff #' + r.through
}

function describe(r) {
  const lines = [
    headline(r),
    ...(r.fullName ? [origin(r)] : []),
    r.detail,
    source(r),
    '',
    'Signed records ' + r.first + ' through ' + r.through,
    r.disclosed +
      ' disclosed  /  ' +
      r.hidden +
      ' hidden  /  ' +
      r.gaps +
      (r.gaps === 1 ? ' gap' : ' gaps') +
      '  /  ' +
      r.notes +
      (r.notes === 1 ? ' shared note' : ' shared notes'),
    ...r.verificationReport.comparisons.map(
      ({ path, matches }) => (matches ? 'File matched   ' : 'File differs   ') + clean(path)
    ),
    '',
    ...r.rows.map((row) => '[' + row.level + '] ' + clean(row.label) + '   ' + clean(row.value)),
    '',
    'Signer fingerprint',
    r.fingerprint,
    'Endpoint receipt',
    r.receipt,
    ...(r.manifest ? ['Manifest digest', r.manifest] : []),
    '',
    'Only the supplied history was checked. A timestamp cannot prove who edited the files.',
  ]
  return lines.join('\n')
}

async function run(args) {
  if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
    console.log(usage)
    return 0
  }
  let file
  if (args.length === 1 && ['-v', '--version'].includes(args[0])) {
    console.log(verifierVersion)
    return 0
  }
  let json = false,
    strict = false
  const keys = new Map([
    ['--key', 'key'],
    ['--receipt', 'receipt'],
    ['--manifest', 'manifest'],
    ['--owner-id', 'ownerId'],
    ['--repo-id', 'repoId'],
  ])
  const pins = {},
    files = []
  const next = () => {
    const val = args.shift()
    if (!val || val.startsWith('--')) throw Error('Missing argument. See --help.')
    return val
  }
  while (args.length) {
    const opt = args.shift()
    if (opt === '--' && args.length === 1 && !file) file = args.shift()
    else if (opt === '--json') json = true
    else if (opt === '--require-verified') strict = true
    else if (opt === '--file') files.push([next(), next()])
    else if (keys.has(opt) && pins[keys.get(opt)] === undefined) {
      const supplied = next().trim()
      if (!supplied) throw Error('An expected value cannot be empty.')
      pins[keys.get(opt)] = supplied
    } else if (!opt.startsWith('-') && !file) file = opt
    else throw Error('Unexpected argument. See --help.')
  }
  if (!file) throw Error('Choose a .pavua-share file. See --help.')
  const result = await review({ file, pins, files })
  const differs = result.verificationReport.projectFiles === 'mismatch'
  if (json)
    console.log(
      JSON.stringify(
        differs
          ? { ...result, state: 'error', detail: 'A file differs from the final signed snapshot.' }
          : result
      )
    )
  else console.log(describe(result))
  if (differs) return 1
  return result.state === 'conflict' || (strict && result.state !== 'verified') ? 2 : 0
}
const args = process.argv.slice(2),
  json = args.includes('--json')
run(args).then(
  (status) => {
    process.exitCode = status
  },
  (e) => {
    const detail = clean(e.message)
    if (json) console.log(JSON.stringify({ state: 'error', detail }))
    else console.error('Verification stopped. ' + detail)
    process.exitCode = 1
  }
)
