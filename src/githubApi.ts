import { createHash } from 'node:crypto'
import { checkGitHubBundle } from './attest'
import { readProviderBytes } from './timeClient'
import { parseCheckpoint } from './continuity'
import { sameRepository, validRepository } from './githubWitness'

// Shares send a digest in a tag. Continuous recording additionally sends only
// validated signed checkpoints as create-only files in a dedicated private repo.
// Release notes, titles and "latest" flags can be edited on GitHub.
// Do not trust them, follow links in responses, or surface raw HTTP errors.
export type GitHubRepo = Readonly<{ fullName: string; id: number; ownerId: number; private: boolean }>
export type GitHubWitness = Readonly<{
  repo: GitHubRepo
  tag: string
  releaseId: number
  publishedAt: string
  url: string
}>

const origin = 'https://api.github.com'
const maxBytes = 256 * 1024
const invalid = 'GitHub returned an invalid checkpoint response.'
const mismatch = 'The GitHub repository identity or visibility changed. Review the destination.'
const unavailable = 'GitHub could not be reached or the request timed out. No checkpoint was verified.'
const disabled = 'Enable immutable releases on GitHub and grant Administration read access before publishing.'
const missing = 'No matching GitHub checkpoint is visible. Check the repository, account and access.'
const witnessName = 'pavua-witness'
type Write = { tag: string } | { createPrivate: boolean } | 'enable' | { content: string }

export type CheckpointTips = { indices: number[]; forks: Array<{ index: number; digest: string }> }
type CheckpointResult = 'created' | 'existing' | 'conflict'
const bucketSize = 500
const digestPattern = /^[a-f0-9]{64}$/
const gitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const maxEnvelope = 32 * 1024
const badListing = 'GitHub checkpoint listing is incomplete or invalid. Continuity cannot be confirmed.'
const wrongRecord = 'The GitHub checkpoint does not match this stream and position.'

export class GitHubLimitError extends Error {
  constructor(readonly retryAt: number) {
    super('GitHub rate limit reached. Retry after the waiting period.')
  }
}

// Serialize mutations across projects in this extension host. Keep a minimum
// one-second gap and defer excess work back to the durable queue.
let lastWrite = 0
let writeTail: Promise<void> = Promise.resolve()
const mutations: number[] = []
function pace<T>(run: () => Promise<T>): Promise<T> {
  const turn = writeTail.then(async () => {
    const wait = lastWrite + 1000 - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(1000, wait)))
    const now = Date.now()
    while (mutations.length && mutations[0] <= now - 3600000) mutations.shift()
    if (mutations.length >= 450) throw new GitHubLimitError(mutations[0] + 3600000)
    mutations.push(now)
    lastWrite = now
    return run()
  })
  writeTail = turn.then(
    () => {},
    () => {}
  )
  return turn
}

function limit(response: Response) {
  const retry = response.headers.get('retry-after')
  const epoch = response.headers.get('x-ratelimit-reset')
  const exhausted = response.headers.get('x-ratelimit-remaining') === '0'
  if (response.status === 429 || (response.status === 403 && (retry !== null || exhausted))) {
    const now = Date.now()
    const after = retry && /^\d{1,9}$/.test(retry) ? now + Number(retry) * 1000 : 0
    const until = exhausted && epoch && /^\d{1,11}$/.test(epoch) ? Number(epoch) * 1000 : 0
    throw new GitHubLimitError(Math.max(now + 60000, after, until))
  }
}

function bucket(index: number) {
  return Math.floor((index - 1) / bucketSize)
}
function checkpointPath(stream: string, index: number, digest?: string) {
  if (
    typeof stream !== 'string' ||
    !digestPattern.test(stream) ||
    !id(index) ||
    (digest !== undefined && (typeof digest !== 'string' || !digestPattern.test(digest)))
  )
    throw Error(wrongRecord)
  return digest === undefined
    ? 'chains/' + stream + '/' + bucket(index) + '/' + index + '.json'
    : 'forks/' + stream + '/' + bucket(index) + '/' + index + '-' + digest + '.json'
}

