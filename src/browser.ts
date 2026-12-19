import * as v from 'vscode'
import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { canonical, initialLocations, isInside, projectId, type Locations } from './storage'
import { discover, realDirectory, sources, type Discovery } from './discovery'
import { HistoryClient } from './historyClient'
import { ReadOnlyViews, RestoreUI } from './browserRestore'
import type { ChangeQuery } from './historyEngine'
import { hasSecret } from './secure'
import { assertProfile } from './profileKeys'
import { isNote, makeNote, readMarkers, encodeMarkers, type Marker, type NoteAnchor } from './timelineNotes'
import { ShareUI } from './shareUI'
import type { Report } from './browserModel'

const error = (e: unknown) => (e instanceof Error ? e.message : String(e))
const input = (s: unknown, max = 512) => (typeof s === 'string' ? s.slice(0, max) : '')
const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined)
const local = () => process.env.LOCALAPPDATA!
const rel = (root: string, uri?: v.Uri) =>
  uri?.scheme === 'file' && isInside(root, uri.fsPath)
    ? path.relative(root, uri.fsPath).replaceAll('\\', '/')
    : undefined

export type RecordingStatus = {
  active: boolean
  paused?: boolean
  issue?: string
  mode?: string
  switching?: boolean
}
import type { WitnessService } from './witnessService'
export interface BrowserActions {
  witness?: WitnessService
  status(folder: v.WorkspaceFolder): RecordingStatus
  start(folder: v.WorkspaceFolder): Promise<unknown>
  stop(folder: v.WorkspaceFolder): Promise<unknown>
  storage(folder: v.WorkspaceFolder): Promise<unknown>
}

