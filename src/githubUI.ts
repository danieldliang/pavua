import * as v from 'vscode'
import { GitHubApi, type GitHubRepo, type GitHubWitness } from './githubApi'
import { checkTarget, confirmWitness, receiptCode, sameRepository, validRepository } from './githubWitness'
import { fingerprint } from './secure'
import { assertProfile } from './profileKeys'
import {
  reviewContinuity,
  type ContinuityReport,
  type ReviewPolicy,
  type ReviewProof,
} from './reviewContinuity'

type Candidate = { shareTag: string; fingerprint: string; receipt: string; through: number }
const lastDestination = 'witness.github.owner.v1'

function localSession() {
  if (!v.workspace.isTrusted || v.env.remoteName || process.platform !== 'win32')
    throw Error('Open a trusted local Windows workspace to contact GitHub.')
}

async function client(
  publish: boolean,
  fullName: string,
  setup = false,
  review?: { active: () => boolean; transport: typeof fetch }
) {
  localSession()
  const choices = [
    ...(publish || review
      ? []
      : [{ label: 'Public repository', detail: 'Read without signing in.', method: 'public' }]),
    {
      label: 'Use a fine-grained token once',
      method: 'token',
      detail: setup
        ? 'New repository setup requires Repository creation write and Administration write.'
        : publish
          ? 'Limit to this repository. Grant Contents write and Administration read.'
          : 'Limit to this repository. Grant Contents read.',
    },
    {
      label: 'Sign in with VS Code',
      method: 'session',
      detail:
        'GitHub OAuth requests the broader repo scope for private repositories. Only use this if you accept that scope.',
    },
  ]
  const auth = await v.window.showQuickPick(choices, {
    title: 'GitHub · ' + fullName,
    placeHolder: publish ? 'Sign in as the repository owner' : 'Choose access for this one check',
    ignoreFocusOut: true,
  })
  if (!auth || (review && !review.active())) return
  if (auth.method === 'public') return review ? undefined : new GitHubApi()
  if (auth.method === 'token') {
    const token = await v.window.showInputBox({
      title: 'One-time GitHub access · ' + fullName,
      password: true,
      ignoreFocusOut: true,
      prompt:
        'Enter a GitHub fine-grained access token. pavua will not save it. Never enter your recovery key.',
      validateInput: (s) =>
        /^github_pat_[a-zA-Z0-9_]{20,250}$/.test(s) ? undefined : 'Expected a fine-grained GitHub token.',
    })
    if (!token) return
    if (!/^github_pat_[a-zA-Z0-9_]{20,250}$/.test(token)) throw Error('Expected a fine-grained GitHub token.')
    return new GitHubApi(token, review?.transport)
  }
  try {
    const session = await v.authentication.getSession('github', ['repo'], { createIfNone: true })
    return new GitHubApi(session.accessToken, review?.transport)
  } catch {
    throw Error('GitHub sign-in did not finish. Retry or use a fine-grained token.')
  }
}

const progress = <T>(title: string, fn: () => Promise<T>) =>
  v.window.withProgress({ location: v.ProgressLocation.Notification, title }, fn)

export async function checkGitHub(tag: string, active: () => boolean) {
  localSession()
  const input = await v.window.showInputBox({
    title: 'Check this exact share on GitHub',
    prompt:
      'Use a receipt from a trusted source to pin account, repository and release IDs. A link or owner/repo checks the current repository only.',
    placeHolder: 'pavua-gh1:…  or  owner/repository  or  GitHub release link',
    ignoreFocusOut: true,
    validateInput: (value) => {
      try {
        checkTarget(value.trim(), tag)
        return undefined
      } catch (e) {
        return (e as Error).message
      }
    },
  })
  if (!input || !active()) return
  const target = checkTarget(input.trim(), tag)
  const api = await client(false, target.fullName)
  if (!api || !active()) return
  localSession()
  const verified = await progress('Checking the immutable GitHub release…', () =>
    confirmWitness(api, target, tag)
  )
  return { verified, pinned: target.releaseId !== undefined }
}