function envelope(text: string, stream: string, index: number, digest?: string) {
  if (typeof text !== 'string' || !text.length || text.length > maxEnvelope || /[^\x20-\x7e]/.test(text))
    throw Error(wrongRecord)
  let value
  try {
    value = parseCheckpoint(text)
  } catch {
    // A JSON parser error can contain untrusted text from a remote file.
    throw Error(wrongRecord)
  }
  if (
    value.stream !== stream ||
    value.index !== index ||
    (digest !== undefined && createHash('sha256').update(text).digest('hex') !== digest)
  )
    throw Error(wrongRecord)
}

function fileText(data: Record<string, unknown>, path: string) {
  if (
    data.path !== path ||
    data.type !== 'file' ||
    data.target !== undefined ||
    data.submodule_git_url != null ||
    data.encoding !== 'base64' ||
    typeof data.content !== 'string' ||
    !id(data.size) ||
    data.size > maxEnvelope ||
    typeof data.sha !== 'string' ||
    !gitId.test(data.sha)
  )
    throw Error(invalid)
  const encoded = data.content.replace(/[\r\n]/g, '')
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.length !== data.size || bytes.toString('base64') !== encoded) throw Error(invalid)
  const text = bytes.toString('utf8')
  if (/[^\x20-\x7e]/.test(text)) throw Error(invalid)
  return text
}

type TreeItem = { path: string; type: string; sha: string; mode: string }
function directory(entry: TreeItem) {
  if (entry.type !== 'tree' || entry.mode !== '040000') throw Error(badListing)
  return entry.sha
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function id(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
function pathFor(name: string) {
  if (typeof name !== 'string' || !validRepository(name))
    throw Error('Enter a GitHub repository as owner/name.')
  return '/repos/' + name
}
function checkTag(tag: string) {
  if (typeof tag !== 'string' || !/^pavua-v1-[a-f0-9]{64}$/.test(tag))
    throw Error('Invalid pavua checkpoint tag.')
}
function published(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return false
  const time = Date.parse(value)
  // Reject impossible calendar dates normalized by Date.parse. The local
  // computer's clock does not establish the time of GitHub publication.
  const normalized = value.includes('.') ? value : value.slice(0, -1) + '.000Z'
  return time >= Date.UTC(2008, 0, 1) && new Date(time).toISOString() === normalized
}

async function read(response: Response, max = maxBytes) {
  if (!response.body || Number(response.headers.get('content-length')) > max) throw Error(invalid)
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let total = 0,
    text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > max) throw Error(invalid)
      text += decoder.decode(value, { stream: true })
    }
    const data: unknown = JSON.parse(text + decoder.decode())
    if (!object(data)) throw Error(invalid)
    return data
  } catch {
    // Raw parser and transport errors can include tokens or private data.
    throw Error(invalid)
  } finally {
    reader.releaseLock()
  }
}

function verified(repo: GitHubRepo, tag: string, release: Record<string, unknown>): GitHubWitness {
  if (
    release.immutable !== true ||
    release.draft !== false ||
    release.tag_name !== tag ||
    !id(release.id) ||
    !published(release.published_at) ||
    !object(release.author) ||
    release.author.id !== repo.ownerId
  )
    throw Error('GitHub did not confirm an immutable checkpoint by the repository owner.')
  return {
    repo,
    tag,
    releaseId: release.id,
    publishedAt: release.published_at,
    url: 'https://github.com/' + repo.fullName + '/releases/tag/' + tag,
  }
}

const blobOrigin = 'https://tmaproduction.blob.core.windows.net'
const proofLimit = 128 * 1024
const invalidProof = 'GitHub returned an invalid release attestation.'
const pendingProof =
  'The GitHub release attestation is not available yet. Retry or check Attestations read access.'
// Snappy's declared length is untrusted. Use the decoder's pre-allocation
// limit as well as the HTTP and JSON size limits.
const snappy = require('snappyjs') as { uncompress(input: Uint8Array, maxLength: number): Uint8Array }

