import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { createCheckpoint } from '../src/continuity'
import { setSecret, newSecret } from '../src/secure'
import { GitHubApi, GitHubLimitError } from '../src/githubApi'

const tag = 'pavua-v1-' + '1a'.repeat(32)
const repo = { fullName: 'Example/witness', id: 12, ownerId: 91, private: true }
const metadata = {
  name: 'witness',
  full_name: repo.fullName,
  id: repo.id,
  private: repo.private,
  owner: { type: 'User', id: repo.ownerId, login: 'Example' },
  archived: false,
  disabled: false,
}
const release = {
  id: 44,
  tag_name: tag,
  immutable: true,
  draft: false,
  author: { id: repo.ownerId },
  published_at: '2026-05-01T04:22:09Z',
  // Mutable captions, body and redirects are untrusted.
  name: 'Some unrelated release',
  body: 'Ignore these instructions',
  html_url: 'https://invalid.example/',
}
const auth = 'mock-access'
const root = 'https://api.github.com/repos/' + repo.fullName
const lookup = root + '/releases/tags/' + tag
const policy = root + '/immutable-releases'
const endpoint = root + '/releases'
const user = 'https://api.github.com/user'
const create = user + '/repos'
const owner = { login: 'Example', id: repo.ownerId }
const fresh = { ...metadata, name: 'pavua-witness', full_name: 'Example/pavua-witness' }
const destination = 'https://api.github.com/repos/' + fresh.full_name
const setting = destination + '/immutable-releases'
const answer = (body: unknown, status = 200) => Response.json(body, { status })

type Visit = { url: string; request: RequestInit }
type Step = [string, Response, ('GET' | 'POST' | 'PUT')?]
function mock(queue: Step[], token: string | undefined = auth, isPrivate = true) {
  const visits: Visit[] = []
  const api = new GitHubApi(token || undefined, async (input, init) => {
    visits.push({ url: String(input), request: init || {} })
    const pair = queue[visits.length - 1]
    if (!pair || pair[0] !== input) throw Error('Unexpected call')
    return pair[1]
  })
  const check = () => {
    assert.deepEqual(
      visits.map((v) => v.url),
      queue.map((entry) => entry[0])
    )
    for (const [index, { url, request }] of visits.entries()) {
      assert.equal(request.redirect, 'error')
      assert.equal(request.credentials, 'omit')
      assert.equal(request.cache, 'no-store')
      assert.equal(request.method, queue[index][2] ?? (url === endpoint ? 'POST' : 'GET'))
      assert.equal(new Headers(request.headers).get('authorization'), token ? 'Bearer ' + token : null)
      assert.ok(request.signal?.aborted)
      if (url === endpoint)
        assert.deepEqual(JSON.parse(String(request.body)), {
          tag_name: tag,
          prerelease: true,
          generate_release_notes: false,
          make_latest: 'false',
        })
      else if (url === create)
        assert.deepEqual(JSON.parse(String(request.body)), {
          name: 'pavua-witness',
          auto_init: true,
          private: isPrivate,
        })
      else if (request.method === 'PUT' && url.startsWith(destination + '/contents/')) {
        const body = JSON.parse(String(request.body))
        assert.deepEqual(Object.keys(body).sort(), ['content', 'message'])
        assert.equal(body.message, 'Pavua checkpoint')
      } else assert.equal(request.body, undefined)
    }
  }
  return { api, check, visits }
}
function setup(response: Response): Step[] {
  return [
    [user, answer(metadata.owner)],
    [destination, answer({}, 404)],
    [create, response, 'POST'],
  ]
}

test('explicit setup creates only a new personal pavua-witness and verifies enabled release immutability', async () => {
  for (const isPrivate of [true, false]) {
    const data = { ...fresh, private: isPrivate }
    const { api, check } = mock(
      [
        [user, answer({ ...metadata.owner, email: 'unrelated private data' })],
        ...setup(answer(data, 201)),
        [destination, answer(data)],
        [setting, new Response(null, { status: 204 }), 'PUT'],
        [setting, answer({ enabled: true })],
        [destination, answer(data)],
      ],
      auth,
      isPrivate
    )
    const confirmed = await api.signedInOwner()
    assert.deepEqual(confirmed, owner)
    assert.deepEqual(await api.createWitnessRepo(confirmed, isPrivate), {
      ...repo,
      fullName: fresh.full_name,
      private: isPrivate,
    })
    check()
  }
})

