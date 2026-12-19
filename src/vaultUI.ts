import { assertProfile } from './profileKeys'
import * as v from 'vscode'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  canonical,
  centralOptions,
  externalPath,
  initialLocations,
  isInside,
  optionsFor,
  projectId,
  validateBase,
  folderIdentity,
  type Locations,
} from './storage'
import { protectHistory, migrateVault, reportVault, type Survey, type Usage } from './vault'

interface Actions {
  busy: () => boolean
  configure: (base?: string, automatic?: boolean) => Promise<void>
}

const panels = new Map<string, v.WebviewPanel>()
const esc = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
const num = (n: number) => n.toLocaleString()
function bytes(n: number) {
  const i = Math.min(4, Math.floor(Math.log(Math.max(1, Math.abs(n))) / Math.log(1024)))
  return (
    (n / 1024 ** i).toLocaleString(undefined, { maximumFractionDigits: i ? 1 : 0 }) +
    ' ' +
    ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i]
  )
}
const rootOf = (folder: v.WorkspaceFolder) => folder.uri.fsPath
const title = (item: Usage) =>
  item.store.source === 'watch'
    ? 'Earlier Watch archive'
    : item.store.origin
      ? 'Migrated snapshot'
      : 'Editor + filesystem'
const glyphs = {
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
  verify: 'M12 2 3.5 5v6c0 5 3 8.5 8.5 11 5.5-2.5 8.5-6 8.5-11V5Z M8.5 11.5l2.4 2.4 4.7-5',
  refresh: 'M20 11a8 8 0 1 0-2 6 M20 4v7h-7',
  disk: 'M3 13 6 4h12l3 9v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm0 0h18M7 16.5h.1m3 0h.1',
  history: 'M3 5v6h6M3.4 11a8.7 8.7 0 1 1 1.7 6M12 7v5l3 2',
  lock: 'M7 10V7a5 5 0 1 1 10 0v3M7 10h10a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM12 14v3',
  migrate: 'M4 7h16l-4-4m4 14H4l4 4M4 7v4m16 6v-4',
  key: 'M21 8a6 6 0 0 1-7.7 5.8L11 16H8v3H5v2H2v-5l7.2-7.2A6 6 0 1 1 21 8ZM16 7h.1',
  index: 'M12 3 2 8l10 5 10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
  warning: 'M12 3 2 21h20ZM12 9v5m0 3v.1',

  check: 'M4 12l5 5L20 6',
}
const icon = (name: keyof typeof glyphs) =>
  `<svg class="icon" width="16" height="16" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="${glyphs[name]}"/></svg>`
const logo =
  '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.35" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21V10a8 8 0 1 1 8 8H9"/><path d="M9 13v-3a3 3 0 1 1 3 3"/></svg>'

