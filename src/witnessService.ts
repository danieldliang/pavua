import * as v from 'vscode'
import { stampFreeTSA } from './timeClient'
import { preparePortable } from './portableWriter'
import { verifyPortable } from './portable'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { generateKeyPairSync, createPrivateKey, type KeyObject } from 'node:crypto'
import { projectId, folderIdentity, isInside } from './storage'
import { fingerprint, sealLine, openLine } from './secure'
import { assertProfile } from './profileKeys'
import { type WitnessFeed, type OpenOptions } from './model'
import { GitHubApi, GitHubLimitError, type GitHubRepo } from './githubApi'
import { receiptCode, sameRepository, validRepository } from './githubWitness'
import { deviceId, digest, streamId, type Checkpoint } from './continuity'
import { Ledger, EncryptedFile } from './witnessLedger'
import { readMarkers, isNote, type Marker } from './timelineNotes'
import { Session } from './session'
import { openSecurity, type SecurityAction, type SecurityView } from './witnessDashboard'
import type { ShareResult } from './historyEngine'

type Config = {
  portable?: boolean
  stamp: string
  enabled: boolean
  owner: string
  repo?: GitHubRepo
  method?: 'oauth' | 'token'
  journals: string[]
}
type Host = {
  current: (f: v.WorkspaceFolder) => Session | undefined
  location: (f: v.WorkspaceFolder) => OpenOptions
  refresh: (f: v.WorkspaceFolder) => void
}
type Project = {
  folder: v.WorkspaceFolder
  slot: string
  config: Config
  ledgers: Map<string, Ledger>
  currentJournal?: string
  device?: KeyObject
  error?: string
  failure?: boolean
  task?: Promise<void>
  timing?: Promise<void>
  timeError?: string
  timeRetry?: number
  timeDelay?: number
  loading?: Promise<void>
  delay: number
  retry: number
}
const iso = (ms?: number) => (ms ? new Date(ms).toISOString() : undefined)
const limited = (error: unknown) =>
  error instanceof Error ? error.message : 'Could not confirm the GitHub checkpoint.'
const getRepoName = (owner: string) => owner + '/pavua-witness'
type Mark = NonNullable<SecurityView['checkpoints']>[number]
export type TimelinePin = Mark & { receipt: string }