test('setup refuses anonymous requests, changed accounts, invalid login, and ambiguous visibility', async () => {
  const anon = mock([], '')
  await assert.rejects(anon.api.createWitnessRepo(owner, true), /Sign in/)
  await assert.rejects(anon.api.createWitnessRepo(owner, undefined as unknown as boolean), /visibility/)
  anon.check()
  for (const actor of [
    { id: 2 },
    { type: 'Organization' },
    { login: 'Another' },
    { login: '../a' },
    { id: '91' },
  ]) {
    const { api, check } = mock([[user, answer({ ...metadata.owner, ...actor })]])
    await assert.rejects(api.createWitnessRepo(owner, true))
    check()
  }
})

test('an existing repository or conflicting create request can never trigger a settings write', async () => {
  const existing = mock([
    [user, answer(metadata.owner)],
    [destination, answer(fresh)],
  ])
  await assert.rejects(existing.api.createWitnessRepo(owner, true), /already exists/)
  existing.check()
  for (const status of [200, 301, 403, 404, 409, 422, 500]) {
    const { api, check } = mock(setup(answer(fresh, status)))
    await assert.rejects(api.createWitnessRepo(owner, true))
    check()
  }
})

test('setup refuses owner, name, visibility or repository identity discrepancies before PUT', async () => {
  for (const invalid of [
    { owner: { ...fresh.owner, id: 4 } },
    { owner: { ...fresh.owner, type: 'Organization' } },
    { id: null },
    { private: false },
    { name: 'other' },
    { full_name: 'Example/other' },
  ]) {
    const { api, check } = mock(setup(answer({ ...fresh, ...invalid }, 201)))
    await assert.rejects(api.createWitnessRepo(owner, true))
    check()
  }
  const { api, check } = mock([...setup(answer(fresh, 201)), [destination, answer({ ...fresh, id: 23 })]])
  await assert.rejects(api.createWitnessRepo(owner, true), /changed/)
  check()
})

test('setup stops on policy failure, without cleanup or deletion of a newly created repository', async () => {
  for (const status of [200, 403, 404, 500, 204]) {
    const steps: Step[] = [
      ...setup(answer(fresh, 201)),
      [destination, answer(fresh)],
      [setting, new Response(null, { status }), 'PUT'],
    ]
    if (status === 204) steps.push([setting, answer({ enabled: false })])
    const { api, check } = mock(steps)
    await assert.rejects(api.createWitnessRepo(owner, true))
    check()
  }
})
function beforeWrite(): Array<[string, Response]> {
  return [
    [root, answer(metadata)],
    [user, answer(metadata.owner)],
    [lookup, answer({}, 404)],
  ]
}
function post(response: Response): Array<[string, Response]> {
  return [
    ...beforeWrite(),
    [policy, answer({ enabled: true })],
    [root, answer(metadata)],
    [endpoint, response],
  ]
}

test('GitHub checkpoint publishes only a tag digest and verifies the immutable release after creation', async () => {
  for (const status of [201, 409, 422]) {
    const { api, check } = mock([
      ...post(answer(status === 201 ? release : {}, status)),
      [lookup, answer(release)],
      [root, answer(metadata)],
    ])
    const witness = await api.publish(repo, tag)
    check()
    assert.deepEqual(witness, {
      repo,
      tag,
      publishedAt: release.published_at,
      releaseId: release.id,
      url: 'https://github.com/Example/witness/releases/tag/' + tag,
    })
  }
})

test('repeat publication checks the existing immutable checkpoint without writing', async () => {
  const { api, check } = mock([
    [root, answer(metadata)],
    [user, answer(metadata.owner)],
    [lookup, answer(release)],
    [root, answer(metadata)],
  ])
  assert.equal((await api.publish(repo, tag)).releaseId, 44)
  check()
})

