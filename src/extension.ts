import { privatePart, previous } from './compat'
import { seedExample } from './playground'
import { encodeMarkers, type TimelineNote } from './timelineNotes'
import { registerShareViewer } from './shareUI'
import { unlockProfile, assertProfile, keyCommands, remindBackup } from './profileKeys'
import { setSecret } from './secure'
import * as v from 'vscode'
import { WitnessService } from './witnessService'
import { HistoryBrowser } from './browser'
import { openVault } from './vaultUI'
import { migrateVault } from './vault'
import { anchorFile } from './chain'
import { existsSync } from 'node:fs'
import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { commands } from './commands'
import { describeIntent, exclude, type Activity, type SelectionFrame } from './model'
import { Session } from './session'
import type { OpenOptions, CaptureMode } from './model'
import {
  activeOptions,
  centralBase,
  centralOptions,
  canonical,
  folderIdentity,
  checkStore,
  initialLocations,
  missingPreferredBase,
  isInside,
  optionsFor,
  projectId,
  unavailable,
  validateBase,
  type Locations,
} from './storage'
type History = Pick<Session, 'options' | 'verify' | 'replay'>

type Route = { session: Session; name: string }
type Fields = Record<string, unknown>
const loose = '<outside-workspaces>'
const now = () => Date.now()
const key = (uri: v.Uri) => uri.toString()
const position = (p: v.Position): [number, number] => [p.line, p.character]
const ranges = (rs: readonly v.Range[]) => rs.map((r) => [position(r.start), position(r.end)])
const selections = (e: v.TextEditor): SelectionFrame[] =>
  e.selections.map((s) => ({ anchor: position(s.anchor), active: position(s.active) }))
const warn = (message: string) => {
  void v.window.showWarningMessage('pavua · ' + message)
}
const failure = (e: Error) => {
  void v.window.showErrorMessage('pavua · ' + e.message)
}
const notify = (s: Session, kind: string, fields?: Fields) => s.queue({ kind, fields, time: now() })
const nameOf = (s: Session) => (s.options.project ? path.basename(s.options.project) : 'loose buffers')
const toActivity = (r: Route, kind: string, fields?: Fields, text?: string): Activity => ({
  kind,
  fields,
  path: r.name,
  text,
  time: now(),
})
function details(doc: v.TextDocument) {
  return {
    version: doc.version,
    language: doc.languageId,
    encoding: doc.encoding,
    eol: doc.eol,
    dirty: doc.isDirty,
  }
}

class Capture {
  private readonly witness: WitnessService
  readonly browser: HistoryBrowser
  readonly sessions = new Map<string, Session>()
  private readonly starting = new Set<string>()
  busy() {
    return !!(this.sessions.size || this.starting.size || this.switching.size)
  }
  private readonly bar = v.window.createStatusBarItem('pavua.status', v.StatusBarAlignment.Left, 1000)
  private readonly local = process.env.LOCALAPPDATA!
  private readonly checkpoints = path.join(this.local, 'pavua', 'checkpoints', 'vscode')
  private readonly externalStores = new Set<string>()
  private readonly userStore = (path.resolve(this.local, 'pavua') + path.sep).toLowerCase()
  private readonly opened = new Map<string, Route>()
  private readonly cells = new Map<string, v.Uri>()
  private readonly intent = new Map<
    string,
    { name: string; expires: number; selection: SelectionFrame[]; version: number }
  >()
  private readonly recentlyTyped = new Map<string, number>()
  private readonly external = new Map<string, number>()
  private readonly saving = new Map<string, number>()
  private readonly idle = new Map<string, NodeJS.Timeout>()
  private readonly scroll = new Map<v.TextEditor, NodeJS.Timeout>()
  private readonly lastSelection = new Map<string, SelectionFrame[]>()
  private readonly watch = new Map<Session, v.Disposable>()
  // VS Code can open the destination and update its tab before onDidRenameFiles.
  private readonly moving = new Map<string, { old: Route; expires: number }>()
  private readonly moved = new Map<string, number>()
  private readonly terminal = new Map<v.Terminal, { session: Session; id: string }>()
  private readonly executions = new Map<
    v.TerminalShellExecution,
    { session: Session; id: string; record: boolean; terminal: v.Terminal }
  >()
  private armed?: { session: Session; terminal: v.Terminal }
  private readonly burst: { item: Activity; session: Session; doc: string }[] = []
  private status?: boolean
  private hasSession?: boolean
  private typeRegistration?: v.Disposable
  private readonly degraded = new WeakSet<Session>()
  private warnedAboutType = false
  private defaultTypeAvailable = false

  private quitting = false
  private switching = new Set<string>()
  private readonly identities = new WeakMap<Session, string>()
  private nextCheck = new WeakMap<Session, number>()
  private retryTimer: NodeJS.Timeout
  constructor(private readonly context: v.ExtensionContext) {
    this.witness = new WitnessService(context, {
      current: (f) => this.sessions.get(key(f.uri)),
      location: (f) => activeOptions(f.uri.fsPath, this.checkpoints, this.preferences(f).config),
      refresh: (f) => this.browser?.witnessChanged(f.uri),
    })
    this.browser = new HistoryBrowser(context, {
      witness: this.witness,
      status: (f) => {
        const current = this.sessions.get(key(f.uri))
        const mode = current?.options.capture ?? this.mode(f)
        return {
          active: !!current,
          paused: current?.paused,
          issue: current?.switching ? 'Switching storage · buffering editor activity' : current?.issue,
          switching: current?.switching,
          mode: mode === 'editor' ? 'Editor only' : mode === 'disk' ? 'Filesystem only' : 'Editor + files',
        }
      },
      start: async (f) => {
        await this.enable(f)
      },
      stop: async (f) => {
        await this.stopFolder(f)
      },
      storage: (f) => this.dashboard(f),
    })
    this.bar.name = 'pavua Edit History'
    for (const id of context.globalState.keys())
      if (id.startsWith('storage.')) {
        for (const base of context.globalState.get<Locations>(id)?.known ?? []) this.skipStore(base, id)
      }
    this.bar.command = 'pavua.manage'
    context.subscriptions.push(this.bar, { dispose: () => this.releaseType() })
    this.render()
    this.listeners()
    this.commands()
    this.retryTimer = setInterval(() => this.reconnect(), 2500)
    const resume = () => {
      for (const f of v.workspace.workspaceFolders ?? []) void this.autoStart(f).catch(failure)
    }
    context.subscriptions.push(
      { dispose: () => clearInterval(this.retryTimer) },
      v.workspace.onDidGrantWorkspaceTrust(resume)
    )
    if (v.workspace.isTrusted) resume()
  }