async function reviewPolicy(active: () => boolean): Promise<ReviewPolicy | undefined> {
  const mode = await v.window.showQuickPick(
    [
      {
        label: 'Standard',
        detail: 'Check signatures, release times, gaps and forks through this export.',
        strict: false,
      },
      {
        label: 'Strict',
        detail: 'Also set limits on active milestone spacing and offline time.',
        strict: true,
      },
    ],
    { title: 'Check continuity · Review policy', ignoreFocusOut: true }
  )
  if (!mode || !active()) return
  if (!mode.strict) return { strict: false, maxMinutes: 35, maxOfflineMinutes: 0 }
  async function minutes(prompt: string, initial: number) {
    const valid = (s: string) =>
      /^\d+(?:\.\d+)?$/.test(s) && Number.isFinite(Number(s) * 60000) && (initial === 0 || Number(s) > 0)
    const input = await v.window.showInputBox({
      title: 'Strict continuity review',
      prompt,
      value: String(initial),
      ignoreFocusOut: true,
      validateInput: (s) =>
        valid(s.trim())
          ? undefined
          : initial === 0
            ? 'Enter zero or more minutes.'
            : 'Enter a positive number of minutes.',
    })
    if (input && active() && valid(input.trim())) return Number(input)
  }
  const maxMinutes = await minutes('Maximum minutes between GitHub milestones during active recording', 35)
  if (maxMinutes === undefined) return
  const maxOfflineMinutes = await minutes('Maximum minutes offline. Zero rejects any marked delay.', 0)
  if (maxOfflineMinutes === undefined) return
  return { strict: true, maxMinutes, maxOfflineMinutes }
}

export async function checkHistory(
  proof: ReviewProof,
  active: () => boolean
): Promise<ContinuityReport | undefined> {
  if (!active()) return
  localSession()
  function parse(input: string) {
    const target = checkTarget(input.trim(), proof.shareTag)
    if (
      !target.fullName.endsWith('/pavua-witness') ||
      (target.releaseId === undefined && input.trim() !== target.fullName)
    )
      throw Error('Enter a trusted receipt or owner/pavua-witness for the private repository.')
    return target
  }
  const input = await v.window.showInputBox({
    title: 'Check continuity · Private GitHub repository',
    prompt:
      'Use a GitHub receipt obtained independently to pin the account, repository and release. A name alone leaves those IDs unconfirmed.',
    placeHolder: 'pavua-gh1:…  or  owner/pavua-witness',
    ignoreFocusOut: true,
    validateInput: (s) => {
      try {
        parse(s)
        return undefined
      } catch (e) {
        return (e as Error).message
      }
    },
  })
  if (!input || !active()) return
  const target = parse(input)
  const policy = await reviewPolicy(active)
  if (!policy || !active()) return
  const controller = new AbortController()
  const transport: typeof fetch = (url, init) => {
    localSession()
    if (!active() || init?.method !== 'GET') throw Error('History check stopped.')
    const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal
    return fetch(url, { ...init, signal })
  }
  const api = await client(false, target.fullName, false, { active, transport })
  if (!api || !active()) return
  return v.window.withProgress(
    {
      location: v.ProgressLocation.Notification,
      title: 'Checking linked GitHub checkpoints…',
      cancellable: true,
    },
    async (_, token): Promise<ContinuityReport | undefined> => {
      const cancel = token.onCancellationRequested(() => controller.abort())
      const stopped = () => token.isCancellationRequested || !active() || controller.signal.aborted
      const timer = setInterval(() => {
        if (stopped()) controller.abort()
      }, 250)
      try {
        if (stopped()) return
        const repo = await api.resolve(target.fullName)
        if (stopped()) return
        if (!repo.private || !repo.fullName.endsWith('/pavua-witness'))
          throw Error('Continuity checks require a private pavua-witness repository.')
        const pinned = target.releaseId !== undefined
        const mismatch = (detail: string): ContinuityReport => ({
          state: 'conflict',
          detail,
          rows: [{ label: 'GitHub identity', value: detail, level: 'fail' }],
        })
        if (pinned && (target.ownerId !== repo.ownerId || target.repoId !== repo.id))
          return mismatch('The GitHub account or repository ID differs from the trusted receipt.')
        // Fail before looking up this stream if any independent identity pin differs.
        const exact = pinned ? await api.verify(repo, proof.shareTag) : undefined
        if (stopped()) return
        if (exact && exact.releaseId !== target.releaseId)
          return mismatch('The GitHub release ID differs from the trusted receipt.')
        const report = await reviewContinuity(
          {
            verify: (r, tag) =>
              exact && tag === proof.shareTag ? Promise.resolve(exact) : api.verify(r, tag),
            checkpointTips: api.checkpointTips.bind(api),
            readCheckpoint: api.readCheckpoint.bind(api),
            readFork: api.readFork.bind(api),
          },
          repo,
          proof,
          policy
        )
        if (stopped()) return
        report.rows.unshift({
          label: 'GitHub identity',
          value:
            repo.fullName +
            (pinned
              ? ' · Account, repository and release IDs match the receipt.'
              : ' · No independent GitHub ID pins.'),
          level: pinned ? 'pass' : policy.strict ? 'fail' : 'warn',
        })
        if (!pinned && report.state === 'verified') {
          report.state = 'partial'
          report.detail =
            'The checkpoints match the current repository. Use a trusted GitHub receipt to confirm its identity.'
        }
        return report
      } catch (e) {
        if (!stopped()) throw e
      } finally {
        clearInterval(timer)
        cancel.dispose()
      }
    }
  )
}