class Sidebar implements v.TreeDataProvider<v.TreeItem> {
  readonly changes = new v.EventEmitter<void>()
  readonly onDidChangeTreeData = this.changes.event
  constructor(private actions: BrowserActions) {}
  getTreeItem(item: v.TreeItem) {
    return item
  }
  getChildren(item?: v.TreeItem) {
    if (item) return []
    const rows: v.TreeItem[] = []
    const add = (
      label: string,
      icon: string,
      command: string,
      args: unknown[] = [],
      desc?: string,
      help?: string
    ) => {
      const row = new v.TreeItem(label)
      const tint: Record<string, string> = {
        record: 'charts.red',
        'debug-pause': 'charts.yellow',
        play: 'charts.green',
        verified: 'charts.green',
        history: 'charts.blue',
        warning: 'editorWarning.foreground',
      }
      row.iconPath = new v.ThemeIcon(icon, tint[icon] ? new v.ThemeColor(tint[icon]) : undefined)
      row.command = { command: 'naimov.' + command, title: label, arguments: args }
      row.description = desc
      row.tooltip = help || label
      rows.push(row)
    }
    for (const folder of v.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== 'file') continue
      const state = this.actions.status(folder)
      const suffix = (v.workspace.workspaceFolders?.length ?? 0) > 1 ? ' · ' + folder.name : ''
      if (!state.active) {
        add(
          'Start recording' + suffix,
          'record',
          'start',
          [folder.uri],
          state.mode,
          'Record ' +
            folder.uri.fsPath +
            ' locally. Recording resumes here on reopen unless paused or stopped.'
        )
      } else {
        if (!state.switching)
          add(
            (state.paused ? 'Resume' : 'Pause') + suffix,
            state.issue ? 'warning' : state.paused ? 'play' : 'debug-pause',
            'togglePause',
            [folder.uri],
            state.issue ? 'Degraded' : state.mode,
            state.issue
          )
        add(
          'Stop recording' + suffix,
          'debug-stop',
          'stopFolder',
          [folder.uri],
          state.switching ? 'Switching storage' : undefined
        )
      }
    }
    add('History', 'history', 'browser', [], undefined, 'Replay changes, compare revisions and add notes')
    add('Analytics', 'graph', 'analytics')
    add(
      'Verify shared history',
      'verified',
      'verifyShare',
      [],
      undefined,
      'Open and verify a signed history file'
    )
    add(
      'Witness on GitHub',
      'github',
      'witnessShare',
      [],
      undefined,
      'Publish a digest of a signed share after confirmation'
    )
    add('Security', 'shield', 'witnessDashboard')
    add('Storage', 'database', 'storage')
    add('Settings', 'settings-gear', 'settings')
    add('More actions', 'ellipsis', 'manage')
    return rows
  }
}
export class HistoryBrowser {
  private openTabs = new Map<string, Tab>()
  private views = new ReadOnlyViews()
  private sidebar: Sidebar
  constructor(
    private context: v.ExtensionContext,
    private actions: BrowserActions
  ) {
    this.sidebar = new Sidebar(actions)
    context.subscriptions.push(this.sidebar.changes)
    this.views.register(context)
    const startup = () => {
      if (
        v.workspace.isTrusted &&
        !v.env.remoteName &&
        v.workspace.workspaceFolders?.length === 1 &&
        v.workspace.getConfiguration('naimov').get<boolean>('openHistoryOnStartup', false)
      ) {
        void this.open().catch((err) => v.window.showErrorMessage('Pavua · ' + error(err)))
      }
    }
    if (v.workspace.isTrusted) startup()
    else context.subscriptions.push(v.workspace.onDidGrantWorkspaceTrust(startup))
    context.subscriptions.push(
      v.window.registerTreeDataProvider('naimov.historyView', this.sidebar),
      v.commands.registerCommand('naimov.browser', async (uri?: v.Uri) => {
        try {
          await this.open(uri)
        } catch (err) {
          void v.window.showErrorMessage('Pavua · ' + error(err))
        }
      }),
      v.window.onDidChangeActiveTextEditor((editor) => {
        if (!editor || editor.document.uri.scheme !== 'file') return
        const folder = v.workspace.getWorkspaceFolder(editor.document.uri)
        if (folder) this.openTabs.get(folder.uri.toString())?.follow(editor.document.uri)
      }),
      {
        dispose: () => {
          for (const t of this.openTabs.values()) t.panel.dispose()
        },
      }
    )
  }
  recording() {
    this.sidebar.changes.fire()
    for (const tab of this.openTabs.values()) tab.recording(this.actions.status(tab.folder))
  }
  witnessChanged(uri: v.Uri) {
    this.openTabs.get(uri.toString())?.witnessChanged()
  }
  changed(uri: v.Uri) {
    this.openTabs.get(uri.toString())?.changed()
  }
  async analytics() {
    const tab = await this.open()
    tab.showAnalytics()
  }
  async open(uri?: v.Uri) {
    if (!v.workspace.isTrusted) throw Error('Open a trusted folder first.')
    const selected = uri ?? v.window.activeTextEditor?.document.uri
    const folder =
      (selected && v.workspace.getWorkspaceFolder(selected)) ??
      (v.workspace.workspaceFolders?.length === 1
        ? v.workspace.workspaceFolders[0]
        : await v.window.showWorkspaceFolderPick({ placeHolder: 'History for which project?' }))
    if (!folder || folder.uri.scheme !== 'file' || v.env.remoteName)
      throw Error('Select a local workspace folder.')
    const id = folder.uri.toString()
    const existing = this.openTabs.get(id)
    if (existing) {
      if (selected) existing.follow(selected)
      existing.panel.reveal()
      return existing
    }
    const root = await realDirectory(folder.uri.fsPath)
    if (path.dirname(root) === root || root.split(path.sep).some((c) => c.toLowerCase() === '.naimov'))
      throw Error('Open a project directory.')
    const tab = new Tab(this.context, this.views, root, folder, this.actions, selected)
    this.openTabs.set(id, tab)
    tab.panel.onDidDispose(() => this.openTabs.delete(id))
    await tab.load()
    return tab
  }
}