export class WitnessService {
  private projects = new Map<string, Project>()
  private timer: NodeJS.Timeout
  private closing = false
  private deviceLock?: Promise<KeyObject>
  private bar = v.window.createStatusBarItem('pavua.witness', v.StatusBarAlignment.Left, 9)
  constructor(
    private context: v.ExtensionContext,
    private host: Host
  ) {
    this.bar.name = 'Pavua · GitHub witness'
    this.bar.command = 'naimov.witnessDashboard'
    this.timer = setInterval(() => this.pulse(), 10000)
    context.subscriptions.push(this.bar, { dispose: () => clearInterval(this.timer) })
  }
  private key(f: v.WorkspaceFolder) {
    return f.uri.toString()
  }
  private slot(f: v.WorkspaceFolder) {
    return 'pavua.witness.v1.' + projectId(f.uri.fsPath)
  }
  private get(f: v.WorkspaceFolder) {
    const key = this.key(f)
    let item = this.projects.get(key)
    if (item && item.config.stamp === folderIdentity(f.uri.fsPath)) return item
    if (item) this.projects.delete(key)
    const slot = this.slot(f)
    const saved = this.context.globalState.get<string>(slot)
    const stamp = folderIdentity(f.uri.fsPath)
    const old: Config | undefined = saved ? JSON.parse(openLine(saved, slot, true)) : undefined
    const config = old?.stamp === stamp ? old : { stamp, enabled: false, owner: fingerprint(), journals: [] }
    if (config.owner !== fingerprint())
      throw Error('Restore the original signing key to use this project’s witness queue.')
    item = { folder: f, slot, config, ledgers: new Map(), delay: 0, retry: 0 }
    this.projects.set(key, item)
    return item
  }
  private async save(p: Project) {
    assertProfile(this.context)
    await this.context.globalState.update(p.slot, sealLine(JSON.stringify(p.config), p.slot))
  }
  private present(p: Project) {
    return (
      v.workspace.isTrusted &&
      !v.env.remoteName &&
      !!v.workspace.workspaceFolders?.some((f) => this.key(f) === this.key(p.folder)) &&
      p.config.stamp === folderIdentity(p.folder.uri.fsPath) &&
      p.config.owner === fingerprint()
    )
  }
  private async device() {
    if (!this.deviceLock) {
      const make = async () => {
        const slot = 'pavua.device.v1.' + digest(v.env.machineId)
        let key = await this.context.secrets.get(slot)
        if (!key) {
          const raw = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' })
          try {
            await this.context.secrets.store(slot, raw.toString('base64'))
          } finally {
            raw.fill(0)
          }
          key = await this.context.secrets.get(slot)
        }
        if (!key) throw Error('Unable to unlock the local device identity.')
        const raw = Buffer.from(key, 'base64')
        try {
          const privateKey = createPrivateKey({ key: raw, format: 'der', type: 'pkcs8' })
          if (privateKey.asymmetricKeyType !== 'ed25519') throw Error('Wrong device key type.')
          return privateKey
        } finally {
          raw.fill(0)
        }
      }
      this.deviceLock = make().catch((err) => {
        this.deviceLock = undefined
        throw err
      })
    }
    return this.deviceLock
  }
  private tokenSlot(p: Project) {
    return p.slot + '.token.' + p.config.repo!.id
  }
  private async credential(p: Project) {
    if (p.config.method === 'token') return this.context.secrets.get(this.tokenSlot(p))
    const session = await v.authentication.getSession('github', ['repo'], { silent: true })
    return session?.accessToken
  }
  private async authorize(p: Project) {
    const choice = await v.window.showQuickPick(
      [
        { label: 'Sign in with VS Code', description: 'GitHub OAuth · repo scope', method: 'oauth' as const },
        {
          label: 'Use a fine-grained GitHub token',
          description: 'One repository · saved in SecretStorage',
          method: 'token' as const,
        },
      ],
      { title: 'Pavua · Authorize GitHub + FreeTSA witnessing', ignoreFocusOut: true }
    )
    if (!choice) return
    let token: string | undefined
    if (choice.method === 'oauth') {
      try {
        token = (await v.authentication.getSession('github', ['repo'], { createIfNone: true })).accessToken
      } catch {
        throw Error('Sign in to GitHub or choose a fine-grained token for witnessing.')
      }
    } else {
      token = await v.window.showInputBox({
        password: true,
        ignoreFocusOut: true,
        title: 'Continuous witnessing · Private pavua-witness repository',
        prompt:
          'Use a fine-grained token with Contents write, Attestations read and Administration read. Pavua will save it in VS Code SecretStorage after confirmation.',
        validateInput: (t) =>
          /^github_pat_[A-Za-z0-9_]{20,250}$/.test(t)
            ? undefined
            : 'Use a fine-grained token, never a recovery key.',
      })
      if (!token) return
    }
    const api = new GitHubApi(token)
    const owner = await api.signedInOwner()
    const name = getRepoName(owner.login)
    const repo = await api.resolve(name)
    if (!repo.private || repo.ownerId !== owner.id || !validRepository(repo.fullName))
      throw Error('A dedicated private pavua-witness repository is required.')
    if (p.config.repo && !sameRepository(repo, p.config.repo))
      throw Error('The GitHub repository identity changed. No checkpoints sent.')
    await api.requireImmutable(repo)
    if (!this.present(p)) return
    const enable = 'Enable for this project'
    const confirm = await v.window.showWarningMessage(
      'Enable GitHub and FreeTSA for ' + p.folder.name + '?',
      {
        modal: true,
        detail: [
          'Private repository · ' + repo.fullName + ' · ID ' + repo.id,
          'GitHub receives opaque record and note commitments, pseudonymous signing keys, record numbers, times, device signatures and session boundaries. No file contents, paths, note text or keystrokes are uploaded.',
          'FreeTSA receives only SHA-256 commitments with random nonces. It can see your IP address and request times. It is a separate, best-effort timestamp service.',
          'Pavua requests both witnesses every five active minutes or 500 edits and at idle, note and session boundaries. Each checkpoint creates a private immutable release. Portable sharing also timestamps a signed digest of the selected export. Recipients see GitHub repository and account details.',
          'Existing history is marked retrospective. Missed checkpoints queue locally and upload after reconnection. This preference persists until you disable it in Security.',
        ].join('\n\n'),
      },
      enable
    )
    if (confirm !== enable || !this.present(p)) return
    const device = await this.device()
    p.config = { ...p.config, enabled: false, portable: true, repo, method: choice.method }
    if (choice.method === 'token') await this.context.secrets.store(this.tokenSlot(p), token)
    else await this.context.secrets.delete(this.tokenSlot(p))
    p.device = device
    p.config.enabled = true
    try {
      await this.save(p)
    } catch (e) {
      p.config.enabled = false
      throw e
    }
    return true
  }
  private ledger(p: Project, journalId: string) {
    const known = p.ledgers.get(journalId)
    if (known && (!p.config.portable || known.portable)) return known
    if (!p.device || !p.config.repo) throw Error('This project needs a signing identity.')
    const dir = path.join(this.context.globalStorageUri.fsPath, 'witness-v1', fingerprint())
    if (v.workspace.workspaceFolders?.some((f) => f.uri.scheme === 'file' && isInside(f.uri.fsPath, dir)))
      throw Error('Keep witness storage outside open workspaces.')
    const ledger =
      known ?? new Ledger(journalId, p.config.repo, p.device, new EncryptedFile(dir, streamId(journalId)))
    if (p.config.portable) ledger.enablePortable(dir)
    p.ledgers.set(journalId, ledger)
    if (!p.config.journals.includes(journalId)) {
      p.config.journals.push(journalId)
      void this.save(p).catch((e) => this.fail(p, e, true))
    }
    return ledger
  }
  private async load(p: Project) {
    if (!p.config.enabled && !p.config.journals.length) return
    if (p.loading) return p.loading
    p.loading = (async () => {
      assertProfile(this.context)
      if (!this.present(p)) throw Error('Project identity changed.')
      p.device = await this.device()
      for (const id of p.config.journals) this.ledger(p, id)
    })()
    try {
      await p.loading
    } finally {
      p.loading = undefined
    }
  }
  private async baseline(p: Project) {
    const session = this.host.current(p.folder)
    const options = session?.options ?? this.host.location(p.folder)
    if (!session && !fs.existsSync(path.join(options.directory, 'private.v1'))) return
    const r = await (session ? session.verify() : Session.inspectStore(options, false))
    if (!r.privacy || !r.receipt || !this.present(p) || !p.config.enabled) return
    const l = this.ledger(p, r.privacy.journalId)
    p.currentJournal = r.privacy.journalId
    l.retrospective({ seq: r.seq, receipt: r.receipt })
    this.notes(p.folder, this.readNotes(p))
  }
  private readNotes(p: Project) {
    const slot = 'history.markers.' + projectId(p.folder.uri.fsPath)
    return readMarkers(this.context.globalState.get(slot, []), slot)
  }
  async prepare(folder: v.WorkspaceFolder, ask = false) {
    try {
      const p = this.get(folder)
      if (
        !p.config.enabled &&
        ask &&
        this.context.extensionMode !== v.ExtensionMode.Test &&
        !process.env.NAIMOV_EXAMPLE_ROOT
      ) {
        const saved = this.context.globalState.get<string>(p.slot)
        if (!saved || JSON.parse(openLine(saved, p.slot, true)).stamp !== p.config.stamp) {
          const answer = await v.window.showInformationMessage(
            'Enable GitHub + FreeTSA witnessing for ' + folder.name + '?',
            {
              modal: true,
              detail:
                'Choose local only to record privately without contacting either service. You can change this project’s choice in Pavua Security at any time.',
            },
            'Set up GitHub witnessing…',
            'Local only'
          )
          if (answer === 'Set up GitHub witnessing…') await this.authorize(p)
          else if (answer === 'Local only') await this.save(p)
        }
      }
      // Restore the retained local queue and receipts even when publication
      // is disabled. startSync uses a separate explicit opt-in guard.
      if (!p.config.enabled && !p.config.journals.length) return
      await this.load(p)
      this.notify(p)
      this.startSync(p)
    } catch (e) {
      const p = this.projects.get(this.key(folder))
      if (p) this.fail(p, e, true)
      void v.window.showWarningMessage(
        'Pavua · Local recording remains available. GitHub witnessing needs attention. ' + limited(e)
      )
    }
  }
  accept(folder: v.WorkspaceFolder, update: WitnessFeed) {
    const p = this.projects.get(this.key(folder))
    if (!p?.config.enabled || p.failure) return
    try {
      const ledger = this.ledger(p, update.journalId)
      p.currentJournal = update.journalId
      const count = ledger.queued
      ledger.accept(update)
      if (update.reason === 'start' || update.reason === 'recovery') this.notes(folder, this.readNotes(p))
      if (ledger.queued !== count || ledger.state.conflict) {
        this.notify(p)
        this.startSync(p)
      }
    } catch (e) {
      this.fail(p, e, true)
    }
  }
  notes(folder: v.WorkspaceFolder, markers: Marker[]) {
    const p = this.projects.get(this.key(folder))
    if (!p?.config.enabled || p.failure) return
    try {
      const ledger = p.currentJournal
        ? p.ledgers.get(p.currentJournal)
        : Array.from(p.ledgers.values()).at(-1)
      if (!ledger) return
      ledger.note(JSON.stringify(markers.filter(isNote)))
      this.notify(p)
      this.startSync(p)
    } catch (e) {
      this.fail(p, e, true)
    }
  }
  share(folder: v.WorkspaceFolder, result: ShareResult): string {
    const p = this.projects.get(this.key(folder))
    if (!p?.config.enabled) return ''
    try {
      if (p.failure) throw Error()
      const ledger = p.ledgers.get(result.journalId)
      if (!ledger || result.fingerprint !== fingerprint())
        return 'This journal is outside the active witness history. No checkpoint was queued.'
      ledger.share(result.shareTag)
      this.notify(p)
      this.startSync(p)
      return 'GitHub checkpoint queued for this exact export. Check Pavua Security for confirmation.'
    } catch {
      return 'GitHub checkpoint unavailable. The local share is saved. Open Pavua Security to retry.'
    }
  }