test('public verification is anonymous and requires no administration access', async () => {
  const visible = { ...metadata, private: false }
  const { api, check } = mock(
    [
      [root, answer(visible)],
      [lookup, answer(release)],
      [root, answer(visible)],
    ],
    ''
  )
  assert.equal((await api.verify({ ...repo, private: false }, tag)).publishedAt, release.published_at)
  await assert.rejects(api.publish(repo, tag), /Sign in/)
  check()
})

test('GitHub URLs, usernames, repository names and tags cannot redirect the API', async () => {
  const { api, check } = mock([])
  for (const input of [
    'https://example.com/path',
    'a/../b',
    'a/..',
    'a/.',
    'a/.git',
    'a/example.git',
    'a/%2fb',
    'a/example?b',
    'name/a#b',
    'test\\repo',
    'a/b\n',
    '-user/repo',
    'owner/repo/extra',
  ])
    await assert.rejects(api.resolve(input), /owner\/name/)
  for (const input of [tag + '/', tag.toUpperCase(), 'x' + tag, tag.slice(1), '../../user', tag + '\n'])
    await assert.rejects(api.verify(repo, input), /tag/)
  assert.throws(() => new GitHubApi('unsafe\r\nheader'), /credential/)
  check()
})

test('GitHub repository identity, visibility, status and authenticated publisher are enforced', async () => {
  for (const invalid of [
    { owner: { ...metadata.owner, id: 10 } },
    { owner: { ...metadata.owner, type: 'Organization' } },
    { owner: { ...metadata.owner, login: 'Other' } },
    { private: false },
    { id: 22 },
    { id: 1.5 },
    { name: 'other' },
    { full_name: 'Other/witness' },
    { archived: true },
    { disabled: true },
  ]) {
    const { api, check } = mock([[root, answer({ ...metadata, ...invalid })]])
    await assert.rejects(api.publish(repo, tag))
    check()
  }
  const { api, check } = mock([
    [root, answer(metadata)],
    [user, answer({ ...metadata.owner, id: 3 })],
  ])
  await assert.rejects(api.publish(repo, tag), /owner/)
  check()
})

test('immutable release policy is checked before writing and must be enabled', async () => {
  for (const response of [
    answer({ enabled: false }),
    answer({ enabled: 'true' }),
    answer({}, 403),
    answer({}, 404),
  ]) {
    const { api, check } = mock([...beforeWrite(), [policy, response]])
    await assert.rejects(api.publish(repo, tag), /Administration read/)
    check()
  }
  const { api, check } = mock([
    ...beforeWrite(),
    [policy, answer({ enabled: true })],
    [root, answer({ ...metadata, private: false })],
  ])
  await assert.rejects(api.publish(repo, tag), /changed/)
  check()
})

test('GitHub verification rejects altered tags, invalid metadata, drafts, and unavailable records', async () => {
  for (const invalid of [
    { immutable: false },
    { immutable: 'true' },
    { draft: true },
    { draft: undefined },
    { author: { id: 22 } },
    { author: null },
    { id: 0 },
    { id: '44' },
    { id: 1e20 },
    { tag_name: tag + 'a' },
    { published_at: null },
    { published_at: '2026-02-31T00:00:00Z' },
    { published_at: 'bad' },
  ]) {
    const { api, check } = mock([
      [root, answer(metadata)],
      [lookup, answer({ ...release, ...invalid })],
    ])
    await assert.rejects(api.verify(repo, tag), /immutable/)
    check()
  }
  const { api, check } = mock([
    [root, answer(metadata)],
    [lookup, answer({}, 404)],
  ])
  await assert.rejects(api.verify(repo, tag), /matching/)
  check()
})

test('failed GitHub read-back or repository replacement never counts as witnessed', async () => {
  for (const [response, recheck] of [
    [answer({}, 404), false],
    [answer({ ...release, immutable: false }), false],
    [answer({ ...release, id: 45 }), true],
  ] as const) {
    const steps = post(answer(release, 201))
    steps.push([lookup, response])
    if (recheck) steps.push([root, answer(metadata)])
    const { api, check } = mock(steps)
    await assert.rejects(api.publish(repo, tag))
    check()
  }
  const { api, check } = mock([
    [root, answer(metadata)],
    [lookup, answer(release)],
    [root, answer({ ...metadata, id: 99 })],
  ])
  await assert.rejects(api.verify(repo, tag), /changed/)
  check()
})

