import { logo } from './brand'
import { previous } from './compat'
import * as v from 'vscode'
import { checkHistory, checkGitHub, publishGitHub, setupGitHub } from './githubUI'
import { fingerprint } from './secure'
import * as path from 'node:path'
import { realpath } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { isInside, canonical } from './storage'
import { exportFile } from './restore'
import { localPath } from './restorePaths'
import { realDirectory } from './discovery'
import type { HistoryClient } from './historyClient'
import type { ShareOptions, ShareResult, ShareCursor } from './historyEngine'
import type { ShareHeader } from './shareWorker'
import { compareExpectedValues, MAX_PORTABLE_BYTES } from './portable'
import { updateReport } from './verificationReport'
import { addProjectReport, type ProjectResult, type ProjectSource } from './projectInput'
import { offerShareActions } from './sharingInstructions'
import { eligibleNotes, publicNote, type TimelineNote } from './timelineNotes'
import { MAX_PUBLICATION_NOTES, MAX_PUBLICATION_PATHS, MAX_PUBLICATION_BYTES } from './publication'

const extension = '.pavua-share'
const showPath = (s: string) =>
  s
    .replace(
      /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/giu,
      (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')
    )
    .replace(/\$\(/g, '\\$(')
function ranges(input: string, through: number): [number, number][] {
  if (!input.trim()) return []
  const values = input.split(',')
  if (values.length > 256) throw Error('Choose up to 256 ranges.')
  const parsed: [number, number][] = values.map((piece) => {
    if (!/^[1-9]\d*(?:\s*-\s*[1-9]\d*)?$/.test(piece.trim()))
      throw Error('Use inclusive record ranges separated by commas, such as 4, 9-12.')
    const [from, to = from] = piece.split('-').map(Number)
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to < from || to > through)
      throw Error('Use record numbers from 1 through ' + through + ' in ascending order within each range.')
    return [from, to]
  })
  const output: [number, number][] = []
  for (const [a, b] of parsed.sort((x, y) => x[0] - y[0])) {
    const prior = output.at(-1)
    if (prior && a <= prior[1] + 1) prior[1] = Math.max(prior[1], b)
    else output.push([a, b])
  }
  return output
}

export class ShareUI {
  private busy = false
  constructor(
    private readonly project: string,
    private readonly client: HistoryClient,
    private readonly protectedRoots: () => string[],
    private readonly active: () => boolean,
    private readonly notes: () => TimelineNote[] = () => [],
    private readonly context?: v.ExtensionContext,
    private readonly witness?: (result: ShareResult) => string,
    private readonly portable?: {
      mode: (id: string) => 'online' | 'cached' | undefined
      build: (
        result: ShareResult,
        mode: 'online' | 'cached',
        check: () => void
      ) => Promise<{ bytes: Buffer; manifest: string; report: import('./portable').PortableReport }>
    }
  ) {}
  private check() {
    if (
      !this.active() ||
      !v.workspace.isTrusted ||
      v.env.remoteName ||
      !v.workspace.workspaceFolders?.some(
        (f) => f.uri.scheme === 'file' && canonical(f.uri.fsPath) === canonical(this.project)
      )
    )
      throw Error('Reopen the trusted project to share a recorded point.')
  }
  async run(cursor: ShareCursor) {
    if (this.busy) throw Error('A sharing preview is already open.')
    this.busy = true
    try {
      this.check()
      // Only private record digests reach discovery. No bookmark text or
      // local metadata is sent with a share unless the author chooses a note.
      const localNotes = this.notes()
      const noteHashes = [...new Set(localNotes.map((m) => m.recordHash))]
      const options = await v.window.withProgress(
        { location: v.ProgressLocation.Notification, title: 'Verifying the selected journal and cutoff…' },
        () => this.client.call<ShareOptions>('shareOptions', { ...cursor, noteHashes })
      )
      const source = options.source === 'watch' ? 'Filesystem' : 'Editor'
      const point = source + ' #' + options.through + ' · ' + new Date(options.time).toISOString()
      const details = showPath(options.label) + '\n' + showPath(options.directory) + '\n' + point
      this.check()
      const scope = await v.window.showInformationMessage(
        'Share through the selected record?',
        {
          modal: true,
          detail:
            details +
            '\n\nOnly this journal through point A is included. Other stores and later observations are excluded. History filters, bookmarks, the visible file and the playback range do not limit sharing. Choose files first. Notes stay private unless you select them for a disclosed revision.',
        },
        'Choose files'
      )
      if (scope !== 'Choose files') return
      const choice = options.paths.length
        ? await v.window.showQuickPick(
            options.paths.map((file) => ({ label: showPath(file), file, picked: false })),
            {
              canPickMany: true,
              ignoreFocusOut: true,
              title: 'Share / Redact · ' + point,
              placeHolder:
                'Check paths to expose their revisions, including unsaved text. Leave all unchecked for proof only. Select both names for a rename.',
            }
          )
        : []
      if (!choice) return
      const paths = choice.map((row) => row.file)
      if (paths.length > MAX_PUBLICATION_PATHS)
        throw Error('Choose up to ' + MAX_PUBLICATION_PATHS + ' paths.')
      const exclude = paths.length
        ? await v.window.showInputBox({
            title: 'Hide records in the selected journal · through #' + options.through,
            prompt:
              'Optional inclusive record numbers. Hidden text can survive in other snapshots. Exclude a whole file to keep its contents private.',
            placeHolder: '4, 9-12, 31',
            ignoreFocusOut: true,
            validateInput: (s) => {
              try {
                ranges(s, options.through)
                return
              } catch (e) {
                return (e as Error).message
              }
            },
          })
        : ''
      if (exclude === undefined) return
      const hidden = ranges(exclude, options.through)
      this.check()
      const eligible = eligibleNotes(localNotes, options.candidates, paths, hidden)
      const selection = eligible.length
        ? await v.window.showQuickPick(
            eligible.map((m) => ({
              label: showPath(m.title),
              description: '#' + m.seq + ' · ' + showPath(m.file || 'Timeline'),
              detail: showPath(m.note.replace(/\n/g, ' · ')),
              picked: false,
              marker: m,
            })),
            {
              canPickMany: true,
              ignoreFocusOut: true,
              matchOnDescription: true,
              matchOnDetail: true,
              title: 'Include timeline notes? · ' + point,
              placeHolder:
                'Select notes to sign and share in full. Leave all unchecked to keep them private. Only disclosed revisions are listed.',
            }
          )
        : []
      if (!selection) return
      if (selection.length > MAX_PUBLICATION_NOTES)
        throw Error('Choose at most ' + MAX_PUBLICATION_NOTES + ' notes.')
      const selected = selection.map((s) => s.marker)
      const notes = selected.map(publicNote)
      const recheck = () => {
        this.check()
        if (!selected.length) return
        const current = new Set(this.notes())
        if (selected.some((m) => !current.has(m)))
          throw Error('A selected note has changed. Review your selection again.')
      }
      recheck()
      const result = await v.window.withProgress(
        {
          location: v.ProgressLocation.Notification,
          title: 'Preparing and verifying a redacted history preview…',
        },
        () =>
          this.client.call<ShareResult>('prepareShare', {
            ...cursor,
            through: options.through,
            expectedHash: options.expectedHash,
            paths,
            hidden,
            notes,
          })
      )
      recheck()
      if (result.noteCount !== notes.length) throw Error('Could not verify the selected timeline notes.')
      const coverage =
        'Signed records #' +
        result.first +
        '–#' +
        result.through +
        (result.legacyThrough ? ' · earlier unsigned records excluded through #' + result.legacyThrough : '')
      const counts =
        result.disclosed +
        ' disclosed · ' +
        result.hidden +
        ' hidden · ' +
        result.gaps +
        (result.gaps === 1 ? ' gap' : ' gaps')
      const chosen =
        paths.slice(0, 8).map(showPath).join('\n') +
        (paths.length > 8 ? '\n… and ' + (paths.length - 8) + ' more' : '')
      const hiddenList = hidden.map(([a, b]) => (a === b ? String(a) : a + '–' + b)).join(', ')
      const portableMode = this.portable?.mode(result.journalId)
      const preview = [
        details,
        coverage,
        counts,
        paths.length ? 'Allowed paths (' + paths.length + ')\n' + chosen : 'No paths allowed. Proof only.',
        hidden.length ? 'Hidden record ranges · ' + hiddenList : '',
        notes.length
          ? 'Signed author notes (' +
            notes.length +
            ') · Full text will be readable. Notes are signed when exported and may mention hidden content. Recipients can read them in pavua or the offline readers.\n' +
            notes
              .slice(0, 6)
              .map((m) => '#' + m.seq + ' · ' + showPath(m.title))
              .join('\n') +
            (notes.length > 6 ? '\n… and ' + (notes.length - 6) + ' more' : '')
          : localNotes.length
            ? 'No notes included. Private notes and bookmarks stay in this profile.'
            : '',
        'Disclosed revisions are plaintext snapshots, including paths, times and possible secrets or drafts. Text hidden at one record can remain in other revisions. Cancel and exclude the entire file if needed.',
        'The signed proof retains sequence numbers, categories, sources, linked file tokens, a journal ID and public signer information. It omits private keys and terminal streams. No file is sent.',
      ]
        .filter(Boolean)
        .join('\n\n')
      const info = portableMode
        ? [
            'Include portable proofs to let the recipient verify timestamps offline. Proofs expose the GitHub account, repository, IDs, times and signed checkpoints through this cutoff.',
            portableMode === 'online'
              ? 'pavua will request GitHub and FreeTSA timestamps for this signed disclosure after you choose a destination. Publication may complete even if saving is interrupted. Missing proofs will be shown.'
              : 'Witnessing is disabled. Only cached evidence will be used.',
            'Choose Local signature only to exclude provider evidence and skip timestamp requests for this export.',
          ].join('\n\n')
        : 'When GitHub witnessing is enabled, saving queues a digest of this export on GitHub.'
      const exportChoice = await v.window.showWarningMessage(
        'Save this plaintext share?',
        { modal: true, detail: preview + '\n\n' + info },
        ...(portableMode ? ['Include portable proofs', 'Local signature only'] : ['Choose destination'])
      )
      if (!exportChoice) return
      const include = exportChoice === 'Include portable proofs'
      const dest = await v.window.showSaveDialog({
        title: 'Save a new share outside the project and history stores',
        saveLabel: 'Save new share',
        filters: { 'pavua history': ['pavua-share'] },
        defaultUri: v.Uri.file(
          path.join(path.dirname(this.project), 'history-through-' + result.through + extension)
        ),
      })
      if (!dest) return
      if (dest.scheme !== 'file' || dest.authority || path.extname(dest.fsPath).toLowerCase() !== extension)
        throw Error('Choose a new local .pavua-share file.')
      const output = localPath(dest.fsPath)
      const directory = await realDirectory(path.dirname(output))
      if ([this.project, ...this.protectedRoots()].some((root) => isInside(root, directory)))
        throw Error('Save outside open projects and history storage.')
      recheck()
      const portable =
        include && portableMode
          ? await v.window.withProgress(
              {
                location: v.ProgressLocation.Notification,
                title: 'pavua · Collecting and checking offline evidence…',
              },
              () => this.portable!.build(result, portableMode, recheck)
            )
          : undefined
      recheck()
      if (include && !portable) throw Error('Portable evidence is unavailable. Review sharing settings.')
      await exportFile(output, portable?.bytes ?? result.bytes)
      const witness = portable
        ? portable.report.detail +
          (portable.report.state !== 'verified'
            ? '\n\nThis file is a snapshot. After outstanding proofs arrive, export again for updated coverage.'
            : '')
        : portableMode
          ? ''
          : (this.witness?.(result) ?? '')
      const copy = async (text: string) => {
        try {
          await v.env.clipboard.writeText(text)
        } catch {
          void v.window.showWarningMessage('Your share is saved. pavua could not write to the clipboard.')
        }
      }
      const response = await offerShareActions(
        !!this.context && !witness,
        (...actions) =>
          v.window.showInformationMessage(
            'Share saved locally through #' + result.through,
            {
              modal: true,
              detail:
                (witness ? witness + '\n\n' : '') +
                'Send the .pavua-share file to your recipient. The sharing instructions include links to the web verifier and the offline reader.' +
                (portable?.report.fullName ? '\n\nGitHub repository · ' + portable.report.fullName : '') +
                '\n\nYou can send verification details separately through a trusted channel. The share makes no claim about later records.',
            },
            ...actions
          ),
        copy
      )
      if (response === 'Witness on GitHub…' && this.context) {
        await offerCheckpoint(this.context, result)
      }
      if (response === 'Copy verification details') {
        await copy(
          [
            'pavua · signed through record #' +
              result.through +
              (notes.length ? ' · author notes included (' + notes.length + ')' : ''),
            'Signer fingerprint (SHA-256)',
            result.fingerprint,
            'Endpoint receipt',
            result.receipt,
            ...(portable
              ? ['Manifest digest', portable.manifest]
              : witness
                ? ['Exact export tag', result.shareTag]
                : []),
          ].join('\n')
        )
      }
    } finally {
      this.busy = false
    }
  }
}

async function offerCheckpoint(
  context: v.ExtensionContext,
  share: Pick<ShareHeader, 'fingerprint' | 'receipt' | 'through' | 'shareTag'>
) {
  try {
    await publishGitHub(context, share)
  } catch (e) {
    void v.window.showWarningMessage(
      'pavua · The local share is unchanged. GitHub checkpoint not confirmed. ' + (e as Error).message
    )
  }
}

async function openShare(context: v.ExtensionContext, publish = false, resource?: v.Uri) {
  const choice = resource
    ? [resource]
    : await v.window.showOpenDialog({
        title: publish
          ? 'Choose a share signed by your active pavua profile'
          : 'Verify and replay a shared pavua history',
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: { 'pavua history': ['pavua-share', previous + '-share'] },
      })
  if (!choice) return
  const file = choice[0]
  if (file.scheme !== 'file' || file.authority) throw Error('Choose a local share file.')
  const worker = new Worker(path.join(__dirname, 'shareWorker.js'), {
    workerData: {
      kind: 'readShare',
      file: file.fsPath,
      pins: publish ? { key: fingerprint() } : {},
    },
    resourceLimits: { maxOldGenerationSizeMb: 768, stackSizeMb: 4 },
  })
  let panel: v.WebviewPanel | undefined
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    void worker.terminate()
    panel?.dispose()
  }
  const failure = () =>
    new Error(
      'Could not verify the signed history or its witness evidence. Check the original file. Size limits are ' +
        Math.floor(MAX_PORTABLE_BYTES / (1024 * 1024)) +
        ' MiB for portable shares and ' +
        Math.floor(MAX_PUBLICATION_BYTES / (1024 * 1024)) +
        ' MiB for legacy shares.'
    )
  try {
    const header = await v.window.withProgress(
      {
        location: v.ProgressLocation.Notification,
        title: 'Verifying history, notes and time evidence offline…',
        cancellable: true,
      },
      (_, token) =>
        new Promise<ShareHeader>((resolve, reject) => {
          const cancel = token.onCancellationRequested(() => done())
          const timer = setTimeout(() => done(), 180000)
          function done(data?: ShareHeader) {
            clearTimeout(timer)
            cancel.dispose()
            if (data?.type === 'header') resolve(data)
            else reject(token.isCancellationRequested ? new v.CancellationError() : failure())
          }
          worker.once('message', done)
          worker.on('error', () => {
            if (panel) dispose()
            else done()
          })
          worker.on('exit', () => {
            if (panel) dispose()
            else done()
          })
        })
    )
    if (publish) {
      dispose()
      if (header.portable) {
        void v.window.showInformationMessage(
          'This command applies to legacy shares. Portable shares bind a signed manifest at export. Choose Settings → Verify a shared history… to review the embedded evidence offline.'
        )
        return
      }
      await offerCheckpoint(context, header)
      return
    }
    const view = (panel = v.window.createWebviewPanel(
      'pavua.share',
      'pavua · Shared history #' + header.through,
      v.ViewColumn.Active,
      {
        enableScripts: true,
        enableCommandUris: false,
        localResourceRoots: [],
      }
    ))
    view.iconPath = v.Uri.joinPath(context.extensionUri, 'media', 'pavua.png')
    context.subscriptions.push(view)
    let pending = false,
      requested: number | undefined
    const send = () => {
      if (disposed || pending || requested === undefined) return
      pending = true
      worker.postMessage(requested)
      requested = undefined
    }
    let comparing = false
    let targetLabel = ''
    let targetIndex = -1
    const comparisons = new Map<number, boolean>()
    let project: ProjectResult | undefined
    let ticket = 0
    let progress: { done: number; total: number } | undefined
    const comparisonSummary = () => ({
      checked: comparisons.size,
      different: Array.from(comparisons.values()).filter((match) => !match).length,
    })
    let lastCheck = compareExpectedValues(header, {})
    let editingPins = false
    let saving = false
    const reviewReady = () => !disposed && view.visible && !editingPins && !lastCheck.mismatch.length
    async function saveReport() {
      if (saving || disposed) return
      if (comparing || !reviewReady()) {
        void view.webview.postMessage({ type: 'reportClosed' })
        return
      }
      saving = true
      const checked = lastCheck
      const current = () => reviewReady() && checked === lastCheck
      try {
        if (v.env.remoteName) throw Error('A local window is required.')
        const dest = await v.window.showSaveDialog({
          title: 'Save a new verification report outside projects and private storage',
          saveLabel: 'Save new report',
          filters: { 'pavua verification report': ['json'] },
        })
        if (!dest || !current()) return
        if (dest.scheme !== 'file' || dest.authority || path.extname(dest.fsPath).toLowerCase() !== '.json')
          throw Error('Choose a new local JSON file.')
        const output = localPath(dest.fsPath)
        const directory = await realDirectory(path.dirname(output))
        const roots = [
          ...(v.workspace.workspaceFolders ?? []).map((f) => f.uri),
          context.extensionUri,
          context.storageUri,
          context.globalStorageUri,
        ]
        for (const root of roots) {
          if (root?.scheme !== 'file' || root.authority || /^[\\/]{2}/.test(root.fsPath)) continue
          if (isInside(root.fsPath, directory)) throw Error('Protected destination.')
          // A workspace may itself have been opened through a junction.
          const actual = await realpath(root.fsPath).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== 'ENOENT') throw e
          })
          if (actual && isInside(actual, directory)) throw Error('Protected destination.')
        }
        // Only the native picker can choose the destination. Report data
        // comes from this immutable worker result and completed local checks.
        if (!current()) return
        if (!header.verificationReport) throw Error('No verified report.')
        const base = updateReport(
          header.verificationReport,
          checked.matched,
          [...comparisons].map(([index, matches]) => ({ path: header.files[index].path, matches }))
        )
        const report = project ? addProjectReport(base, project.report) : base
        await exportFile(output, Buffer.from(JSON.stringify(report, null, 2) + '\n'))
        if (!disposed) void v.window.showInformationMessage('Saved a new pavua verification report.')
      } catch {
        if (!disposed)
          void v.window.showWarningMessage(
            'Could not save the report. Choose a new local .json file outside projects and private storage. Existing files cannot be replaced.'
          )
      } finally {
        saving = false
        if (!disposed) void view.webview.postMessage({ type: 'reportClosed' })
      }
    }
    function cancelProject() {
      if (!progress) return
      worker.postMessage({ type: 'cancelProject', ticket })
      ++ticket
      progress = undefined
      comparing = false
      void view.webview.postMessage({ type: 'projectClear' })
    }
    async function compareProject(source: ProjectSource) {
      if (
        (source !== 'folder' && source !== 'zip') ||
        comparing ||
        saving ||
        !reviewReady() ||
        !header.files.length ||
        !v.workspace.isTrusted ||
        v.env.remoteName
      )
        return
      comparing = true
      const folder = source === 'folder'
      const checked = lastCheck
      try {
        const picked = await v.window.showOpenDialog({
          title:
            (folder ? 'Select the project root' : 'Select a project ZIP') + ' for cutoff #' + header.through,
          openLabel: folder ? 'Compare folder' : 'Compare ZIP',
          canSelectFiles: !folder,
          canSelectFolders: folder,
          canSelectMany: false,
          ...(folder ? {} : { filters: { 'ZIP archives': ['zip'] } }),
        })
        if (!picked?.length || !reviewReady() || checked !== lastCheck || !v.workspace.isTrusted) return
        project = undefined
        comparisons.clear()
        void view.webview.postMessage({ type: 'comparisons', ...comparisonSummary() })
        const selected = picked[0]
        if (selected.scheme !== 'file' || selected.authority) throw Error()
        const candidate = localPath(selected.fsPath)
        progress = { done: 0, total: 0 }
        void view.webview.postMessage({ type: 'projectProgress', ...progress })
        worker.postMessage({ type: 'project', source, candidate, ticket: ++ticket })
      } catch {
        progress = undefined
        if (!disposed)
          void view.webview.postMessage({
            type: 'projectError',
            message: 'Choose a local folder or ZIP outside private history storage.',
          })
      } finally {
        if (!progress) comparing = false
      }
    }
    async function compare(index: number) {
      if (comparing || saving || !reviewReady() || !v.workspace.isTrusted || !Number.isSafeInteger(index))
        return
      comparing = true
      try {
        // The selected number is only an index into verified metadata. Never
        // resolve a package field or page-provided path against local files.
        const candidates = header.files
          .map((f, i) => ({
            index: i,
            label: showPath(f.path),
            description:
              (header.rows[f.seq - header.first]?.source === 'watch' ? 'Filesystem bytes' : 'Editor buffer') +
              ' · #' +
              f.seq,
            status: f.status,
          }))
          .filter((f) => f.status === 'verified')
        const selected =
          index === -1
            ? await v.window.showQuickPick(candidates, {
                title: 'Which disclosed file should be compared at the cutoff?',
                ignoreFocusOut: true,
              })
            : candidates.find((f) => f.index === index)
        if (!selected || disposed) return
        const picked = await v.window.showOpenDialog({
          title: 'Compare local bytes with ' + selected.label + ' at cutoff #' + header.through,
          openLabel: 'Compare file',
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: false,
        })
        if (!picked || !reviewReady() || !v.workspace.isTrusted) return
        project = undefined
        void view.webview.postMessage({ type: 'projectClear' })
        if (picked[0].scheme !== 'file' || picked[0].authority) throw Error()
        const candidate = localPath(picked[0].fsPath)
        targetIndex = selected.index
        targetLabel = selected.label + ' at cutoff #' + header.through
        worker.postMessage({ index: selected.index, candidate })
      } catch {
        targetLabel = ''
        targetIndex = -1
        void v.window.showWarningMessage('Choose a regular local file outside history storage.')
      } finally {
        if (!targetLabel) comparing = false
      }
    }
    let checkingGitHub = false
    async function checkWitness() {
      const active = () => !disposed && v.workspace.isTrusted && view.visible
      if (header.portable || checkingGitHub || !active()) return
      checkingGitHub = true
      try {
        await view.webview.postMessage({ type: 'github', state: 'checking' })
        const checked = await checkGitHub(header.shareTag, active)
        if (!disposed)
          await view.webview.postMessage(
            checked
              ? {
                  type: 'github',
                  state: 'verified',
                  repo: checked.verified.repo.fullName,
                  publishedAt: checked.verified.publishedAt,
                  idsPinned: checked.pinned,
                }
              : { type: 'github', state: 'idle' }
          )
      } catch (e) {
        if (!disposed)
          void view.webview.postMessage({
            type: 'github',
            state: 'unavailable',
            detail: (e as Error).message,
          })
      } finally {
        checkingGitHub = false
      }
    }
    async function checkContinuity() {
      const active = () => !disposed && v.workspace.isTrusted && view.visible
      if (header.portable || checkingGitHub || !active()) return
      checkingGitHub = true
      try {
        await view.webview.postMessage({ type: 'continuity', state: 'checking' })
        const result = await checkHistory(
          {
            journalId: header.journal,
            first: header.first,
            through: header.through,
            fingerprint: header.fingerprint,
            receipts: header.receipts,
            signerPinned: lastCheck.matched.includes('key'),
            receiptPinned: lastCheck.matched.includes('receipt'),
            gaps: header.gaps,
            hidden: header.hidden,
            shareTag: header.shareTag,
            notes: header.notes.length,
          },
          active
        )
        if (!disposed)
          await view.webview.postMessage({ type: 'continuity', ...(result ?? { state: 'idle' }) })
      } catch (e) {
        if (!disposed)
          void view.webview.postMessage({
            type: 'continuity',
            state: 'unavailable',
            detail: (e as Error).message,
          })
      } finally {
        checkingGitHub = false
      }
    }
    const messages = view.webview.onDidReceiveMessage((m) => {
      if (m?.type === 'editingPins') {
        cancelProject()
        editingPins = true
        lastCheck = compareExpectedValues(header, {})
      } else if (m?.type === 'checkPins') {
        if (disposed || !Number.isSafeInteger(m.request)) return
        editingPins = false
        lastCheck = compareExpectedValues(
          {
            fingerprint: header.fingerprint,
            receipt: header.receipt,
            manifest: header.portable?.report.manifest,
          },
          m
        )
        void view.webview.postMessage({ type: 'pinResult', request: m.request, ...lastCheck })
      } else if (m?.type === 'saveReport') void saveReport()
      else if (m?.type === 'checkGitHub') void checkWitness()
      else if (m?.type === 'compare') void compare(m.index)
      else if (m?.type === 'compareProject') void compareProject(m.source)
      else if (m?.type === 'cancelProject') cancelProject()
      else if (m?.type === 'checkContinuity') void checkContinuity()
      else if (m?.type === 'ready') {
        void view.webview.postMessage({
          ...header,
          receipts: undefined,
          verificationReport: undefined,
          canReport: !!header.verificationReport,
          lastCheck,
          editingPins,
          comparisons: comparisonSummary(),
        })
        if (progress) void view.webview.postMessage({ type: 'projectProgress', ...progress })
        else if (project) void view.webview.postMessage({ type: 'projectResult', ...project })
      } else if (
        m?.type === 'revision' &&
        Number.isSafeInteger(m.index) &&
        m.index >= 0 &&
        m.index < header.rows.length
      ) {
        requested = m.index
        send()
      }
    })
    worker.on('message', (data) => {
      if (disposed) return
      if (
        data?.type === 'projectProgress' ||
        data?.type === 'projectResult' ||
        data?.type === 'projectError'
      ) {
        if (!progress || data.ticket !== ticket) return
        if (data.type === 'projectProgress') {
          progress = { done: data.done, total: data.total }
          void view.webview.postMessage({ type: 'projectProgress', ...progress })
          return
        }
        progress = undefined
        comparing = false
        if (data.type === 'projectError') {
          void view.webview.postMessage({ type: 'projectError', message: data.message })
        } else {
          project = { report: data.report, extras: data.extras, root: data.root }
          void view.webview.postMessage({ type: 'projectResult', ...project })
        }
        return
      }
      if (data?.type === 'compared') {
        if (!comparing || targetIndex < 0) return
        if (typeof data.match === 'boolean') comparisons.set(targetIndex, data.match)
        else comparisons.delete(targetIndex)
        targetIndex = -1
        void view.webview.postMessage({ type: 'comparisons', ...comparisonSummary() })
        if (data.match === true)
          void v.window.showInformationMessage(
            'Local bytes match the signed snapshot for ' + targetLabel + '.'
          )
        else if (data.match === false)
          void v.window.showWarningMessage(
            'Local bytes differ from the signed snapshot for ' + targetLabel + '.'
          )
        else
          void v.window.showWarningMessage(
            'Cannot compare this file. Choose a stable, unlinked local file up to 16 MiB with a verified endpoint.'
          )
        targetLabel = ''
        comparing = false
        return
      }
      if (data?.type !== 'revision') {
        dispose()
        return
      }
      pending = false
      if (requested === undefined) void view.webview.postMessage(data)
      send()
    })
    view.onDidDispose(() => {
      messages.dispose()
      dispose()
    })
    view.webview.html = replayPage()
  } catch (e) {
    dispose()
    if (!(e instanceof v.CancellationError)) throw failure()
  }
}