const styles = `
:root,body{
  --bg:var(--vscode-editor-background,#131922);
  --ink:var(--vscode-foreground,#e2e8f0);
  --quiet:color-mix(in srgb,var(--ink) 77%,var(--bg));
  --soft:color-mix(in srgb,var(--ink) 60%,var(--bg));
  --paper:color-mix(in srgb,var(--bg) 87%,#394c6a);
  --line:color-mix(in srgb,var(--ink) 15%,var(--bg));
  --accent:#53d6bc;--purple:#b6a0ff;--blue:#7db7f8;
  --on-accent:#08261f;
  --warn:var(--vscode-editorWarning-foreground,#efbc71);
  --error:var(--vscode-errorForeground,#ff8985);
  --code:var(--vscode-editor-font-family,Consolas,monospace);
  --focus:var(--vscode-focusBorder,var(--accent))
}
.vscode-light,.vscode-high-contrast-light{
  --paper:color-mix(in srgb,var(--bg) 96%,#526895);
  --accent:#087867;--purple:#7053b8;--blue:#246daa;--warn:#885307;--on-accent:white
}
.vscode-high-contrast,.vscode-high-contrast-light{
  --line:var(--vscode-contrastBorder,var(--ink));--paper:var(--bg);
  --quiet:var(--ink);--soft:var(--ink);--accent:var(--vscode-textLink-foreground);
  --on-accent:var(--bg)
}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--ink);font:var(--vscode-font-size,13px)/1.5 var(--vscode-font-family,system-ui);overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
main{max-width:1180px;margin:0 auto;padding:22px clamp(15px,4vw,48px) 42px}
h1,h2,h3,p{margin:0}
h1{font-size:1.98em;letter-spacing:-.035em;line-height:1.15;font-weight:600}
h2{display:flex;gap:9px;align-items:center;font-size:1.16em;font-weight:600;letter-spacing:-.01em;margin-bottom:13px}
h2 .icon{width:18px;height:18px;color:var(--quiet)}
h3{font-size:1.03em;font-weight:600}
p,.label,.savings,.facts{color:var(--quiet)}
p{margin-top:7px}
.line,.actions,.tags,.facts,.project,.savings,.brand{display:flex;align-items:center;gap:8px}
.line,.actions,.tags,.facts,.savings{flex-wrap:wrap}
.split{justify-content:space-between}
.icon{flex:none}
header.line{gap:16px;margin-bottom:22px;flex-wrap:nowrap}
.brand{flex:none;white-space:nowrap;letter-spacing:-.045em;font-weight:650;font-size:1.45em;line-height:1.4;gap:7px}
.brand svg{color:var(--accent)}
.project{color:var(--quiet);min-width:0;border-left:1px solid var(--line);padding-left:15px}
.project bdi{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.title{margin-bottom:17px;gap:13px}
button{font:inherit;display:inline-flex;justify-content:center;align-items:center;gap:7px;cursor:pointer;color:var(--ink);background:color-mix(in srgb,var(--ink) 5%,var(--paper));border:1px solid var(--line);border-radius:6px;padding:6px 11px;line-height:1.4;min-height:32px;text-align:left}
button .icon{width:15px;height:15px}
button:not(:disabled):hover{background:color-mix(in srgb,var(--ink) 11%,var(--paper));border-color:var(--soft)}
button:focus-visible{outline:2px solid var(--focus);outline-offset:3px}
button:disabled{color:var(--soft);cursor:default;background:transparent}
button[data-key=verify]:enabled{background:var(--accent);color:var(--on-accent);font-weight:600;border-color:transparent}
button[data-key=verify]:enabled:hover{background:color-mix(in srgb,var(--accent) 88%,var(--ink))}
.panel{background:var(--paper);border:1px solid var(--line);border-radius:9px}
.overview{padding:18px 22px}
.metrics{display:grid;grid-template-columns:1.15fr 1fr 1fr 1fr;gap:14px}
.metric{display:flex;flex-direction:column;justify-content:space-between;gap:3px}
.metric>span{display:flex;align-items:center;gap:7px;color:var(--quiet);font-size:.96em}
.metric:not(.total)>span:before{content:'';width:8px;height:8px;border-radius:3px;background:var(--swatch);flex:none}
.metric strong{font-weight:550;letter-spacing:-.025em;font-size:1.45em}
.total{border-right:1px solid var(--line);padding-right:12px}
.total strong{font-size:1.78em;line-height:1.25}
.history{--swatch:var(--accent)}
.cache{--swatch:var(--purple)}
.copies{--swatch:var(--blue)}
.bar{display:block;margin:17px 0 13px;border-radius:9px;overflow:hidden;background:var(--line)}
.bar rect{fill:var(--swatch)}
.savings,.facts,.foot,.tags,.description{font-size:.94em}
.savings,.facts{gap:6px 18px}
.savings b{color:var(--ink);font-weight:600;margin-left:4px}
.scope{margin-left:auto}
.columns{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(333px,1fr);gap:24px;margin-top:24px}
.count{font-weight:500;font-size:.8em;color:var(--quiet);background:var(--paper);border:1px solid var(--line);padding:0 7px;border-radius:1em}
article,.settings>section{padding:16px 18px}
article+article,.settings>section+section{border-top:1px solid var(--line)}
.tags{margin:7px 0 10px}
.pill{display:inline-flex;align-items:center;gap:4px;border-radius:5px;padding:2px 7px;font-size:.94em;font-weight:500;background:color-mix(in srgb,currentColor 9%,transparent)}
.pill .icon{width:12px;height:12px}
.main{color:var(--blue)}
.safe{color:var(--accent)}
.warn{color:var(--warn)}
.issue{color:var(--error)}
#status,article .issue{flex-wrap:nowrap;align-items:flex-start}
#status .icon,.issue .icon{margin-top:2px}
#status{margin-bottom:15px;padding:10px 13px;border-radius:6px;background:color-mix(in srgb,currentColor 7%,transparent)}
.size{font-family:var(--code);font-weight:500}
.path{display:block;overflow-wrap:anywhere;white-space:pre-wrap;font: .94em/1.55 var(--code);color:var(--quiet)}
.path+.facts,.path+.issue{margin-top:10px}
.settings .path{margin-top:7px;padding:8px 11px;background:var(--bg);border-radius:6px}
.settings .actions,.settings section>button{margin-top:12px}
.settings .actions{gap:7px}
.settings button{font-size:.96em}
.foot{margin:12px 2px 0}
.empty{padding:26px 14px;text-align:center;color:var(--quiet)}
.empty .icon{width:25px;height:25px;color:var(--soft);margin-bottom:6px}
@media(max-width:875px){
  .columns{grid-template-columns:minmax(0,1fr)}
  .scope{margin:0}
}
@media(max-width:665px){
  main{padding-top:16px}
  .metrics{grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 19px}
  .total{border:none;padding:0}
  .total strong{font-size:1.45em;line-height:1.5}
  .overview{padding:14px 16px}
}
@media(max-width:430px){
  h1{font-size:1.65em}
  article,.settings>section{padding:14px}
  .actions button{padding:6px 9px}
  .metric strong{font-size:1.28em}
}
`
function page(
  name: string,
  preferred: string,
  config: Locations,
  stats: Survey | undefined,
  busy: boolean,
  status: string,
  recording: boolean,
  failed = false
) {
  const nonce = randomBytes(20).toString('hex')
  const stores = stats?.stores ?? []
  const total = (key: 'disk' | 'raw' | 'logical' | 'packed') => stores.reduce((n, o) => n + o[key], 0)
  const disk = total('disk'),
    index = stats?.cache ?? 0,
    archives = stats?.archiveBytes ?? 0
  const used = disk + index + archives
  const raw = total('raw'),
    saved = raw - total('packed'),
    reused = total('logical') - raw
  const issues = stores.filter((i) => i.issue).length
  const verification = stats?.verified && !issues && stores.length > 0
  const message =
    status ||
    (issues
      ? `${num(issues)} ${issues === 1 ? 'history needs' : 'histories need'} attention. Review the details below.`
      : verification
        ? 'Full verification complete.'
        : stats?.verified
          ? 'No histories to verify.'
          : '')
  const button = (key: string, caption: string, glyph: keyof typeof glyphs, restricted = false) =>
    `<button type="button" data-key="${key}"${busy || (restricted && recording) ? ' disabled' : ''}>${icon(glyph)}${caption}</button>`
  const summary = (label: string, n: number, tone: string) =>
    `<div class="metric ${tone}"><span>${label}</span><strong>${stats ? bytes(n) : '—'}</strong></div>`
  const numbers = (label: string, value: string) => `<span>${label} <b>${value}</b></span>`
  const cards = stores
    .map((item) => {
      const current = canonical(item.store.directory) === canonical(preferred)
      const protectedStore = item.protection === 'Encrypted'
      const protection = item.protection
        ? `<span class="pill ${protectedStore ? 'safe' : 'warn'}">${icon(protectedStore ? 'lock' : 'warning')}${protectedStore ? 'Encrypted' : item.protection === 'Mixed' ? 'Partly encrypted' : 'Legacy plaintext'}</span>`
        : ''
      const details = item.issue
        ? `<div class="issue line">${icon('warning')}<span>${esc(item.issue)}</span></div>`
        : `<div class="facts">
          <span>${num(item.records)} ${item.records === 1 ? 'record' : 'records'}</span>
          <span>${num(item.blobs)} ${item.blobs === 1 ? 'object' : 'objects'}</span>
          <span>${item.anchored ? 'Checkpoint #' + num(item.anchored) : 'No checkpoint'}</span>
        </div>`
      return `<article>
      <div class="line split"><h3>${title(item)}</h3><strong class="size">${item.issue && !item.disk ? '—' : bytes(item.disk)}</strong></div>
      <div class="tags"><span class="label">${esc(item.store.label)}</span>${current ? '<span class="pill main">Preferred</span>' : ''}${protection}</div>
      <bdi class="path">${esc(item.store.directory)}</bdi>
      ${details}
    </article>`
    })
    .join('')
  const rule = !config.selected
    ? 'New recordings stay on this device.'
    : config.automaticFallback
      ? 'If the drive disconnects, recording continues locally and migrates back when it reconnects.'
      : 'Recording stops when this drive disconnects.'
  const empty = busy
    ? 'Inspecting histories…'
    : stats
      ? 'No recordings found for this project.'
      : 'Storage information is unavailable.'
  const severity = busy ? 'working' : failed ? 'issue' : issues ? 'warn' : verification ? 'safe' : ''
  // The meter partitions accessible bytes. Savings are reported separately
  // since they do not represent occupied space or free disk capacity.
  const percentage = (n: number) => (used ? (100 * n) / used : 0)
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Pavua · Storage</title>
    <style nonce="${nonce}">${styles}</style>
  </head><body>
  <main>
    <header class="line"><div class="brand" title="Provenance And Verification Using Attestations">${logo}pavua</div>
      <div class="project">${icon('folder')}<bdi>${esc(name)}</bdi></div>
    </header>
    <div class="line split title"><h1>Storage</h1><div class="actions">${button('refresh', 'Refresh', 'refresh')}${button('verify', 'Verify all', 'verify')}</div></div>
    <div role="status" id="status" class="line ${severity}"${message ? '' : ' hidden'}>${icon(busy ? 'refresh' : failed || issues ? 'warning' : verification ? 'verify' : 'check')}<span>${esc(message)}</span></div>
    <section class="panel overview" aria-label="Project storage usage" aria-busy="${busy}">
      <div class="metrics">
        ${summary('Storage used', used, 'total')}
        ${summary('Histories', disk, 'history')}
        ${summary('Browser index', index, 'cache')}
        ${summary('Migration copies', archives, 'copies')}
      </div>
      <svg class="bar" viewBox="0 0 100 1" width="100%" height="7" preserveAspectRatio="none" aria-hidden="true">
        <rect class="history" width="${percentage(disk)}" height="1"/>
        <rect class="cache" x="${percentage(disk)}" width="${percentage(index)}" height="1"/>
        <rect class="copies" x="${percentage(disk + index)}" width="${percentage(archives)}" height="1"/>
      </svg>
      <div class="savings">${numbers('Deduplication saved', stats ? bytes(reused) : '—')}
        ${numbers(saved < 0 ? 'Compression overhead' : 'Compression saved', stats ? bytes(Math.abs(saved)) : '—')}
        <span class="scope">Accessible files only</span>
      </div>
    </section>
    <div class="columns">
      <section>
        <h2>${icon('history')}Known histories <span class="count">${num(stores.length)}</span></h2>
        <div class="panel list">${cards || `<div class="empty">${icon('history')}<div>${empty}</div></div>`}</div>
        <p class="foot">Usage excludes device checkpoints and restore snapshots. Savings compare repeated content, unique bytes and compressed objects.</p>
      </section>
      <section>
        <h2>${icon('disk')}Recording destination</h2>
        <div class="panel settings">
          <section>
            <h3>${config.selected ? 'Selected drive' : 'This device'}</h3>
            <bdi class="path">${esc(preferred)}</bdi>
            <p>${rule}</p>
            <div class="actions">${button('configure', 'Choose location', 'folder', true)}${button('migrate', 'Migrate history…', 'migrate', true)}</div>
            <p class="description">Migration verifies the copy and keeps the original. Future recordings use the new folder.</p>
          </section>
          <section>
            <h3>Encryption</h3>
            <p>New recordings use AES-256-GCM. Earlier plaintext needs separate conversion.</p>
            <div class="actions">${button('keys', 'Encryption and keys', 'key')}${button('protect', 'Encrypt earlier history…', 'lock', true)}</div>
          </section>
          <section>
            <h3>Browser index</h3>
            <p>Clearing the index keeps history, notes, bookmarks and restore snapshots. Pavua rebuilds it as needed.</p>
            ${button('clean', 'Clear derived index…', 'index', true)}
          </section>
        </div>
        ${recording ? '<p class="warn foot">Stop recording to change storage, encrypt earlier history or clear the index.</p>' : ''}
      </section>
    </div>
  </main>
  <script nonce="${nonce}">const api=acquireVsCodeApi();document.querySelectorAll("button[data-key]").forEach(b=>b.onclick=()=>api.postMessage(b.dataset.key))</script></body></html>`
}

export async function openVault(context: v.ExtensionContext, folder: v.WorkspaceFolder, actions: Actions) {
  const project = rootOf(folder),
    id = projectId(project)
  const prior = panels.get(id)
  if (prior) {
    prior.reveal()
    return
  }
  const local = process.env.LOCALAPPDATA!
  const checkpoints = path.join(local, 'naimov', 'checkpoints', 'vscode')
  const home = { local, rust: process.env.NAIMOV_LOCAL || local }
  const settings = () => context.globalState.get<Locations>('storage.' + id, initialLocations())
  const extra = () => context.globalState.get<string[]>('history.locations.' + id, [])
  const preferred = () => externalPath(settings().selected ?? local, id)
  let closed = false,
    working = false
  let stats: Survey | undefined
  const assert = (stopped = false) => {
    if (
      closed ||
      !v.workspace.isTrusted ||
      v.env.remoteName ||
      folder.uri.scheme !== 'file' ||
      !v.workspace.workspaceFolders?.some((f) => f.uri.toString() === folder.uri.toString())
    )
      throw Error('Open the trusted local project first.')
    if (stopped && actions.busy()) throw Error('Stop recording before managing the storage location.')
  }
  assert()
  const panel = v.window.createWebviewPanel(
    'naimov.storage',
    'Pavua · Storage · ' + folder.name,
    v.ViewColumn.Active,
    { enableScripts: true, enableCommandUris: false, localResourceRoots: [] }
  )
  panels.set(id, panel)
  panel.iconPath = v.Uri.joinPath(context.extensionUri, 'media', 'pavua.png')
  context.subscriptions.push(panel)
  const render = (msg = '', failed = false) => {
    if (!closed)
      panel.webview.html = page(
        folder.name,
        preferred(),
        settings(),
        stats,
        working,
        msg,
        actions.busy(),
        failed
      )
  }
  const migrate = async () => {
    const entries = stats?.stores.filter(
      (i) =>
        i.store.source === 'vscode' &&
        !i.store.origin &&
        !i.issue &&
        path.basename(i.store.directory).toLowerCase() === 'vscode'
    )
    if (!entries?.length) throw Error('No readable unified histories are available to migrate.')
    const from = await v.window.showQuickPick(
      entries.map((item) => ({ label: item.store.directory, description: bytes(item.disk), item })),
      { title: 'Choose the original recording to copy' }
    )
    if (!from) return ''
    const where = await v.window.showQuickPick(
      [
        { label: 'On this device', description: local, local: true },
        { label: 'Choose a local or external drive folder…', local: false },
      ],
      { title: 'Destination for future recording and a verified copy' }
    )
    if (!where) return ''
    let base: string | undefined
    if (!where.local) {
      const choice = await v.window.showOpenDialog({
        title: 'Select a history parent folder',
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
      })
      if (!choice?.length) return ''
      if (choice[0].scheme !== 'file') throw Error('Select a local folder.')
      base = validateBase(project, choice[0].fsPath)
    }
    const destination = base
      ? optionsFor(project, checkpoints, settings(), base)
      : centralOptions(project, checkpoints, settings())
    if (base && destination.storage) destination.storage.baseIdentity = folderIdentity(base)
    if (
      v.workspace.workspaceFolders?.some(
        (w) => w.uri.scheme === 'file' && isInside(w.uri.fsPath, destination.directory)
      )
    )
      throw Error('Keep stored history outside all open projects.')
    if (canonical(from.item.store.directory) === canonical(destination.directory))
      throw Error('Choose a different location.')
    if (
      (await v.window.showWarningMessage(
        'Copy and verify this project history?',
        {
          modal: true,
          detail:
            from.label +
            '\n→ ' +
            destination.directory +
            '\n\nThe original stays in place. New recordings use the destination.' +
            (base ? ' If the destination disconnects, recording continues on this device.' : '') +
            ' New recordings use AES-256-GCM. Earlier plaintext files are preserved.',
        },
        'Migrate'
      )) !== 'Migrate'
    )
      return ''
    assert(true)
    render('Copying history and checking every revision against device checkpoints…')
    assertProfile(context)
    const copy = await migrateVault(destination, from.item.store.directory)
    assert(true)
    await actions.configure(base, !!base)
    return (
      'Verified ' +
      num(copy.records) +
      ' records (' +
      bytes(copy.bytes) +
      '). Future recordings use the new location.'
    )
  }
  const protect = async () => {
    const entries = stats?.stores.filter(
      (i) =>
        i.store.source === 'vscode' &&
        !i.store.origin &&
        !i.issue &&
        i.protection !== 'Encrypted' &&
        path.basename(i.store.directory) === 'vscode'
    )
    if (!entries?.length) throw Error('No earlier, readable editor or unified history needs conversion here.')
    const choice = await v.window.showQuickPick(
      entries.map((i) => ({ label: i.store.directory, description: i.protection, store: i.store })),
      { title: 'Encrypt earlier history in place' }
    )
    if (!choice) return ''
    const answer = await v.window.showWarningMessage(
      'Encrypt the selected earlier recording?',
      {
        modal: true,
        detail:
          choice.store.directory +
          '\n\nSave a recovery key and a separate backup first. This replaces the original journal and blobs after verifying their hashes and replay. It preserves the original unsigned records. It does not erase other copies, device backups, bookmarks or earlier restore snapshots. Keep the drive attached until this completes.',
      },
      'Encrypt in place',
      'Save recovery key'
    )
    if (answer === 'Save recovery key') {
      await v.commands.executeCommand('naimov.saveRecoveryKey')
      return ''
    }
    if (answer !== 'Encrypt in place') return ''
    assert(true)
    render('Staging an encrypted copy and checking prior checkpoints…')
    assertProfile(context)
    const result = await protectHistory(choice.store)
    return 'Encrypted and checked ' + num(result.records) + ' records.'
  }
  const handle = async (action: string) => {
    if (
      closed ||
      working ||
      !['refresh', 'verify', 'configure', 'clean', 'migrate', 'protect', 'keys'].includes(action)
    )
      return
    working = true
    let status = '',
      failed = false
    try {
      assert(!['refresh', 'verify', 'keys'].includes(action))
      if (action === 'keys') {
        await v.commands.executeCommand('naimov.security')
        return
      }
      if (action === 'protect') status = await protect()
      render(action === 'verify' ? 'Verifying all records and stored content…' : 'Inspecting history…')
      if (action === 'configure') await v.commands.executeCommand('naimov.chooseLocation', folder.uri)
      if (action === 'migrate') status = await migrate()
      if (action === 'clean') {
        if (
          (await v.window.showWarningMessage(
            'Clear the disposable history index for ' + folder.name + '?',
            {
              modal: true,
              detail:
                'This removes only cached indexes. The browser may rebuild them while open. Recorded data, notes, checkpoints and safety snapshots stay intact.',
            },
            'Clear index'
          )) !== 'Clear index'
        )
          return
        assert(true)
      }
      assert()
      stats = await reportVault(
        project,
        settings(),
        home,
        extra(),
        action === 'protect' && status
          ? 'clean'
          : action === 'verify' || action === 'clean'
            ? action
            : 'survey'
      )
      if (action === 'clean') status = 'Cleared ' + bytes(stats.reclaimed) + ' of temporary browser indexes.'
    } catch (error) {
      failed = true
      status = error instanceof Error ? error.message : String(error)
    } finally {
      working = false
      render(status, failed)
    }
  }
  const listener = panel.webview.onDidReceiveMessage((message) => void handle(message))
  const changes = v.workspace.onDidChangeWorkspaceFolders(() => {
    if (!v.workspace.workspaceFolders?.some((w) => w.uri.toString() === folder.uri.toString()))
      panel.dispose()
  })
  panel.onDidDispose(() => {
    closed = true
    panels.delete(id)
    listener.dispose()
    changes.dispose()
  })
  await handle('refresh')
}
