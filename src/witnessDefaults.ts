import type { GitHubRepo } from './githubApi'
import { sameRepository, validRepository } from './githubWitness'
import { digest } from './continuity'
import { EncryptedFile } from './witnessLedger'

export type Authorization = { method: 'oauth' | 'token'; repo: GitHubRepo }
export type ProfileDefaults = {
  v: 1
  mode: 'ask' | 'off' | 'on'
  authorization?: Authorization
  excluded: string[]
}
export type ProjectPolicy = {
  enabled: boolean
  repo?: GitHubRepo
  inherited?: boolean
  optedOut?: boolean
}

const label = digest('pavua/witness/profile-default/v1')
export function defaultToken(owner: string, repo: GitHubRepo) {
  return 'pavua.default.v1.' + owner + '.' + repo.ownerId + '.' + repo.id
}
export function initialDefaults(): ProfileDefaults {
  return { v: 1, mode: 'ask', excluded: [] }
}
export function validateDefaults(data: ProfileDefaults) {
  const auth = data.authorization
  if (
    data.v !== 1 ||
    !['on', 'off', 'ask'].includes(data.mode) ||
    !Array.isArray(data.excluded) ||
    data.excluded.some((s) => typeof s !== 'string' || !/^[a-f0-9]{64}$/.test(s)) ||
    (data.mode === 'on') !== !!auth ||
    (auth &&
      (!['oauth', 'token'].includes(auth.method) ||
        !auth.repo ||
        auth.repo.private !== true ||
        ![auth.repo.id, auth.repo.ownerId].every((n) => Number.isSafeInteger(n) && n > 0) ||
        typeof auth.repo.fullName !== 'string' ||
        !validRepository(auth.repo.fullName) ||
        auth.repo.fullName.split('/')[1] !== 'pavua-witness'))
  ) {
    throw Error('Invalid default witness settings. Publication is paused.')
  }
  return data
}

// Store the policy outside workspaces. A second window must see a revocation
// before publishing, even when its VS Code globalState snapshot is stale.
export function profileFile(dir: string) {
  const file = new EncryptedFile<ProfileDefaults>(dir, label)
  const data = validateDefaults(file.load() ?? initialDefaults())
  return { data, write: (next: ProfileDefaults) => file.store(validateDefaults(next)) }
}
export function exclude(data: ProfileDefaults, id: string, local: boolean): ProfileDefaults {
  const excluded = data.excluded.filter((x) => x !== id)
  if (local) excluded.push(id)
  return { ...data, excluded }
}
export function optedOut(p: ProjectPolicy, profile: ProfileDefaults, id: string) {
  // v2.1 wrote an empty disabled config for every local start. A disabled
  // config with a pinned repo represents a user's explicit disable instead.
  return profile.excluded.includes(id) || !!p.optedOut || (!p.enabled && !!p.repo && !p.inherited)
}
export function activePolicy(p: ProjectPolicy, profile: ProfileDefaults, id: string) {
  if (!p.enabled || optedOut(p, profile, id)) return false
  if (!p.inherited) return true
  return !!(
    profile.mode === 'on' &&
    profile.authorization &&
    p.repo &&
    sameRepository(p.repo, profile.authorization.repo)
  )
}
export function inheritPolicy(p: ProjectPolicy, profile: ProfileDefaults, id: string) {
  if ((p.enabled && !p.inherited) || optedOut(p, profile, id)) return
  if (profile.mode !== 'on' || !profile.authorization) return
  if (p.repo && !sameRepository(p.repo, profile.authorization.repo))
    throw Error('The project has another pinned witness repository. Review project settings.')
  return profile.authorization
}