  private async selected(uri?: v.Uri) {
    const selected = uri ?? v.window.activeTextEditor?.document.uri
    const folders = v.workspace.workspaceFolders ?? []
    if (!folders.length) throw Error('Open a trusted local project first.')
    return (
      (selected && v.workspace.getWorkspaceFolder(selected)) ??
      (folders.length === 1 ? folders[0] : v.window.showWorkspaceFolderPick())
    )
  }
  private mode(folder: v.WorkspaceFolder) {
    return this.context.globalState.get<CaptureMode>('sources.' + key(folder.uri), 'both')
  }
  private identity(folder: v.WorkspaceFolder) {
    const root = folder.uri.fsPath
    if (
      !v.workspace.isTrusted ||
      v.env.remoteName ||
      folder.uri.scheme !== 'file' ||
      process.platform !== 'win32'
    )
      throw Error('Select a trusted local Windows project.')
    if (
      path.dirname(root) === root ||
      root.split(/[\\/]/).some((part) => privatePart(part)) ||
      isInside(path.join(this.local, previous), root) ||
      isInside(root, path.join(this.local, previous)) ||
      isInside(path.join(this.local, 'pavua'), root) ||
      isInside(root, path.join(this.local, 'pavua'))
    )
      throw Error('Choose a physical project folder outside history storage.')
    return folderIdentity(root)
  }
  private async enable(folder: v.WorkspaceFolder) {
    const stamp = this.identity(folder)
    // Only an explicit, first-time start may offer a different destination.
    // Never redirect a previous history, an automatic start or a reconnect.
    if (this.freshLocation(folder) && !(await this.hasRecordingSpace(this.local))) {
      if (!(await this.saveLocation(folder, '', stamp))) return
    }
    if (this.identity(folder) !== stamp) throw Error('The project folder was replaced. Start again.')
    const s = await this.start(folder)
    try {
      await this.context.globalState.update('enabled.' + key(folder.uri), stamp)
    } catch (err) {
      await this.stop(s)
      throw err
    }
  }
  private async autoStart(folder: v.WorkspaceFolder) {
    if (v.workspace.isTrusted && folder.uri.scheme === 'file' && !v.env.remoteName)
      await this.witness.prepare(folder)
    const id = key(folder.uri)
    const expected = this.context.globalState.get<string>('enabled.' + id)
    if (
      !expected ||
      !v.workspace.isTrusted ||
      this.sessions.has(id) ||
      this.starting.has(id) ||
      this.quitting ||
      v.env.remoteName
    )
      return
    if (this.identity(folder) !== expected) {
      await this.context.globalState.update('enabled.' + id, undefined)
      warn(folder.name + ' was replaced. Start recording explicitly to enable this folder.')
      return
    }
    await this.start(folder, false, undefined, true)
  }
  private async stopFolder(folder: v.WorkspaceFolder) {
    this.switching.delete(key(folder.uri))
    const s = this.sessions.get(key(folder.uri))
    if (s) await this.stop(s)
    else await this.context.globalState.update('enabled.' + key(folder.uri), undefined)
  }
  private async dashboard(folder: v.WorkspaceFolder) {
    this.preferences(folder)
    await openVault(this.context, folder, {
      busy: () =>
        this.sessions.has(key(folder.uri)) ||
        this.starting.has(key(folder.uri)) ||
        this.switching.has(key(folder.uri)),
      configure: (base?: string, automatic = true) => this.configure(folder, base, automatic),
    })
  }
  private async pickMode() {
    const f = await this.selected()
    if (!f) return
    if (this.sessions.has(key(f.uri)) || this.starting.has(key(f.uri)))
      throw Error('Stop recording before changing the sources.')
    const choice = await v.window.showQuickPick(
      [
        { label: 'Editor + filesystem', description: 'Recommended', mode: 'both' },
        { label: 'Editor only', description: 'Skip the project scan', mode: 'editor' },
        { label: 'Filesystem only', description: 'Record disk content without editor events', mode: 'disk' },
      ],
      { title: 'Recording sources · ' + f.name, placeHolder: 'Saved for this project until changed' }
    )
    if (choice) {
      await this.context.globalState.update('sources.' + key(f.uri), choice.mode)
      this.render()
    }
  }
  private hold(s: Session) {
    this.cancelTerminal(s)
    s.hold()
    if (s.editor)
      for (const doc of v.workspace.textDocuments) {
        const route = this.opened.get(key(doc.uri))
        if (route?.session === s) s.queue(toActivity(route, 'open', details(doc), doc.getText()))
      }
    this.render()
  }
  private reconnect() {
    if (this.quitting || !v.workspace.isTrusted) return
    for (const f of v.workspace.workspaceFolders ?? []) {
      const id = key(f.uri)
      const s = this.sessions.get(id)
      if (
        !s ||
        s.options.storage?.kind !== 'fallback' ||
        s.paused ||
        this.switching.has(id) ||
        this.starting.has(id) ||
        (this.nextCheck.get(s) ?? 0) > now()
      )
        continue
      this.switching.add(id)
      void (async () => {
        const allowed = () =>
          !this.quitting &&
          this.sessions.get(id) === s &&
          this.switching.has(id) &&
          v.workspace.isTrusted &&
          v.workspace.workspaceFolders?.some((g) => key(g.uri) === id)
        try {
          const config = this.preferences(f).config
          if (!config?.selected || unavailable(config.selected)) return
          if (this.identity(f) !== this.identities.get(s)) {
            await this.stop(s)
            warn('The project folder was replaced. Recording stopped.')
            return
          }
          const target = activeOptions(f.uri.fsPath, this.checkpoints, config)
          if (target.storage?.kind !== 'external')
            throw Error('Reconnect the original storage folder or choose a new location.')
          if (existsSync(path.join(target.directory, 'owner.json')) || existsSync(anchorFile(target))) {
            checkStore(target, 'read')
            if (!existsSync(path.join(target.directory, 'writer.lock')) && existsSync(anchorFile(target)))
              await Session.inspectStore(target, true)
          }
          if (!allowed() || s.paused) return
          this.hold(s)
          await s.close()
          if (!allowed()) return
          const next = await this.start(f, false, s)
          if (next.options.storage?.kind === 'fallback') this.nextCheck.set(next, now() + 60000)
          else
            void v.window.showInformationMessage(
              'pavua · Reconnected and verified pending history for ' + f.name + '.'
            )
        } catch (e) {
          if (!allowed()) return
          try {
            const current = s.switching ? await this.start(f, true, s) : s
            this.nextCheck.set(current, now() + 60000)
            warn('Reconnection deferred. Continuing in device storage. ' + (e as Error).message)
          } catch (err) {
            this.drop(s)
            failure(err as Error)
          }
        } finally {
          this.switching.delete(id)
        }
      })()
    }
  }

  private releaseType() {
    this.typeRegistration?.dispose()
    this.typeRegistration = undefined
  }

  private forward(editor: v.TextEditor, name: string, original: string, ...args: unknown[]) {
    // A busy extension host can deliver the edit after the nominal 50 ms window.
    // Require the next version, with a short upper bound even if the command stalls.
    const id = key(editor.document.uri)
    const marker = {
      name,
      expires: now() + 250,
      selection: selections(editor),
      version: editor.document.version,
    }
    this.intent.set(id, marker)
    const call = v.commands.executeCommand(original, ...args)
    void call.then(
      () => {
        marker.expires = Math.min(marker.expires, now() + 50)
      },
      () => {
        if (this.intent.get(id) === marker) this.intent.delete(id)
      }
    )
    return call
  }

  private updateTyping(s?: Session) {
    if (!s || !v.workspace.getConfiguration('pavua').get('shortcuts.typed')) {
      this.releaseType()
      return
    }
    if (this.typeRegistration || this.degraded.has(s)) return
    try {
      if (!this.defaultTypeAvailable) throw Error('Missing default:type command')
      // Use only a time-scoped intent marker. Command arguments are forwarded
      // unchanged, never inspected or retained. Edits come from document events.
      this.typeRegistration = v.commands.registerCommand('type', (...args: unknown[]) => {
        const editor = v.window.activeTextEditor
        if (editor && this.route(editor.document.uri))
          return this.forward(editor, 'typed', 'default:type', ...args)
        return v.commands.executeCommand('default:type', ...args)
      })
    } catch {
      this.degraded.add(s)
      notify(s, 'intent_capture_degraded', {
        reason: this.defaultTypeAvailable ? 'type_in_use' : 'default_type_unavailable',
      })
      if (!this.warnedAboutType) {
        this.warnedAboutType = true
        warn('Typing intent is unavailable. pavua will infer typing from document changes.')
      }
    }
  }

  private render() {
    const all = [...this.sessions.values()]
    const active = all.filter((s) => !s.paused)
    const terminal = this.armed || [...this.executions.values()].find((ex) => ex.record)
    const doc = v.window.activeTextEditor?.document
    const session = doc && this.route(doc.uri)?.session
    this.updateTyping(session)
    this.bar.text =
      (active.length
        ? '$(record) pavua · Recording · ' + active.map(nameOf).join(', ')
        : all.length
          ? '$(debug-pause) pavua · Paused'
          : '$(history) pavua · Off') +
      (active.some((s) => s.options.storage?.kind === 'fallback')
        ? ' · LOCAL FALLBACK'
        : active.some(
              (s) => s.options.storage?.base && canonical(s.options.storage.base) !== canonical(this.local)
            )
          ? ' · external'
          : '') +
      (terminal ? ' · $(terminal) OUTPUT' : '') +
      (session && this.degraded.has(session) ? ' · inferred typing' : '')
    this.bar.backgroundColor = active.length ? new v.ThemeColor('statusBarItem.warningBackground') : undefined
    this.bar.tooltip = all.length
      ? all
          .map(
            (s) =>
              (s.paused ? 'Paused · ' : 'Recording · ') +
              (s.options.project ?? 'Untitled and loose files') +
              ' → ' +
              s.options.directory
          )
          .join('\n') + '\nClick to manage'
      : 'Browse or start local edit history'
    if (active.some((s) => s.switching)) this.bar.text += ' · $(sync~spin) Switching storage'
    const issue = active.find((s) => s.issue)
    if (issue) {
      this.bar.text += ' · $(warning) Degraded'
      this.bar.tooltip += '\n' + issue.issue
      this.bar.backgroundColor = new v.ThemeColor('statusBarItem.errorBackground')
    }
    this.browser.recording()
    this.bar.show()
    // Stop must stay available while paused, in filesystem-only mode and outside an editor.
    // The shortcut context below applies only to the currently routed editor.
    const hasSession = all.length > 0
    if (hasSession !== this.hasSession) {
      this.hasSession = hasSession
      void v.commands.executeCommand('setContext', 'pavua.hasSession', hasSession)
    }
    const enabled = !!session
    if (enabled !== this.status) {
      this.status = enabled
      void v.commands.executeCommand('setContext', 'pavua.recording', enabled)
    }
  }