class Tab {
  readonly panel: v.WebviewPanel
  readonly client: HistoryClient
  readonly restore: RestoreUI
  readonly share: ShareUI
  readonly key: string
  readonly cache: string
  private initial?: string
  private disposed = false
  private fingerprint?: string
  private discovered?: Discovery
  private scanRunning = false
  private tick?: NodeJS.Timeout
  private listeners: v.Disposable[] = []
  private lastReports: Report[] = []
  private bookmarks: Marker[] = []
  private marksLocked = false
  private writingMarkers = false
  private markerVersion?: string
  private readonly extraKey: string
  private readonly pinKey: string
  // Only used by the isolated VS Code host tests.
  readonly testFrames: {
    path?: string
    index: number
    count: number
    kind: string
    seq: number
    text?: string
  }[] = []
  constructor(
    readonly context: v.ExtensionContext,
    readonly views: ReadOnlyViews,
    readonly root: string,
    readonly folder: v.WorkspaceFolder,
    readonly actions: BrowserActions,
    selected?: v.Uri
  ) {
    this.key = projectId(root)
    this.extraKey = 'history.locations.' + this.key
    this.pinKey = 'history.markers.' + this.key
    try {
      const value = this.savedMarkers()
      this.bookmarks = readMarkers(value, this.pinKey)
      this.markerVersion = this.versionOf(value)
    } catch {
      this.marksLocked = true
      void v.window.showWarningMessage(
        'Pavua could not unlock these notes and bookmarks. History is available. The saved notes and bookmarks will stay unchanged.'
      )
    }
    this.initial = rel(root, selected)
    this.cache = path.join(local(), 'naimov', 'browser', 'index', this.key.slice(0, 24))
    const safety = path.join(local(), 'naimov', 'browser', 'safety')
    if (
      !local() ||
      v.workspace.workspaceFolders?.some(
        (f) => isInside(f.uri.fsPath, this.cache) || isInside(f.uri.fsPath, safety)
      )
    )
      throw Error('The private index and safety snapshots must be outside open project folders.')
    this.client = new HistoryClient(root, this.cache)
    const protectedRoots = () => [
      ...(this.discovered?.stores.flatMap((s) => [s.directory, ...(s.origin ? [s.origin] : [])]) ?? []),
      path.join(local(), 'naimov'),
      ...(process.env.NAIMOV_LOCAL ? [path.join(process.env.NAIMOV_LOCAL, 'naimov')] : []),
      ...(v.workspace.workspaceFolders ?? []).map((w) => w.uri.fsPath),
    ]
    this.restore = new RestoreUI(root, safety, views, protectedRoots, () => !this.disposed)
    this.share = new ShareUI(
      root,
      this.client,
      protectedRoots,
      () => !this.disposed,
      () => {
        if (this.marksLocked) return []
        this.checkMarkers()
        return this.bookmarks.filter(isNote)
      },
      context,
      (result) => this.actions.witness?.share(folder, result) ?? '',
      this.actions.witness && {
        mode: (id) => this.actions.witness!.portableMode(folder, id),
        build: (r, m, check) => this.actions.witness!.packageShare(folder, r, m, check),
      }
    )
    this.panel = v.window.createWebviewPanel(
      'naimov.history',
      'Pavua · ' + folder.name,
      v.ViewColumn.Active,
      {
        enableScripts: true,
        enableCommandUris: false,
        retainContextWhenHidden: true,
        localResourceRoots: [v.Uri.joinPath(context.extensionUri, 'dist')],
      }
    )
    this.panel.iconPath = v.Uri.joinPath(context.extensionUri, 'media', 'pavua.png')
    this.listeners.push(
      this.panel.onDidDispose(() => {
        this.disposed = true
        clearInterval(this.tick)
        clearImmediate(this.update)
        this.client.dispose()
        for (const d of this.listeners) d.dispose()
      }),
      v.workspace.onDidChangeWorkspaceFolders(() => {
        if (!v.workspace.workspaceFolders?.some((f) => canonical(f.uri.fsPath) === canonical(root)))
          this.panel.dispose()
      }),
      this.panel.webview.onDidReceiveMessage(async (m) => {
        if (!m || typeof m.id !== 'number') return
        try {
          if (!v.workspace.isTrusted || this.disposed) throw Error('Project closed or untrusted.')
          const result = await this.request(m.method, m.params ?? {})
          this.post({ id: m.id, result })
        } catch (err) {
          this.post({ id: m.id, error: error(err) })
        }
      })
    )
  }
  private post(message: unknown) {
    if (!this.disposed) void this.panel.webview.postMessage(message)
  }
  follow(uri: v.Uri) {
    const name = rel(this.root, uri)
    if (!name || name.split('/').some((n) => n.toLowerCase() === '.naimov')) return
    this.initial = name
    this.post({ type: 'follow', path: name })
  }
  async load() {
    const view = this.panel.webview
    const dist = v.Uri.joinPath(this.context.extensionUri, 'dist')
    const asset = (name: string) => view.asWebviewUri(v.Uri.joinPath(dist, name)).toString()
    const nonce = randomBytes(18).toString('hex')
    const template = await fs.readFile(v.Uri.joinPath(dist, 'browser.html').fsPath, 'utf8')
    view.html = template
      .replaceAll('__NONCE__', nonce)
      .replaceAll('__CSP__', view.cspSource)
      .replaceAll('__CSS__', asset('browser.css'))
      .replaceAll('__JS__', asset('view.js'))
    this.listeners.push(
      this.panel.onDidChangeViewState(() => {
        this.changed()
        this.witnessChanged()
      })
    )
    this.tick = setInterval(() => {
      if (this.panel.visible && !this.scanRunning && this.client.active) this.post({ type: 'tick' })
    }, 1800)
  }
  recording(status: RecordingStatus) {
    this.post({ type: 'recording', ...status })
    this.changed()
  }
  private analyticsRequested = false
  private update?: NodeJS.Immediate
  showAnalytics() {
    this.analyticsRequested = true
    this.post({ type: 'analytics' })
  }
  witnessChanged() {
    if (!this.disposed && this.panel.visible && this.client.active) this.post({ type: 'witnessChanged' })
  }
  changed() {
    if (this.disposed || !this.panel.visible || this.update) return
    this.update = setImmediate(() => {
      this.update = undefined
      if (this.disposed || !this.panel.visible) return
      this.post({ type: 'tick' })
    })
  }
  private async scan(force: boolean, quiet: boolean) {
    if (this.scanRunning && quiet) return
    this.scanRunning = true
    try {
      const locations = this.context.globalState.get<Locations>('storage.' + this.key, initialLocations())
      const extra = this.context.globalState.get<string[]>(this.extraKey, [])
      const found = await discover(this.root, locations, extra, {
        local: local(),
        rust: process.env.NAIMOV_LOCAL || local(),
      })
      if (this.disposed) return
      if (quiet && this.fingerprint === found.fingerprint && this.client.active) return
      this.discovered = found
      const response = await this.client.call('scan', { stores: found.stores, force })
      this.fingerprint = found.fingerprint
      this.lastReports = response.reports.concat(found.notices)
      return {
        ...response,
        reports: this.lastReports,
        bookmarks: this.bookmarks,
        project: this.folder.name,
        analytics: this.analyticsRequested,
        testing: this.context.extensionMode === v.ExtensionMode.Test,
        recording: this.actions.status(this.folder).active,
        paused: this.actions.status(this.folder).paused,
        issue: this.actions.status(this.folder).issue,
        mode: this.actions.status(this.folder).mode,
        path: this.initial || response.suggested,
        extra,
      }
    } finally {
      this.scanRunning = false
    }
  }
  private savedMarkers() {
    return this.context.globalState.get<unknown>(this.pinKey, [])
  }
  private versionOf(value: unknown) {
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  private checkMarkers() {
    if (this.disposed || !v.workspace.isTrusted || this.marksLocked)
      throw Error('Reopen History with the original unlocked profile to access notes and bookmarks.')
    assertProfile(this.context)
    if (this.markerVersion !== this.versionOf(this.savedMarkers()))
      throw Error('Notes or bookmarks changed in another window. Reopen History to see the latest version.')
  }
  private async writeMarkers(updated: Marker[]) {
    this.checkMarkers()
    const saved = encodeMarkers(updated, this.pinKey)
    await this.context.globalState.update(this.pinKey, saved)
    this.markerVersion = saved
    this.bookmarks = updated
    this.actions.witness?.notes(this.folder, updated)
    return updated
  }
  private async saveNote(a: any) {
    // Ignore any time, file, sequence and store supplied by the webview.
    // Resolve a new anchor inside the history worker. Never move an existing note.
    const prior = this.bookmarks.filter(isNote).find((m) => m.id === a.id)
    if ((a.id !== undefined || a.remove) && !prior) throw Error('That note no longer exists. Reopen History.')
    if (a.remove && prior) {
      if (
        (await v.window.showWarningMessage(
          'Delete this timeline note?',
          {
            modal: true,
            detail:
              prior.title + '\n\nThis removes the note from this profile. Existing shares keep their copies.',
          },
          'Delete note'
        )) !== 'Delete note'
      )
        return this.bookmarks
      return this.writeMarkers(this.bookmarks.filter((m) => m.id !== prior.id))
    }
    const anchor =
      prior ??
      (await this.client.call<NoteAnchor>('noteAnchor', {
        index: a.index,
        id: a.event,
        recordHash: a.recordHash,
      }))
    const next = makeNote(anchor, a.title, a.note, prior?.id)
    const updated = prior
      ? this.bookmarks.map((m) => (m.id === prior.id ? next : m))
      : [...this.bookmarks, next]
    return this.writeMarkers(updated.sort((a, b) => a.time - b.time))
  }
  private async mark(a: any) {
    if (this.marksLocked || !hasSecret()) throw Error('Unlock the original bookmarks before changing them.')
    const at = num(a.time)
    if (at === undefined) return
    let updated: Marker[]
    const prior = this.bookmarks.find((b) => b.id === a.id)
    if (prior && isNote(prior)) throw Error('Use the note editor to change a timeline note.')
    if (a.remove && prior) {
      if (
        (await v.window.showWarningMessage(
          'Remove bookmark “' + prior.title + '”?',
          { modal: true },
          'Remove'
        )) !== 'Remove'
      )
        return this.bookmarks
      updated = this.bookmarks.filter((b) => b.id !== prior.id)
    } else {
      const title = await v.window.showInputBox({
        title: 'Bookmark history',
        prompt: 'Name this point or range',
        value: prior?.title ?? '',
        ignoreFocusOut: true,
        validateInput: (s) =>
          !s.trim() ? 'Enter a title' : s.length > 120 ? 'Use up to 120 characters' : undefined,
      })
      if (!title) return this.bookmarks
      const note = await v.window.showInputBox({
        title: 'Bookmark · ' + title,
        prompt: 'Optional note · kept outside the recording',
        value: prior?.note ?? '',
        ignoreFocusOut: true,
      })
      if (note === undefined) return this.bookmarks
      const marker = {
        id: prior?.id ?? randomUUID(),
        time: at,
        event: input(a.event),
        file: input(a.file, 4096),
        end: num(a.end),
        title: title.trim(),
        note: note.slice(0, 3000),
      }
      updated = [...this.bookmarks.filter((b) => b.id !== marker.id), marker].sort((a, b) => a.time - b.time)
    }
    if (!hasSecret()) throw Error('Unlock bookmarks before saving changes.')
    return this.writeMarkers(updated)
  }
  private async addStore(a: any) {
    const dirs = this.context.globalState.get<string[]>(this.extraKey, [])
    if (a.forget) {
      if (!dirs.includes(a.forget)) return
      if (
        (await v.window.showWarningMessage(
          'Remove this browser shortcut? History stays in place.',
          { modal: true },
          'Remove'
        )) !== 'Remove'
      )
        return
      await this.context.globalState.update(
        this.extraKey,
        dirs.filter((d) => d !== a.forget)
      )
    } else {
      const choice = await v.window.showOpenDialog({
        title: 'Select a Pavua history directory ending in vscode or watch',
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
      })
      if (!choice || choice[0].scheme !== 'file') return
      const dir = await realDirectory(choice[0].fsPath)
      if (!sources.some((s) => s === path.basename(dir).toLowerCase()))
        throw Error('Choose the individual tool directory containing its log files.')
      if (!dirs.includes(dir)) await this.context.globalState.update(this.extraKey, [...dirs, dir])
    }
    return this.scan(false, false)
  }
  private async request(method: string, a: any): Promise<any> {
    switch (method) {
      case 'scan':
        return this.scan(!!a.force, !!a.quiet)
      case 'witnessPositions':
      case 'timeline': {
        const opts = a.options ?? {}
        const notes = this.bookmarks
          .filter(isNote)
          .map(({ id, event, recordHash }) => ({ id, event, recordHash }))
        const witness = this.actions.witness?.timeline(this.folder)
        const pins = witness?.markers.map((m) => m.receipt) ?? []
        const result =
          method === 'witnessPositions'
            ? { pinPositions: pins.length ? await this.client.call('witnessPositions', { pins }) : [] }
            : await this.client.call('timeline', {
                options: opts,
                keep: a.keep,
                at: a.at,
                notes,
                pins,
              })
        const indices = new Map<string, number>(result.pinPositions ?? [])
        const display = witness && {
          state: witness.state,
          markers: witness.markers.flatMap((m) => {
            const index = indices.get(m.receipt)
            return index === undefined
              ? []
              : [{ index, kind: m.kind, label: m.label + ' · through #' + m.seq }]
          }),
        }
        if (method === 'witnessPositions') return display
        this.lastReports = result.reports.concat(this.discovered?.notices ?? [])
        return { ...result, pinPositions: undefined, reports: this.lastReports, witness: display }
      }
      case 'frame': {
        const frame = await this.client.call('frame', a)
        if (a.compare === 'current' && frame.path) {
          const doc = v.workspace.textDocuments.find(
            (d) =>
              d.uri.scheme === 'file' &&
              canonical(d.uri.fsPath) === canonical(path.join(this.root, frame.path)) &&
              d.isDirty
          )
          if (doc) {
            const text = doc.getText()
            const size = Buffer.byteLength(text)
            frame.other =
              size <= 1024 * 1024
                ? { path: frame.path, text, size, dirty: true }
                : { path: frame.path, text: '', size, large: true, dirty: true }
          }
        }
        return frame
      }
      case 'batch':
      case 'stats':
      case 'tree':
        return this.client.call(method, a)
      case 'share':
        if (typeof a.id !== 'string' || !a.id || !Number.isSafeInteger(a.index) || a.index < 0)
          throw Error('Select a recorded history point first.')
        // No destination, allowlist or pin is accepted from the page.
        await this.share.run({ index: a.index, id: a.id })
        return
      case 'marks':
      case 'saveNote': {
        if (this.writingMarkers) throw Error('Finish the previous note or bookmark change first.')
        this.checkMarkers()
        this.writingMarkers = true
        try {
          return await (method === 'marks' ? this.mark(a) : this.saveNote(a))
        } finally {
          this.writingMarkers = false
        }
      }
      case 'location':
        return this.addStore(a)
      case 'start':
        await this.actions.start(this.folder)
        return this.scan(false, false)
      case 'stop':
        await this.actions.stop(this.folder)
        return this.scan(false, false)
      case 'securityDashboard':
        this.actions.witness?.open(this.folder)
        return true
      case 'storage':
        await this.actions.storage(this.folder)
        return
      case 'open':
      case 'diff': {
        const frame: any = await this.request('frame', a)
        const name = frame.path || 'history.txt'
        if (frame.selected.binary || frame.selected.large || frame.selected.absent)
          throw Error('Choose a text revision up to 1 MiB to open a virtual document.')
        const uri = this.views.create(name, frame.selected.text)
        if (method === 'diff') {
          if (frame.other.binary || frame.other.large) throw Error('Choose two text revisions to compare.')
          await v.commands.executeCommand(
            'vscode.diff',
            this.views.create(name, frame.other.text),
            uri,
            'History · ' + name + ' · #' + frame.event.seq,
            { preview: true }
          )
        } else await v.window.showTextDocument(uri, { preview: true, viewColumn: v.ViewColumn.Beside })
        return
      }
      case 'restore':
      case 'export':
      case 'undo': {
        if (
          method !== 'undo' &&
          !(method === 'restore' && a.scope === 'batch') &&
          !['project', 'selected', 'lines', 'file'].includes(a.scope)
        )
          throw Error('Choose a restore scope.')
        if (method !== 'undo' && (!a.id || !Number.isSafeInteger(a.index)))
          throw Error('Select a history point first.')
        if (method !== 'undo' && this.lastReports.some((r) => r.issue && r.issue !== 'Offline or missing'))
          throw Error(
            'History has a verification failure. Repair or disconnect the affected store before restoring.'
          )
        if (
          method === 'restore' &&
          (a.scope === 'project' || a.scope === 'selected' || a.scope === 'batch') &&
          this.lastReports.some((r) => r.issue === 'Offline or missing')
        )
          throw Error('Reconnect offline stores and refresh before restoring multiple files.')
        return this.restore.run(method, a as ChangeQuery, () => this.client.call('choose', a))
      }
      case 'presented': {
        if (this.context.extensionMode === v.ExtensionMode.Test)
          this.testFrames.push({
            path: a.path,
            index: a.index,
            count: a.count,
            kind: a.kind,
            seq: a.seq,
            text: a.text,
          })
        return
      }
      default:
        throw Error('Unsupported browser request.')
    }
  }
}