  portableMode(folder: v.WorkspaceFolder, id: string) {
    const p = this.projects.get(this.key(folder))
    if (!p?.config.portable || !p.config.repo || !p.ledgers.get(id)?.portable) return
    return p.config.enabled ? ('online' as const) : ('cached' as const)
  }
  async packageShare(
    folder: v.WorkspaceFolder,
    result: ShareResult,
    mode: 'online' | 'cached',
    check: () => void
  ) {
    const p = this.get(folder)
    const ledger = p.ledgers.get(result.journalId)
    const repo = p.config.repo
    const valid = () => {
      check()
      assertProfile(this.context)
      if (
        !repo ||
        !ledger?.portable ||
        p.failure ||
        !this.present(p) ||
        p.config.repo !== repo ||
        !p.config.portable ||
        result.fingerprint !== fingerprint() ||
        (mode === 'online' && !p.config.enabled)
      )
        throw Error('Witness settings or identity changed. Reopen the export preview.')
    }
    valid()
    if (!ledger || !repo) throw Error('No portable history for this journal.')
    const online = mode === 'online' && !ledger.state.conflict
    if (online) {
      ledger.freeze(result.through)
      await this.collectProofs(p, ledger)
    }
    valid()
    const points = ledger.evidence(result.through)
    const identity = { repoId: repo.id, ownerId: repo.ownerId, fullName: repo.fullName }
    const writer = preparePortable(result.bytes, points, identity, !!ledger.state.conflict)
    if (online && !ledger.state.conflict) {
      ledger.queueExport(writer.id)
      await this.collectProofs(p, ledger)
    }
    valid()
    const bytes = writer.finish(ledger.evidenceFor(writer.id))
    const { report } = await verifyPortable(bytes, {
      key: result.fingerprint,
      receipt: result.receipt,
      manifest: writer.id,
    })
    valid()
    this.notify(p)
    return { bytes, manifest: writer.id, report }
  }
  private async collectProofs(p: Project, ledger: Ledger) {
    const pending = () => !!(ledger.queued || ledger.remaining)
    if (!pending()) return
    const run = async () => {
      // Coalesce requests already in flight. A new export may have arrived
      // after either provider took its snapshot of pending requests.
      for (
        let i = 0;
        i < 3 && pending() && !p.failure && !this.closing && p.config.enabled && !ledger.state.conflict;
        i++
      ) {
        this.startSync(p)
        if (!p.task && !p.timing) break
        await Promise.allSettled([p.task, p.timing])
      }
    }
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        run(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 23000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  private startTimes(p: Project, force: boolean) {
    if (
      !p.config.portable ||
      p.timing ||
      this.closing ||
      !p.config.enabled ||
      p.failure ||
      !p.device ||
      (!force && Date.now() < (p.timeRetry ?? 0))
    )
      return
    const streams = [...p.ledgers.values()].filter((l) => l.providers.tsa && !l.state.conflict)
    if (!streams.length) return
    const active = () =>
      !this.closing && !p.failure && p.config.enabled && !!p.config.portable && this.present(p)
    const run = async () => {
      assertProfile(this.context)
      for (const stream of streams) await stream.receiveTimes(stampFreeTSA, active)
      p.timeRetry = 0
      p.timeError = undefined
      p.timeDelay = 0
    }
    p.timing = run()
      .catch((e) => {
        p.timeDelay = Math.min(300000, Math.max(15000, (p.timeDelay ?? 0) * 2))
        p.timeRetry = Date.now() + p.timeDelay
        p.timeError = 'FreeTSA · ' + limited(e)
      })
      .finally(() => {
        p.timing = undefined
        this.notify(p)
      })
    this.notify(p)
  }

  private fail(p: Project, e: unknown, permanent = false) {
    p.failure = p.failure || permanent
    p.delay = Math.min(300000, Math.max(15000, p.delay * 2))
    p.retry = e instanceof GitHubLimitError ? Math.max(p.retry, e.retryAt) : Date.now() + p.delay
    p.error = limited(e)
    this.notify(p)
  }
  private pulse() {
    if (this.closing) return
    for (const p of this.projects.values()) {
      if (!p.config.enabled || p.failure || !p.device) continue
      try {
        if (!this.present(p)) continue
        for (const l of p.ledgers.values()) l.tick()
        this.startSync(p)
      } catch (e) {
        this.fail(p, e, true)
      }
    }
  }
  private startSync(p: Project, mode: 'auto' | 'check' | 'reconcile' | 'sync' = 'auto') {
    this.startTimes(p, mode !== 'auto')
    if (p.task) return p.task
    if (!p.config.enabled || !p.device || p.failure) return
    const streams = [...p.ledgers.values()]
    if (
      mode === 'auto' &&
      (Date.now() < p.retry || !streams.some((l) => (l.queued || l.providers.github) && !l.state.conflict))
    )
      return
    if (!streams.length) return
    const valid = () => !this.closing && !p.failure && p.config.enabled && this.present(p)
    const run = async () => {
      if (!valid()) return
      assertProfile(this.context)
      const token = await this.credential(p)
      if (!token) throw Error('GitHub needs sign-in. Use Settings in Security to reconnect.')
      const api = new GitHubApi(token)
      for (const ledger of streams) {
        if (!valid()) return
        if (mode === 'reconcile' && ledger.state.conflict) {
          if (this.host.current(p.folder)) throw Error('Stop recording before reconciling.')
          const proof = await Session.inspectReceipts(this.host.location(p.folder))
          if (!valid()) return
          await ledger.reconcile(api, proof)
        }
        await ledger.flush(api, valid)
        if (valid() && p.config.portable && ledger.providers.github) await ledger.receiveBundles(api, valid)
        if (mode === 'check' && valid() && !ledger.state.conflict) await ledger.audit(api)
      }
      p.delay = 0
      p.retry = 0
      p.error = undefined
    }
    p.task = run()
      .catch((e) => this.fail(p, e))
      .finally(() => {
        p.task = undefined
        this.notify(p)
      })
    this.notify(p)
    return p.task
  }
  private details(p: Project): TimelinePin[] {
    const items: TimelinePin[] = []
    for (const l of p.ledgers.values()) {
      const s = l.state
      const first = Math.max(0, s.history.length - 1000)
      for (const item of s.history.slice(first)) {
        const row: Checkpoint = JSON.parse(item.doc)
        const kind = s.conflict
          ? 'conflict'
          : row.delayed || item.late
            ? 'delayed'
            : item.published
              ? 'anchored'
              : 'commit'
        items.push({
          index: row.index,
          seq: row.seq,
          receipt: row.receipt,
          kind,
          time: item.published ?? iso(row.at),
          label:
            row.kind === 'retro'
              ? 'Earlier records · retrospective'
              : row.kind +
                ' · ' +
                (item.published ? 'GitHub milestone' : 'commit') +
                (row.delayed || item.late ? ' · delayed' : ''),
        })
      }
      for (const [i, row] of s.pending.slice(0, 1000).entries()) {
        items.push({
          index: s.history.length + i + 1,
          seq: row.seq,
          receipt: row.receipt,
          kind: s.conflict ? 'conflict' : 'pending',
          time: iso(row.at),
          label: row.kind + ' · awaiting GitHub',
        })
      }
    }
    return items
  }
  private state(p: Project): SecurityView['state'] {
    if (!p.config.enabled) return 'off'
    if (p.failure) return 'failed'
    const ledgers = [...p.ledgers.values()]
    if (ledgers.some((l) => l.state.conflict)) return 'conflict'
    if (p.error || p.timeError) return 'offline'
    if (p.task || p.timing || ledgers.some((l) => l.queued || l.remaining)) return 'pending'
    return 'connected'
  }
  private view(p: Project): SecurityView {
    const f = p.folder,
      session = this.host.current(f),
      lists = [...p.ledgers.values()]
    const history = lists.flatMap((l) => l.state.history).sort((a, b) => a.committed - b.committed)
    const conflict = lists.find((l) => l.state.conflict)?.state.conflict
    const latest = history.at(-1)
    const milestones = history.filter((it) => it.published)
    const gaps = lists.filter((l) => l.state.conflict).length
    const delayed = history.filter((it) => it.late || it.doc.includes('"delayed":true')).length
    const lastChecked = lists.length ? Math.min(...lists.map((l) => l.state.lastAudit ?? 0)) : 0
    const checked =
      lists.length > 0 &&
      lists.every(
        (l) =>
          !!l.state.lastAudit &&
          l.state.lastAudit >= (l.state.history.at(-1)?.committed ?? 0) &&
          !l.queued &&
          !l.remaining
      )
    const count = lists.reduce((n, l) => n + l.queued, 0)
    const state = this.state(p)
    return {
      state,
      enabled: p.config.enabled,
      portable: !!p.config.portable,
      awaitingGitHub: lists.reduce((n, l) => n + l.providers.github, 0),
      awaitingTSA: lists.reduce((n, l) => n + l.providers.tsa, 0),
      canCopyReceipt: lists.some((l) => l.state.receipts?.length),
      recording: !!session,
      paused: session?.paused,
      idle: lists.every((l) => l.idle),
      repo: p.config.repo?.fullName,
      author: p.config.owner,
      device: p.device && deviceId(p.device),
      queued: count,
      committed: history.length,
      anchored: milestones.length,
      lastMilestone: milestones.at(-1)?.published,
      lastCommit: iso(latest?.committed),
      lastChecked: iso(lastChecked),
      gaps,
      delayed,
      detail:
        conflict ||
        [p.error, p.timeError].filter(Boolean).join(' · ') ||
        (p.task || p.timing
          ? 'Collecting witness evidence…'
          : p.config.enabled
            ? p.config.portable
              ? 'GitHub and FreeTSA proofs are archived locally. Recording continues offline.'
              : 'GitHub only. Open Settings to add FreeTSA and portable evidence.'
            : 'Local recording can continue with GitHub disabled.'),
      continuity: conflict
        ? 'Needs reconciliation'
        : p.error || p.timeError
          ? 'Unverified'
          : checked
            ? 'Checked through last sync'
            : history.length
              ? 'Full check available'
              : 'Awaiting first checkpoint',
      checkpoints: this.details(p)
        .sort((a, b) => (a.time ?? '').localeCompare(b.time ?? ''))
        .slice(-30),
    }
  }
  timeline(f: v.WorkspaceFolder) {
    const item = this.projects.get(this.key(f))
    return item ? { state: this.state(item), markers: this.details(item) } : undefined
  }
  private notify(p: Project) {
    if (this.closing) return
    const projects = [...this.projects.values()].filter((item) => item.config.enabled)
    if (!projects.length) this.bar.hide()
    else {
      const states = projects.map((it) => this.state(it))
      const status = states.includes('conflict')
        ? 'Conflict'
        : states.includes('failed')
          ? 'Needs attention'
          : states.includes('offline')
            ? 'Offline'
            : states.includes('pending')
              ? 'Pending'
              : 'On'
      this.bar.text = '$(shield) Witness · ' + status
      this.bar.tooltip =
        projects.map((it) => it.folder.name + ' · ' + this.state(it)).join('\n') + '\nOpen Pavua Security'
      this.bar.backgroundColor = ['Conflict', 'Needs attention'].includes(status)
        ? new v.ThemeColor('statusBarItem.warningBackground')
        : undefined
      this.bar.show()
    }
    this.host.refresh(p.folder)
  }
  open(folder: v.WorkspaceFolder) {
    const p = this.get(folder)
    openSecurity(
      this.context,
      folder,
      () => this.view(p),
      (id) => this.action(folder, id)
    )
  }
  async action(folder: v.WorkspaceFolder, id: SecurityAction) {
    const p = this.get(folder)
    if (!this.present(p)) throw Error('Reopen this local project.')
    if (id === 'copyReceipt') {
      const items = [...p.ledgers.values()]
        .flatMap((l) => l.state.receipts ?? [])
        .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt))
      if (!items.length) throw Error('No confirmed export receipts yet.')
      const choice = await v.window.showQuickPick(
        items.map((w) => ({ label: w.publishedAt, description: w.repo.fullName, detail: w.tag, w })),
        {
          title: 'Copy GitHub receipt for an exact export',
          placeHolder: 'Match the digest in your saved verification details.',
        }
      )
      if (choice && this.present(p)) {
        await v.env.clipboard.writeText(receiptCode(choice.w))
        void v.window.showInformationMessage(
          'Copied GitHub receipt. Send it separately through a trusted channel.'
        )
      }
      return
    }
    if (id === 'disable') {
      if (!p.config.enabled) return
      if (
        (await v.window.showWarningMessage(
          'Disable external witnessing for ' + folder.name + '?',
          {
            modal: true,
            detail:
              'Queued items remain encrypted and will retry if re-enabled. An in-flight request may finish. Published checkpoints stay on GitHub. Local recording is unchanged.',
          },
          'Disable witnessing'
        )) !== 'Disable witnessing'
      )
        return
      p.config.enabled = false
      await this.save(p)
      if (p.config.method === 'token') await this.context.secrets.delete(this.tokenSlot(p))
      p.timeError = p.error = undefined
      this.notify(p)
      return
    }
    if (id === 'enable' || id === 'settings') {
      await Promise.allSettled([p.task, p.timing])
      if (!(await this.authorize(p))) return
      p.failure = false
      p.error = undefined
      p.retry = 0
      p.timeRetry = 0
      p.timeError = undefined
      try {
        await this.load(p)
        await this.baseline(p)
        this.startSync(p)
      } catch (e) {
        this.fail(p, e, true)
        throw e
      }
      this.notify(p)
      return
    }
    if (!p.config.enabled) return
    if (p.failure) throw Error('Reopen this project to reload the encrypted queue.')
    if (p.task) await p.task
    if (id === 'reconcile') {
      if (this.host.current(folder)) throw Error('Stop recording first.')
      if (
        (await v.window.showWarningMessage(
          'Reconcile the verified common history?',
          {
            modal: true,
            detail:
              'Pavua checks every remote checkpoint against this stopped journal. Both branches are retained. Incompatible edits and missing published records block continuation. A signed recovery record will disclose the divergence.',
          },
          'Reconcile compatible history'
        )) !== 'Reconcile compatible history'
      )
        return
    }
    if (id === 'sync')
      for (const l of p.ledgers.values()) if (!l.queued && !l.remaining && !l.state.conflict) l.manual()
    await this.startSync(p, id)
    if (p.timing) await p.timing
    if (p.timeError) throw Error(p.timeError)
    if (p.error) throw Error(p.error)
  }
  async shutdown() {
    clearInterval(this.timer)
    for (const p of this.projects.values()) if (p.config.enabled && p.device && !p.failure) this.startSync(p)
    await Promise.race([
      Promise.allSettled([...this.projects.values()].flatMap((p) => [p.task, p.timing])),
      new Promise((resolve) => setTimeout(resolve, 1400)),
    ])
    this.closing = true
  }
}
