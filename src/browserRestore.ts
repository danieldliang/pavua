import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import * as v from 'vscode'
import {
  applyRestore,
  previewRestore,
  previewUndo,
  previewLines,
  listSnapshots,
  exportFile,
  exportFiles,
  type RestorePlan,
  type RestoreChange,
} from './restore'
import { isInside, canonical } from './storage'
import { realDirectory } from './discovery'
import type { ChangeQuery } from './historyEngine'

export class ReadOnlyViews implements v.TextDocumentContentProvider {
  private docs = new Map<string, string>()
  provideTextDocumentContent(uri: v.Uri) {
    return this.docs.get(uri.toString()) ?? ''
  }
  free(uri: v.Uri) {
    this.docs.delete(uri.toString())
  }
  create(name: string, text: string) {
    const uri = v.Uri.from({ scheme: 'naimov-history', path: '/' + randomUUID() + '/' + path.basename(name) })
    this.docs.set(uri.toString(), text)
    return uri
  }
  register(context: v.ExtensionContext) {
    context.subscriptions.push(
      v.workspace.registerTextDocumentContentProvider('naimov-history', this),
      v.workspace.onDidCloseTextDocument((d) => this.free(d.uri))
    )
  }
}

async function range(prompt: string, value: string) {
  const error = (entry: string) => {
    if (!/^[1-9]\d{0,8}(?:-[1-9]\d{0,8})?$/.test(entry)) return 'Use 3 or 3-8 for an inclusive line range.'
    const [start, end] = entry.split('-').map(Number)
    return end && end < start ? 'End must follow start.' : undefined
  }
  const input = await v.window.showInputBox({ prompt, value, validateInput: error, ignoreFocusOut: true })
  if (!input) return
  const [start, end = start] = input.split('-').map(Number)
  return { start, end }
}
function scopeName(name: string) {
  return name.replace(/[\r\n\t\u0000-\u001f]/g, ' ')
}
function showBytes(b?: Buffer) {
  if (!b) return ''
  if (b.length > 1024 * 1024 || b.includes(0))
    return '[Binary or large file · ' + b.length.toLocaleString() + ' bytes]'
  return b.toString('utf8')
}
export class RestoreUI {
  private busy = false
  constructor(
    readonly project: string,
    readonly safety: string,
    readonly views: ReadOnlyViews,
    readonly protectedRoots: () => string[],
    readonly active: () => boolean
  ) {}
  private check() {
    if (
      !this.active() ||
      !v.workspace.isTrusted ||
      !v.workspace.workspaceFolders?.some((f) => canonical(f.uri.fsPath) === canonical(this.project))
    )
      throw Error('Reopen the trusted project before continuing.')
  }
  private guard(paths: string[]) {
    this.check()
    const files = new Set(paths.map((p) => canonical(path.join(this.project, p))))
    for (const doc of v.workspace.textDocuments) {
      if (doc.uri.scheme === 'file' && doc.isDirty && files.has(canonical(doc.uri.fsPath)))
        throw Error('Save or close the unsaved buffer first · ' + path.basename(doc.uri.fsPath))
    }
  }
  private async destination(dir: string) {
    const physical = await realDirectory(dir)
    for (const p of [this.project, this.safety, ...this.protectedRoots()]) {
      if (isInside(p, physical))
        throw Error('Select an export destination outside the project and history stores.')
    }
    this.check()
  }
  private async export(changes: RestoreChange[], one: boolean) {
    const files = changes.filter((c) => c.data !== null)
    if (!files.length) throw Error('No files to export at that point.')
    if (one) {
      const file = files[0]
      const result = await v.window.showSaveDialog({
        title: 'Export historical file outside the workspace',
        saveLabel: 'Export new file',
        defaultUri: v.Uri.file(path.join(path.dirname(this.project), path.basename(file.path))),
      })
      if (!result || result.scheme !== 'file') return
      await this.destination(path.dirname(result.fsPath))
      await exportFile(result.fsPath, file.data!)
    } else {
      const dir = await v.window.showOpenDialog({
        title: 'Choose an empty export folder outside the project',
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
      })
      if (!dir || dir[0].scheme !== 'file') return
      await this.destination(dir[0].fsPath)
      if ((await fs.readdir(dir[0].fsPath)).length) throw Error('Select an empty folder.')
      await exportFiles(dir[0].fsPath, files)
    }
    void v.window.showInformationMessage('Exported ' + files.length + ' historical file(s).')
  }
  private async review(plan: RestorePlan, undo: boolean, caption: string) {
    const list = plan.changes
    if (!list.length) {
      void v.window.showInformationMessage('These files already match this version.')
      return
    }
    const paths = list.map((i) => i.path)
    const check = () => this.guard(paths)
    check()
    const removed = list.filter((i) => !i.after).length
    const newFiles = list.filter((i) => !i.before).length
    const summary =
      list.length - newFiles - removed + ' modified, ' + newFiles + ' created, ' + removed + ' deleted'
    const choices = list.map((item, index) => ({
      index,
      label: scopeName(item.path),
      description: !item.after ? 'Delete' : !item.before ? 'Create' : 'Replace',
      detail:
        (item.before?.size ?? 0) +
        ' → ' +
        (item.after?.size ?? 0) +
        ' bytes   ·   ' +
        (item.before?.hash.slice(0, 9) ?? 'absent') +
        ' → ' +
        (item.after?.hash.slice(0, 9) ?? 'absent'),
    }))
    for (;;) {
      const pick = await v.window.showQuickPick(
        [
          ...choices,
          {
            index: -1,
            label: '$(check) Continue to confirmation',
            description: summary,
            detail: 'Save a safety snapshot before writing.',
          },
        ],
        {
          title: (undo ? 'Undo preview' : 'Restore preview') + ' · ' + summary,
          placeHolder: 'Select a file for a read-only diff or type “continue” to proceed.',
          ignoreFocusOut: true,
        }
      )
      if (!pick) return
      if (pick.index === -1) break
      const t = list[pick.index]
      await v.commands.executeCommand(
        'vscode.diff',
        this.views.create(t.path, showBytes(t.before?.data)),
        this.views.create(t.path, showBytes(t.after?.data)),
        'Preview · ' + scopeName(t.path) + ' · Current ↔ Proposed',
        { preview: true }
      )
      if (
        (await v.window.showInformationMessage(
          'Preview only · No files have changed.',
          'Return to restore preview'
        )) !== 'Return to restore preview'
      )
        return
    }
    const action = undo ? 'Undo restore' : 'Restore files'
    const ok = await v.window.showWarningMessage(
      action + ' in ' + scopeName(this.project) + '?',
      {
        modal: true,
        detail:
          caption +
          '\n' +
          summary +
          '\n' +
          paths.slice(0, 6).map(scopeName).join('\n') +
          (paths.length > 6 ? '\n…' : '') +
          '\n\nCurrent contents will be kept in an encrypted safety snapshot. Open recorders may log these writes.',
      },
      action
    )
    if (ok !== action) return
    check()
    const id = await v.window.withProgress(
      { location: v.ProgressLocation.Notification, title: 'Saving safety snapshot and applying changes' },
      async () => applyRestore(plan, this.safety, check)
    )
    void v.window.showInformationMessage(
      'Restored ' +
        list.length +
        ' file(s). Safety snapshot ' +
        id.slice(0, 8) +
        ' is available under Undo restore.'
    )
  }
  async run(
    kind: 'restore' | 'export' | 'undo',
    query: ChangeQuery & { range?: string; caption?: string },
    read: () => Promise<RestoreChange[]>
  ) {
    if (this.busy) throw Error('Complete or cancel the open preview first.')
    this.busy = true
    try {
      this.check()
      if (kind === 'undo') {
        const choices = await listSnapshots(this.project, this.safety)
        if (!choices.length) throw Error('No safety snapshots in this workspace yet.')
        const choice = await v.window.showQuickPick(
          choices.map((s) => ({
            id: s.id,
            label: new Date(s.created).toLocaleString() + ' · ' + s.paths.length + ' file(s)',
            description: s.id.slice(0, 8),
            detail: s.paths.slice(0, 3).map(scopeName).join(' · '),
          })),
          { title: 'Undo a previous restore' }
        )
        if (choice)
          await this.review(await previewUndo(this.project, this.safety, choice.id), true, choice.label)
        return
      }
      const changes = await v.window.withProgress(
        {
          location: v.ProgressLocation.Notification,
          title: 'Verifying the recorded history and reconstructing files',
        },
        async () => read()
      )
      this.check()
      if (kind === 'export') return await this.export(changes, query.scope === 'file')
      let plan: RestorePlan
      if (query.scope === 'lines') {
        const src = await range('Lines from the historical file · inclusive', query.range ?? '1')
        if (!src) return
        const dst = await range('Current lines to replace · inclusive', src.start + '-' + src.end)
        if (!dst) return
        const change = changes[0]
        if (!change?.data) throw Error('Choose a text file.')
        plan = await previewLines(this.project, change.path, change.data, src, dst)
      } else {
        plan = await previewRestore(this.project, changes)
      }
      await this.review(plan, false, query.caption ?? 'Recorded file state')
    } finally {
      this.busy = false
    }
  }
}