  private route(uri: v.Uri, includePaused = false): Route | undefined {
    if (!this.sessions.size || !v.workspace.isTrusted) return
    const cell = this.cells.get(key(uri))
    if (cell) {
      const owner = this.route(cell, includePaused)
      if (owner) return { session: owner.session, name: owner.name + '#cell-' + uri.fragment }
      return
    }
    if (!['file', 'untitled'].includes(uri.scheme)) return
    if (uri.scheme === 'file') {
      const filename = uri.fsPath.toLowerCase()
      if (
        filename.startsWith(this.userStore) ||
        filename.startsWith((path.join(this.local, previous) + path.sep).toLowerCase())
      )
        return
      for (const prefix of this.externalStores) if (filename.startsWith(prefix)) return
    }
    const folder = uri.scheme === 'file' ? v.workspace.getWorkspaceFolder(uri) : undefined
    const session = this.sessions.get(folder ? key(folder.uri) : loose)
    if (!session || !session.editor || (!includePaused && session.paused)) return
    if (!folder) {
      if (uri.scheme === 'file' && exclude(uri.fsPath.slice(path.parse(uri.fsPath).root.length))) return
      return { session, name: uri.scheme === 'file' ? uri.fsPath.replaceAll('\\', '/') : uri.toString() }
    }
    const name = path.relative(folder.uri.fsPath, uri.fsPath).replaceAll('\\', '/')
    if (exclude(name)) return
    const pending = this.moving.get(key(uri))
    if (pending && pending.expires >= now() && pending.old.session === session) return pending.old
    return { session, name }
  }

  private event(uri: v.Uri, kind: string, fields?: Fields) {
    const r = this.route(uri)
    if (r) r.session.queue(toActivity(r, kind, fields))
  }

  private open(d: v.TextDocument) {
    const r = this.route(d.uri)
    if (!r || this.opened.has(key(d.uri))) return
    this.opened.set(key(d.uri), r)
    r.session.queue(toActivity(r, 'open', details(d), d.getText()))
  }

  private finish(d: v.TextDocument, kind: 'close' | 'save' | 'doc_checkpoint', reason: string) {
    const id = key(d.uri)
    clearTimeout(this.idle.get(id))
    this.idle.delete(id)
    const route = this.opened.get(id)
    if (route) route.session.queue(toActivity(route, kind, { ...details(d), reason }, d.getText()))
    if (kind === 'close') {
      this.opened.delete(id)
      this.lastSelection.delete(id)
      this.recentlyTyped.delete(id)
      this.intent.delete(id)
      this.external.delete(id)
    }
  }

  private changed(e: v.TextDocumentChangeEvent) {
    const d = e.document,
      id = key(d.uri)
    const r = this.route(d.uri)
    if (!r) return
    if (!this.opened.has(id)) {
      r.session.queue(toActivity(r, 'gap', { reason: 'observed_after_open' }))
      this.open(d)
      return
    }
    if (!e.contentChanges.length) {
      this.event(d.uri, 'document_state', details(d))
      return
    }
    const changes = e.contentChanges.map((c) => ({
      line: c.range.start.line,
      column: c.range.start.character,
      end_line: c.range.end.line,
      end_column: c.range.end.character,
      rangeOffset: c.rangeOffset,
      rangeLength: c.rangeLength,
      text: c.text,
    }))
    const time = now()
    const pending = this.intent.get(id)
    const cmd = pending && pending.expires >= time && pending.version + 1 === d.version ? pending : undefined
    this.intent.delete(id)
    const before = cmd?.selection ?? this.lastSelection.get(id)
    const classification = describeIntent(changes, {
      command: cmd?.name,
      reason: e.reason,
      selections: before,
      external: !d.isDirty && time - (this.external.get(id) ?? 0) < 500,
      formatting: time - (this.saving.get(id) ?? 0) < 500,
      recentTyping: time - (this.recentlyTyped.get(id) ?? 0) < 250,
    })
    if (classification.intent === 'typed') this.recentlyTyped.set(id, time)
    const item: Activity = {
      kind: 'edit',
      path: r.name,
      time,
      changes,
      fields: {
        ...details(d),
        ...classification,
        reason: e.reason ?? null,
        selections: before,
      },
    }
    // Keep event order while allowing inference across a single synchronous burst.
    if (!this.burst.length)
      setImmediate(() => {
        this.burst.length = 0
      })
    const multiple = this.burst.some((b) => b.session === r.session && b.doc !== id)
    this.burst.push({ item, session: r.session, doc: id })
    if (multiple)
      for (const b of this.burst)
        if (b.session === r.session && b.item.fields?.intent_source === 'heuristic' && !b.item.fields.reason)
          Object.assign(b.item.fields, describeIntent(b.item.changes!, { multiFile: true }))
    r.session.queue(item)
    clearTimeout(this.idle.get(id))
    this.idle.set(
      id,
      setTimeout(() => {
        if (!d.isClosed) this.finish(d, 'doc_checkpoint', 'idle')
      }, 1000)
    )
  }

  private editorSelection(editor: v.TextEditor, source?: number) {
    if (!this.route(editor.document.uri)) return
    const all = selections(editor)
    this.lastSelection.set(key(editor.document.uri), all)
    this.event(editor.document.uri, 'selection', {
      selections: all,
      source: source ?? null,
      column: editor.viewColumn,
    })
  }

  private inventory(target?: Session) {
    const active = target ? [target] : [...this.sessions.values()]
    if (!active.length) return
    const list = v.extensions.all.map((ext) => ({
      id: ext.id,
      active: ext.isActive,
      version: String(ext.packageJSON.version),
    }))
    for (const s of active) notify(s, 'extension_inventory', { extensions: list })
  }

  private registerCells(book: v.NotebookDocument) {
    if (!this.route(book.uri)) return
    for (const cell of book.getCells()) {
      this.cells.set(key(cell.document.uri), book.uri)
      this.open(cell.document)
    }
  }

  private initial(s: Session) {
    for (const book of v.workspace.notebookDocuments) this.registerCells(book)
    for (const d of v.workspace.textDocuments) if (this.route(d.uri)?.session === s) this.open(d)
    for (const e of v.window.visibleTextEditors)
      if (this.route(e.document.uri)?.session === s) this.editorSelection(e)
    this.inventory(s)
    notify(s, 'window_focus', { focused: v.window.state.focused })
  }

  private watchFolder(folder: v.WorkspaceFolder, s: Session) {
    const w = v.workspace.createFileSystemWatcher(new v.RelativePattern(folder, '**/*'))
    const log = (uri: v.Uri, action: string) => {
      if (this.route(uri)?.session !== s) return
      const expiry = this.moved.get(key(uri))
      if (expiry && expiry > now() && action !== 'created') return
      this.moved.delete(key(uri))
      if (this.opened.has(key(uri))) this.external.set(key(uri), now())
      if (s.options.capture === 'editor') this.event(uri, 'filesystem', { action })
    }
    this.watch.set(
      s,
      v.Disposable.from(
        w,
        w.onDidChange((u) => log(u, 'changed')),
        w.onDidCreate((u) => log(u, 'created')),
        w.onDidDelete((u) => log(u, 'deleted'))
      )
    )
  }

