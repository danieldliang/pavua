import { createHash } from 'node:crypto'
import type { GitHubApi, GitHubRepo, GitHubWitness } from './githubApi'

// Commit to the exact verified file, including the disclosure choices. Two
// exports with the same signer and endpoint can reveal different snapshots.
// Hash the byte buffer used by the verifier, never a second read of the path.
export function shareTag(bytes: Uint8Array) {
  return 'pavua-v1-' + createHash('sha256').update('pavua/github/share/v1\0').update(bytes).digest('hex')
}

const repoName = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i
export function validRepository(s: string) {
  return s.trim() === s && repoName.test(s) && !/\/\.{1,2}$|\.git$/i.test(s)
}

export function receiptCode(w: GitHubWitness) {
  return ['pavua-gh1', w.repo.fullName, w.repo.ownerId, w.repo.id, w.releaseId, w.tag].join(':')
}

type Target = { fullName: string; ownerId?: number; repoId?: number; releaseId?: number }
function numericId(s: string) {
  const id = Number(s)
  if (!Number.isSafeInteger(id) || id < 1 || String(id) !== s) throw Error('Invalid GitHub identity number.')
  return id
}

// An independently received code pins immutable GitHub IDs across renames
// and account/repository replacement. Never learn a destination from a share.
export function checkTarget(input: string, tag: string): Target {
  if (input.length > 512) throw Error('Enter a GitHub receipt, release link or owner/repository.')
  if (validRepository(input)) return { fullName: input }
  const link = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/releases\/tag\/(pavua-v1-[a-f0-9]{64})$/.exec(input)
  if (link && validRepository(link[1])) {
    if (link[2] !== tag) throw Error('The supplied GitHub link belongs to different share bytes.')
    return { fullName: link[1] }
  }
  const parts = input.split(':')
  if (parts.length !== 6 || parts[0] !== 'pavua-gh1' || !validRepository(parts[1]))
    throw Error('Enter a GitHub receipt, release link or owner/repository.')
  if (parts[5] !== tag) throw Error('The supplied GitHub receipt belongs to different share bytes.')
  return {
    fullName: parts[1],
    ownerId: numericId(parts[2]),
    repoId: numericId(parts[3]),
    releaseId: numericId(parts[4]),
  }
}

export async function confirmWitness(
  api: Pick<GitHubApi, 'resolve' | 'verify'>,
  target: Target,
  tag: string
): Promise<GitHubWitness> {
  const repo = await api.resolve(target.fullName)
  if (target.repoId !== undefined && (repo.id !== target.repoId || repo.ownerId !== target.ownerId))
    throw Error('GitHub account or repository ID differs from the expected receipt.')
  const found = await api.verify(repo, tag)
  if (target.releaseId !== undefined && found.releaseId !== target.releaseId)
    throw Error('GitHub release ID differs from the expected receipt.')
  return found
}

export function sameRepository(one: GitHubRepo, other: GitHubRepo) {
  return (
    one.id === other.id &&
    one.ownerId === other.ownerId &&
    one.private === other.private &&
    one.fullName.toLowerCase() === other.fullName.toLowerCase()
  )
}