export function registerShareViewer(context: v.ExtensionContext) {
  context.subscriptions.push(
    v.commands.registerCommand('pavua.setupGitHub', async () => {
      try {
        await setupGitHub(context)
      } catch (e) {
        void v.window.showErrorMessage('pavua · ' + (e as Error).message)
      }
    }),
    v.commands.registerCommand('pavua.witnessShare', async () => {
      try {
        await openShare(context, true)
      } catch (e) {
        void v.window.showErrorMessage('pavua · ' + (e as Error).message)
      }
    }),
    v.commands.registerCommand('pavua.verifyShare', async (resource?: v.Uri) => {
      try {
        await openShare(context, false, resource)
      } catch (e) {
        void v.window.showErrorMessage('pavua · ' + (e as Error).message)
      }
    })
  )
}

// Only the nonce is interpolated. Paths, labels and content are untrusted
// even when signed and enter the DOM only as text.
export function replayPage() {
  const nonce = randomBytes(18).toString('hex')
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>pavua · Shared history</title>
<style nonce="${nonce}">
*{box-sizing:border-box}
[hidden]{display:none!important}
body{
  color-scheme:dark;
  --base:var(--vscode-editor-background,#10151d);
  --ink:var(--vscode-foreground,#e2e8f0);
  --panel:color-mix(in srgb,var(--base) 96%,var(--ink));
  --subtle:color-mix(in srgb,var(--base) 93%,var(--ink));
  --deep:color-mix(in srgb,var(--base) 86%,#050b13);
  --line:color-mix(in srgb,var(--base) 85%,var(--ink));
  --edge:color-mix(in srgb,var(--base) 76%,var(--ink));
  --muted:color-mix(in srgb,var(--base) 31%,var(--ink));
  --accent:#53d6bc;--primary:#082721;--lavender:#c1acf9;--amber:#ffca80;
  --focus:var(--vscode-focusBorder,var(--accent));
  --mono:var(--vscode-editor-font-family,ui-monospace,Consolas,monospace);
  --font:var(--vscode-font-family,"Segoe UI",system-ui,sans-serif);
  --pad:18px;
  margin:0;background:var(--base);color:var(--ink);
  font:var(--vscode-font-size,13px)/1.5 var(--font);
}
.vscode-light,.vscode-high-contrast-light{
  color-scheme:light;--base:var(--vscode-editor-background,#f6f8fa);
  --ink:var(--vscode-foreground,#1e2937);--accent:#087867;--primary:white;
  --lavender:#7147b2;--amber:#895207;
  --panel:color-mix(in srgb,var(--base) 98%,var(--ink));
  --deep:color-mix(in srgb,var(--base) 40%,white);
}
.vscode-high-contrast,.vscode-high-contrast-light{
  --line:var(--vscode-contrastBorder,currentColor);--edge:var(--line);
  --muted:var(--ink);--accent:var(--vscode-textLink-foreground,currentColor);
  --lavender:var(--accent);--amber:var(--vscode-editorWarning-foreground,currentColor);
}
.vscode-high-contrast button.primary,.vscode-high-contrast-light button.primary{background:var(--base);border-color:var(--accent);color:var(--accent)}
h1,h2,h3,p,pre,figure{margin:0}
main{max-width:1460px;margin:auto;padding:0 clamp(12px,2.6vw,38px) 28px;min-width:0}
header,.brand,.proof,.identity,.row,.step,.counter,.field,.controls,#noteNav,.badge,.stamp,#heading,.sectionTitle,.legend{
  display:flex;align-items:center;gap:10px;min-width:0
}
header{min-height:64px;justify-content:space-between;border-bottom:1px solid var(--line);flex-wrap:wrap;padding:13px 0}
.brand{gap:7px;letter-spacing:-.045em;font-size:1.6em;font-weight:700;line-height:1}
.brand svg{color:var(--accent)}
.identity{gap:14px;flex-wrap:wrap}
h1{font-size:1.14em;font-weight:600;letter-spacing:-.015em;padding-left:15px;border-left:1px solid var(--edge)}
.badge,.stamp{
  font-size:.93em;font-weight:550;line-height:1.4;color:var(--amber);gap:6px;
  border:1px solid color-mix(in srgb,currentColor 30%,transparent);
  background:color-mix(in srgb,currentColor 7%,transparent);border-radius:7px;padding:6px 10px
}
.badge.pinned{color:var(--accent)}
.stamp{padding:3px 7px;font-size:.85em;font-weight:600}
.icon{width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.proof{padding:15px 0;gap:16px;justify-content:space-between}
.proof>div{min-width:0}
#proofActions{display:flex;flex-wrap:wrap;align-items:center;gap:5px}
#saveReport svg{width:16px;height:16px}
#fileResult{font-size:.95em;overflow-wrap:anywhere;margin-top:6px;color:var(--accent)}
#fileResult[data-different]{color:var(--amber)}
#cut{font-weight:600;letter-spacing:.005em}
#summary,#scope,#metadata,#coverage,#selection,#hash,#annotationScope,.legend,#emptyNotes{color:var(--muted);font-size:.94em}
#summary{margin-top:3px}
#witness{display:flex;gap:11px;align-items:center;padding:10px var(--pad);margin-bottom:14px;border:1px solid var(--line);border-radius:9px;background:var(--panel)}
#witness>.icon{color:var(--muted);width:18px;height:18px}
#witnessInfo{flex:1;min-width:0;overflow-wrap:anywhere}
#witnessHeading{font-weight:600}
#witnessDetail{font-size:.93em;color:var(--muted);unicode-bidi:plaintext}
#witness[data-state=verified] :is(.icon,#witnessHeading){color:var(--accent)}
#witness[data-state=unavailable] :is(.icon,#witnessHeading){color:var(--amber)}
#witnessActions{display:flex;gap:7px;flex-wrap:wrap;align-items:center;min-width:0}
#witnessActions button,#toggleReport{font-size:.96em;white-space:normal}
#checkContinuity{color:var(--accent);border-color:color-mix(in srgb,var(--accent) 48%,var(--line))}
#continuity{
  --fail:var(--vscode-errorForeground,#ff9c97);--tone:var(--muted);
  margin:-6px 0 14px;border-radius:9px;border:1px solid var(--line);background:var(--panel);min-width:0;
  font-variant-numeric:tabular-nums;overflow-wrap:anywhere
}
:is(.vscode-light,.vscode-high-contrast-light) #continuity{--fail:var(--vscode-errorForeground,#a73331)}
#continuity[data-state=verified]{--tone:var(--accent)}
#continuity:is([data-state=partial],[data-state=unavailable]){--tone:var(--amber)}
#continuity[data-state=conflict]{--tone:var(--fail)}
#continuity .row{padding:10px var(--pad);flex-wrap:wrap;gap:8px 12px}
#continuityInfo{flex:1 1 300px;min-width:0}
#continuityHeading{font-weight:600;color:var(--tone)}
#continuityDetail{font-size:.93em;color:var(--muted);unicode-bidi:plaintext}
#toggleReport{margin-left:auto;background:var(--base)}
#toggleReport[aria-expanded=true] .icon{transform:rotate(180deg)}
#continuityRows{margin:0;padding:0 var(--pad);background:var(--base);border-radius:0 0 9px 9px}
#continuityRows>div{
  display:grid;grid-template-columns:minmax(8em,24%) minmax(0,1fr) 6em;gap:4px 12px;
  border-top:1px solid var(--line);align-items:baseline;padding-block:9px
}
#continuityRows dt{font-weight:550;unicode-bidi:plaintext}
#continuityRows dd{margin:0;color:var(--muted);font-size:.95em;unicode-bidi:plaintext}
#continuityRows dd:last-child{justify-self:end;font-size:.9em;font-weight:600}
#continuityRows [data-level=pass] dd:last-child{color:var(--accent)}
#continuityRows [data-level=warn] dd:last-child{color:var(--amber)}
#continuityRows [data-level=fail] dd:last-child{color:var(--fail)}
#continuity[data-offline] #continuityRows{max-height:clamp(148px,26vh,300px);overflow:auto;scrollbar-gutter:stable}
#continuity[data-offline] #continuityRows [data-digest]{font-family:var(--vscode-editor-font-family,monospace);user-select:all}
#timeEvidence{padding:8px var(--pad);color:var(--muted);font-size:.94em;overflow-wrap:anywhere;border-bottom:1px solid var(--line)}
#timeEvidence strong{color:var(--ink);font-weight:600}
#timeEvidence[data-delayed] strong{color:var(--amber)}
details{min-width:0}
summary{color:var(--ink);cursor:pointer;list-style:none;user-select:none}
summary::-webkit-details-marker{display:none}
summary .icon{transition:transform .15s}
#proofToggle[aria-expanded=true] .icon,details[open] summary .icon{transform:rotate(180deg)}
#proofToggle{font-size:.96em;white-space:nowrap;color:var(--accent);gap:4px}
.values{
  padding:12px 16px;border:1px solid var(--line);border-radius:8px;
  background:var(--panel);display:grid;gap:11px;margin-bottom:16px
}
.values p{font-weight:550}
.values code{display:block;margin-top:4px}
#scope{font-weight:400}
#account{margin-top:4px;font-weight:600;overflow-wrap:anywhere}
#expected{display:grid;gap:8px;padding-top:12px;border-top:1px solid var(--line)}
#expected label{display:grid;gap:4px;min-width:0}
#expected input{font:inherit;font-family:var(--mono);padding:7px 9px;border-radius:5px;border:1px solid var(--edge);background:var(--base);width:100%;cursor:text}
#expectedActions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
#pinResult{font-weight:550;overflow-wrap:anywhere}
#pinResult[data-kind=pass]{color:var(--accent)}
#pinResult[data-kind=error],.badge.failed{color:var(--vscode-errorForeground,#ec6060)}
#expected input[aria-invalid=true]{border-color:var(--vscode-errorForeground,#ec6060)}
body.reviewRequired :is(#continuity,#witness,#workspace,#timeline,#projectPanel){display:none!important}
body.reviewRequired #proofActions{display:none}
body.reviewRequired #cut,body.reviewRequired #account{color:var(--muted)}
code,pre{font-family:var(--mono);overflow-wrap:anywhere;white-space:pre-wrap;unicode-bidi:plaintext}
button,select,input{font:inherit;color:inherit;accent-color:var(--accent);min-width:0;max-width:100%}
button,select{background:var(--panel);border:1px solid var(--edge);border-radius:6px;line-height:1.3;min-height:32px;padding:6px 10px}
select{padding-right:7px;overflow:hidden;text-overflow:ellipsis}
option{color:var(--ink);background:var(--base)}
button{display:inline-flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;font-weight:500}
button:not(:disabled),select:not(:disabled),input:not(:disabled),.check{cursor:pointer}
button:disabled,select:disabled{opacity:.48}
button:not(:disabled):hover,select:not(:disabled):hover{background:var(--subtle);border-color:var(--muted)}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
button.bare{border-color:transparent;background:none;color:var(--muted)}
#proofToggle:hover{border-color:var(--line);background:var(--panel)}
button.compact{width:32px;padding:0}
button.primary{color:var(--primary);border-color:var(--accent);background:var(--accent);font-weight:600}
button.primary:enabled:hover{color:var(--primary);background:color-mix(in srgb,var(--accent) 90%,var(--ink));border-color:transparent}
button .icon{pointer-events:none}
#compare{margin-left:auto}
.surface{border:1px solid var(--line);border-radius:9px;background:var(--panel);min-width:0;overflow:hidden}
#projectPanel{margin-bottom:14px;--fail:var(--vscode-errorForeground,#ff9c97);font-variant-numeric:tabular-nums}
:is(.vscode-light,.vscode-high-contrast-light) #projectPanel{--fail:var(--vscode-errorForeground,#a73331)}
#projectPanel .row{padding:11px var(--pad);gap:8px;flex-wrap:wrap}
#projectPanel .row>div{flex:1 1 245px;min-width:0;overflow-wrap:anywhere}
#projectHeading,#projectOutcome{font:inherit;font-weight:600}
#projectHint,#projectScope,#projectSummary,#projectStatus{color:var(--muted);font-size:.94em;overflow-wrap:anywhere}
#projectActions{display:flex;flex-wrap:wrap;gap:7px}
#projectActions button{flex:1 1 auto;background:var(--base);white-space:normal}
#projectActions .icon,#projectOutcome[data-kind=good]{color:var(--accent)}
#projectStatus[data-kind=error],#projectOutcome[data-kind=error]{color:var(--fail)}
#projectOutcome[data-kind=review]{color:var(--amber)}
#projectResults{border-top:1px solid var(--line);background:var(--base)}
#projectScope{padding:0 var(--pad) 9px;unicode-bidi:plaintext}
#projectList{margin:0;padding:0;list-style:none;max-height:clamp(140px,25vh,310px);overflow:auto;scrollbar-gutter:stable}
#projectList:focus-visible{outline-offset:-2px}
#projectList li{display:grid;align-items:baseline;grid-template-columns:clamp(145px,19%,240px) minmax(0,1fr);gap:3px 13px;padding:7px var(--pad);border-top:1px solid var(--line)}
#projectList bdi{font-family:var(--mono);white-space:pre-wrap;overflow-wrap:anywhere}
#projectList strong{font-weight:550;font-size:.94em;color:var(--fail)}
#projectList :is([data-status=matched],[data-status=deleted]){color:var(--accent)}
#projectList :is([data-status=extra],[data-status=unverified]){color:var(--amber)}
#moreProject{margin:8px var(--pad)}
.filters{padding:13px var(--pad)}
.controls{gap:16px;flex-wrap:wrap}
.field{flex:1 1 225px;gap:9px}
.field label{font-weight:500;flex:none}
#file{flex:1;min-width:0;background:var(--base)}
.check{display:inline-flex;align-items:center;gap:7px;font-size:.96em;line-height:1.25}
.check input{width:14px;height:14px;margin:0;flex:none}
#coverage{margin-top:7px;font-size:.92em}
.transport{padding:14px var(--pad) 12px;border-top:1px solid var(--line);background:var(--base)}
.step{gap:6px}
.sectionTitle{font-size:.86em;font-weight:650;text-transform:uppercase;letter-spacing:.085em;gap:7px}
.counter{flex:1;gap:13px;flex-wrap:wrap;font-variant-numeric:tabular-nums}
#seq{font-size:1.03em;color:var(--accent);font-weight:650;letter-spacing:.015em}
#selection{font-variant-numeric:tabular-nums}
.track{margin:8px 0 2px;position:relative;height:46px}
#activity{width:calc(100% - 16px);margin:0 8px;height:100%;display:block;overflow:visible}
#activity .rail{stroke:var(--edge);stroke-width:2}
#activity .covered{stroke:var(--accent);stroke-width:2}
#activity .shown,#activity .hidden,#activity .gap{stroke-width:2;stroke-linecap:round}
#activity .hidden{stroke:var(--muted);opacity:.75}
#activity .shown{stroke:var(--accent)}
#activity .gap{stroke:var(--amber)}
#activity .marks{fill:var(--lavender)}
#activity .clocks{fill:var(--ink)}
#activity .playhead{stroke:var(--accent);stroke-width:1.5}
#scrub{position:absolute;inset:0;appearance:none;width:100%;height:100%;background:transparent;padding:0;margin:0;border:0;border-radius:4px}
#scrub::-webkit-slider-runnable-track{background:transparent;height:100%}
#scrub::-webkit-slider-thumb{appearance:none;box-sizing:border-box;background:var(--accent);border:3px solid var(--base);height:16px;width:16px;margin-top:15px;border-radius:50%;box-shadow:0 0 0 1px var(--accent)}
#scrub:enabled:hover::-webkit-slider-thumb{background:var(--ink)}
.legend{gap:15px;flex-wrap:wrap;line-height:1.4;font-size:.88em}
.legend span{display:flex;align-items:center;gap:6px}
.legend span:before{content:"";width:7px;height:7px;background:var(--muted);border-radius:2px}
.legend .shown:before{background:var(--accent)}
.legend .gap:before{background:var(--amber)}
.legend .annotated:before{background:var(--lavender);transform:rotate(45deg);border-radius:1px}
.legend .timed:before{background:var(--ink);border-radius:50%}
.workspace{display:grid;grid-template-columns:minmax(0,1fr);gap:14px;align-items:start;margin-top:14px}
.workspace.withNotes{grid-template-columns:minmax(0,1fr) minmax(290px,30%)}
.workspace.comparing{grid-template-columns:repeat(2,minmax(0,1fr))}
.workspace.comparing #notes{grid-column:1/-1}
#revisionActions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;border-top:1px solid var(--line);padding:10px var(--pad)}
#revisionActions button[aria-pressed=true]{color:var(--accent);border-color:var(--accent)}
#difference{min-width:0;flex:1 1 250px;color:var(--muted);font-size:.95em;overflow-wrap:anywhere}
#heading,#referenceHeading{padding:13px var(--pad);border-bottom:1px solid var(--line);gap:11px}
#heading>.icon{width:20px;height:20px;color:var(--muted)}
#heading>div{min-width:0}
#filename,#referenceName{font-size:1.08em;line-height:1.45;overflow-wrap:anywhere;unicode-bidi:plaintext;font-weight:600}
#metadata,#referenceMeta{overflow-wrap:anywhere;margin-top:1px;font-variant-numeric:tabular-nums}
#referenceMeta{color:var(--muted);font-size:.94em}
#referenceLabel,#selectedLabel{color:var(--accent);font-weight:600;font-size:.93em}
#note,#referenceNote{margin:14px var(--pad);color:var(--amber);overflow-wrap:anywhere}
article.surface:has(.codePane:not([hidden])){display:flex;flex-direction:column;align-self:stretch}
.comparing #timeEvidence{order:1;border-top:1px solid var(--line);border-bottom:0}
.comparing #digest{order:2}
.codePane{display:flex;flex:1;align-items:stretch;background:var(--deep);overflow:auto;max-height:64vh;min-height:160px;font:var(--vscode-editor-font-size,13px)/1.7 var(--mono);tab-size:4}
.codePane pre:first-child{user-select:none;text-align:right;white-space:pre;padding:15px 13px 15px 16px;min-width:3.6em;color:var(--muted);border-right:1px solid var(--line);opacity:.74}
.codePane pre:last-child{white-space:pre;overflow-wrap:normal;padding:15px var(--pad);flex:1 0 auto;min-width:0;color:var(--vscode-editor-foreground,var(--ink))}
.codePane mark{color:inherit;background:color-mix(in srgb,var(--accent) 19%,transparent)}
#referenceView mark{background:color-mix(in srgb,var(--amber) 21%,transparent)}
#digest{padding:9px var(--pad);border-top:1px solid var(--line)}
#digest summary{display:flex;align-items:center;gap:6px;color:var(--muted);font-size:.94em}
#hash{display:block;padding:6px 0 2px;font-size:.92em}
#noteNav{display:grid;grid-template-columns:minmax(0,1fr) auto auto;padding:12px 14px;gap:6px;align-items:center}
#noteCount{color:var(--lavender);font-weight:650;letter-spacing:.01em}
#noteNav .row{gap:7px}
#noteNav .icon{color:var(--lavender)}
#noteJump{width:100%;grid-column:1/-1;grid-row:2;min-width:0;background:var(--base)}
#annotationPanel{padding:13px 14px;border-top:1px solid var(--line);background:color-mix(in srgb,var(--lavender) 4%,var(--base))}
#annotationHeading{font-size:.85em;letter-spacing:.055em;color:var(--lavender);font-weight:600;text-transform:uppercase}
#annotations{max-height:max(190px,39vh);overflow:auto;margin:9px 0 14px;scrollbar-width:thin}
.annotation{overflow-wrap:anywhere;white-space:pre-wrap;tab-size:4;unicode-bidi:plaintext;border-left:2px solid var(--lavender);padding:3px 12px}
.annotation+.annotation{margin-top:15px}
.annotation[aria-current=true]{background:color-mix(in srgb,var(--lavender) 10%,transparent);padding-block:9px}
.annotation[aria-current=false]{border-left-color:var(--edge)}
.annotation h3{margin:0 0 5px;font-size:1.04em;line-height:1.35;font-weight:620;color:var(--lavender)}
.annotation p{unicode-bidi:plaintext}
#annotationScope{font-size:.9em}
#emptyNotes{padding:0 14px 15px}
@media(max-width:830px){
  .workspace.withNotes:not(.comparing){grid-template-columns:minmax(0,1fr)}
  #notes{grid-row:1}
  #noteNav{grid-template-columns:auto minmax(0,1fr) auto auto;gap:8px}
  #noteJump{grid-column:2;grid-row:1}
  .controls{gap:10px}
  #annotations{max-height:28vh}
}
@media(max-width:680px){
  body{--pad:12px}
  #projectActions,#projectFilter{width:100%}
  #projectList li{grid-template-columns:minmax(0,1fr)}
  #witness{flex-wrap:wrap;gap:7px}
  #witnessInfo{flex-basis:calc(100% - 26px)}
  #witnessActions{margin-left:25px}
  #continuityRows>div{grid-template-columns:minmax(0,1fr) auto}
  #continuityRows dd:first-of-type{grid-row:2;grid-column:1/-1}
  #continuityRows dd:last-child{grid-row:1;grid-column:2}
  main{padding:0 12px 15px}
  header{gap:10px;padding-block:12px}
  .proof{flex-wrap:wrap;gap:6px;padding:12px 0}
  .identity{gap:10px}
  h1{padding-left:10px}
  .field{flex-basis:100%}
  .stamp{font-size:.82em}
  .check{font-size:.91em}
  .transport{padding-block:10px}
  .step{flex-wrap:wrap;gap:6px}
  .counter{gap:8px;flex-wrap:wrap;flex-basis:100%;margin-bottom:2px}
  .legend{gap:6px 12px}
  #selection{margin-left:auto}
  .workspace{gap:10px;margin-top:10px}
  .workspace.comparing{grid-template-columns:minmax(0,1fr)}
  .codePane{max-height:51vh}
  .comparing .codePane{max-height:32vh;min-height:100px}
}
@media(max-width:420px){
  #witnessActions{margin-left:0;width:100%}
  #witnessActions button{flex:auto;padding-inline:6px}
  #compare{margin-left:0}
  .controls{gap:10px}
  #noteNav{grid-template-columns:minmax(0,1fr) auto auto;gap:5px}
  #noteJump{grid-column:1/-1;grid-row:2}
  #annotations{max-height:25vh}
  .field label{font-size:.94em}
  .badge{font-size:.88em}
  .step{justify-content:flex-start}
}
@media(max-width:350px){.step button{padding:5px 7px}.step button span.optional{display:none}}
@media(prefers-reduced-motion:reduce){summary .icon{transition:none}}
@media(forced-colors:active){
  button.primary{color:ButtonText;background:ButtonFace;border:1px solid ButtonText}
  #scrub{appearance:auto}
  #activity{visibility:hidden}
  #activity .rail{stroke:GrayText}
}


</style></head>
<body>
<main>
<header>
<div class="identity">
<div class="brand" title="Provenance And Versioning Using Attestations">
${logo}pavua</div>
<h1>Shared history</h1>
<p id="simulated" class="stamp" role="status" hidden>Simulated Playground history</p>
</div>
<div class="badge" id="trust" role="status"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 3.75 5.5v6c0 5.6 5.75 9.4 8.25 10.5 2.5-1.1 8.25-4.9 8.25-10.5v-6L12 2Zm-3.5 9.5 2.5 2.7 4.8-5.1"/></svg><span id="trustText">Checking proof…</span></div>
</header>
<div class="proof">
<div><p id="cut"></p><p id="account" hidden></p><p id="summary"></p></div>
<div id="proofActions">
<button id="proofToggle" class="bare" aria-expanded="false" aria-controls="values">Verification details <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button>
<button id="saveReport" disabled title="Save offline checks and local file comparisons as a JSON report"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>Save report…</button>
</div>
</div>
<section id="values" class="values" aria-label="Verification details" hidden>
<div><p>Signer fingerprint · SHA-256</p><code id="fingerprint"></code></div>
<div><p id="receiptLabel">Endpoint receipt</p><code id="receipt"></code></div>
<div id="manifestRow" hidden><p id="manifestLabel">Signed manifest digest</p><code id="manifest"></code></div>
<div><p>Journal ID</p><code id="journal"></code></div>
<section id="expected" aria-label="Optional checks">
<p>Optional checks</p>
<p id="scope">If you have values from a trusted source, enter any of them here. The file alone cannot establish who performed the edits or whether another history exists.</p>
<label>Expected signer fingerprint<input id="keyInput" spellcheck="false" autocomplete="off" placeholder="64 hexadecimal digits"></label>
<label>Expected endpoint receipt<input id="receiptInput" spellcheck="false" autocomplete="off" placeholder="64 hexadecimal digits"></label>
<label id="manifestField">Expected manifest digest<input id="manifestInput" spellcheck="false" autocomplete="off" placeholder="64 hexadecimal digits"></label>
<div id="expectedActions"><button id="checkPins" class="primary" disabled>Check expected values</button><button id="clearPins" disabled>Clear checks</button></div>
<p id="pinResult" role="status" aria-live="polite"></p>
</section>
</section>
<section id="witness" data-state="idle" aria-label="GitHub checkpoint" hidden>
<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3h9l9 9-9 9-9-9Z"/><circle cx="8" cy="8" r="1.4"/></svg>
<div id="witnessInfo" role="status" aria-atomic="true">
<p id="witnessHeading">GitHub export · Unchecked</p>
<p id="witnessDetail">Check this exact share against an immutable release tag in a repository you trust.</p>
</div>
<div id="witnessActions">
<button id="checkGitHub" disabled aria-describedby="witnessDetail">Check export</button>
<button id="checkContinuity" disabled aria-controls="continuity" title="Review linked GitHub checkpoints through this history point">Check continuity</button>
</div>
</section>
<section id="continuity" data-state="idle" aria-label="History continuity" hidden>
<div class="row">
<div id="continuityInfo" role="status" aria-atomic="true">
<p id="continuityHeading"></p>
<p id="continuityDetail"></p>
</div>
<button id="toggleReport" aria-expanded="false" aria-controls="continuityRows" hidden>
<span id="reportAction">Show checks</span><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
</button>
</div>
<dl id="continuityRows" tabindex="0" aria-label="Verification checks" hidden></dl>
</section>
<section id="projectPanel" class="surface" aria-labelledby="projectHeading" hidden>
<div class="row">
<div>
<h2 id="projectHeading">Compare project</h2>
<p id="projectHint"></p>
<p id="projectStatus" role="status" hidden></p>
</div>
<div id="projectActions">
<button id="chooseFolder" aria-describedby="projectHint" disabled><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 19V5h7l3 3h8v3M3 19l3-8h16l-3 8H3Z"/></svg>Compare folder</button>
<button id="chooseZip" aria-describedby="projectHint" disabled><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v4H4zM6 8v12h12V8M10 12h4"/></svg>Compare ZIP</button>
<button id="cancelProject" hidden>Cancel</button>
</div>
</div>
<div id="projectResults" hidden>
<div class="row">
<div role="status" aria-atomic="true"><h3 id="projectOutcome"></h3><p id="projectSummary"></p></div>
<select id="projectFilter" aria-label="Filter project results"></select>
</div>
<p id="projectScope"></p>
<ul id="projectList" tabindex="0" aria-label="Project comparison by path"></ul>
<button id="moreProject" hidden>Show more files</button>
</div>
</section>
<section class="surface" id="timeline" aria-label="Timeline">
<div class="filters">
<div class="controls"><div class="field"><label for="file">Disclosed file</label><select id="file" disabled><option>All records</option></select></div>
<label class="check"><input type="checkbox" id="visible">Disclosed versions only</label>
<button class="primary" id="compare" disabled title="Check local bytes against a disclosed file at the signed cutoff"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5H3v14h8m2-14h8v14h-8M12 2v20M5.5 12h4m5 0h4m-2-2v4"/></svg>Compare file…</button></div>
<p id="coverage"></p>
<p id="fileResult" role="status" hidden></p>
</div>
<div class="transport">
<div class="step">
<div class="counter"><span class="sectionTitle"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg>Timeline</span><span id="seq"></span><span id="selection"></span></div>
<button id="back" disabled aria-label="Previous record" title="Previous record"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg><span class="optional">Previous</span></button>
<button id="forward" disabled aria-label="Next record" title="Next record"><span class="optional">Next</span><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></button>
<button id="jump" disabled>Next version <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 5 9 7-9 7V5Zm13 0v14"/></svg></button>
</div>
<div class="track">
<svg id="activity" aria-hidden="true">
<path class="rail"/><path class="covered"/><path class="hidden"/><path class="shown"/><path class="gap"/><path class="marks"/><path class="clocks"/><path class="playhead"/>
</svg>
<input id="scrub" type="range" disabled min="0" max="0" value="0" aria-label="Scrub through shared history" aria-describedby="coverage">
<datalist id="noteTicks"></datalist>
</div>
<div class="legend" aria-hidden="true"><span class="shown">Disclosed</span><span class="hidden">Hidden</span><span class="gap">Interruption</span><span class="annotated">Author note</span><span class="timed" hidden>Witnessed checkpoint</span></div>
</div>
<div id="revisionActions">
<button id="compareRevisions" disabled aria-pressed="false" aria-controls="workspace"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 5v14M6 12h3m6 0h3m-1.5-1.5v3"/></svg><span id="revisionAction">Compare revisions</span></button>
<button id="swapRevisions" hidden aria-controls="workspace">Swap sides</button>
<p id="difference" role="status" aria-atomic="true"></p>
</div>
</section>
<div id="workspace" class="workspace">
<article id="reference" class="surface" aria-label="Reference revision" hidden>
<div id="referenceHeading"><p id="referenceLabel"></p><h2 id="referenceName"></h2><p id="referenceMeta"></p></div>
<p id="referenceNote" hidden></p>
<div id="referenceView" class="codePane" tabindex="0" role="region" aria-label="Reference snapshot contents" hidden><pre id="referenceLines" aria-hidden="true"></pre><pre id="referenceSnapshot"></pre></div>
</article>
<article class="surface" aria-label="Recorded revision">
<div id="heading"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H5v20h14V7l-5-5Zm0 0v6h5M9 12h6m-6 4h4"/></svg><div><p id="selectedLabel" hidden></p><h2 id="filename" aria-live="polite">Waiting for verified history</h2><p id="metadata"></p></div></div>
<div id="timeEvidence" hidden></div>
<p id="note" role="status" hidden></p>
<div id="codeView" class="codePane" tabindex="0" role="region" aria-label="Snapshot contents" hidden><pre id="lines" aria-hidden="true"></pre><pre id="snapshot"></pre></div>
<details id="digest" hidden><summary><span id="size"></span> · Content digest <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary><code id="hash"></code></details>
</article>
<aside id="notes" class="surface" aria-label="Author notes" hidden>
<nav id="noteNav" aria-label="Author notes" hidden>
<div class="row"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-6 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm3 5h8m-8 4h5"/></svg><span id="noteCount"></span></div>
<select id="noteJump" aria-label="Jump to an author note"></select>
<button id="prevNote" class="compact" disabled aria-label="Previous note" title="Previous note"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg></button>
<button id="nextNote" class="compact" disabled aria-label="Next note" title="Next note"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></button>
</nav>
<p id="emptyNotes" hidden>Choose a note to jump to its record.</p>
<section id="annotationPanel" aria-labelledby="annotationHeading" hidden>
<strong id="annotationHeading">Author notes</strong>
<div id="annotations" tabindex="0" aria-label="Notes at this record"></div>
<p id="annotationScope">Comments were signed at export. The timestamp belongs to the edit and does not date the notes.</p>
</section>
</aside>
</div>
</main>

<script nonce="${nonce}">
'use strict';
const api=acquireVsCodeApi()
const $=id=>document.getElementById(id)
const text=(id,value)=>{$(id).textContent=value}
const clean=s=>String(s).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))
let header, rows=[], visible=[], selected=-1, cursor=0, next=-1, ticket=0
const picker=$('file'),scrub=$('scrub')
const bySeq=new Map(), notePicker=$('noteJump')
const timesBySeq=new Map()
let notePositions=[], previousNote=-1, nextNote=-1
const activity=$('activity')
let width=0
function drawCursor(){
  const x=visible.length>1?width*cursor/(visible.length-1):0
  activity.querySelector('.covered').setAttribute('d',visible.length?'M0 23H'+x:'')
  activity.querySelector('.playhead').setAttribute('d',visible.length?'M'+x+' 1V33':'')
}
// One path per category and no more than one tick per four pixels, even
// on a 100,000-record share. Geometry is derived from numeric positions.
function drawTrack(){
  width=activity.clientWidth
  activity.querySelector('.rail').setAttribute('d','M0 23H'+width)
  const names=['hidden','shown','gap']
  const bins=Math.max(1,Math.floor(width/4))
  const series=new Uint8Array(bins+1),marks=new Set(),clocks=new Set()
  for(let i=0;i<visible.length;i++){
    const r=rows[visible[i]],n=visible.length===1?0:i/(visible.length-1)
    const b=Math.round(n*bins)
    series[b]=Math.max(series[b],['pause','gap','stop'].includes(r.category)?3:r.path?2:1)
    if(bySeq.has(r.seq))marks.add(Math.round(n*width))
    if(timesBySeq.get(r.seq)?.witnessed)clocks.add(Math.round(n*width))
  }
  const paths=['','','']
  series.forEach((kind,i)=>{
    if(!kind)return
    paths[kind-1]+='M'+Math.round(i*width/bins)+' '+[0,13,8,4][kind]+'V19'
  })
  for(const [i,name] of names.entries()){
    activity.querySelector('.'+name).setAttribute('d',paths[i])
    document.querySelector('.legend .'+name).hidden=!paths[i]
  }
  activity.querySelector('.marks').setAttribute('d',[...marks].map(x=>'M'+x+' 33l4 4-4 4-4-4Z').join(''))
  document.querySelector('.legend .annotated').hidden=!marks.size
  activity.querySelector('.clocks').setAttribute('d',[...clocks].map(x=>'M'+x+' 0a2.5 2.5 0 1 0 .001 0Z').join(''))
  document.querySelector('.legend .timed').hidden=!clocks.size
  drawCursor()
}
new ResizeObserver(drawTrack).observe(activity)
$('proofToggle').onclick=()=>{
  $('values').hidden=!$('values').hidden
  $('proofToggle').setAttribute('aria-expanded',String(!$('values').hidden))
}
// Hold one disclosed frame in memory. The other follows the live scrubber.
// References never cause another file read or request undisclosed content.
let currentFrame,referenceFrame,disclosedCount=0
function paintPane(fixed,value,changed){
  const code=$(fixed?'referenceSnapshot':'snapshot'),lines=$(fixed?'referenceLines':'lines')
  const view=$(fixed?'referenceView':'codeView')
  view.hidden=!value
  // Never render an unbounded line-number or highlight DOM.
  let count=value?1:0
  for(let i=0;i<value.length&&count<=10000;i++){
    if(value[i]==='\n'||(value[i]==='\r'&&value[i+1]!=='\n'))count++
  }
  lines.hidden=count>10000
  lines.textContent=count<=10000?Array.from({length:count},(_,i)=>
    (changed?.has(i)?(fixed?'−':'+'):'')+(i+1)).join('\n'):''
  if(changed?.size){
    const fragment=document.createDocumentFragment()
    value.split(/\r\n?|\n/).forEach((line,i)=>{
      if(i)fragment.append('\n')
      if(!changed.has(i)){fragment.append(line);return}
      const mark=document.createElement('mark')
      mark.textContent=line
      fragment.append(mark)
    })
    code.replaceChildren(fragment)
  }else code.textContent=value
  view.scrollTop=view.scrollLeft=0
}
function snapshot(value){paintPane(false,value)}
// Bound both memory and work before using a longest common subsequence
// to mark entire added and removed lines. Large files retain both previews.
function changes(before,after){
  if(before.length+after.length>128*1024)return
  const splitLines=value=>value?value.replace(/(?:\r\n?|\n)$/,'').split(/\r\n?|\n/):[]
  const a=splitLines(before),b=splitLines(after)
  if(a.length+b.length>3000||a.length*b.length>400000)return
  const lengths=Array.from({length:a.length+1},()=>new Uint16Array(b.length+1))
  for(let i=a.length-1;i>=0;i--)for(let j=b.length-1;j>=0;j--){
    lengths[i][j]=a[i]===b[j]?1+lengths[i+1][j+1]:Math.max(lengths[i+1][j],lengths[i][j+1])
  }
  const removed=new Set(),added=new Set()
  let i=0,j=0
  while(i<a.length||j<b.length){
    if(i<a.length&&j<b.length&&a[i]===b[j]){i++;j++}
    else if(j===b.length||i<a.length&&lengths[i+1][j]>=lengths[i][j+1])removed.add(i++)
    else added.add(j++)
  }
  return {removed,added}
}
function renderComparison(){
  const on=!!referenceFrame,row=rows[selected]
  $('workspace').classList.toggle('comparing',on)
  $('compareRevisions').disabled=!on&&(!currentFrame||disclosedCount<2)
  $('compareRevisions').setAttribute('aria-pressed',String(on))
  text('revisionAction',on?'End comparison':'Compare revisions')
  $('reference').hidden=$('swapRevisions').hidden=$('selectedLabel').hidden=!on
  if(!on){
    text('difference',disclosedCount<2?'Choose a view with two disclosed revisions.':
      !row?.path?'Choose a disclosed revision to compare.':'Hold this revision and scrub through other versions.')
    return
  }
  const a=referenceFrame,b=currentFrame,ref=rows[a.index]
  $('swapRevisions').disabled=!b||a.index===selected||!visible.includes(a.index)
  text('referenceLabel','Reference · #'+ref.seq)
  text('selectedLabel',row?'Selected · #'+row.seq:'No selection')
  text('referenceName',(ref.from?clean(ref.from)+' → ':'')+clean(ref.path))
  text('referenceMeta',(ref.source==='watch'?'Filesystem':'Editor')+' · '+clean(ref.kind)+' · '+clean(ref.t))
  const notice=a.notice||(a.text===''?'Empty file.':'')
  $('referenceNote').hidden=!notice
  text('referenceNote',notice)
  let summary,delta
  if(!row?.path)summary='Choose a disclosed revision. Hidden versions cannot be compared.'
  else if(!b)summary='Loading selected revision…'
  else if(a.index===b.index)summary='Same record. Scrub to another revision.'
  else if(!a.digest||!b.digest)summary='A file was deleted. No snapshot exists at that record.'
  else if(a.digest===b.digest)summary='Identical file bytes.'
  else if(a.text===undefined||b.text===undefined)summary='File bytes differ. Text comparison unavailable.'
  else{
    delta=changes(a.text,b.text)
    summary=!delta?'File bytes differ. Line highlighting is limited to smaller revisions.':
      !delta.removed.size&&!delta.added.size?'Displayed lines match but file bytes differ.':
      'Lines removed '+delta.removed.size+' · added '+delta.added.size
  }
  text('difference',(row?.path&&ref.path!==row.path?'Different paths · ':'')+summary)
  if(b||!row?.path||$('referenceView').dataset.index!==String(a.index)){
    paintPane(true,a.text??'',delta?.removed)
    $('referenceView').dataset.index=String(a.index)
  }
  if(b)paintPane(false,b.text??'',delta?.added)
}
$('compareRevisions').onclick=()=>{
  if(referenceFrame){
    referenceFrame=undefined
    paintPane(true,'')
    delete $('referenceView').dataset.index
    if(currentFrame)snapshot(currentFrame.text??'')
    renderComparison()
    return
  }
  if(!currentFrame)return
  // Prefer another version of this file; fall back to another disclosed
  // path if the user sees only one version of the selected file.
  let other=-1,same=-1
  for(let gap=1;gap<visible.length&&same<0;gap++){
    for(const pos of [cursor+gap,cursor-gap]){
      const row=rows[visible[pos]]
      if(!row?.path)continue
      if(other<0)other=pos
      if(row.path===rows[selected].path){same=pos;break}
    }
  }
  if(other<0)return
  referenceFrame=currentFrame
  show(same>=0?same:other)
}
$('swapRevisions').onclick=()=>{
  if(!referenceFrame||!currentFrame)return
  const pos=visible.indexOf(referenceFrame.index)
  if(pos<0)return
  referenceFrame=currentFrame
  show(pos)
}

function note(message){
  text('note',message||'')
  $('note').hidden=!message
}
// Always map via the signed raw sequence. List positions can change when a
// recipient filters to one file or omits hidden versions from the display.
function indexNotes(){
  const total=header.notes?.length||0
  $('workspace').classList.toggle('withNotes',!!total)
  $('notes').hidden=!total
  $('noteNav').hidden=!total
  notePositions=[]
  notePicker.replaceChildren(new Option('Jump to a note…',''))
  $('noteTicks').replaceChildren()
  if(!total)return
  for(let pos=0;pos<visible.length;pos++){
    const seq=rows[visible[pos]].seq
    const notes=bySeq.get(seq)
    if(!notes)continue
    $('noteTicks').append(new Option('Record #'+seq,String(pos)))
    for(const item of notes){
      notePicker.append(new Option('#'+seq+' · '+clean(item.title),String(notePositions.length)))
      notePositions.push(pos)
    }
  }
  notePicker.disabled=!notePositions.length
  text('noteCount',(notePositions.length===total?'':notePositions.length+' of ')+total+(total===1?' note':' notes'))
  if(notePicker.disabled)notePicker.options[0].text='No notes in this view'
}
function showNotes(row,focus){
  const items=row&&bySeq.get(row.seq)
  const target=Number.isInteger(focus)&&notePositions[focus]===cursor?focus:notePositions.indexOf(cursor)
  previousNote=target>=0?target-1:notePositions.findLastIndex(p=>p<cursor)
  nextNote=target>=0?target+1:notePositions.findIndex(p=>p>cursor)
  $('prevNote').disabled=previousNote<0
  $('nextNote').disabled=nextNote<0||nextNote>=notePositions.length
  notePicker.value=target<0?'':String(target)
  const list=$('annotations')
  list.replaceChildren()
  $('annotationPanel').hidden=!items
  $('emptyNotes').hidden=!!items||!notePositions.length
  if(!items)return
  text('annotationHeading',(items.length===1?'Author note':'Author notes')+' · #'+row.seq)
  const active=target-notePositions.indexOf(cursor)
  for(const item of items){
    const block=document.createElement('div')
    block.className='annotation'
    const title=document.createElement('h3')
    title.textContent=clean(item.title)
    const body=document.createElement('p')
    body.textContent=item.note
    block.append(title,body)
    list.append(block)
  }
  const block=list.children[active]
  if(items.length>1)for(const child of list.children)child.setAttribute('aria-current',String(child===block))
  list.scrollTop=active?block.offsetTop-list.firstElementChild.offsetTop:0
}
function jumpNote(i){
  if(Number.isInteger(i)&&i>=0&&i<notePositions.length)show(notePositions[i],i)
}
function timeEvidence(row){
  const box=$('timeEvidence'), group=row&&timesBySeq.get(row.seq)
  box.replaceChildren()
  box.hidden=!group
  if(!group)return
  const tick=group.item, name=document.createElement('strong')
  name.textContent='Checkpoint '+tick.index+(group.count>1?' · latest of '+group.count+' at this record':'')
  const when=ms=>ms?new Date(ms).toISOString().replace('T',' ').replace('Z',' UTC'):'no timestamp'
  box.toggleAttribute('data-delayed',tick.delayed)
  box.append(name,document.createTextNode(' · GitHub '+when(tick.github)+' · FreeTSA '+when(tick.freeTSA)+(tick.delayed?' · Delay or clock difference':'')))
}
function show(pos,focus){
  cursor=Math.max(0,Math.min(visible.length-1,pos))
  scrub.value=String(cursor)
  scrub.disabled=visible.length<2
  $('back').disabled=cursor===0
  $('forward').disabled=cursor>=visible.length-1
  selected=visible[cursor]??-1
  const row=rows[selected]
  currentFrame=undefined
  renderComparison()
  next=cursor+1
  while(next<visible.length&&!rows[visible[next]].path)next++
  $('jump').disabled=next>=visible.length
  text('selection',visible.length?(cursor+1).toLocaleString()+' of '+visible.length.toLocaleString()+' visible records':'No matching disclosures')
  text('hash','')
  $('digest').hidden=true
  snapshot('')
  drawCursor()
  text('metadata','')
  text('seq',row?'Record #'+row.seq:'')
  timeEvidence(row)
  scrub.setAttribute('aria-valuetext',row?'Record '+row.seq+(bySeq.has(row.seq)?', annotated':'')+(timesBySeq.get(row.seq)?.witnessed?', witnessed checkpoint':''):'No visible records')
  showNotes(row,focus)
  note('')
  if(!row){
    text('filename','No versions disclosed')
    note('Show all records to inspect the signed timeline.')
    return
  }
  const source=row.source==='watch'?'Filesystem':'Editor'
  if(row.category==='example'){
    text('filename','Synthetic Playground marker')
    text('metadata','Simulated history · #'+row.seq)
    note('This signed marker identifies a Playground example. Its recorded activity is simulated.')
    return
  }
  if(!row.path){
    const boundary=['gap','pause','stop'].includes(row.category)
    text('filename',boundary?({gap:'Recording gap',pause:'Recording paused',stop:'Recording stopped'})[row.category]:'Redacted record')
    text('metadata',source+' · #'+row.seq)
    note(boundary?'The history records an interruption. No intermediate state is inferred.':'Only signed metadata is available. Contents and file names are hidden.')
    return
  }
  text('filename',(row.from?clean(row.from)+' → ':'')+clean(row.path))
  text('metadata',source+' · '+clean(row.kind)+' · '+clean(row.t))
  snapshot('Loading verified revision…')
  if(!ticket)ticket=requestAnimationFrame(()=>{
    ticket=0
    if(rows[selected]?.path)api.postMessage({type:'revision',index:selected})
  })
}
function filter(initial=false){
  const file=picker.value
  const current=selected
  visible=[]
  for(let i=0;i<rows.length;i++){
    const r=rows[i]
    if($('visible').checked&&!r.path)continue
    if(file&&r.path!==file&&r.from!==file)continue
    visible.push(i)
  }
  disclosedCount=visible.reduce((n,i)=>n+(rows[i].path?1:0),0)
  scrub.max=String(Math.max(0,visible.length-1))
  indexNotes()
  drawTrack()
  const status=header.files.find(f=>f.path===file)
  syncComparisonControls()
  text('coverage',(status?'At cutoff · '+clean(status.status)+' · last evidence #'+status.seq+' ('+(rows[status.seq-header.first]?.source==='watch'?'Filesystem':'Editor')+'). ':'')+
    (file||$('visible').checked?'Filtered view. Switch to all records to see every gap and redaction.':'Each entry is shown as recorded. Hidden versions are never filled in.'))
  let at=initial?visible.findIndex(i=>rows[i].path):visible.indexOf(current)
  show(Math.max(0,at))
}
// This check pertains to the full share, independently of the selected row
// and any signer or receipt pins. Only the host communicates with GitHub.
function syncCheckActions(){
  const busy=!header||!!header.portable||$('witness').dataset.state==='checking'||$('continuity').dataset.state==='checking'
  $('checkGitHub').disabled=busy
  $('checkContinuity').disabled=busy
}
function witnessStatus(data){
  const checking=data.state==='checking'
  let state=data.state, label, detail
  if(state==='idle'){
    label='GitHub export · Unchecked'
    detail='Check this exact share against an immutable release tag in a repository you trust.'
  }else if(checking){
    label='Checking GitHub export…'
    detail='pavua will compare the tag with a digest of this exact share.'
  }else if(state==='verified'&&typeof data.repo==='string'&&data.repo.trim()&&
      typeof data.publishedAt==='string'&&Number.isFinite(Date.parse(data.publishedAt))){
    label='GitHub export matched · '+clean(data.repo)
    const date=new Date(data.publishedAt).toISOString().replace('T',' ').replace(/(\.000)?Z$/,' UTC')
    detail='Immutable tag for this exact share published '+date+'. '+(data.idsPinned?'Account, repository and release IDs pinned. ':'Current repository checked without ID pins. ')+'Authorship and edit times remain unverified.'
  }else{
    state='unavailable'
    label='GitHub export unverified'
    detail=typeof data.detail==='string'&&data.detail.trim()?clean(data.detail):'pavua could not confirm a matching immutable release tag.'
  }
  $('witness').dataset.state=state
  text('witnessHeading',label)
  text('witnessDetail',detail)
  text('checkGitHub',checking?'Checking…':state==='verified'?'Recheck export':'Check export')
  syncCheckActions()
}
$('checkGitHub').onclick=()=>{
  if(!header||$('checkGitHub').disabled)return
  witnessStatus({state:'checking'})
  api.postMessage({type:'checkGitHub'})
}
function expandReport(open){
  $('continuityRows').hidden=!open
  $('toggleReport').setAttribute('aria-expanded',String(open))
  text('reportAction',open?'Hide checks':'Show checks')
}
$('toggleReport').onclick=()=>expandReport($('continuityRows').hidden)
const verdicts=new Map([['pass','Pass'],['warn','Review'],['fail','Failed'],['neutral','Info']])
const reportTitles=new Map([
  ['idle',''],['checking','Checking history continuity…'],['verified','History continuity · Verified'],
  ['partial','History continuity · Partial'],['conflict','History continuity · Conflict'],
  ['unavailable','History continuity · Unverified']
])
// Keep export verification and continuity independent. Clear the prior report
// before each request, including cancellation, failure or a new header.
const offlineTitles=new Map([
  ['verified','History continuity · Verified offline'],
  ['conflict','History continuity · Conflict'],
  ['partial','Offline evidence · Partial coverage'],
  ['local','Local signatures only · Timing unverified'],
  ['unavailable','Offline evidence · Unverified']
])
function continuityStatus(data,offline=false){
  const section=$('continuity'),list=$('continuityRows')
  list.replaceChildren()
  const titles=offline?offlineTitles:reportTitles
  section.toggleAttribute('data-offline',offline)
  section.setAttribute('aria-label',offline?'Offline verification':'History continuity')
  let state=titles.has(data.state)?data.state:'unavailable'
  const valid=Array.isArray(data.rows)&&data.rows.length>0&&data.rows.length<=64&&
    data.rows.every(r=>r&&typeof r.label==='string'&&r.label.trim()&&
      typeof r.value==='string'&&r.value.trim()&&verdicts.has(r.level))
  const malformed=state==='verified'&&(!valid||!data.rows.some(r=>r.level==='pass')||data.rows.some(r=>r.level==='fail'))
  if(malformed)state='unavailable'
  const result=['verified','partial','conflict','local'].includes(state)
  const detail=state==='checking'?'Reviewing the checkpoint chain through the disclosed endpoint.':
    !malformed&&state!=='idle'&&typeof data.detail==='string'&&data.detail.trim()?clean(data.detail):
    state==='unavailable'?'pavua could not confirm continuity. Check your access and try again.':''
  text('continuityHeading',titles.get(state))
  text('continuityDetail',detail)
  section.hidden=state==='idle'
  section.dataset.state=state
  if(valid&&result){
    for(const row of data.rows){
      const item=document.createElement('div'),label=document.createElement('dt')
      const value=document.createElement('dd'),status=document.createElement('dd')
      item.dataset.level=row.level
      label.textContent=clean(row.label)
      value.textContent=clean(row.value)
      if(offline&&row.label==='Manifest digest')value.setAttribute('data-digest','')
      status.textContent=verdicts.get(row.level)
      item.append(label,value,status)
      list.append(item)
    }
  }
  $('toggleReport').hidden=!list.childElementCount
  expandReport(list.childElementCount>0)
  text('checkContinuity',state==='checking'?'Checking…':result?'Recheck continuity':'Check continuity')
  syncCheckActions()
}
$('checkContinuity').onclick=()=>{
  if(!header||$('checkContinuity').disabled)return
  continuityStatus({state:'checking'})
  api.postMessage({type:'checkContinuity'})
}
const pinNames={key:'signer fingerprint',receipt:'endpoint receipt',manifest:'manifest digest'}
let request=0
function renderCheck(matched=[],mismatch=[],editing=false){
  const failed=!!mismatch.length
  const blocked=failed||editing
  const report=header.portable?.report
  const status=report?.state
  const fields=Object.keys(pinNames)
  const names=keys=>keys.map(k=>pinNames[k]).join(', ')
  document.body.classList.toggle('reviewRequired',blocked)
  if(blocked){
    $('values').hidden=false
    $('proofToggle').setAttribute('aria-expanded','true')
  }
  const badge=failed?'Verification failed · expected values differ':
    editing?'Check or clear expected values':
    status==='conflict'?'History conflict':
    status==='verified'?'History verified offline':
    status==='partial'?'Partial witness coverage':'Local signatures only'
  text('trustText',badge+(!blocked&&matched.length?' · '+matched.length+' matched':''))
  $('trust').classList.toggle('pinned',!blocked&&status==='verified')
  $('trust').classList.toggle('failed',failed||status==='conflict')
  syncComparisonControls()
  text('cut',(blocked?'Selected records':'Signature verified · records')+' #'+header.first+'–#'+header.through+' only')
  text('pinResult',failed?'Failed to match '+names(mismatch)+'. Check the expected values and the original file.':
    editing?'Enter any expected values, then check them or clear to review the file alone.':
    matched.length?'Matched '+names(matched)+'.':'')
  $('pinResult').dataset.kind=failed?'error':matched.length?'pass':''
  for(const key of fields)$(key+'Input').setAttribute('aria-invalid',String(mismatch.includes(key)))
  const empty=fields.every(key=>!$(key+'Input').value.trim())
  $('checkPins').disabled=empty
  $('clearPins').disabled=empty&&!blocked&&!matched.length
}
function submitPins(clear=false){
  const values={}
  for(const field of Object.keys(pinNames)){
    if(clear)$(field+'Input').value=''
    values[field]=$(field+'Input').value
  }
  $('checkPins').disabled=true
  api.postMessage({type:'checkPins',request:++request,...values})
}
$('checkPins').onclick=()=>submitPins()
$('clearPins').onclick=()=>submitPins(true)
for(const key of Object.keys(pinNames)){
  const input=$(key+'Input')
  input.oninput=()=>{
    request++
    api.postMessage({type:'editingPins'})
    renderCheck([],[],true)
  }
  input.onkeydown=e=>{if(e.key==='Enter'&&!$('checkPins').disabled)submitPins()}
}
function setup(data){
  header=data
  clearProject()
  $('projectPanel').hidden=false
  text('projectHint',header.files.length
    ? 'Check local files against record #'+header.through+', independent of timeline filters.'
    : 'This share has no disclosed file paths to compare.')
  comparisonResult(data.comparisons)
  const local=data.portable
  timesBySeq.clear()
  for(const item of local?.events??[]){
    const group=timesBySeq.get(item.seq)??{count:0,witnessed:false}
    const witnessed=!!(item.github||item.freeTSA)
    if(witnessed||!group.witnessed)group.item=item
    group.witnessed=group.witnessed||witnessed
    group.count++
    timesBySeq.set(item.seq,group)
  }
  $('witness').hidden=!!local
  $('manifestRow').hidden=!local
  text('manifest',local?.report?.manifest||'')
  $('manifestField').hidden=!local
  $('account').hidden=!local?.report.fullName
  text('account',local?.report.fullName?'GitHub · '+clean(local.report.fullName)+' · owner ID '+local.report.ownerId:'')
  witnessStatus({state:'idle'})
  if(local)continuityStatus(local.report,true)
  else continuityStatus({state:'idle'})
  rows=data.rows
  bySeq.clear()
  for(const item of data.notes||[]){
    if(!bySeq.has(item.seq))bySeq.set(item.seq,[])
    bySeq.get(item.seq).push(item)
  }
  $('simulated').hidden=!rows.some(row=>row.category==='example')
  text('receiptLabel',bySeq.size?'Receipt for endpoint and signed notes':'Endpoint receipt')
  const restored=data.lastCheck??{matched:[],mismatch:[]}
  for(const field of Object.keys(pinNames))$(field+'Input').value=''
  renderCheck(restored.matched,restored.mismatch,!!data.editingPins)
  text('summary',data.disclosed+' disclosed · '+data.hidden+' hidden · '+data.gaps+(data.gaps===1?' interruption.':' interruptions.')+(data.legacyThrough?' Earlier unsigned records through #'+data.legacyThrough+' excluded.':'')+(!local||local.report.state==='local'?' Timing unverified.':'')+' No evidence about later records.')
  for(const id of ['fingerprint','receipt','journal'])text(id,clean(data[id]))
  picker.replaceChildren(new Option('All records',''))
  const paths=new Set()
  for(const r of rows)if(r.path){paths.add(r.path);if(r.from)paths.add(r.from)}
  for(const path of [...paths].sort())picker.append(new Option(clean(path),path))
  picker.disabled=!paths.size
  filter(true)
}
function comparisonResult(data){
  const checked=data?.checked||0,different=data?.different||0
  $('fileResult').hidden=!checked
  $('fileResult').toggleAttribute('data-different',different>0)
  text('fileResult',different
    ? 'Local file mismatch · '+different+' of '+checked+' checked files differ from the signed cutoff.'
    : checked+(checked===1?' local file matches':' local files match')+' the signed cutoff.')
}
let reportBusy=false, projectBusy=false, projectRows=[], selectedRows=[], shownRows=0
const projectLabels={
  different:'Different',missing:'Missing',unexpected:'Present after deletion',
  unverified:'Unverified',extra:'Extra',deleted:'Absent as recorded',matched:'Matched'
}
const projectOrder=Object.keys(projectLabels)
function syncComparisonControls(){
  const blocked=reportBusy||projectBusy||!header||document.body.classList.contains('reviewRequired')
  $('saveReport').disabled=blocked||!header?.canReport
  $('chooseFolder').disabled=$('chooseZip').disabled=blocked||!header?.files.length
  const file=picker.value
  const available=header?.files.some(f=>(!file||file===f.path)&&f.status==='verified')
  $('compare').disabled=blocked||!available
  $('compare').title=available?'Check a local file against final bytes at cutoff #'+header.through
    :'A final disclosed version is required. Deleted, redacted and interrupted paths cannot be compared.'
}
function clearProject(){
  projectRows=selectedRows=[]
  shownRows=0
  projectBusy=false
  $('projectFilter').replaceChildren()
  $('projectList').replaceChildren()
  $('projectResults').hidden=$('projectStatus').hidden=$('cancelProject').hidden=$('moreProject').hidden=true
  $('cancelProject').disabled=false
  for(const id of ['projectSummary','projectScope','projectOutcome','projectStatus']){
    text(id,'')
    delete $(id).dataset.kind
  }
  syncComparisonControls()
}
function projectProgress({done,total}){
  if(!projectBusy){
    clearProject()
    comparisonResult()
    projectBusy=true
    syncComparisonControls()
    $('cancelProject').hidden=false
    $('projectStatus').hidden=false
  }
  text('projectStatus',total?'Comparing files… '+done+' of '+total:'Checking project paths…')
}
function moreProjectRows(){
  const end=Math.min(selectedRows.length,shownRows+100)
  const fragment=document.createDocumentFragment()
  for(;shownRows<end;shownRows++){
    const {path,status,reason}=selectedRows[shownRows]
    const row=document.createElement('li'),label=document.createElement('strong'),name=document.createElement('bdi')
    label.dataset.status=status
    label.textContent=reason==='redacted'?'Redacted':reason==='gap'?'Recording gap':projectLabels[status]
    name.textContent=clean(path)
    row.append(label,name)
    fragment.append(row)
  }
  $('projectList').append(fragment)
  $('moreProject').hidden=shownRows===selectedRows.length
  text('moreProject','Show more files ('+(selectedRows.length-shownRows)+' left)')
}
function filterProject(){
  const mode=$('projectFilter').value
  selectedRows=mode==='all'?projectRows:projectRows.filter(row=>row.status===mode)
  shownRows=0
  $('projectList').replaceChildren()
  moreProjectRows()
  $('projectList').scrollTop=0
}
function showProject({report,extras,root}){
  clearProject()
  comparisonResult()
  const {counts,files,source,outcome}=report
  const match=outcome==='matched',mismatch=outcome==='mismatch'
  $('projectOutcome').dataset.kind=match?'good':mismatch?'error':'review'
  text('projectOutcome',mismatch?'Files differ from the signed cutoff':
    match?'All disclosed final files match':
    counts.matched?'Disclosed files match with limits':'No file bytes could be verified')
  text('projectSummary',['matched','different','missing','extra','unverified','deleted','unexpected']
    .filter(k=>counts[k]||k==='matched').map(k=>counts[k]+' '+projectLabels[k].toLowerCase()).join(' · '))
  const base=source==='folder'?'Selected folder':root?'ZIP folder “'+clean(root)+'”':'ZIP root'
  text('projectScope',base+' · Record #'+header.through+'. Checks apply only to disclosed paths.'+
    (counts.extra?' Extra file names stay out of the saved report.':''))
  projectRows=[...files,...extras.map(path=>({path,status:'extra'}))]
  projectRows.sort((a,b)=>projectOrder.indexOf(a.status)-projectOrder.indexOf(b.status))
  const select=$('projectFilter')
  select.add(new Option('All paths ('+projectRows.length+')','all'))
  for(const k of projectOrder)if(counts[k])select.add(new Option(projectLabels[k]+' ('+counts[k]+')',k))
  filterProject()
  $('projectResults').hidden=false
}
$('projectFilter').onchange=filterProject
$('moreProject').onclick=moreProjectRows
for(const [id,source] of [['chooseFolder','folder'],['chooseZip','zip']]){
  $(id).onclick=()=>{
    if(header&&!$(id).disabled)api.postMessage({type:'compareProject',source})
  }
}
$('cancelProject').onclick=()=>{
  if(!projectBusy||$('cancelProject').disabled)return
  $('cancelProject').disabled=true
  api.postMessage({type:'cancelProject'})
}
function reporting(busy){
  reportBusy=busy
  syncComparisonControls()
  for(const field of Object.keys(pinNames))$(field+'Input').disabled=busy
  for(const id of ['clearPins','checkPins']){
    const el=$(id)
    if(busy){el.dataset.wasDisabled=String(el.disabled);el.disabled=true}
    else if(el.dataset.wasDisabled!==undefined){el.disabled=el.dataset.wasDisabled==='true';delete el.dataset.wasDisabled}
  }
}
$('saveReport').onclick=()=>{
  if(!header||$('saveReport').disabled)return
  reporting(true)
  api.postMessage({type:'saveReport'})
}
$('compare').onclick=()=>{
  if(!header||$('compare').disabled)return
  const index=header.files.findIndex(f=>f.path===picker.value)
  api.postMessage({type:'compare',index})
}
picker.onchange=$('visible').onchange=()=>filter()
scrub.oninput=()=>show(Number(scrub.value))
$('back').onclick=()=>show(cursor-1)
$('forward').onclick=()=>show(cursor+1)
$('jump').onclick=()=>show(next)
$('prevNote').onclick=()=>jumpNote(previousNote)
$('nextNote').onclick=()=>jumpNote(nextNote)
notePicker.onchange=()=>{if(notePicker.value!=='')jumpNote(Number(notePicker.value))}
window.addEventListener('message',({data})=>{
  if(data?.type==='header'){setup(data);return}
  if(!header)return
  if(data?.type==='projectProgress'){projectProgress(data);return}
  if(data?.type==='projectClear'){clearProject();return}
  if(data?.type==='projectResult'){showProject(data);return}
  if(data?.type==='projectError'){
    clearProject()
    comparisonResult()
    $('projectStatus').hidden=false
    $('projectStatus').dataset.kind='error'
    text('projectStatus',clean(data.message))
    return
  }
  if(data?.type==='reportClosed'){reporting(false);return}
  if(data?.type==='comparisons'){comparisonResult(data);return}
  if(data?.type==='pinResult'){
    if(header&&data.request===request){
      renderCheck(data.matched,data.mismatch)
      if(!header.portable)continuityStatus({state:'idle'})
      drawTrack()
    }
    return
  }
  if(data?.type==='github'){
    if(header&&!header.portable&&$('witness').dataset.state==='checking')witnessStatus(data)
    return
  }
  if(data?.type==='continuity'){
    if(header&&!header.portable&&$('continuity').dataset.state==='checking')continuityStatus(data)
    return
  }
  if(data?.type!=='revision'||data.index!==selected)return
  currentFrame=data
  if(!referenceFrame)snapshot(data.text??'')
  renderComparison()
  $('digest').hidden=!data.digest
  text('size',data.digest?data.size.toLocaleString()+(data.size===1?' byte':' bytes'):'')
  text('hash',data.digest??'')
  note(data.notice||(data.text===''?'Empty file.':''))
})
api.postMessage({type:'ready'})
</script>
</body></html>`
}
