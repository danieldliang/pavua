import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test, type TestContext } from 'node:test'
import { TimeStampReq } from 'pkijs'
import { stampFreeTSA, readProviderBytes } from '../src/timeClient'
import { GitHubApi, GitHubLimitError, type GitHubWitness } from '../src/githubApi'

const snappy = require('snappyjs') as { compress(bytes: Uint8Array): Uint8Array }
const hash = 'ae'.repeat(32)
const tag = 'pavua-v1-' + hash
const sha = 'b1'.repeat(20)
const witness: GitHubWitness = {
  repo: { fullName: 'example/pavua-witness', id: 123, private: true, ownerId: 456 },
  tag,
  releaseId: 251,
  publishedAt: '2026-12-18T01:02:03Z',
  url: 'https://ignored.invalid/',
}
const origin = 'https://api.github.com/repos/'
const sas = 'https://tmaproduction.blob.core.windows.net/attestations/123/2026/12/18/39.json.sn?sig=TEST_ONLY'
const listed = { repository_id: 123, bundle_url: sas, initiator: 'github' }
const fakeAuth = 'fixture-credential'
const fakeProof = (label = tag, commit = sha) => {
  const purl = 'pkg:github/example/pavua-witness@' + label
  return {
    dsseEnvelope: {
      payload: Buffer.from(
        JSON.stringify({
          predicate: { tag: label, purl },
          subject: [{ uri: purl, digest: { sha1: commit } }],
        })
      ).toString('base64'),
    },
  }
}
const compressed = (text: string) =>
  new Response(Uint8Array.from(snappy.compress(Buffer.from(text))), {
    headers: { 'Content-Type': 'application/x-snappy' },
  })
type Visit = { url: string; opts: RequestInit }
function github(list: Response, blob?: Response | Error, w = witness, commit = sha) {
  const root = origin + w.repo.fullName
  const metadata = {
    id: w.repo.id,
    name: 'pavua-witness',
    private: true,
    full_name: w.repo.fullName,
    owner: { id: w.repo.ownerId, type: 'User', login: w.repo.fullName.split('/')[0] },
    archived: false,
    disabled: false,
  }
  const visits: Visit[] = []
  const api = new GitHubApi(fakeAuth, async (url, opts) => {
    visits.push({ url: String(url), opts: opts! })
    if (url === root) return Response.json(metadata)
    if (url === root + '/releases/tags/' + w.tag)
      return Response.json({
        id: w.releaseId,
        tag_name: w.tag,
        immutable: true,
        draft: false,
        published_at: w.publishedAt,
        author: { id: w.repo.ownerId },
      })
    if (url === root + '/git/ref/tags/' + w.tag)
      return Response.json({ ref: 'refs/tags/' + w.tag, object: { sha: commit, type: 'commit' } })
    if (url === root + '/attestations/sha1:' + commit + '?predicate_type=release&per_page=100') return list
    if (url !== sas && url !== sas.replace('/123/', '/' + w.repo.id + '/'))
      throw Error('Unexpected destination')
    if (blob instanceof Error) throw blob
    if (!blob) throw Error('Unexpected network call')
    return blob
  })
  function check(n: number, expectBlob = false) {
    assert.equal(visits.length, n)
    assert.equal(
      visits.some((v) => !v.url.startsWith(root)),
      expectBlob
    )
    for (const { url, opts } of visits) {
      const headers = new Headers(opts.headers)
      assert.equal(opts.method, 'GET')
      assert.equal(opts.redirect, 'error')
      assert.equal(opts.cache, 'no-store')
      assert.equal(opts.credentials, 'omit')
      assert.equal(opts.body, undefined)
      assert.ok(opts.signal?.aborted)
      if (url.startsWith(root)) {
        assert.equal(headers.get('authorization'), 'Bearer ' + fakeAuth)
      } else {
        assert.equal(url, sas.replace('/123/', '/' + w.repo.id + '/'))
        assert.equal(headers.get('authorization'), null)
        assert.equal(headers.get('cookie'), null)
        assert.equal(headers.get('x-github-api-version'), null)
        assert.equal(opts.referrerPolicy, 'no-referrer')
      }
    }
  }
  return { api, check }
}

test('release proofs require pinned private repository, tag, immutable release identity and commit ref', async () => {
  const { api, check } = github(Response.json({}))
  const { repo } = witness
  await assert.rejects(api.attestation({ ...witness, repo: { ...repo, private: false } }), /private/)
  await assert.rejects(
    api.attestation({ ...witness, repo: { ...repo, fullName: 'example/elsewhere' } }),
    /private/
  )
  await assert.rejects(api.attestation({ ...witness, releaseId: 0 }), /invalid/)
  await assert.rejects(api.attestation({ ...witness, tag: tag + '/a' }), /tag/)
  check(0)
  for (const change of [{ releaseId: witness.releaseId + 1 }, { publishedAt: '2026-12-18T01:03:04Z' }]) {
    const x = github(Response.json({}))
    await assert.rejects(x.api.attestation({ ...witness, ...change }), /invalid/)
    x.check(3)
  }
  const badRef = github(Response.json({}), undefined, witness, '../untrusted')
  await assert.rejects(badRef.api.attestation(witness), /invalid/)
  badRef.check(4)
})

