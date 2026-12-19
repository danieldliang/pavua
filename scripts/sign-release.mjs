// Maintainer-only, offline Windows release signer. Never bundle private material.
// Usage: node scripts/sign-release.mjs <DPAPI-key-path> <manifest-path> [--new-key]
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { readFileSync, writeFileSync, lstatSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve, join, dirname } from 'node:path'
const [keyPath, source, flag] = process.argv.slice(2)
if (
  process.platform !== 'win32' ||
  !keyPath ||
  !source ||
  !/-SHA256SUMS\.txt$/.test(source) ||
  (flag && flag !== '--new-key')
)
  throw Error('Use a local protected key and a SHA256SUMS manifest on Windows.')
if (dirname(resolve(keyPath)) === dirname(resolve(source)))
  throw Error('Keep the private key outside the release.')
const helper = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
// The v1 DPAPI entropy starts with ASCII 80. Preserve its original casing.
function dpapi(input, action) {
  const command =
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $data=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $bytes=[Security.Cryptography.ProtectedData]::" +
    action +
    "($data,[Text.Encoding]::UTF8.GetBytes(([string][char]80 + 'avua release signing v1')),[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($bytes))"
  return Buffer.from(
    execFileSync(helper, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      input: input.toString('base64'),
      encoding: 'utf8',
      windowsHide: true,
    }).trim(),
    'base64'
  )
}
if (flag === '--new-key') {
  const bytes = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' })
  try {
    writeFileSync(keyPath, dpapi(bytes, 'Protect'), { flag: 'wx', mode: 0o600 })
  } finally {
    bytes.fill(0)
  }
}
if (!lstatSync(keyPath).isFile()) throw Error('Missing signing key.')
const raw = dpapi(readFileSync(keyPath), 'Unprotect')
let privateKey
try {
  privateKey = createPrivateKey({ key: raw, format: 'der', type: 'pkcs8' })
} finally {
  raw.fill(0)
}
if (privateKey.asymmetricKeyType !== 'ed25519') throw Error('Expected an Ed25519 signing key.')
const key = createPublicKey(privateKey)
const manifest = readFileSync(source)
const signature = sign(null, manifest, privateKey)
if (!verify(null, manifest, key, signature)) throw Error('Signing failed.')
writeFileSync(
  source.replace(/-SHA256SUMS\.txt$/, '-release-public.pem'),
  key.export({ format: 'pem', type: 'spki' }),
  { flag: 'wx' }
)
writeFileSync(source + '.sig', signature, { flag: 'wx' })
console.log(
  'Public release key SHA-256',
  createHash('sha256')
    .update(key.export({ type: 'spki', format: 'der' }))
    .digest('hex')
)