let publishing = false
export async function publishGitHub(context: v.ExtensionContext, share: Candidate) {
  if (publishing) throw Error('A GitHub checkpoint is already in progress.')
  publishing = true
  try {
    const ensureOwner = () => {
      localSession()
      assertProfile(context)
      if (share.fingerprint !== fingerprint())
        throw Error('Only a share signed by this active pavua profile can be witnessed.')
    }
    ensureOwner()
    const previous = context.globalState.get<GitHubRepo>(lastDestination)
    const input = await v.window.showInputBox({
      title: 'Witness a signed export · GitHub.com',
      prompt:
        'Choose a dedicated personal repository with an initial commit and immutable releases enabled. pavua will not change settings.',
      placeHolder: 'owner/pavua-witness',
      value: previous?.fullName,
      ignoreFocusOut: true,
      validateInput: (s) =>
        validRepository(s.trim()) ? undefined : 'Enter the owner and repository name separated by a slash.',
    })
    if (!input) return
    const fullName = input.trim()
    const api = await client(true, fullName)
    if (!api) return
    ensureOwner()
    const repo = await progress('Checking GitHub repository identity…', () => api.resolve(fullName))
    if (previous?.fullName.toLowerCase() === fullName.toLowerCase() && !sameRepository(previous, repo))
      throw Error(
        'GitHub account ID, repository ID or visibility changed. Use a different dedicated repository.'
      )
    const audience = repo.private ? 'Private · reviewers need access' : 'PUBLIC · visible to everyone'
    const action = repo.private ? 'Publish private checkpoint' : 'Publish PUBLIC checkpoint'
    const consent = await v.window.showWarningMessage(
      'Create a lasting GitHub checkpoint?',
      {
        modal: true,
        detail: [
          repo.fullName + ' · ' + audience,
          'Signed through #' + share.through + ' · signer ' + share.fingerprint.slice(0, 16) + '…',
          'GitHub will receive a digest of the exact export as a release tag. GitHub records your account and publication time. Repository watchers and workflows may be notified.',
          'No source files, paths, notes, encryption keys or share contents are uploaded. The tag is locked and its name cannot be reused even if deleted.',
          share.shareTag,
        ].join('\n\n'),
      },
      action
    )
    if (consent !== action) return
    ensureOwner()
    const witness = await progress('Publishing and reading back the GitHub checkpoint…', () =>
      api.publish(repo, share.shareTag)
    )
    await context.globalState.update(lastDestination, witness.repo)
    await showReceipt(share, witness)
  } finally {
    publishing = false
  }
}