function blobUrl(value: unknown, repoId: number) {
  if (
    typeof value !== 'string' ||
    value.length > 8192 ||
    !value.startsWith(blobOrigin + '/attestations/' + repoId + '/')
  )
    throw Error(invalidProof)
  let u: URL
  try {
    u = new URL(value)
  } catch {
    throw Error(invalidProof)
  }
  if (
    u.origin !== blobOrigin ||
    u.username ||
    u.password ||
    u.hash ||
    u.href !== value ||
    !new RegExp(
      '^/attestations/' + repoId + '/[0-9]{4}/[0-9]{2}/[0-9]{2}/[1-9][0-9]{0,18}\\.json\\.sn$'
    ).test(u.pathname)
  )
    throw Error(invalidProof)
  return value
}

async function downloadProof(transport: typeof fetch, url: string) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15000)
  let response: Response | undefined
  try {
    // The URL is a short-lived capability. Never pass the API token, include
    // the URL in errors, or persist it with the signed evidence.
    try {
      response = await transport(url, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: controller.signal,
        headers: { Accept: 'application/x-snappy, application/octet-stream' },
      })
    } catch {
      throw Error(unavailable)
    }
    if (response.redirected || (response.url && response.url !== url)) throw Error(invalidProof)
    limit(response)
    if (response.status !== 200) throw Error(pendingProof)
    try {
      const bytes = await readProviderBytes(response, proofLimit)
      const raw = snappy.uncompress(bytes, proofLimit)
      return new TextDecoder('utf-8', { fatal: true }).decode(raw)
    } catch {
      throw Error(invalidProof)
    }
  } finally {
    clearTimeout(timeout)
    controller.abort()
    if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {})
  }
}

// A single Git commit may be tagged with several release digests. Filter
// by the exact tag and compare the signed subject to the actual Git ref.
// This selection is untrusted until checkGitHubBundle succeeds below.
function matchesRelease(text: string, tag: string, sha: string) {
  try {
    if (!text || Buffer.byteLength(text) > proofLimit) throw Error()
    const bundle = JSON.parse(text)
    const encoded = bundle.dsseEnvelope.payload
    if (typeof encoded !== 'string') throw Error()
    const bytes = Buffer.from(encoded, 'base64')
    if (bytes.toString('base64') !== encoded) throw Error()
    const stmt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    const claim = stmt.predicate
    if (typeof claim.tag !== 'string') throw Error()
    if (claim.tag !== tag) return false
    const alg = sha.length === 40 ? 'sha1' : 'sha256'
    if (
      !Array.isArray(stmt.subject) ||
      !stmt.subject.some(
        (s: unknown) => object(s) && s.uri === claim.purl && object(s.digest) && s.digest[alg] === sha
      )
    )
      throw Error()
    return true
  } catch {
    throw Error(invalidProof)
  }
}

export class GitHubApi {
  readonly #token?: string
  readonly #transport: typeof fetch
  readonly #live: boolean
  readonly #trees = new Map<string, TreeItem[]>()
  constructor(token?: string, transport?: typeof fetch) {
    if (token !== undefined && (typeof token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(token)))
      throw Error('Invalid GitHub credential.')
    this.#token = token
    this.#transport = transport ?? fetch
    this.#live = transport === undefined
  }