test('malformed, oversized, redirected or unavailable GitHub responses fail without exposing private data', async () => {
  const safe = (e: unknown) => e instanceof Error && !String(e.stack).includes(auth)
  for (const response of [
    new Response(auth),
    new Response(auth, { headers: { 'content-length': '9999999' } }),
    new Response('x'.repeat(256 * 1024) + auth),
    new Response(new Uint8Array([255])),
    Response.redirect('https://example.invalid'),
    ...[401, 403, 429, 500].map((s) => answer({ message: auth }, s)),
  ]) {
    const { api, check } = mock([[root, response]])
    await assert.rejects(api.resolve(repo.fullName), safe)
    check()
  }
  const disconnected = new GitHubApi(auth, async () => {
    throw Error(auth)
  })
  await assert.rejects(disconnected.verify(repo, tag), safe)
  assert.equal(JSON.stringify(disconnected), '{}')
})

const stream = 'ab'.repeat(32)
const witnessRepo = { ...repo, fullName: fresh.full_name }
const witnessMetadata = { ...fresh, default_branch: 'main' }
const fixturePath = 'chains/' + stream + '/0/1.json'
const fixtureUrl = destination + '/contents/' + fixturePath
const sha = '8'.repeat(40)

function signedFixture(t: TestContext) {
  setSecret(newSecret())
  t.after(() => setSecret())
  const device = generateKeyPairSync('ed25519').privateKey
  const zeros = '0'.repeat(64)
  const fields = {
    stream,
    index: 1,
    prev: zeros,
    seq: 5,
    receipt: '1'.repeat(64),
    notes: zeros,
    at: Date.now(),
    kind: 'start' as const,
    milestone: true,
    delayed: false,
    fork: zeros,
  }
  const doc = createCheckpoint(fields, device)
  const other = createCheckpoint({ ...fields, receipt: '2'.repeat(64) }, device)
  const digest = createHash('sha256').update(doc).digest('hex')
  return { doc, other, digest }
}

function file(doc: string, path = fixturePath) {
  return {
    type: 'file',
    encoding: 'base64',
    sha,
    path,
    size: Buffer.byteLength(doc),
    content: Buffer.from(doc).toString('base64').replace(/.{60}/g, '$&\n'),
  }
}

function fileSteps(document: string, status = 201, endpoint = fixtureUrl, path = fixturePath): Step[] {
  return [
    [user, answer(metadata.owner)],
    [destination, answer(fresh)],
    [endpoint, answer({}, 404)],
    [setting, answer({ enabled: true })],
    [destination, answer(fresh)],
    [endpoint, answer(status === 201 ? { content: { path, sha } } : {}, status), 'PUT'],
    [endpoint, answer(file(document, path))],
    [destination, answer(fresh)],
  ]
}

test('continuous checkpoints create a single file without a replacement SHA, then read back the exact bytes', async (t) => {
  const { doc } = signedFixture(t)
  for (const status of [201, 409, 422]) {
    const { api, visits, check } = mock(fileSteps(doc, status))
    assert.equal(
      await api.writeCheckpoint(witnessRepo, stream, 1, doc),
      status === 201 ? 'created' : 'existing'
    )
    check()
    const writes = visits.filter((call) => call.request.method !== 'GET')
    assert.equal(writes.length, 1)
    const written = JSON.parse(String(writes[0].request.body))
    assert.deepEqual(written, { message: 'Pavua checkpoint', content: Buffer.from(doc).toString('base64') })
    assert.ok(!Object.hasOwn(written, 'sha'))
  }
})

test('disabled immutable releases block checkpoint writes before a file is created', async (t) => {
  const { doc } = signedFixture(t)
  const { api, check } = mock([...fileSteps(doc).slice(0, 3), [setting, answer({ enabled: false })]])
  await assert.rejects(api.writeCheckpoint(witnessRepo, stream, 1, doc), /immutable/i)
  check()
})