  private skipStore(base: string, slot: string) {
    const project = slot.slice('storage.'.length, 'storage.'.length + 24)
    this.externalStores.add((path.join(base, previous, project) + path.sep).toLowerCase())
    this.externalStores.add((path.join(base, 'pavua', project) + path.sep).toLowerCase())
  }
  private stores = new Map<string, Locations>()
  private async remember(slot: string, config: Locations) {
    await this.context.globalState.update(slot, config)
    this.stores.set(slot, config)
  }
  private preferences(folder: v.WorkspaceFolder) {
    if (
      !v.workspace.isTrusted ||
      v.env.remoteName ||
      folder.uri.scheme !== 'file' ||
      process.platform !== 'win32'
    )
      throw Error('Choose a trusted local Windows workspace.')
    const slot = 'storage.' + projectId(folder.uri.fsPath)
    return {
      slot,
      config: structuredClone(
        this.stores.get(slot) ?? this.context.globalState.get<Locations>(slot, initialLocations())
      ),
    }
  }
  async configure(folder: v.WorkspaceFolder, base?: string, automaticFallback = false) {
    if (this.sessions.has(key(folder.uri)) || this.starting.has(key(folder.uri)))
      throw Error('Stop history before changing its location.')
    const { slot, config } = this.preferences(folder)
    const selected =
      base && canonical(base) !== canonical(centralBase(this.checkpoints))
        ? validateBase(folder.uri.fsPath, base)
        : undefined
    if (selected) {
      const chosen = optionsFor(folder.uri.fsPath, this.checkpoints, config, selected)
      for (const root of v.workspace.workspaceFolders ?? []) {
        if (root.uri.scheme === 'file' && isInside(root.uri.fsPath, chosen.directory))
          throw Error('Choose storage outside all open workspace folders.')
      }
      if (!config.known.some((x) => canonical(x) === canonical(selected))) config.known.push(selected)
      this.skipStore(selected, slot)
    }
    await this.remember(slot, {
      ...config,
      selected,
      selectedIdentity: selected ? folderIdentity(selected) : undefined,
      automaticFallback: !!selected && automaticFallback,
    })
  }
  private async chooseLocation(uri?: v.Uri) {
    const folders = v.workspace.workspaceFolders
    if (!folders?.length) throw Error('Open a trusted project first.')
    const folder = await this.selected(uri)
    if (!folder) return
    const { config } = this.preferences(folder)
    const option = await v.window.showQuickPick(
      [
        { label: 'Use device storage', description: path.join(this.local, 'pavua'), base: undefined },
        { label: 'Choose another parent folder…', description: 'External or local drive', base: '' },
        ...config.known.map((base) => ({ label: 'Use previous location', description: base, base })),
      ],
      { title: 'History location for ' + folder.name, placeHolder: 'Existing histories stay where they are.' }
    )
    if (!option) return
    await this.saveLocation(folder, option.base)
  }
  private freshLocation(folder: v.WorkspaceFolder) {
    const { slot, config } = this.preferences(folder)
    if (this.stores.has(slot) || this.context.globalState.get(slot) !== undefined) return false
    const device = centralOptions(folder.uri.fsPath, this.checkpoints, config)
    return (
      !existsSync(path.dirname(device.directory)) &&
      !existsSync(anchorFile(device)) &&
      !existsSync(path.join(folder.uri.fsPath, '.pavua'))
    )
  }
  private async hasRecordingSpace(base: string) {
    const { bavail, bsize } = await fs.statfs(base)
    return bavail * bsize >= 2 * 1024 ** 3
  }
  private async saveLocation(folder: v.WorkspaceFolder, base?: string, firstStartStamp?: string) {
    const { config } = this.preferences(folder)
    if (base === '') {
      const selected = await v.window.showOpenDialog({
        title: firstStartStamp
          ? 'Under 2 GiB free on this device. Choose another drive for ' + folder.name + ' history'
          : 'Choose a history parent folder',
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        openLabel: 'Choose history parent',
      })
      if (!selected?.length) return
      if (selected[0].scheme !== 'file') throw Error('Only local drive folders are supported.')
      base = selected[0].fsPath
      if (firstStartStamp && !(await this.hasRecordingSpace(validateBase(folder.uri.fsPath, base))))
        throw Error('Choose a history location with at least 2 GiB free before recording.')
    }
    let automatic = false
    if (base) {
      const choice = await v.window.showQuickPick(
        [
          {
            label: 'Use local storage until the drive returns',
            detail: firstStartStamp
              ? 'Local fallback requires at least 2 GiB free on this device. Otherwise recording stops.'
              : 'Record locally during outages and migrate verified history when the drive returns.',
            automatic: true,
          },
          {
            label: 'Stop if this location is unavailable',
            detail: 'No automatic failover.',
            automatic: false,
          },
        ],
        { title: 'If your drive is unavailable' }
      )
      if (!choice) return
      automatic = choice.automatic
    }
    const target = base
      ? optionsFor(folder.uri.fsPath, this.checkpoints, config, base)
      : centralOptions(folder.uri.fsPath, this.checkpoints, config)
    const confirm = firstStartStamp ? 'Save and Start Recording' : 'Save Location'
    if (
      (await v.window.showWarningMessage(
        'Use this history location for ' + folder.name + '?',
        {
          modal: true,
          detail:
            target.directory +
            '\n' +
            (automatic ? 'Local fallback and automatic migration are enabled.' : 'No automatic fallback.') +
            '\nNew recordings are encrypted. Earlier plaintext recordings remain readable. Existing locations are preserved. ' +
            (firstStartStamp
              ? 'Recording resumes on reopen until paused or stopped.'
              : 'This does not start recording.'),
        },
        confirm
      )) !== confirm
    )
      return
    if (
      firstStartStamp &&
      (this.identity(folder) !== firstStartStamp ||
        !v.workspace.workspaceFolders?.some((f) => key(f.uri) === key(folder.uri)) ||
        !this.freshLocation(folder))
    )
      throw Error('The project or history location changed. Start recording again.')
    await this.configure(folder, base, automatic)
    return true
  }

