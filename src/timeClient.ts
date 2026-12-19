import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { Integer, Null, OctetString } from 'asn1js'
import { AlgorithmIdentifier, MessageImprint, TimeStampReq } from 'pkijs'
import { checkFreeTSA } from './attest'
import { acquire, unlock, type Lock } from './writerLock'

const endpoint = 'https://freetsa.org/tsr'
const invalid = 'FreeTSA did not return a valid timestamp for this commitment.'
const unavailable = 'FreeTSA could not be reached or the request timed out.'
const busy = 'FreeTSA is busy. Retry when the local request limit clears.'
const spacing = 1150

// Limit the decoded HTTP stream even if Content-Length is absent or misleading.
// Callers abort the request on errors and never show remote bodies or signed URLs.
export async function readProviderBytes(response: Response, limit: number) {
  if (!response.body || Number(response.headers.get('content-length')) > limit)
    throw Error('Invalid response size.')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) throw Error('Response too large.')
      chunks.push(value)
    }
    if (!total) throw Error('Empty response.')
    return Buffer.concat(chunks, total)
  } finally {
    reader.releaseLock()
  }
}

function gateFile() {
  const base = process.env.LOCALAPPDATA
  if (!base || !path.isAbsolute(base) || /^[/\\]{2}/.test(base)) throw Error(busy)
  // Do not follow a directory link to another user's files or into a project.
  const folder = path.join(base, 'pavua', 'network')
  for (const p of [base, path.dirname(folder), folder]) {
    if (p !== base) {
      try {
        fs.mkdirSync(p, { mode: 0o700 })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
    }
    if (
      !fs.lstatSync(p).isDirectory() ||
      path.resolve(p).toLowerCase() !== fs.realpathSync.native(p).toLowerCase()
    )
      throw Error(busy)
  }
  return path.join(folder, 'freetsa.lock')
}

// One slot per local user across Windows extension hosts. A newly abandoned
// lock still consumes its interval after a crash. No digest or response is stored.
async function takeSlot(active: () => boolean): Promise<Lock> {
  const file = gateFile()
  const start = performance.now()
  while (active() && performance.now() - start < 30000) {
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    if (info) {
      if (!info.isFile() || info.nlink !== 1 || info.size > 32) throw Error(busy)
      const remaining = info.mtimeMs + spacing - Date.now()
      if (remaining > 0) {
        await wait(Math.min(spacing, Math.ceil(remaining)))
        continue
      }
    }
    try {
      return acquire(file)
    } catch (e) {
      // Another extension host may be finishing its write or releasing its
      // lock between lstat and acquire. Retry the slot, never remove it here.
      if (
        !['EEXIST', 'ENOENT', 'EBUSY', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '') &&
        !(
          e instanceof Error &&
          /^(A writer is already open|The writer lock changed|Invalid writer lock)/.test(e.message)
        )
      )
        throw e
      await wait(125)
    }
  }
  throw Error(busy)
}

function request(hash: string, nonce: string) {
  // hash already commits to the signed document. The TSA gets its 32 bytes,
  // a random challenge, and a request for the signer certificate.
  return new TimeStampReq({
    version: 1,
    messageImprint: new MessageImprint({
      hashAlgorithm: new AlgorithmIdentifier({
        algorithmId: '2.16.840.1.101.3.4.2.1',
        algorithmParams: new Null(),
      }),
      hashedMessage: new OctetString({ valueHex: Uint8Array.from(Buffer.from(hash, 'hex')).buffer }),
    }),
    nonce: Integer.fromBigInt(BigInt('0x' + nonce)),
    certReq: true,
  })
    .toSchema()
    .toBER(false)
}

async function submit(body: ArrayBuffer): Promise<string> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15000)
  let r: Response | undefined
  try {
    try {
      r = await fetch(endpoint, {
        method: 'POST',
        body,
        headers: {
          'Content-Type': 'application/timestamp-query',
          Accept: 'application/timestamp-reply',
          'User-Agent': 'pavua',
        },
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
      })
    } catch {
      throw Error(unavailable)
    }
    if (r.status === 429) throw Error(busy)
    if (
      r.status !== 200 ||
      r.redirected ||
      (r.url && r.url !== endpoint) ||
      r.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/timestamp-reply'
    )
      throw Error(invalid)
    try {
      return (await readProviderBytes(r, 64 * 1024)).toString('base64')
    } catch {
      throw Error(invalid)
    }
  } finally {
    clearTimeout(timeout)
    controller.abort()
    if (r?.body && !r.bodyUsed) void r.body.cancel().catch(() => {})
  }
}

export async function stampFreeTSA(
  hash: string,
  active: () => boolean = () => true
): Promise<{ response: string; nonce: string; time: number }> {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw Error('Expected a SHA-256 commitment.')
  const raw = randomBytes(16)
  // Positive, fixed-width DER INTEGER, with at least 126 random bits.
  raw[0] = (raw[0] & 0x3f) | 0x40
  const nonce = raw.toString('hex')
  const body = request(hash, nonce)
  const lock = await takeSlot(active).catch(() => {
    throw Error(busy)
  })
  const start = performance.now()
  let response: string
  try {
    if (!active()) throw Error('Timestamping stopped.')
    response = await submit(body)
  } finally {
    const delay = spacing - (performance.now() - start)
    if (delay > 0) await wait(Math.ceil(delay))
    try {
      unlock(lock)
    } catch {
      throw Error(busy)
    }
  }
  try {
    const time = await checkFreeTSA(response, hash, nonce)
    if (!Number.isSafeInteger(time) || time <= 0) throw Error(invalid)
    return { response, nonce, time }
  } catch {
    throw Error(invalid)
  }
}