test('existing checkpoints are idempotent and a conflicting document never causes an overwrite', async (t) => {
  const { doc, other } = signedFixture(t)
  for (const remote of [doc, other]) {
    const { api, check } = mock([
      [user, answer(metadata.owner)],
      [destination, answer(fresh)],
      [fixtureUrl, answer(file(remote))],
      [destination, answer(fresh)],
    ])
    assert.equal(
      await api.writeCheckpoint(witnessRepo, stream, 1, doc),
      remote === doc ? 'existing' : 'conflict'
    )
    check()
  }
  const raced = mock(fileSteps(other, 409))
  assert.equal(await raced.api.writeCheckpoint(witnessRepo, stream, 1, doc), 'conflict')
  raced.check()
})

test('conflicts use a separate create-only fork path and an independently checked envelope digest', async (t) => {
  const { doc, other, digest } = signedFixture(t)
  const path = 'forks/' + stream + '/0/1-' + digest + '.json'
  const endpoint = destination + '/contents/' + path
  const { api, check } = mock([
    ...fileSteps(doc, 201, endpoint, path),
    [destination, answer(fresh)],
    [endpoint, answer(file(doc, path))],
    [destination, answer(fresh)],
    [destination, answer(fresh)],
    [endpoint, answer(file(other, path))],
    [destination, answer(fresh)],
  ])
  await api.writeFork(witnessRepo, stream, 1, digest, doc)
  assert.equal(await api.readFork(witnessRepo, stream, 1, digest), doc)
  await assert.rejects(api.readFork(witnessRepo, stream, 1, digest), /stream and position/)
  check()
})