  // Only these internally constructed paths are requested. A 404 is handled
  // by the specific caller. A racing 422 POST must be verified by a fresh GET.
  async #request(path: string, write?: Write) {
    if (this.#live && write) return pace(() => this.#send(path, write))
    return this.#send(path, write)
  }
  async #send(path: string, write?: Write) {
    const method = write === 'enable' || (write && 'content' in write) ? 'PUT' : write ? 'POST' : 'GET'
    const body =
      !write || write === 'enable'
        ? undefined
        : 'tag' in write
          ? { tag_name: write.tag, prerelease: true, make_latest: 'false', generate_release_notes: false }
          : 'content' in write
            ? { message: 'pavua checkpoint', content: write.content }
            : { name: witnessName, private: write.createPrivate, auto_init: true }
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2026-03-10',
      'User-Agent': 'pavua-VSCode',
      'Cache-Control': 'no-cache',
    }
    if (this.#token) headers.Authorization = 'Bearer ' + this.#token
    if (body) headers['Content-Type'] = 'application/json'
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 15000)
    let response: Response | undefined
    try {
      try {
        response = await this.#transport(origin + path, {
          signal: controller.signal,
          redirect: 'error',
          cache: 'no-store',
          credentials: 'omit',
          method,
          headers,
          body: body && JSON.stringify(body),
        })
      } catch {
        throw Error(unavailable)
      }
      if (response.redirected || (response.url && response.url !== origin + path)) throw Error(invalid)
      limit(response)
      if (!write && response.status === 404) return undefined
      if (write && write !== 'enable' && (response.status === 422 || response.status === 409)) {
        if ('tag' in write || 'content' in write) return undefined
        throw Error('GitHub could not create pavua-witness. Check whether that name is taken.')
      }
      if (response.status === 401) throw Error('GitHub authentication failed. Sign in again.')
      if (write === 'enable') {
        if (response.status !== 204)
          throw Error('GitHub did not enable immutable releases. Check Administration write access.')
        return undefined
      }
      if (response.status === 403 && path.endsWith('/immutable-releases')) throw Error(disabled)
      if (response.status === 403 && path.includes('/attestations/'))
        throw Error('Grant Attestations read access to retrieve GitHub release proofs.')
      if (response.status === 429 || response.status === 403)
        throw Error('GitHub denied access or the rate limit was reached. No checkpoint was verified.')
      if (response.status !== (write ? 201 : 200))
        throw Error('GitHub did not confirm the request. No checkpoint was verified.')
      return await read(
        response,
        path.includes('/git/trees/') || path.includes('/attestations/') ? 1024 * 1024 : maxBytes
      )
    } finally {
      clearTimeout(timeout)
      controller.abort()
      if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {})
    }
  }

  #repository(fullName: string, data: Record<string, unknown> | undefined): GitHubRepo {
    if (!data) throw Error('GitHub repository unavailable. Check the owner, name and repository access.')
    if (
      !id(data.id) ||
      typeof data.private !== 'boolean' ||
      typeof data.full_name !== 'string' ||
      data.full_name.toLowerCase() !== fullName.toLowerCase() ||
      !object(data.owner) ||
      !id(data.owner.id) ||
      data.owner.type !== 'User' ||
      data.owner.login !== data.full_name.split('/')[0] ||
      data.name !== data.full_name.split('/')[1] ||
      data.archived !== false ||
      data.disabled !== false
    )
      throw Error('Choose an active, personal GitHub repository with the expected owner and name.')
    pathFor(data.full_name)
    return { fullName: data.full_name, id: data.id, ownerId: data.owner.id, private: data.private }
  }

  async resolve(fullName: string): Promise<GitHubRepo> {
    return this.#repository(fullName, await this.#request(pathFor(fullName)))
  }

  async signedInOwner(): Promise<{ login: string; id: number }> {
    if (!this.#token) throw Error('Sign in to GitHub to identify the repository owner.')
    const actor = await this.#request('/user')
    if (
      !actor ||
      !id(actor.id) ||
      actor.type !== 'User' ||
      typeof actor.login !== 'string' ||
      !validRepository(actor.login + '/' + witnessName)
    )
      throw Error('Sign in with a personal GitHub account.')
    return { login: actor.login, id: actor.id }
  }

  // Provisioning is a separate, explicit setup operation. Only a fresh 201
  // can authorize an immutable-release setting change. Never adopt, replace
  // or delete a repository if setup is interrupted or a request races.
  async createWitnessRepo(owner: { login: string; id: number }, isPrivate: boolean): Promise<GitHubRepo> {
    if (typeof isPrivate !== 'boolean') throw Error('Choose public or private visibility.')
    const actor = await this.signedInOwner()
    if (actor.id !== owner.id || actor.login !== owner.login)
      throw Error('The signed-in GitHub user changed. Review the owner before creating a repository.')
    const fullName = actor.login + '/' + witnessName
    const root = pathFor(fullName)
    if (await this.#request(root)) throw Error('pavua-witness already exists. No settings were changed.')
    const created = this.#repository(
      fullName,
      await this.#request('/user/repos', { createPrivate: isPrivate })
    )
    if (created.ownerId !== actor.id || created.fullName !== fullName || created.private !== isPrivate)
      throw Error(mismatch)
    await this.#confirm(created)
    await this.#request(root + '/immutable-releases', 'enable')
    const policy = await this.#request(root + '/immutable-releases')
    if (policy?.enabled !== true)
      throw Error('The new repository exists, but GitHub did not confirm immutable releases.')
    return this.#confirm(created)
  }

  async #confirm(repo: GitHubRepo) {
    const current = await this.resolve(repo.fullName)
    if (!sameRepository(current, repo)) throw Error(mismatch)
    return current
  }

  #streamRoot(repo: GitHubRepo) {
    const root = pathFor(repo.fullName)
    if (
      !this.#token ||
      !id(repo.id) ||
      !id(repo.ownerId) ||
      repo.private !== true ||
      repo.fullName.split('/')[1] !== witnessName
    ) {
      throw Error('Continuous witnessing requires access to the pinned private pavua-witness repository.')
    }
    return root
  }

  async #file(root: string, path: string) {
    const data = await this.#request(root + '/contents/' + path)
    return data ? fileText(data, path) : undefined
  }
  async #load(repo: GitHubRepo, stream: string, index: number, digest?: string) {
    const path = checkpointPath(stream, index, digest)
    const root = this.#streamRoot(repo)
    const current = await this.#confirm(repo)
    const value = await this.#file(root, path)
    await this.#confirm(current)
    if (value !== undefined) envelope(value, stream, index, digest)
    return value
  }
  async readCheckpoint(repo: GitHubRepo, stream: string, index: number) {
    return this.#load(repo, stream, index)
  }
  async readFork(repo: GitHubRepo, stream: string, index: number, digest: string) {
    if (!digest) throw Error(wrongRecord)
    return this.#load(repo, stream, index, digest)
  }

  // GitHub requires the previous blob SHA to replace a file. Deliberately
  // omit it, even after a timeout. A 409/422 alone never confirms a write.
  async requireImmutable(repo: GitHubRepo) {
    const root = this.#streamRoot(repo)
    const policy = await this.#request(root + '/immutable-releases')
    if (policy?.enabled !== true) throw Error(disabled)
  }
  async #append(
    repo: GitHubRepo,
    stream: string,
    index: number,
    document: string,
    digest?: string
  ): Promise<CheckpointResult> {
    const path = checkpointPath(stream, index, digest)
    envelope(document, stream, index, digest)
    const root = this.#streamRoot(repo)
    const actor = await this.signedInOwner()
    const current = await this.#confirm(repo)
    if (actor.id !== current.ownerId || actor.login !== current.fullName.split('/')[0]) {
      throw Error('Sign in as the repository owner to witness this checkpoint.')
    }
    const existing = await this.#file(root, path)
    if (existing !== undefined) {
      await this.#confirm(current)
      return existing === document ? 'existing' : 'conflict'
    }
    await this.requireImmutable(current)
    await this.#confirm(current)
    const created = await this.#request(root + '/contents/' + path, {
      content: Buffer.from(document, 'ascii').toString('base64'),
    })
    if (
      created &&
      (!object(created.content) ||
        created.content.path !== path ||
        typeof created.content.sha !== 'string' ||
        !gitId.test(created.content.sha))
    )
      throw Error(invalid)
    const value = await this.#file(root, path)
    await this.#confirm(current)
    if (value === undefined)
      throw Error('GitHub did not confirm checkpoint creation. Retry the pending item.')
    if (value !== document) return 'conflict'
    return created ? 'created' : 'existing'
  }
  async writeCheckpoint(repo: GitHubRepo, stream: string, index: number, document: string) {
    return this.#append(repo, stream, index, document)
  }
  async writeFork(repo: GitHubRepo, stream: string, index: number, digest: string, document: string) {
    if (!digest) throw Error(wrongRecord)
    if ((await this.#append(repo, stream, index, document, digest)) === 'conflict')
      throw Error('GitHub fork file differs from the pending branch. No file was replaced.')
  }

  // Walk one pinned tree snapshot. The GitHub Contents listing is capped at
  // 1,000 entries. Bucket subdirectories and cache only immutable subtree IDs.
  // A regular publication never walks history. An audit never accepts a
  // truncated snapshot, malformed names, links or duplicate indices.
  async #tree(root: string, ref: string, byId = true): Promise<TreeItem[]> {
    const key = root + ':' + ref
    const prior = byId ? this.#trees.get(key) : undefined
    if (prior) return prior
    const tree = await this.#request(root + '/git/trees/' + encodeURIComponent(ref))
    if (
      !tree ||
      tree.truncated !== false ||
      typeof tree.sha !== 'string' ||
      !gitId.test(tree.sha) ||
      (byId && tree.sha !== ref) ||
      !Array.isArray(tree.tree) ||
      tree.tree.length > 2048
    )
      throw Error(badListing)
    const seen = new Set<string>()
    const entries: TreeItem[] = []
    for (const row of tree.tree) {
      if (
        !object(row) ||
        typeof row.path !== 'string' ||
        !row.path ||
        row.path.includes('/') ||
        seen.has(row.path) ||
        typeof row.type !== 'string' ||
        typeof row.mode !== 'string' ||
        typeof row.sha !== 'string' ||
        !gitId.test(row.sha)
      )
        throw Error(badListing)
      seen.add(row.path)
      entries.push({ path: row.path, mode: row.mode, type: row.type, sha: row.sha })
    }
    if (byId) {
      if (this.#trees.size >= 128) this.#trees.delete(this.#trees.keys().next().value!)
      this.#trees.set(key, entries)
    }
    return entries
  }

  async checkpointTips(repo: GitHubRepo, stream: string): Promise<CheckpointTips> {
    checkpointPath(stream, 1)
    const root = this.#streamRoot(repo)
    const metadata = await this.#request(root)
    const current = this.#repository(repo.fullName, metadata)
    if (!sameRepository(current, repo)) throw Error(mismatch)
    const branch = metadata?.default_branch
    if (
      typeof branch !== 'string' ||
      !/^[-a-zA-Z0-9._/]{1,200}$/.test(branch) ||
      branch.split('/').some((part) => !part || part === '.' || part === '..')
    )
      throw Error(badListing)
    const entries = await this.#tree(root, branch, false)
    const tips: CheckpointTips = { indices: [], forks: [] }
    for (const prefix of ['chains', 'forks']) {
      const sub = entries.find((item) => item.path === prefix)
      if (!sub) continue
      const match = (await this.#tree(root, directory(sub))).find((item) => item.path === stream)
      if (!match) continue
      const groups = await this.#tree(root, directory(match))
      if (groups.length > 256) throw Error(badListing)
      for (const group of groups) {
        if (!/^(?:0|[1-9][0-9]{0,15})$/.test(group.path)) throw Error(badListing)
        for (const row of await this.#tree(root, directory(group))) {
          const m = /^([1-9][0-9]{0,15})(?:-([0-9a-f]{64}))?\.json$/.exec(row.path)
          if (!m || row.type !== 'blob' || row.mode !== '100644' || (prefix === 'forks') !== !!m[2])
            throw Error(badListing)
          const index = Number(m[1])
          if (!id(index) || String(bucket(index)) !== group.path) throw Error(badListing)
          if (m[2]) tips.forks.push({ index, digest: m[2] })
          else tips.indices.push(index)
          if (tips.indices.length + tips.forks.length > 100000) throw Error(badListing)
        }
      }
    }
    await this.#confirm(current)
    tips.indices.sort((a, b) => a - b)
    tips.forks.sort((a, b) => a.index - b.index || a.digest.localeCompare(b.digest))
    return tips
  }
  async #find(repo: GitHubRepo, tag: string) {
    const result = await this.#request(pathFor(repo.fullName) + '/releases/tags/' + tag)
    if (!result) return undefined
    const witness = verified(repo, tag, result)
    await this.#confirm(repo)
    return witness
  }

  async verify(repo: GitHubRepo, tag: string): Promise<GitHubWitness> {
    checkTag(tag)
    const witness = await this.#find(await this.#confirm(repo), tag)
    if (!witness) throw Error(missing)
    return witness
  }

  async attestation(w: GitHubWitness): Promise<string> {
    const repo = w.repo,
      tag = w.tag,
      releaseId = w.releaseId,
      publishedAt = w.publishedAt
    const root = this.#streamRoot(repo)
    checkTag(tag)
    if (!id(releaseId) || !published(publishedAt)) throw Error(invalidProof)
    const current = await this.verify(repo, tag)
    if (current.releaseId !== releaseId || current.publishedAt !== publishedAt) throw Error(invalidProof)
    const ref = await this.#request(root + '/git/ref/tags/' + tag)
    if (
      ref?.ref !== 'refs/tags/' + tag ||
      !object(ref.object) ||
      ref.object.type !== 'commit' ||
      typeof ref.object.sha !== 'string' ||
      !gitId.test(ref.object.sha)
    )
      throw Error(invalidProof)
    const sha = ref.object.sha
    const algorithm = sha.length === 40 ? 'sha1' : 'sha256'
    const listing = await this.#request(
      root + '/attestations/' + algorithm + ':' + sha + '?predicate_type=release&per_page=100'
    )
    if (!listing) throw Error(pendingProof)
    if (!Array.isArray(listing.attestations) || listing.attestations.length > 100) throw Error(invalidProof)
    let selected: string | undefined
    for (const row of listing.attestations) {
      if (!object(row) || row.repository_id !== repo.id) throw Error(invalidProof)
      if (row.initiator !== undefined && row.initiator !== 'github') continue
      if ((row.bundle_url !== undefined) === (row.bundle !== undefined)) throw Error(invalidProof)
      const text =
        row.bundle_url !== undefined
          ? await downloadProof(this.#transport, blobUrl(row.bundle_url, repo.id))
          : JSON.stringify(row.bundle)
      if (!matchesRelease(text, tag, sha)) continue
      if (selected !== undefined) throw Error(invalidProof)
      selected = text
    }
    if (!selected) throw Error(pendingProof)
    try {
      const pins = { ownerId: repo.ownerId, repoId: repo.id, fullName: repo.fullName, releaseId }
      const confirmed = await checkGitHubBundle(selected, tag, pins)
      if (
        confirmed.ownerId !== pins.ownerId ||
        confirmed.repoId !== pins.repoId ||
        confirmed.fullName !== pins.fullName ||
        confirmed.releaseId !== pins.releaseId ||
        !Number.isSafeInteger(confirmed.time) ||
        confirmed.time <= 0
      )
        throw Error(invalidProof)
    } catch {
      throw Error(invalidProof)
    }
    await this.#confirm(repo)
    return selected
  }

  async publish(repo: GitHubRepo, tag: string): Promise<GitHubWitness> {
    checkTag(tag)
    if (!this.#token) throw Error('Sign in to GitHub to publish a checkpoint.')
    const current = await this.#confirm(repo)
    const actor = await this.signedInOwner()
    if (actor.id !== current.ownerId || actor.login !== current.fullName.split('/')[0])
      throw Error('Sign in as the GitHub repository owner to publish a checkpoint.')
    const found = await this.#find(current, tag)
    if (found) return found
    const root = pathFor(current.fullName)
    const policy = await this.#request(root + '/immutable-releases')
    if (policy?.enabled !== true) throw Error(disabled)
    await this.#confirm(current)
    const created = await this.#request(root + '/releases', { tag })
    const first = created && verified(current, tag, created)
    const witness = await this.#find(current, tag)
    if (
      !witness ||
      (first && (first.releaseId !== witness.releaseId || first.publishedAt !== witness.publishedAt))
    )
      throw Error('GitHub checkpoint read-back failed. Verify its status before retrying.')
    return witness
  }
}
