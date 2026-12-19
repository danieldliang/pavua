// Review this small bootstrap script independently before running it.
// Usage: node CHECK-RELEASE.mjs EXPECTED_PUBLIC_KEY_SHA256 PATH_TO_SHA256SUMS [ARTIFACT...]
import { readFileSync, lstatSync, createReadStream, realpathSync } from 'node:fs'
import { resolve, join, dirname, basename } from 'node:path'
import { createHash, createPublicKey, verify } from 'node:crypto'
const [expected, source, ...requested] = process.argv.slice(2)
if (!/^[a-f0-9]{64}$/i.test(expected ?? '') || !source)
  throw Error('Supply a trusted public-key fingerprint and manifest path.')
const folder = dirname(resolve(source))
const name = basename(source)
if (!/^[A-Za-z0-9._-]+-SHA256SUMS\.txt$/.test(name)) throw Error('Unexpected manifest filename.')
const base = name.slice(0, -'-SHA256SUMS.txt'.length)
function regular(n, max) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,180}$/.test(n)) throw Error('Invalid artifact name.')
  const p = join(folder, n)
  const stat = lstatSync(p)
  if (!stat.isFile() || stat.size > max || dirname(realpathSync(p)) !== realpathSync(folder))
    throw Error('Expected a local regular file.')
  return p
}
const key = createPublicKey(readFileSync(regular(base + '-release-public.pem', 4096)))
const digest = createHash('sha256')
  .update(key.export({ type: 'spki', format: 'der' }))
  .digest('hex')
if (key.asymmetricKeyType !== 'ed25519' || digest !== expected.toLowerCase())
  throw Error('Release signing identity differs from the trusted fingerprint.')
const manifest = readFileSync(regular(name, 65536))
const signature = readFileSync(regular(name + '.sig', 64))
if (signature.length !== 64 || !verify(null, manifest, key, signature))
  throw Error('Invalid release signature.')
const lines = manifest.toString('utf8').split('\n')
if (lines.pop() !== '') throw Error('Malformed manifest.')
const items = new Map()
for (const line of lines) {
  const match = /^([a-f0-9]{64})  ([A-Za-z0-9][A-Za-z0-9._-]{0,180})$/.exec(line)
  if (!match || items.has(match[2])) throw Error('Malformed or duplicate artifact entry.')
  items.set(match[2], match[1])
}
if (items.size === 0) throw Error('Empty release.')
for (const file of requested.length ? requested : items.keys()) {
  if (!items.has(file)) throw Error('File is not in this signed manifest.')
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(regular(file, 512 * 1024 * 1024))) hash.update(bytes)
  if (hash.digest('hex') !== items.get(file)) throw Error('Release artifact mismatch for ' + file)
  console.log('Verified', file)
}
console.log('Valid signature from SHA-256', digest)