test('signed URLs are restricted to the exact GitHub blob host and repository path', async () => {
  const wrong = [
    sas.replace('https', 'http'),
    sas.replace('https://', 'https://name@'),
    sas.replace('.net/', '.net.invalid/'),
    sas.replace('/123/', '/124/'),
    sas.replace('2026/', '../2026/'),
    sas.replace('2026/', '%2e%2e/2026/'),
    sas + '#metadata',
    sas.replace('.json.sn', '.json'),
    sas.replace('/2026/', '/anything/'),
  ]
  for (const row of [
    ...wrong.map((bundle_url) => ({ ...listed, bundle_url })),
    { ...listed, repository_id: 124 },
    { ...listed, bundle: fakeProof() },
    { ...listed, bundle_url: undefined },
  ]) {
    const x = github(Response.json({ attestations: [row] }))
    await assert.rejects(x.api.attestation(witness), /invalid release attestation/)
    x.check(5)
  }
})

test('GitHub bearer stays on the API and capability URLs never appear in errors', async () => {
  const invalidProof = compressed(JSON.stringify(fakeProof()))
  const redirect = Response.redirect('https://irrelevant.invalid')
  const tooLarge = new Response(Uint8Array.from([0x80, 0x80, 0x10]))
  const secret = 'SENSITIVE_BLOB_REQUEST'
  for (const response of [
    invalidProof,
    redirect,
    tooLarge,
    new Error(secret + ' ' + sas),
    new Response(secret, { status: 403 }),
    new Response(secret, { status: 429 }),
  ]) {
    const x = github(Response.json({ attestations: [listed] }), response)
    await assert.rejects(x.api.attestation(witness), (err) => {
      assert.ok(err instanceof Error)
      assert.doesNotMatch(err.message, /TEST_ONLY|SENSITIVE_BLOB_REQUEST|fixture-credential/)
      if (response instanceof Response && response.status === 429) assert.ok(err instanceof GitHubLimitError)
      return true
    })
    x.check(6, true)
  }
})

test('inline and compressed bundles must authenticate the requested release and subject', async () => {
  const inline = { repository_id: witness.repo.id, bundle: fakeProof() }
  for (const rows of [[], [{ ...inline, bundle: fakeProof('other') }], [{ ...inline, initiator: 'user' }]]) {
    const x = github(Response.json({ attestations: rows }))
    await assert.rejects(x.api.attestation(witness), /not available/)
    x.check(5)
  }
  for (const rows of [[inline], [inline, inline], [{ ...inline, bundle: fakeProof(tag, 'a'.repeat(40)) }]]) {
    const x = github(Response.json({ attestations: rows }))
    await assert.rejects(x.api.attestation(witness), /invalid release attestation/)
    x.check(5)
  }
  for (const status of [403, 404]) {
    const x = github(new Response('hidden', { status }))
    await assert.rejects(x.api.attestation(witness), /Attestations read/)
    x.check(5)
  }
  const other = github(
    Response.json({ attestations: [listed] }),
    compressed(JSON.stringify(fakeProof('unrelated')))
  )
  await assert.rejects(other.api.attestation(witness), /not available/)
  other.check(6, true)
})

// Optional positive test with a previously downloaded bundle, never an API call.
// No private identifiers, tokens or GitHub evidence are distributed with tests.
const local = process.env.PAVUA_TEST_RELEASE_FIXTURE
if (local)
  test('previously collected GitHub release evidence passes both delivery paths offline', async () => {
    const text = fs.readFileSync(local, 'utf8')
    const bundle = JSON.parse(text)
    const body = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString('utf8'))
    const p = body.predicate
    const w: GitHubWitness = {
      ...witness,
      tag: p.tag,
      releaseId: Number(p.databaseId),
      repo: { private: true, fullName: p.repository, ownerId: Number(p.ownerId), id: Number(p.repositoryId) },
    }
    for (const blob of [true, false]) {
      const row = blob ? { bundle_url: sas.replace('/123/', '/' + w.repo.id + '/') } : { bundle }
      const x = github(
        Response.json({ attestations: [{ ...row, repository_id: w.repo.id }] }),
        blob ? compressed(text) : undefined,
        w,
        body.subject[0].digest.sha1
      )
      assert.deepEqual(JSON.parse(await x.api.attestation(w)), bundle)
      x.check(blob ? 7 : 6, blob)
    }
  })