  private readonlyHistory(options: OpenOptions): History {
    return {
      options,
      verify: (full = false) => Session.inspectStore(options, full),
      replay: async (path, through) => (await Session.inspectStore(options, true, { path, through })).result!,
    }
  }
  async historyList() {
    const items: { label: string; description: string; detail: string; history: History }[] = []
    const add = async (options: OpenOptions, selected: boolean, active?: Session) => {
      let exists = true
      try {
        await fs.access(options.directory)
      } catch {
        exists = false
      }
      if (
        !exists &&
        (!options.storage?.base || canonical(options.storage.base) === canonical(this.local)) &&
        !active
      )
        return
      const name = options.project ? path.basename(options.project) : 'Loose files'
      const status = active
        ? active.paused
          ? 'paused'
          : 'recording'
        : !exists
          ? 'unavailable or empty'
          : 'stopped'
      items.push({
        label:
          name +
          ' · ' +
          (options.storage?.base
            ? canonical(options.storage.base) === canonical(this.local)
              ? 'device'
              : 'external'
            : 'legacy project'),
        description: status + (selected ? ' · preferred' : ''),
        detail: options.directory,
        history: active ?? this.readonlyHistory(options),
      })
    }
    for (const folder of v.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== 'file') continue
      const { config } = this.preferences(folder)
      const active = this.sessions.get(key(folder.uri))
      for (const base of new Set([undefined, centralBase(this.checkpoints), ...config.known])) {
        const options = optionsFor(folder.uri.fsPath, this.checkpoints, config, base)
        await add(
          options,
          base === (config.selected ?? centralBase(this.checkpoints)),
          active && canonical(active.options.directory) === canonical(options.directory) ? active : undefined
        )
      }
    }
    await add(
      {
        directory: path.join(this.local, 'pavua', 'vscode'),
        checkpoints: this.checkpoints,
        requireAnchors: true,
      },
      false,
      this.sessions.get(loose)
    )
    return items
  }
  private async chooseHistory(always = false) {
    const items = await this.historyList()
    if (!items.length) throw Error('No history locations found in this workspace.')
    if (items.length === 1 && !always) return items[0].history
    return (await v.window.showQuickPick(items, { title: 'Choose a pavua history', matchOnDetail: true }))
      ?.history
  }

  async start(folder?: v.WorkspaceFolder, stayLocal = false, prior?: Session, automatic = false) {
    assertProfile(this.context)
    if (
      !v.workspace.isTrusted ||
      process.platform !== 'win32' ||
      v.env.remoteName ||
      (folder && folder.uri.scheme !== 'file')
    )
      throw Error('Local trusted Windows workspaces only')
    const stamp = folder && this.identity(folder)
    if (prior && stamp !== this.identities.get(prior))
      throw Error('The project folder was replaced. Recording stopped.')
    const id = folder ? key(folder.uri) : loose
    if (this.sessions.get(id) !== prior || this.starting.has(id)) throw Error('History already enabled')
    this.starting.add(id)
    try {
      const project = folder?.uri.fsPath
      const prefs = folder && this.preferences(folder)
      let options: OpenOptions =
        project && prefs
          ? stayLocal
            ? centralOptions(project, this.checkpoints, prefs.config, true)
            : activeOptions(project, this.checkpoints, prefs.config)
          : {
              directory: path.join(this.local, 'pavua', 'vscode'),
              checkpoints: this.checkpoints,
              requireAnchors: true,
            }
      if (options.storage?.base) {
        for (const root of v.workspace.workspaceFolders ?? []) {
          if (root.uri.scheme === 'file' && isInside(root.uri.fsPath, options.directory))
            throw Error('Storage is inside another open workspace. Choose a different location.')
        }
      }
      if (options.storage?.base && existsSync(path.join(options.directory, 'owner.json')))
        checkStore(options, 'read')
      if (
        prefs &&
        project &&
        prefs.config.selected &&
        prefs.config.automaticFallback &&
        options.storage?.kind === 'external' &&
        prefs.config.last &&
        canonical(options.directory) !== canonical(prefs.config.last) &&
        canonical(prefs.config.last) ===
          canonical(centralOptions(project, this.checkpoints, prefs.config).directory)
      ) {
        try {
          await migrateVault(options, prefs.config.last)
        } catch (err) {
          warn('Migration deferred. Continuing in device storage. ' + (err as Error).message)
          options = centralOptions(project, this.checkpoints, prefs.config, true)
        }
      }
      const allowed = () =>
        !this.quitting &&
        v.workspace.isTrusted &&
        (!prior || this.sessions.get(id) === prior) &&
        (!folder ||
          (!!v.workspace.workspaceFolders?.some((f) => key(f.uri) === id) && this.identity(folder) === stamp))
      if (!allowed()) throw Error('Recording was stopped or the project was closed.')
      if (folder && !prior) await this.witness.prepare(folder, true, automatic)
      if (!allowed()) throw Error('Recording was stopped or the project was closed.')
      assertProfile(this.context)
      if (folder) options.capture = this.mode(folder)
      const s: Session = new Session(
        options,
        (e) => {
          const canSwitch =
            folder &&
            v.workspace.isTrusted &&
            this.sessions.get(id) === s &&
            !s.paused &&
            options.storage?.base &&
            options.storage.automaticFallback &&
            options.storage.kind !== 'fallback' &&
            !!prefs?.config.selected &&
            missingPreferredBase(options.storage.base, options.storage.baseIdentity)
          if (canSwitch && folder && !this.quitting) {
            this.hold(s)
            void this.start(folder, true, s).catch((err) => {
              this.drop(s)
              failure(err)
            })
          } else {
            this.drop(s)
            failure(e)
          }
        },
        warn,
        () => {
          if (folder) this.browser.changed(folder.uri)
        },
        () => this.render(),
        folder ? (update) => this.witness.accept(folder, update) : undefined
      )
      this.defaultTypeAvailable = (await v.commands.getCommands(false)).includes('default:type')
      await s.begin()
      try {
        if (!allowed()) throw Error('Recording was stopped or the project was closed.')
      } catch (e) {
        await s.close()
        throw e
      }
      if (prefs) {
        try {
          await this.remember(prefs.slot, { ...prefs.config, last: options.directory })
        } catch (e) {
          await s.close()
          throw e
        }
      }
      if (options.storage?.kind === 'fallback') {
        warn(
          'External history unavailable. Recording this session locally in ' +
            options.directory +
            '. pavua will check for the drive and reconcile automatically.'
        )
        notify(s, 'gap', { reason: 'storage_fallback' })
      }
      if (prior) {
        if (this.sessions.get(id) !== prior || this.quitting) {
          await s.close()
          throw Error('Recording was stopped.')
        }
        if (prior.transferTo(s)) {
          for (const r of this.opened.values()) if (r.session === prior) r.session = s
        }
        this.drop(prior)
      }
      if (stamp) this.identities.set(s, stamp)
      this.sessions.set(id, s)
      if (folder && s.editor) this.watchFolder(folder, s)
      this.render()
      this.initial(s)
      if (!prior) remindBackup(this.context)
      return s
    } finally {
      this.starting.delete(id)
    }
  }

  pause(s: Session) {
    if (s.switching) {
      warn('Pausing during a drive switch stops this recording. Start it again when ready.')
      void this.stop(s).catch(failure)
      return
    }
    if (s.paused) return
    for (const doc of v.workspace.textDocuments)
      if (this.opened.get(key(doc.uri))?.session === s) this.finish(doc, 'doc_checkpoint', 'pause')
    this.cancelTerminal(s)
    notify(s, 'pause')
    for (const [id, r] of this.opened) if (r.session === s) this.intent.delete(id)
    s.paused = true
    const id = [...this.sessions].find(([, x]) => x === s)?.[0]
    if (id && id !== loose) void this.context.globalState.update('enabled.' + id, undefined)
    this.degraded.delete(s)
    this.render()
  }

  async resume(s: Session) {
    if (!s.paused) return
    const f = v.workspace.workspaceFolders?.find((f) => this.sessions.get(key(f.uri)) === s)
    if (f) {
      const stamp = this.identity(f)
      if (this.identities.get(s) !== stamp) throw Error('The project folder was replaced.')
      await this.witness.prepare(f, true)
      if (!s.paused || this.quitting || this.sessions.get(key(f.uri)) !== s || this.identity(f) !== stamp)
        return
      await this.context.globalState.update('enabled.' + key(f.uri), stamp)
    }
    s.paused = false
    notify(s, 'resume')
    notify(s, 'gap', { reason: 'paused' })
    for (const doc of v.workspace.textDocuments)
      if (this.opened.get(key(doc.uri))?.session === s) this.finish(doc, 'doc_checkpoint', 'resume')
    this.initial(s)
    this.render()
  }

  private drop(s: Session) {
    this.cancelTerminal(s)
    this.watch.get(s)?.dispose()
    this.watch.delete(s)
    for (const [id, value] of this.sessions) if (value === s) this.sessions.delete(id)
    for (const [id, r] of this.opened)
      if (r.session === s) {
        clearTimeout(this.idle.get(id))
        this.idle.delete(id)
        this.opened.delete(id)
        this.intent.delete(id)
        this.lastSelection.delete(id)
      }
    for (const [term, t] of this.terminal) if (t.session === s) this.terminal.delete(term)
    for (const [ex, t] of this.executions) if (t.session === s) this.executions.delete(ex)
    this.render()
  }

  async stop(s: Session, preserve = false) {
    const id = [...this.sessions].find(([, x]) => x === s)?.[0]
    if (!preserve && id && id !== loose && this.context.globalState.get('enabled.' + id))
      await this.context.globalState.update('enabled.' + id, undefined)
    for (const doc of v.workspace.textDocuments)
      if (this.opened.get(key(doc.uri))?.session === s) this.finish(doc, 'doc_checkpoint', 'stop')
    this.drop(s)
    await s.close()
  }
  async shutdown() {
    this.quitting = true
    clearInterval(this.retryTimer)
    for (const task of this.scroll.values()) clearTimeout(task)
    try {
      await Promise.all([...this.sessions.values()].map((s) => this.stop(s, true)))
    } finally {
      await this.witness.shutdown()
    }
  }

  private sessionAt(uri?: v.Uri) {
    if (!uri || uri.scheme !== 'file') return
    const folder = v.workspace.getWorkspaceFolder(uri)
    if (!folder) return
    const s = this.sessions.get(key(folder.uri))
    if (s && s.editor && !s.paused) return s
  }

  private terminalAt(term: v.Terminal, cwd = term.shellIntegration?.cwd) {
    const s = this.sessionAt(cwd)
    if (!s) return
    let t = this.terminal.get(term)
    if (!t || t.session !== s) {
      t = { id: randomUUID(), session: s }
      this.terminal.set(term, t)
      notify(s, 'terminal_open', { terminal_id: t.id, shell_integration: !!term.shellIntegration })
    }
    return t
  }

  private cancelTerminal(s?: Session) {
    if (!s || this.armed?.session === s) this.armed = undefined
    for (const ex of this.executions.values()) if (!s || ex.session === s) ex.record = false
    this.render()
  }

  private async arm() {
    const term = v.window.activeTerminal
    const t = term && this.terminalAt(term)
    if (!term || !t || !term.shellIntegration)
      throw Error('Select a terminal with shell integration in a recording project.')
    if (!v.workspace.getConfiguration('pavua').get('terminalOutput'))
      throw Error('Enable pavua terminal output in user settings first.')
    const answer = await v.window.showWarningMessage(
      'Record the next command and its output in ' +
        nameOf(t.session) +
        '? They may include passwords, tokens, or personal data. New recordings are encrypted. Earlier plaintext recordings remain readable.',
      { modal: true },
      'Record One Command'
    )
    if (answer !== 'Record One Command' || t.session.paused || this.terminal.get(term) !== t) return
    const armed = (this.armed = { terminal: term, session: t.session })
    this.render()
    const expiry = setTimeout(() => {
      if (this.armed === armed) {
        this.armed = undefined
        this.render()
      }
    }, 60000)
    this.context.subscriptions.push({ dispose: () => clearTimeout(expiry) })
  }

  private async startExecution(event: v.TerminalShellExecutionStartEvent) {
    const { terminal, execution } = event
    const armed = this.armed?.terminal === terminal ? this.armed : undefined
    if (armed) this.armed = undefined
    const t = this.terminalAt(terminal, execution.cwd)
    if (!t) {
      if (armed) this.render()
      return
    }
    const id = randomUUID()
    const record =
      !!armed &&
      armed.session === t.session &&
      !!execution.cwd &&
      !!v.workspace.getConfiguration('pavua').get('terminalOutput')
    const run = { session: t.session, id, record, terminal }
    this.executions.set(execution, run)
    const fields = {
      execution_id: id,
      terminal_id: t.id,
      confidence: execution.commandLine.confidence,
      output_enabled: record,
      cwd:
        execution.cwd && t.session.options.project
          ? path.relative(t.session.options.project, execution.cwd.fsPath).replaceAll('\\', '/') || '.'
          : undefined,
    }
    t.session.queue({
      kind: 'terminal_start',
      time: now(),
      fields,
      text: record ? execution.commandLine.value : undefined,
    })
    if (!record) {
      if (armed) this.render()
      return
    }
    this.render()
    try {
      for await (const text of execution.read()) {
        if (!run.record || t.session.paused) break
        t.session.queue({ kind: 'terminal_output', time: now(), fields: { execution_id: id }, text })
      }
    } catch {
      notify(t.session, 'gap', { reason: 'terminal_output_unavailable', execution_id: id })
    }
  }

  private activityListeners() {
    const debug = (session: v.DebugSession | undefined, kind: string) => {
      const s = this.sessionAt(session?.workspaceFolder?.uri)
      if (s && session) notify(s, kind, { session_id: session.id, debug_type: session.type })
    }
    const task = (execution: v.TaskExecution, kind: string, exitCode?: number) => {
      const scope = execution.task.scope
      if (!scope || typeof scope === 'number') return
      const s = this.sessionAt(scope.uri)
      if (s) notify(s, kind, { task_type: execution.task.definition.type, exit_code: exitCode })
    }
    this.context.subscriptions.push(
      v.window.onDidOpenTerminal((term) => {
        this.terminalAt(term)
      }),
      v.window.onDidChangeTerminalShellIntegration((e) => {
        this.terminalAt(e.terminal)
      }),
      v.window.onDidCloseTerminal((term) => {
        const t = this.terminal.get(term)
        if (t) notify(t.session, 'terminal_close', { terminal_id: t.id })
        this.terminal.delete(term)
        if (this.armed?.terminal === term) {
          this.armed = undefined
          this.render()
        }
      }),
      v.window.onDidChangeActiveTerminal((term) => {
        const t = term && this.terminalAt(term)
        if (t) notify(t.session, 'terminal_focus', { terminal_id: t.id })
      }),
      v.window.onDidStartTerminalShellExecution((e) => {
        void this.startExecution(e).catch(failure)
      }),
      v.window.onDidEndTerminalShellExecution((e) => {
        const run = this.executions.get(e.execution)
        if (run) {
          notify(run.session, 'terminal_end', { execution_id: run.id, exit_code: e.exitCode })
          this.executions.delete(e.execution)
          if (run.record) this.render()
        }
      }),
      v.debug.onDidStartDebugSession((s) => debug(s, 'debug_start')),
      v.debug.onDidTerminateDebugSession((s) => debug(s, 'debug_stop')),
      v.debug.onDidChangeActiveDebugSession((s) => debug(s, 'debug_focus')),
      v.debug.onDidChangeBreakpoints((e) => {
        for (const [action, items] of Object.entries({
          added: e.added,
          removed: e.removed,
          changed: e.changed,
        }))
          for (const bp of items)
            if (bp instanceof v.SourceBreakpoint)
              this.event(bp.location.uri, 'breakpoint', {
                action,
                enabled: bp.enabled,
                range: ranges([bp.location.range]),
              })
      }),
      v.debug.registerDebugAdapterTrackerFactory('*', {
        createDebugAdapterTracker: (session) => {
          const s = this.sessionAt(session.workspaceFolder?.uri)
          if (!s) return
          const message = (direction: string, msg: { type?: string; event?: string; command?: string }) => {
            if (this.sessionAt(session.workspaceFolder?.uri) !== s) return
            notify(s, 'debug_protocol', {
              session_id: session.id,
              direction,
              type: msg.type,
              operation: msg.event ?? msg.command,
            })
          }
          return {
            onWillReceiveMessage: (m) => message('to_adapter', m),
            onDidSendMessage: (m) => message('from_adapter', m),
          }
        },
      }),
      v.tasks.onDidStartTask((e) => task(e.execution, 'task_start')),
      v.tasks.onDidEndTask((e) => task(e.execution, 'task_end')),
      v.tasks.onDidEndTaskProcess((e) => task(e.execution, 'task_process_end', e.exitCode))
    )
  }

  private listeners() {
    const window = v.window,
      workspace = v.workspace
    this.context.subscriptions.push(
      workspace.onDidChangeWorkspaceFolders((e) => {
        for (const f of e.removed) {
          const s = this.sessions.get(key(f.uri))
          if (s) void this.stop(s, true).catch(failure)
        }
        for (const f of e.added) void this.autoStart(f).catch(failure)
        this.render()
      }),
      workspace.onDidOpenTextDocument((d) => this.open(d)),
      workspace.onDidChangeTextDocument((e) => this.changed(e)),
      workspace.onDidCloseTextDocument((d) => this.finish(d, 'close', 'close')),
      workspace.onWillSaveTextDocument((e) => {
        if (!this.route(e.document.uri)) return
        this.saving.set(key(e.document.uri), now())
        this.event(e.document.uri, 'will_save', { reason: e.reason })
      }),
      workspace.onDidSaveTextDocument((d) => {
        this.saving.delete(key(d.uri))
        this.finish(d, 'save', 'save')
      }),
      workspace.onDidCreateFiles((e) => e.files.forEach((u) => this.event(u, 'create'))),
      workspace.onDidDeleteFiles((e) =>
        e.files.forEach((u) => {
          this.event(u, 'delete')
          this.opened.delete(key(u))
          clearTimeout(this.idle.get(key(u)))
          this.idle.delete(key(u))
        })
      ),
      workspace.onWillRenameFiles((e) => {
        for (const { oldUri, newUri } of e.files) {
          const old = this.route(oldUri),
            next = this.route(newUri)
          if (old && next && old.session === next.session) {
            const id = key(newUri)
            const pending = { old, expires: now() + 5000 }
            this.moving.set(id, pending)
            setTimeout(() => {
              if (this.moving.get(id) === pending) this.moving.delete(id)
            }, 5000).unref()
          }
        }
      }),
      workspace.onDidRenameFiles((e) => {
        for (const { oldUri, newUri } of e.files) {
          this.moving.delete(key(newUri))
          const old = this.route(oldUri),
            next = this.route(newUri)
          if (old && next && old.session === next.session) {
            next.session.queue({ ...toActivity(next, 'rename'), from: old.name })
            this.opened.delete(key(oldUri))
            this.moved.set(key(oldUri), now() + 2000)
            setTimeout(() => this.moved.delete(key(oldUri)), 2000).unref()
            clearTimeout(this.idle.get(key(oldUri)))
            this.idle.delete(key(oldUri))
            const reopened = workspace.textDocuments.find((d) => key(d.uri) === key(newUri))
            if (reopened) {
              this.opened.set(key(newUri), next)
              this.finish(reopened, 'doc_checkpoint', 'rename')
            }
          } else {
            if (old) this.event(oldUri, 'delete', { reason: 'moved_out' })
            if (next) this.event(newUri, 'create', { reason: 'moved_in' })
          }
        }
      }),
      workspace.onDidOpenNotebookDocument((b) => this.registerCells(b)),
      workspace.onDidCloseNotebookDocument((b) => {
        for (const [id, uri] of this.cells) if (key(uri) === key(b.uri)) this.cells.delete(id)
      }),
      workspace.onDidChangeNotebookDocument((e) => {
        this.registerCells(e.notebook)
        this.event(e.notebook.uri, 'notebook', {
          version: e.notebook.version,
          changes: e.contentChanges.map((c) => ({
            start: c.range.start,
            end: c.range.end,
            added: c.addedCells.length,
            removed: c.removedCells.length,
          })),
          cells: e.cellChanges.map((c) => ({
            index: c.cell.index,
            outputs: c.outputs?.length,
            execution: !!c.executionSummary,
          })),
        })
      }),
      window.onDidChangeTextEditorSelection((e) => this.editorSelection(e.textEditor, e.kind)),
      window.onDidChangeTextEditorVisibleRanges((e) => {
        const editor = e.textEditor
        if (!this.route(editor.document.uri) || this.scroll.has(editor)) return
        this.scroll.set(
          editor,
          setTimeout(() => {
            this.scroll.delete(editor)
            if (window.visibleTextEditors.includes(editor))
              this.event(editor.document.uri, 'visible_ranges', { ranges: ranges(editor.visibleRanges) })
          }, 100)
        )
      }),
      window.onDidChangeTextEditorOptions((e) =>
        this.event(e.textEditor.document.uri, 'editor_options', {
          tab_size: e.options.tabSize,
          insert_spaces: e.options.insertSpaces,
          cursor: e.options.cursorStyle,
          line_numbers: e.options.lineNumbers,
        })
      ),
      window.onDidChangeActiveTextEditor((e) => {
        this.render()
        if (e) {
          this.event(e.document.uri, 'active_editor', { column: e.viewColumn })
          this.editorSelection(e)
        }
      }),
      window.onDidChangeVisibleTextEditors((editors) => {
        for (const e of editors) this.event(e.document.uri, 'visible_editor', { column: e.viewColumn })
      }),
      window.tabGroups.onDidChangeTabs((e) => {
        for (const [action, tabs] of Object.entries({
          opened: e.opened,
          closed: e.closed,
          changed: e.changed,
        }))
          for (const tab of tabs)
            if (tab.input instanceof v.TabInputText || tab.input instanceof v.TabInputNotebook)
              this.event(tab.input.uri, 'tab', {
                action,
                active: tab.isActive,
                pinned: tab.isPinned,
                dirty: tab.isDirty,
              })
      }),
      window.onDidChangeWindowState((e) => {
        for (const s of this.sessions.values()) notify(s, 'window_focus', { focused: e.focused })
      }),
      v.languages.onDidChangeDiagnostics((e) => {
        for (const uri of e.uris)
          if (this.route(uri)) {
            const diagnostics = v.languages.getDiagnostics(uri)
            this.event(uri, 'diagnostics', {
              count: diagnostics.length,
              items: diagnostics.map((d) => ({
                severity: d.severity,
                range: ranges([d.range]),
              })),
            })
          }
      }),
      workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('pavua.shortcuts.typed')) this.render()
        if (!workspace.getConfiguration('pavua').get('terminalOutput')) this.cancelTerminal()
        for (const s of this.sessions.values()) {
          if (!s.options.project) continue
          const uri = v.Uri.file(s.options.project)
          const names = [
            'editor.tabSize',
            'editor.insertSpaces',
            'editor.formatOnSave',
            'editor.autoClosingBrackets',
            'editor.wordWrap',
            'files.encoding',
            'files.eol',
            'files.autoSave',
          ]
          const changed = names.filter((name) => e.affectsConfiguration(name, uri))
          if (changed.length)
            notify(s, 'configuration', {
              settings: Object.fromEntries(
                changed.map((name) => [name, workspace.getConfiguration(undefined, uri).get(name)])
              ),
            })
        }
      }),
      v.extensions.onDidChange(() => this.inventory())
    )
    this.activityListeners()
  }

  private async choose() {
    const sessions = [...this.sessions.values()]
    if (!sessions.length) throw Error('Start a pavua session first.')
    if (sessions.length === 1) return sessions[0]
    return (
      await v.window.showQuickPick(
        sessions.map((s) => ({ label: nameOf(s), description: s.options.project, s })),
        { title: 'Choose history' }
      )
    )?.s
  }

  private async askStart(outside = false, uri?: v.Uri) {
    if (!outside) {
      // Additional folders can be started from Settings or the status bar. Never
      // silently redirect an explicit folder request to a different project.
      const folder =
        !uri && this.sessions.size
          ? (
              await v.window.showQuickPick(
                (v.workspace.workspaceFolders ?? [])
                  .filter((f) => !this.sessions.has(key(f.uri)))
                  .map((f) => ({ label: f.name, description: f.uri.fsPath, folder: f })),
                { title: 'Start recording', placeHolder: 'Choose a project to record' }
              )
            )?.folder
          : await this.selected(uri)
      if (folder) await this.enable(folder)
      return
    }
    const scope = 'ALL loose local and untitled files in this window'
    const location = 'in %LOCALAPPDATA%\\pavua\\vscode.'
    const answer = await v.window.showWarningMessage(
      'Start recording ' + scope + '?',
      {
        modal: true,
        detail:
          'Document contents, deleted edits, selections and activity metadata may contain secrets. ' +
          'New history is encrypted and retained ' +
          location +
          ' Recording ends when this window closes. Terminal output needs a separate confirmation.',
      },
      'Start History'
    )
    if (answer === 'Start History') await this.start()
  }

  private commands() {
    const register = (name: string, run: () => Promise<unknown>) =>
      this.context.subscriptions.push(v.commands.registerCommand('pavua.' + name, () => run().catch(failure)))
    const withSession = (name: string, run: (s: Session) => void | Promise<void>) =>
      register(name, async () => {
        const s = await this.choose()
        if (s) await run(s)
      })
    const withHistory = (name: string, run: (s: History) => Promise<void>) =>
      register(name, async () => {
        const h = await this.chooseHistory()
        if (h) await run(h)
      })
    this.context.subscriptions.push(
      v.commands.registerCommand('pavua.chooseLocation', (uri?: v.Uri) =>
        this.chooseLocation(uri).catch(failure)
      )
    )
    register('locations', async () => {
      const h = await this.chooseHistory(true)
      if (!h) return
      const state = await h.verify()
      void v.window.showInformationMessage(
        'Verified ' +
          state.count +
          ' records through sequence ' +
          state.seq +
          ' at ' +
          h.options.directory +
          '. Independent checkpoint ' +
          state.anchored +
          '.'
      )
    })
    this.context.subscriptions.push(
      v.commands.registerCommand('pavua.start', (uri?: v.Uri) =>
        this.askStart(!uri && !v.workspace.workspaceFolders?.length, uri).catch(failure)
      ),
      v.commands.registerCommand('pavua.stopFolder', async (uri: v.Uri) => {
        const folder = v.workspace.getWorkspaceFolder(uri)
        if (folder) await this.stopFolder(folder).catch(failure)
      }),
      v.commands.registerCommand('pavua.togglePause', (uri: v.Uri) => {
        const s = this.sessions.get(key(uri))
        if (s) {
          if (s.paused) return this.resume(s).catch(failure)
          else this.pause(s)
        }
      })
    )
    register('authorizeDefaultWitness', () => this.witness.profile('authorizeDefault'))
    register('disableDefaultWitness', () => this.witness.profile('disableDefault'))
    register('witnessDashboard', async () => {
      const f = await this.selected()
      if (f) this.witness.open(f)
    })
    for (const mode of ['enable', 'disable'] as const)
      register(mode + 'Witness', async () => {
        const f = await this.selected()
        if (f) await this.witness.action(f, mode)
      })
    register('analytics', () => this.browser.analytics())
    register('storage', async () => {
      const f = await this.selected()
      if (f) await this.dashboard(f)
    })
    register('captureMode', () => this.pickMode())
    register('settings', async () => {
      const choice = await v.window.showQuickPick(
        [
          { label: 'More actions', description: 'Loose files, replay and diagnostics', cmd: 'advanced' },
          { label: 'GitHub and timestamps', cmd: 'witnessDashboard' },
          { label: 'Authorize default witnessing…', cmd: 'authorizeDefaultWitness' },
          { label: 'Turn off default witnessing…', cmd: 'disableDefaultWitness' },
          { label: 'Witness a shared history…', cmd: 'witnessShare' },
          { label: 'Recording sources', description: 'Editor and filesystem', cmd: 'captureMode' },
          { label: 'Storage and verification', cmd: 'storage' },
          { label: 'Encryption and recovery keys', cmd: 'security' },
          { label: 'Verify a shared history…', cmd: 'verifyShare' },
          { label: 'Set up GitHub witness repository…', cmd: 'setupGitHub' },
          { label: 'History location', cmd: 'chooseLocation' },
          { label: 'Shortcuts and privacy', description: 'VS Code settings', cmd: 'native' },
        ],
        { title: 'pavua settings' }
      )
      if (choice?.cmd === 'native')
        await v.commands.executeCommand('workbench.action.openSettings', '@ext:pavua.pavua-vscode')
      else if (choice) await v.commands.executeCommand('pavua.' + choice.cmd)
    })
    register('startLoose', () => this.askStart(true))
    register('armTerminal', () => this.arm())
    register('cancelTerminal', async () => this.cancelTerminal())
    withSession('stop', (s) => this.stop(s))
    withSession('pause', (s) => this.pause(s))
    withSession('resume', (s) => this.resume(s))
    withHistory('replay', async (s) => {
      const editor = v.window.activeTextEditor
      const r = editor && this.route(editor.document.uri, true)
      const name = await v.window.showInputBox({
        title: 'Path in history',
        value: r?.session === s ? r.name : undefined,
        prompt: s.options.project
          ? 'Path relative to the recorded workspace, as of the desired time'
          : 'Exact loose file path or untitled URI',
      })
      if (!name) return
      const point = await v.window.showInputBox({
        title: 'Replay through',
        prompt: 'Enter a sequence number, an ISO timestamp or latest',
        value: 'latest',
      })
      if (!point) return
      const through =
        point === 'latest' ? Number.MAX_SAFE_INTEGER : /^\d+$/.test(point) ? Number(point) : point
      const text = await s.replay(name.replaceAll('\\', '/'), through)
      const target = await v.window.showSaveDialog({ title: 'Save reconstructed UTF-8 text to a new file' })
      if (!target) return
      if (target.scheme !== 'file' || v.workspace.getWorkspaceFolder(target))
        throw Error('Choose a local file outside the workspace.')
      const localTarget = target.fsPath.toLowerCase()
      if (
        localTarget.startsWith(this.userStore) ||
        localTarget.startsWith((path.join(this.local, previous) + path.sep).toLowerCase()) ||
        [...this.externalStores].some((prefix) => localTarget.startsWith(prefix))
      )
        throw Error('Choose a file outside all pavua storage locations.')
      const relative = path.relative(s.options.directory, target.fsPath)
      if (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
        throw Error('Choose a file outside history storage.')
      await fs.writeFile(target.fsPath, text, { flag: 'wx' })
      void v.window.showInformationMessage('pavua saved the reconstructed UTF-8 buffer.')
    })
    withHistory('openLog', async (s) => {
      const names = (await fs.readdir(s.options.directory)).filter((n) =>
        /^log-\d{4}-\d\d-\d\d\.jsonl$/.test(n)
      )
      const last = names.sort().at(-1)
      if (last)
        await v.commands.executeCommand('revealFileInOS', v.Uri.file(path.join(s.options.directory, last)))
    })
    for (const full of [false, true])
      withHistory(full ? 'verifyFull' : 'verify', async (s) => {
        const state = await s.verify(full)
        void v.window.showInformationMessage(
          'pavua verified ' +
            state.count +
            ' records' +
            (full ? ' and replay' : '') +
            '. Independent checkpoint through ' +
            state.anchored +
            '.'
        )
      })
    register('manage', async () => {
      const sessions = [...this.sessions.values()]
      const options = [
        ...(!sessions.length ||
        (v.workspace.workspaceFolders ?? []).some((f) => !this.sessions.has(key(f.uri)))
          ? [{ label: 'Start recording', cmd: 'start' }]
          : []),
        ...(sessions.some((s) => !s.paused) ? [{ label: 'Pause', cmd: 'pause' }] : []),
        ...(sessions.some((s) => s.paused) ? [{ label: 'Resume', cmd: 'resume' }] : []),
        ...(sessions.length ? [{ label: 'Stop recording', cmd: 'stop' }] : []),
        { label: 'History', cmd: 'browser' },
        { label: 'Verify share', cmd: 'verifyShare' },
        { label: 'Settings', cmd: 'settings' },
      ]
      const picked = await v.window.showQuickPick(options, { title: 'pavua' })
      if (picked) await v.commands.executeCommand('pavua.' + picked.cmd)
    })
    register('advanced', async () => {
      const options: Record<string, string> = {
        'Open History': 'browser',
        'Storage and verification': 'storage',
        'Encryption and recovery keys': 'security',
        'Verify shared history': 'verifyShare',
        Analytics: 'analytics',
        'Recording sources': 'captureMode',
        ...(v.workspace.workspaceFolders?.some((f) => !this.sessions.has(key(f.uri)))
          ? { 'Start recording': 'start' }
          : {}),
        ...(!this.sessions.has(loose) ? { 'Start loose file history': 'startLoose' } : {}),
        'Choose history location': 'chooseLocation',
        'History locations and status': 'locations',
        Verify: 'verify',
        'Verify and replay': 'verifyFull',
        'Reconstruct a file': 'replay',
        'Show log in Explorer': 'openLog',
      }
      if (this.sessions.size)
        Object.assign(options, {
          Pause: 'pause',
          Resume: 'resume',
          Stop: 'stop',

          'Record next project terminal command': 'armTerminal',
          'Cancel terminal recording': 'cancelTerminal',
        })
      const chosen = await v.window.showQuickPick(Object.keys(options), { title: 'pavua history' })
      if (chosen) await v.commands.executeCommand('pavua.' + options[chosen])
    })

    for (const [intent, original] of Object.entries(commands)) {
      this.context.subscriptions.push(
        v.commands.registerCommand('pavua.intent.' + intent, () => {
          const editor = v.window.activeTextEditor
          const r = editor && this.route(editor.document.uri)
          if (editor && r) {
            const selected = selections(editor)
            r.session.queue(toActivity(r, 'editor_command', { intent, selections: selected }))
            if (!['copied', 'code_action', 'replace_ui'].includes(intent))
              return this.forward(editor, intent, original)
          }
          return v.commands.executeCommand(original)
        })
      )
    }
  }
}