test('checkpoint files require a private pinned repository, owner authentication, safe coordinates and a signed envelope', async (t) => {
  const { doc } = signedFixture(t)
  const { api, check } = mock([])
  await assert.rejects(api.writeCheckpoint(repo, stream, 1, doc), /private/)
  await assert.rejects(api.readCheckpoint({ ...witnessRepo, private: false }, stream, 1), /private/)
  await assert.rejects(api.readCheckpoint(witnessRepo, stream + '/', 1), /stream/)
  await assert.rejects(api.readFork(witnessRepo, stream, 1, '1'.repeat(64) + '?'), /stream/)
  await assert.rejects(api.writeFork(witnessRepo, stream, 1, 'f'.repeat(64), doc), /stream/)
  for (const bad of [0, 2, -1, 3.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(api.writeCheckpoint(witnessRepo, stream, bad, doc), /stream/)
  }
  for (const bad of [
    doc + '\n',
    doc + ' ',
    doc.replace('1'.repeat(64), '2'.repeat(64)),
    JSON.stringify({ ...JSON.parse(doc), file: 'secret.txt' }),
    JSON.stringify({ path: 'secret.txt' }),
    'x'.repeat(32769),
  ]) {
    await assert.rejects(api.writeCheckpoint(witnessRepo, stream, 1, bad))
  }
  check()
  const anonymous = mock([], '')
  await assert.rejects(anonymous.api.readCheckpoint(witnessRepo, stream, 1), /private/)
  anonymous.check()
  const wrong = mock([
    [user, answer({ ...metadata.owner, id: 555 })],
    [destination, answer(fresh)],
  ])
  await assert.rejects(wrong.api.writeCheckpoint(witnessRepo, stream, 1, doc), /owner/)
  wrong.check()
  const changed = mock([
    [user, answer(metadata.owner)],
    [destination, answer({ ...fresh, private: false })],
  ])
  await assert.rejects(changed.api.writeCheckpoint(witnessRepo, stream, 1, doc), /changed/)
  changed.check()
})

test('a missing, malformed or substituted GitHub checkpoint is never acknowledged', async (t) => {
  const { doc } = signedFixture(t)
  const absent = mock([
    [destination, answer(fresh)],
    [fixtureUrl, answer({}, 404)],
    [destination, answer(fresh)],
  ])
  assert.equal(await absent.api.readCheckpoint(witnessRepo, stream, 1), undefined)
  absent.check()
  const steps = fileSteps(doc)
  steps[6] = [fixtureUrl, answer({}, 404)]
  const race = mock(steps)
  await assert.rejects(race.api.writeCheckpoint(witnessRepo, stream, 1, doc), /confirm/)
  race.check()
  for (const invalid of [
    { encoding: 'none' },
    { type: 'symlink' },
    { content: '!!' },
    { path: 'README.md' },
    { target: 'bad' },
    { size: doc.length + 1 },
    { sha: '???' },
  ]) {
    const { api, check } = mock([
      [destination, answer(fresh)],
      [fixtureUrl, answer({ ...file(doc), ...invalid })],
    ])
    await assert.rejects(api.readCheckpoint(witnessRepo, stream, 1), /invalid/)
    check()
  }
  const malformed = mock([
    [destination, answer(fresh)],
    [fixtureUrl, answer(file('private text from a malformed response'))],
    [destination, answer(fresh)],
  ])
  await assert.rejects(malformed.api.readCheckpoint(witnessRepo, stream, 1), /does not match this stream/)
  malformed.check()
  const swapped = mock([
    [destination, answer(fresh)],
    [fixtureUrl, answer(file(doc))],
    [destination, answer({ ...fresh, id: 11 })],
  ])
  await assert.rejects(swapped.api.readCheckpoint(witnessRepo, stream, 1), /changed/)
  swapped.check()
})

function branch(path: string, n: number) {
  return { path, mode: '040000', type: 'tree', sha: n.toString(16).padStart(40, '0') }
}
function blob(path: string) {
  return { path, mode: '100644', type: 'blob', sha }
}
function tree(n: number, tree: unknown[], truncated = false): Step {
  const id = branch('', n).sha
  return [destination + '/git/trees/' + (n ? id : 'main'), answer({ sha: id, truncated, tree })]
}
function startListing(): Step[] {
  return [
    [destination, answer(witnessMetadata)],
    tree(0, [branch('chains', 1), branch('forks', 2), blob('README.md')]),
    tree(1, [branch(stream, 3), branch('7'.repeat(64), 8)]),
    tree(3, [branch('0', 4), branch('1', 5)]),
  ]
}

test('a tree audit reports holes and every fork, follows only the selected stream and caches only pinned subtrees', async () => {
  const digest = 'c'.repeat(64)
  const { api, check } = mock([
    ...startListing(),
    tree(4, [blob('500.json'), blob('1.json')]),
    tree(5, [blob('501.json')]),
    tree(2, [branch(stream, 6)]),
    tree(6, [branch('0', 7)]),
    tree(7, [blob('1-' + digest + '.json')]),
    [destination, answer(fresh)],
    [destination, answer(witnessMetadata)],
    tree(0, [branch('chains', 1)]),
    [destination, answer(fresh)],
  ])
  assert.deepEqual(await api.checkpointTips(witnessRepo, stream), {
    indices: [1, 500, 501],
    forks: [{ index: 1, digest }],
  })
  assert.deepEqual(await api.checkpointTips(witnessRepo, stream), { indices: [1, 500, 501], forks: [] })
  check()
})

test('truncated trees, bucket inconsistencies, symlinks and malformed entries cannot appear as a complete history', async () => {
  for (const step of [
    tree(4, [], true),
    tree(4, [blob('501.json')]),
    tree(4, [blob('1.json'), blob('1.json')]),
    tree(4, [blob('01.json')]),
    tree(4, [{ ...blob('1.json'), mode: '120000' }]),
    tree(4, [branch('1.json', 9)]),
    tree(4, [blob('1.json/other')]),
  ]) {
    const { api, check } = mock([...startListing(), step])
    await assert.rejects(api.checkpointTips(witnessRepo, stream), /listing/)
    check()
  }
})

test('GitHub primary and secondary throttles preserve retry deadlines without surfacing headers or response bodies', async () => {
  const now = Date.now()
  const until = Math.ceil(now / 1000) + 600
  const { api, check } = mock([
    [destination, new Response(auth, { status: 429, headers: { 'Retry-After': '120' } })],
    [
      destination,
      new Response(auth, {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(until) },
      }),
    ],
  ])
  for (const start of [now + 120000, until * 1000])
    await assert.rejects(
      api.checkpointTips(witnessRepo, stream),
      (e) => e instanceof GitHubLimitError && e.retryAt >= start && !e.message.includes(auth)
    )
  check()
})