function sandbox(t: TestContext) {
  const prior = process.env.LOCALAPPDATA
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pavua-tsa-'))
  process.env.LOCALAPPDATA = root
  t.after(() => {
    if (prior === undefined) delete process.env.LOCALAPPDATA
    else process.env.LOCALAPPDATA = prior
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('pavua-tsa-'))
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  return root
}

test('the witness body limit applies to actual bytes as well as advertised sizes', async () => {
  await assert.rejects(
    readProviderBytes(new Response('tiny', { headers: { 'Content-Length': '999999' } }), 5),
    /size/
  )
  await assert.rejects(
    readProviderBytes(new Response('not tiny', { headers: { 'Content-Length': '1' } }), 5),
    /large/
  )
  await assert.rejects(readProviderBytes(new Response(''), 64), /Empty/)
  assert.equal((await readProviderBytes(new Response('tiny'), 4)).toString(), 'tiny')
})

test('invalid requests, disabled consent and linked directories never reach the timestamp service', async (t) => {
  const root = sandbox(t)
  const visits = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('unexpected')
  })
  for (const bad of [hash + '0', 'bad', '../x', hash.toUpperCase()]) {
    await assert.rejects(stampFreeTSA(bad), /SHA-256/)
  }
  await assert.rejects(stampFreeTSA(hash, () => false))
  const elsewhere = path.join(root, 'elsewhere')
  fs.mkdirSync(elsewhere)
  const link = path.join(elsewhere, 'Pavua')
  fs.symlinkSync(path.join(root, 'Pavua'), link, 'junction')
  process.env.LOCALAPPDATA = elsewhere
  await assert.rejects(stampFreeTSA(hash))
  assert.equal(visits.mock.callCount(), 0)
})

test('FreeTSA receives only fresh-nonce SHA-256 DER requests, serialized across simultaneous calls', async (t) => {
  const root = sandbox(t)
  const times: number[] = []
  const requests: Array<{ url: string; opts: RequestInit }> = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    times.push(performance.now())
    requests.push({ url, opts: init })
    if (requests.length === 1) throw Error('SENSITIVE TRANSPORT TEXT')
    if (requests.length === 2)
      return new Response('bad proof', { headers: { 'Content-Type': 'application/timestamp-reply' } })
    return new Response('ratelimited', { status: 429 })
  })
  const results = await Promise.allSettled([stampFreeTSA(hash), stampFreeTSA(hash), stampFreeTSA(hash)])
  assert.equal(requests.length, 3)
  const messages = results
    .map((r) => {
      assert.equal(r.status, 'rejected')
      return (r as PromiseRejectedResult).reason.message
    })
    .join(' ')
  assert.doesNotMatch(messages, /SENSITIVE TRANSPORT TEXT|bad proof|ratelimited/)
  assert.match(messages, /could not be reached/)
  assert.match(messages, /valid timestamp/)
  assert.match(messages, /busy/)
  const nonces = new Set<string>()
  for (const [i, { url, opts }] of requests.entries()) {
    if (i) assert.ok(times[i] - times[i - 1] >= 1000)
    assert.equal(url, 'https://freetsa.org/tsr')
    assert.equal(opts.credentials, 'omit')
    assert.equal(opts.cache, 'no-store')
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.referrerPolicy, 'no-referrer')
    assert.equal(opts.method, 'POST')
    assert.ok(opts.signal?.aborted)
    const h = new Headers(opts.headers)
    assert.equal(h.get('Authorization'), null)
    assert.equal(h.get('Cookie'), null)
    assert.equal(h.get('Content-Type'), 'application/timestamp-query')
    assert.equal(h.get('Accept'), 'application/timestamp-reply')
    assert.ok(opts.body instanceof ArrayBuffer)
    const req = TimeStampReq.fromBER(opts.body)
    assert.equal(req.version, 1)
    assert.equal(req.certReq, true)
    assert.equal(req.extensions, undefined)
    assert.equal(req.reqPolicy, undefined)
    assert.equal(req.messageImprint.hashAlgorithm.algorithmId, '2.16.840.1.101.3.4.2.1')
    assert.equal(Buffer.from(req.messageImprint.hashedMessage.valueBlock.valueHexView).toString('hex'), hash)
    const nonce = req.nonce!.toBigInt().toString(16)
    assert.match(nonce, /^[4-7][a-f0-9]{31}$/)
    nonces.add(nonce)
  }
  assert.equal(nonces.size, 3)
  assert.deepEqual(fs.readdirSync(path.join(root, 'Pavua', 'network')), [])
})