async function showReceipt(share: Candidate, witness: GitHubWitness) {
  const code = receiptCode(witness)
  const bundle = [
    'pavua · through #' + share.through,
    'Signer fingerprint',
    share.fingerprint,
    'Endpoint receipt',
    share.receipt,
    'GitHub receipt',
    code,
    witness.url,
    'GitHub publication time',
    witness.publishedAt,
  ].join('\n')
  const action = await v.window.showInformationMessage(
    'GitHub checkpoint verified',
    {
      modal: true,
      detail: [
        witness.repo.fullName + ' · ' + witness.publishedAt,
        'The immutable tag matches this exact export. Share this GitHub receipt separately. Reviewers can use Check export in the shared history viewer.',
        'If continuous witnessing was enabled in this private repository, reviewers with access can also use Check continuity.',
        'This time belongs to the release. It cannot establish edit times or who typed the changes.',
        code,
      ].join('\n\n'),
    },
    'Copy GitHub receipt',
    'Copy all verification details',
    'Done'
  )
  if (action === 'Copy GitHub receipt' || action === 'Copy all verification details')
    await v.env.clipboard.writeText(action === 'Copy GitHub receipt' ? code : bundle)
}

// Provisioning is separate from witnessing. It can only initialize a fresh
// repository, never enable immutability on an existing source repository.
export async function setupGitHub(context: v.ExtensionContext) {
  localSession()
  const choice = await v.window.showQuickPick(
    [
      {
        label: 'Private witness repository',
        detail: 'Live checks require access. Recipients can verify portable proofs offline.',
        private: true,
      },
      {
        label: 'Public witness repository',
        detail: 'Anyone can see the tags, GitHub account and publication times.',
        private: false,
      },
    ],
    {
      title: 'Create a dedicated pavua-witness repository',
      placeHolder: 'Skip setup if you already have a repository with immutable releases.',
    }
  )
  if (!choice) return
  const api = await client(true, 'Create pavua-witness', true)
  if (!api) return
  localSession()
  const owner = await progress('Checking the signed-in GitHub account…', () => api.signedInOwner())
  const name = owner.login + '/pavua-witness'
  const confirm = choice.private ? 'Create private repository' : 'Create PUBLIC repository'
  const answer = await v.window.showWarningMessage(
    'Create ' + name + ' on GitHub?',
    {
      modal: true,
      detail: [
        choice.private ? 'Private repository' : 'Public repository visible to everyone',
        'GitHub will initialize a new repository with a README. pavua will enable release immutability there and remember the destination. Existing repositories will stay unchanged.',
        choice.private
          ? 'Setup publishes no history. Continuous witnessing requires separate opt-in and then publishes signed checkpoints automatically. Each manual export still requires confirmation.'
          : 'Setup publishes no history. Public repositories support individually confirmed exports only. Continuous witnessing requires a private repository.',
      ].join('\n\n'),
    },
    confirm
  )
  if (answer !== confirm) return
  localSession()
  const repo = await progress('Creating and checking the witness repository…', () =>
    api.createWitnessRepo(owner, choice.private)
  )
  await context.globalState.update(lastDestination, repo)
  void v.window.showInformationMessage(
    'pavua · ' + repo.fullName + ' is ready. Choose Witness on GitHub after saving a signed share.'
  )
}
