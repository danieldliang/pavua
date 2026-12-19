// Assemble an independent source tree using only this fixed allowlist.
// Generated source has no dependency on the editor, user profile or workspace.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
const root = fileURLToPath(new URL('../', import.meta.url))
const out = resolve(process.env.PAVUA_SOURCE_DIR || join(root, 'dist', 'verifier-source'))
if (existsSync(out) && readdirSync(out).length) throw Error('Choose an empty source output folder.')
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const write = (file, data) => {
  const dest = join(out, file)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, data, { flag: 'wx' })
}
const copy = (file, name = file) => write(name, readFileSync(join(root, file), 'utf8').replace(/\r\n/g, '\n'))
for (const f of [
  'LICENSE',
  'PORTABLE.md',
  'THIRD_PARTY_NOTICES.txt',
  'scripts/offline.mjs',
  'scripts/verify-cli.mjs',
  'scripts/standalone-smoke.py',
  'scripts/project-smoke.py',
])
  copy(f)
for (const f of [
  'compat',
  'independent',
  'attest',
  'attestRoots',
  'continuity',
  'evidenceJson',
  'publication',
  'portable',
  'verificationReport',
  'diskTypes',
  'commands',
])
  copy('src/' + f + '.ts')
for (const f of [
  'example.json',
  'offline.common.js',
  'offline.compare.js',
  'offline.project.js',
  'offline.zip.js',
  'offline.revisions.js',
  'offline.css',
  'offline.html',
  'offline.js',
  'offline.worker.js',
  'browserShimBuffer.js',
  'browserShimCrypto.js',
  'browserShimSecret.js',
])
  copy('web/' + f)
for (const f of ['package.json', 'package-lock.json', 'tsconfig.json', 'README.md', 'CHECK-RELEASE.mjs'])
  copy('verifier/' + f, f)
for (const f of ['test-vectors.mjs', 'browser-vectors.py']) copy('verifier/' + f, 'scripts/' + f)
const vectors = JSON.parse(readFileSync(join(root, 'verifier/vectors/manifest.json')))
for (const v of vectors.cases) {
  if (!/^[a-z0-9-]+\.pavua-share$/.test(v.file)) throw Error('Invalid vector name')
  const bytes = readFileSync(join(root, 'verifier/vectors', v.file + '.json'))
  if (hash(bytes) !== v.sha256) throw Error('Vector digest mismatch')
  write('vectors/' + v.file, bytes)
}
for (const file of ['manifest.json', 'matching.txt', 'different.txt'])
  copy('verifier/vectors/' + file, 'vectors/' + file)
const commit = process.env.PAVUA_SOURCE_COMMIT ?? 'local'
if (!/^(?:local|[a-f0-9]{40})$/.test(commit)) throw Error('Invalid source commit')
write('SOURCE_COMMIT.txt', commit + '\n')
console.log('Standalone source kit', out)