let recorder: Capture | undefined
export async function activate(context: v.ExtensionContext) {
  registerShareViewer(context)
  if (process.platform !== 'win32' || v.env.remoteName || !v.workspace.isTrusted) return
  keyCommands(context, () => !!recorder?.busy())
  const recoveryOnly = () => {
    // Recovery must remain reachable after the initial notification is dismissed.
    context.subscriptions.push(
      v.commands.registerCommand('pavua.settings', () => v.commands.executeCommand('pavua.security'))
    )
    return v.commands.executeCommand('setContext', 'pavua.profileLocked', true)
  }
  try {
    if (v.extensions.getExtension(previous + '.' + previous + '-vscode')) {
      await recoveryOnly()
      void v.window.showErrorMessage(
        'Save your recovery key in the previous version of pavua. Disable that version and reload before recording.'
      )
      return
    }
    await unlockProfile(context)
  } catch (err) {
    if (context.extensionMode === v.ExtensionMode.Test) throw err
    await recoveryOnly()
    void v.window
      .showErrorMessage(
        'pavua cannot access its profile key. Recording is disabled. Unlock VS Code secret storage or restore the matching offline recovery key.',
        'Restore key'
      )
      .then((result) => {
        if (result) void v.commands.executeCommand('pavua.restoreRecoveryKey')
      })
    return
  }
  const example = process.env.PAVUA_EXAMPLE_ROOT
  if (example && v.workspace.workspaceFolders?.length === 1) {
    try {
      const sample = v.workspace.workspaceFolders[0].uri.fsPath
      const notes: TimelineNote[] = []
      if (seedExample(example, sample, process.env.LOCALAPPDATA!, context.globalStorageUri.fsPath, notes)) {
        const key = 'history.markers.' + projectId(sample)
        if (context.globalState.get(key) === undefined)
          await context.globalState.update(key, encodeMarkers(notes, key))
      }
    } catch {
      warn('Could not prepare the isolated sample. Your files are unchanged.')
    }
  }
  await v.commands.executeCommand('setContext', 'pavua.profileLocked', false)
  recorder = new Capture(context)
  // A test host exercises the same recording implementation with a disposable workspace.
  if (context.extensionMode === v.ExtensionMode.Test) return recorder
}
export async function deactivate() {
  try {
    await recorder?.shutdown()
  } finally {
    setSecret()
  }
}
