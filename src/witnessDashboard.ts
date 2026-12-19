import { logo } from './brand'
import { randomBytes } from 'node:crypto'
import * as v from 'vscode'

export type SecurityAction =
  | 'enable'
  | 'disable'
  | 'authorizeDefault'
  | 'disableDefault'
  | 'sync'
  | 'reconcile'
  | 'check'
  | 'settings'
  | 'copyReceipt'
export type SecurityView = {
  state: 'off' | 'connected' | 'pending' | 'offline' | 'conflict' | 'failed'
  defaultAuthorized?: boolean
  defaultsOff?: boolean
  optedOut?: boolean
  inherited?: boolean
  canCopyReceipt?: boolean
  portable?: boolean
  awaitingGitHub?: number
  awaitingTSA?: number
  enabled: boolean
  recording: boolean
  idle?: boolean
  paused?: boolean
  repo?: string
  author?: string
  device?: string
  queued: number
  committed?: number
  anchored?: number
  lastMilestone?: string
  lastCommit?: string
  lastChecked?: string
  continuity?: string
  gaps?: number
  delayed?: number
  detail?: string
  checkpoints?: {
    index: number
    seq: number
    kind: 'anchored' | 'pending' | 'commit' | 'delayed' | 'conflict'
    label: string
    time?: string
  }[]
}

const panels = new Map<string, v.WebviewPanel>()
const local = (folder: v.WorkspaceFolder) =>
  v.workspace.isTrusted &&
  !v.env.remoteName &&
  folder.uri.scheme === 'file' &&
  !!v.workspace.workspaceFolders?.some((f) => f.uri.toString() === folder.uri.toString())

function available(s: SecurityView): SecurityAction[] {
  // A project can opt out before its first recording, including while the
  // profile is off or awaiting authorization. Reauthorization rotates access.
  const ids: SecurityAction[] = ['authorizeDefault']
  if (!s.defaultsOff) ids.push('disableDefault')
  if (s.canCopyReceipt === true) ids.push('copyReceipt')
  if (s.enabled || !s.optedOut) ids.push('disable')
  if (!s.enabled) return [...ids, 'enable']
  ids.push('settings')
  if (s.state === 'failed') return ids
  if (s.state === 'conflict') return s.recording ? ids : [...ids, 'reconcile']
  return [...ids, 'check', 'sync']
}

// Only these fields cross the webview boundary. Callers can use richer native
// objects without exposing GitHub credentials, private keys or event payloads.
function present(s: SecurityView): SecurityView {
  const {
    state,
    defaultAuthorized,
    defaultsOff,
    optedOut,
    inherited,
    canCopyReceipt,
    portable,
    awaitingGitHub,
    awaitingTSA,
    enabled,
    recording,
    idle,
    paused,
    repo,
    author,
    device,
    queued,
    committed,
    anchored,
    lastMilestone,
    lastCommit,
    lastChecked,
    continuity,
    gaps,
    delayed,
    detail,
  } = s
  return {
    state,
    defaultAuthorized,
    defaultsOff,
    optedOut,
    inherited,
    canCopyReceipt,
    portable,
    awaitingGitHub,
    awaitingTSA,
    enabled,
    recording,
    idle,
    paused,
    repo,
    author,
    device,
    queued,
    committed,
    anchored,
    lastMilestone,
    lastCommit,
    lastChecked,
    continuity,
    gaps,
    delayed,
    detail,
    checkpoints: s.checkpoints
      ?.slice(-24)
      .map(({ index, seq, kind, label, time }) => ({ index, seq, kind, label, time })),
  }
}

export function openSecurity(
  context: v.ExtensionContext,
  folder: v.WorkspaceFolder,
  read: () => SecurityView,
  action: (id: SecurityAction) => Promise<void>
): void {
  if (!local(folder)) throw Error('Open a trusted local project first.')
  const id = folder.uri.toString()
  const prior = panels.get(id)
  if (prior) {
    prior.reveal()
    return
  }
  const panel = v.window.createWebviewPanel(
    'pavua.security',
    'pavua · Security · ' + folder.name,
    v.ViewColumn.Active,
    { enableScripts: true, enableCommandUris: false, localResourceRoots: [] }
  )
  panel.iconPath = v.Uri.joinPath(context.extensionUri, 'media', 'pavua.png')
  panels.set(id, panel)
  context.subscriptions.push(panel)
  let disposed = false
  let working: SecurityAction | undefined
  let error = ''
  let last = ''
  const update = (force = false) => {
    if (disposed || !panel.visible) return
    if (!local(folder)) {
      panel.dispose()
      return
    }
    let state: SecurityView | undefined
    try {
      state = present(read())
    } catch {
      /* Replace stale status immediately on failure. */
    }
    const data = state
      ? { type: 'view', folder: folder.name, working, error, view: state, actions: available(state) }
      : {
          type: 'unavailable',
          error: 'Security data is unavailable. Check the local project and profile key.',
        }
    const current = JSON.stringify(data)
    if (!force && last === current) return
    last = current
    void panel.webview.postMessage(data).then(
      (sent) => {
        if (!sent) last = ''
      },
      () => {
        last = ''
      }
    )
  }
  const listen = panel.webview.onDidReceiveMessage(async (m) => {
    if (disposed || !panel.visible || !local(folder)) return
    if (m?.type === 'ready') {
      update(true)
      return
    }
    if (working || !panel.active || m?.type !== 'action' || typeof m.id !== 'string') return
    try {
      const id = available(read()).find((a) => a === m.id)
      if (!id) return
      working = id
      error = ''
      update(true)
      await action(id)
    } catch (e) {
      if (!(e instanceof v.CancellationError)) {
        error = 'Action could not finish. Check the pavua notification for details.'
        void v.window.showErrorMessage(
          'pavua · ' + (e instanceof Error ? e.message : 'Security action failed.')
        )
      }
    } finally {
      working = undefined
      update(true)
    }
  })
  const changed = panel.onDidChangeViewState(() => update(true))
  // Refresh the local snapshot only. The webview never starts a network poll.
  const timer = setInterval(update, 2000)
  panel.onDidDispose(() => {
    disposed = true
    panels.delete(id)
    clearInterval(timer)
    listen.dispose()
    changed.dispose()
  })
  panel.webview.html = securityPage()
}

const glyphs = {
  copy: 'M9 8h11v13H9ZM5 16H4V3h11v1',
  shield: 'M12 2 3.5 5v6c0 5 3 8.5 8.5 11 5.5-2.5 8.5-6 8.5-11V5Z M8.5 11.5l2.4 2.4 4.7-5',
  sync: 'M20 11a8 8 0 1 0-2 6 M20 4v7h-7',
  gear: 'M9.5 3h5l.6 2.2 2.2 1.3 2.3-.5 2.3 4-1.6 1.7v1.8l1.6 1.6-2.3 4-2.3-.5-2.2 1.3-.6 2.1h-5l-.6-2.1-2.2-1.3-2.3.5-2.3-4 1.6-1.6v-1.8L2.1 10l2.3-4 2.3.5 2.2-1.3ZM15.5 12.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
  device: 'M3 4h18v13H3ZM9 21h6M12 17v4',
  lane: 'M3 12h4m10 0h4M7 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0',
  key: 'M21 8a6 6 0 0 1-7.7 5.8L11 16H8v3H5v2H2v-5l7.2-7.2A6 6 0 1 1 21 8ZM16 7h.1',
  fork: 'M6 3a2 2 0 1 1 0 4 2 2 0 1 1 0-4ZM18 3a2 2 0 1 1 0 4 2 2 0 1 1 0-4ZM6 17a2 2 0 1 1 0 4 2 2 0 1 1 0-4ZM6 7v10m12-10v1a5 5 0 0 1-5 5H9l-3 3',
  repo: 'M6 18h14V3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14v-3M9 3v8l3-2 3 2V3',
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
}
const icon = (key: keyof typeof glyphs) =>
  `<svg class="icon" width="16" height="16" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="${glyphs[key]}"/></svg>`

// Only the random nonce and constant artwork are interpolated. Project,
// identity and checkpoint fields are text sent through the message channel.
export function securityPage() {
  const nonce = randomBytes(18).toString('hex')
  return String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>pavua · Security</title>
<style nonce="${nonce}">
body{
  --bg:var(--vscode-editor-background,#131922);
  --ink:var(--vscode-foreground,#e5edf9);
  --paper:color-mix(in srgb,var(--bg) 87%,#394c6a);
  --line:color-mix(in srgb,var(--ink) 15%,var(--bg));
  --quiet:color-mix(in srgb,var(--ink) 73%,var(--bg));
  --accent:#53d6bc;
  --primary:#08261f;
  --blue:#82bdfa;
  --purple:#c1acf9;
  --warning:#ffd278;
  --late:#ff9e72;
  --error:#ff8a91;
  --mono:var(--vscode-editor-font-family,'Cascadia Mono',Consolas,monospace);
}
body.vscode-light,body.vscode-high-contrast-light{
  --bg:var(--vscode-editor-background,#fff);
  --ink:var(--vscode-foreground,#162237);
  --paper:color-mix(in srgb,var(--bg) 95%,#537195);
  --accent:#087867;--primary:white;--blue:#2167b5;--purple:#6e4ba1;
  --warning:#86580d;--late:#974400;--error:#b22241;
}
body:is(.vscode-high-contrast,.vscode-high-contrast-light){
  --paper:var(--bg);--line:var(--vscode-contrastBorder,var(--ink));
  --quiet:var(--ink);--accent:var(--vscode-textLink-foreground,var(--ink));
  --primary:var(--bg);
}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{
  margin:0 auto;max-width:1150px;min-width:0;
  padding:24px clamp(14px,3.8vw,44px) 36px;
  font:var(--vscode-font-size,13px)/1.5 var(--vscode-font-family,system-ui);
  background:var(--bg);color:var(--ink);font-variant-numeric:tabular-nums;
  overflow-wrap:anywhere;
}
header,.row,.tools,.brand,h2,button,.repo,summary,.title,.location,.signal{
  display:flex;align-items:center;gap:8px;min-width:0
}
header{margin-bottom:22px;gap:14px}
.brand{gap:7px;font-size:20px;font-weight:650;letter-spacing:-.8px;line-height:1}
.brand svg,.brand path:first-child{color:var(--accent)}
.brand path+path{color:var(--purple)}
.location{color:var(--quiet);padding-left:14px;border-left:1px solid var(--line)}
#project{white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
.icon,svg{flex:none}
h1,h2,p,dl,dd{margin:0}
h1{font-size:1.95em;letter-spacing:-.65px;font-weight:600}
h2{font-size:1.05em;font-weight:600}
h2 svg{color:var(--quiet)}
p,.sub,dt,#current{color:var(--quiet)}
.title{justify-content:space-between;flex-wrap:wrap;gap:12px;margin-bottom:16px}
.tools{flex-wrap:wrap}
button{
  font:inherit;color:inherit;background:var(--paper);
  border:1px solid var(--line);border-radius:6px;
  padding:6px 11px;justify-content:center;cursor:pointer
}
button.main{background:var(--accent);color:var(--primary);font-weight:600;border-color:transparent}
button:disabled{opacity:.6;cursor:default}
button:hover:not(:disabled){border-color:var(--accent);background:color-mix(in srgb,var(--accent) 9%,var(--bg))}
button.main:hover:not(:disabled){background:color-mix(in srgb,var(--accent) 85%,var(--ink))}
button:focus-visible,summary:focus-visible{
  outline:2px solid var(--vscode-focusBorder,var(--accent));outline-offset:3px
}
#working,#error{font-size:.95em;margin-bottom:12px}
#error{color:var(--error);line-height:1.5}
section,.summary{
  border:1px solid var(--line);border-radius:11px;overflow:hidden;
  background:var(--paper)
}
.summary{--tone:var(--quiet);margin-bottom:18px}
.summary[data-state="connected"]{--tone:var(--accent)}
.summary:is([data-state="offline"],[data-state="pending"]){--tone:var(--warning)}
.summary:is([data-state="conflict"],[data-state="failed"]){--tone:var(--error)}
.inside{
  padding:18px;display:grid;grid-template-columns:minmax(0,1fr) auto;gap:10px;
  background:color-mix(in srgb,var(--tone) 7%,transparent)
}
.signal{color:var(--tone);font-weight:600;font-size:1.2em;letter-spacing:-.2px}
.signal::before{content:'';background:currentColor;width:8px;height:8px;flex:none;border-radius:50%;margin:4px;box-shadow:0 0 0 4px color-mix(in srgb,currentColor 13%,transparent)}
#detail{margin-top:6px;max-width:70ch}
#current{font-size:.94em;align-self:start;border:1px solid var(--line);border-radius:5px;padding:3px 9px}
.metrics{display:grid;grid-template-columns: repeat(3,minmax(0,1fr));padding:15px 0;border-top:1px solid var(--line)}
.metrics div{padding:0 18px}
.metrics div+div{border-left:1px solid var(--line)}
.metrics dd{font-size:1.75em;letter-spacing:-.5px;font-weight:500}
.metrics .queue{color:var(--warning)}
.columns{display:grid;grid-template-columns:minmax(0,1.32fr) minmax(0,1fr);gap:18px;align-items:start}
.stack{min-width:0;display:grid;gap:18px}
.sectionHead,.body{padding:14px 17px}
.sectionHead{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;border-bottom:1px solid var(--line)}
.sub,small{font-size:.92em}
dl.facts>div{display:flex;justify-content:space-between;align-items:baseline;gap:6px 16px;flex-wrap:wrap}
dl.facts>div+div{margin-top:10px}
dl.facts>div dd{font-weight:500;text-align:right}
#continuity{font-weight:600;font-size:1.05em;margin-bottom:12px}
#repo{user-select:text;font-family:var(--mono);font-size:.97em}
.repo{color:var(--quiet);margin-bottom:5px}
details{margin-top:13px;padding-top:12px;border-top:1px solid var(--line)}
summary{cursor:pointer;list-style:none;font-size:.96em}
summary::after{content:'›';margin-left:auto;font-size:1.45em;color:var(--quiet);line-height:1}
details[open] summary::after{transform:rotate(90deg)}
.keys{display:grid;gap:10px;margin-top:12px}
.keys code{display:block;font-family:var(--mono);font-size:.93em;color:var(--ink);user-select:all;background:var(--bg);border:1px solid var(--line);padding:6px 8px;border-radius:5px;line-height:1.6}
.keys dt{margin-bottom:4px}
#copyReceipt{margin-top:14px}
#policy{margin-bottom:18px}
#policy>div{display:flex;align-items:center;gap:12px 20px;padding:13px 18px;flex-wrap:wrap}
#policy>div+div{border-top:1px solid var(--line)}
#policy h2{flex-wrap:wrap;gap:4px 8px}
#policy .description{flex:1 1 340px;min-width:0}
#policy p{font-size:.95em;margin-top:4px}
#policy .mode{font-size:.87em;font-weight:550;border-radius:5px;background:var(--bg);padding:2px 7px;color:var(--quiet)}
#policy .mode[data-tone=on]{color:var(--accent)}
#policy .mode[data-tone=pending]{color:var(--warning)}
#policy button:not(.main){background:var(--bg)}
#policy .tools{min-width:0}
#policy button{white-space:normal;max-width:100%}
#empty{padding:24px 17px}
ol{margin:0;padding:0;list-style:none;max-height:375px;overflow:auto}
li{display:grid;grid-template-columns:20px minmax(0,1fr) auto;gap:10px;padding:11px 16px;align-items:center}
li+li{border-top:1px solid var(--line)}
li strong{font-weight:550;display:block}
li small,li time{color:var(--quiet)}
li time{text-align:right;font-size:.9em}
li time span{display:block}
.nodes{align-self:stretch;display:grid;place-items:center;position:relative}
.nodes::before,.nodes::after{content:'';position:absolute;background:var(--line);width:1px;height:calc(50% + 6px)}
.nodes::before{bottom:calc(50% + 6px)}
.nodes::after{top:calc(50% + 6px)}
li:first-child .nodes::before,li:last-child .nodes::after{display:none}
.dot{color:var(--blue);background:currentColor;border-radius:50%;width:8px;height:8px}
.anchored{color:var(--accent)}
.pending{color:var(--warning)}
.delayed{color:var(--late)}
.conflict{color:var(--error)}
.dot.anchored,.dot.delayed{border-radius:1px;transform:rotate(45deg)}
.dot.pending,.dot.delayed{border:1.5px solid currentColor;background:transparent}
.dot.conflict{background:transparent;width:auto;height:auto}
.dot.conflict::after{content:'×';font-size:17px;line-height:1;font-weight:700}
footer{display:flex;gap:8px;align-items:baseline;margin-top:17px;font-size:.94em;line-height:1.65;max-width:92ch}
footer svg{color:var(--quiet);align-self:flex-start;margin-top:2px}
@media(max-width:790px){.columns{grid-template-columns:1fr}.inside{grid-template-columns:1fr}#current{justify-self:start}.metrics div{padding-inline:13px}}
@media(max-width:480px){
  body{padding:15px 10px}
  .tools{gap:5px}
  button{font-size:.95em;padding-inline:8px}
  .location{padding-left:10px}
  header{gap:10px;margin-bottom:12px}
  h1{font-size:1.7em}
  .inside,.sectionHead,.body{padding:12px}
  #policy>div{gap:10px;padding:12px}
  #policy .tools{width:100%}
  #policy button{flex:auto}
  .metrics div{padding-inline:9px}
  .metrics dt{font-size:.9em}
  .metrics dd{font-size:1.45em}
  li{padding:10px 12px;gap:5px}
}
@media(max-width:360px){
  .metrics{grid-template-columns:1fr;padding-block:5px}
  .metrics div{display:flex;justify-content:space-between;align-items:center;padding-inline:12px}
  .metrics div+div{border-left:none}
  li{grid-template-columns:16px minmax(0,1fr)}
  .nodes{grid-row:span 2}
  li time{text-align:left;grid-column:2}
  li time span{display:inline}
  li time span+span{margin-left:6px}
}
</style>
</head>
<body>
<header>
  <div class="brand" title="Provenance And Verification Using Attestations">
    ${logo}
    pavua
  </div>
  <div class="location">${icon('folder')}<span id="project" dir="auto"></span></div>
</header>
<div class="title">
  <h1>Security</h1>
  <div class="tools">
    <button id="check" hidden>${icon('shield')}Check latest</button>
    <button id="sync" hidden class="main">${icon('sync')}<span id="syncLabel">Sync now</span></button>
    <button id="reconcile" hidden class="main">${icon('fork')}Reconcile</button>
  </div>
</div>
<p id="working" role="status"></p>
<p id="error" role="alert" hidden></p>
<main id="content" hidden>
  <div id="summary" class="summary">
    <div class="inside">
      <div><div class="signal" id="state" role="status"></div><p id="detail"></p></div>
      <div id="current"></div>
    </div>
    <dl class="metrics">
      <div><dt>GitHub commits</dt><dd id="committed"></dd></div>
      <div><dt>Immutable milestones</dt><dd id="anchored"></dd></div>
      <div><dt>Queued locally</dt><dd id="queued"></dd></div>
    </dl>
  </div>
  <section id="policy" aria-label="Continuous witnessing preferences">
    <div>
      <div class="description">
        <h2>${icon('folder')}This project <span class="mode" id="projectMode"></span></h2>
        <p id="projectHelp"></p>
      </div>
      <div class="tools" role="group" aria-label="Project witnessing">
        <button id="enable" hidden class="main" aria-describedby="projectHelp">Enable for this project</button>
        <button id="settings" hidden aria-describedby="projectHelp">${icon('gear')}Project settings</button>
        <button id="disable" hidden aria-describedby="projectHelp">Opt out for this project</button>
      </div>
    </div>
    <div>
      <div class="description">
        <h2>${icon('device')}VS Code profile <span class="mode" id="profileMode"></span></h2>
        <p id="profileHelp"></p>
      </div>
      <div class="tools" role="group" aria-label="Profile witnessing default">
        <button id="authorizeDefault" hidden aria-describedby="profileHelp">Authorize profile</button>
        <button id="disableDefault" hidden aria-describedby="profileHelp">Turn off default</button>
      </div>
    </div>
  </section>
  <div class="columns">
    <section>
      <div class="sectionHead"><h2>${icon('lane')}Recent checkpoints</h2><span class="sub" id="timezone"></span></div>
      <p id="empty"></p>
      <ol id="history" aria-label="Recent checkpoints, newest first"></ol>
    </section>
    <div class="stack">
      <section>
        <div class="sectionHead"><h2>${icon('shield')}History continuity</h2></div>
        <div class="body">
          <div id="continuity"></div>
          <dl class="facts">
            <div><dt>Witnesses</dt><dd id="providers"></dd></div>
            <div id="awaiting"><dt>Pending proofs</dt><dd id="evidence"></dd></div>
            <div><dt>Last check</dt><dd id="lastChecked"></dd></div>
            <div><dt>Last milestone</dt><dd id="lastMilestone"></dd></div>
            <div><dt>Last commit</dt><dd id="lastCommit"></dd></div>
            <div><dt>Histories with conflicts</dt><dd id="gaps"></dd></div>
            <div><dt>Delayed checkpoints</dt><dd id="delayed"></dd></div>
          </dl>
          <button id="copyReceipt" hidden>${icon('copy')}Copy export receipt</button>
        </div>
      </section>
      <section>
        <div class="sectionHead"><h2>${icon('key')}Signing identities</h2></div>
        <div class="body">
          <p class="repo">${icon('repo')}GitHub repository</p>
          <div id="repo" dir="ltr"></div>
          <details>
            <summary>${icon('device')}Author and device fingerprints</summary>
            <dl class="keys">
              <div><dt>Author</dt><dd><code dir="ltr" id="author"></code></dd></div>
              <div><dt>Device</dt><dd><code dir="ltr" id="device"></code></dd></div>
            </dl>
          </details>
        </div>
      </section>
    </div>
  </div>
  <footer>${icon('shield')}<p>Signed timestamps apply to checkpoint commitments. Review the drafts, revisions, external edits and gaps together when judging authorship. A valid signature alone cannot identify who wrote the code.</p></footer>
</main>
<script nonce="${nonce}">
const api=acquireVsCodeApi()
const $=id=>document.getElementById(id)
const text=(id,value)=>{
  const el=$(id)
  const next=String(value)
  if(el.textContent!==next) el.textContent=next
}
const clean=value=>typeof value==='string'?value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' '):''
const count=n=>Number.isSafeInteger(n)&&n>=0?n.toLocaleString():'—'
const states={
  off:['Local only','Continuous witnessing is off for this project. Local recording works independently.'],
  connected:['GitHub witnessing on','pavua sends signed commitments to GitHub. Check the continuity result separately.'],
  pending:['Checkpoints pending','Local recording can continue while pavua sends the remaining checkpoints.'],
  offline:['Witness needs attention','Queued checkpoints stay encrypted locally. They will be marked delayed when GitHub reconnects.'],
  conflict:['Conflicting histories','Review both histories before choosing how to continue.'],
  failed:['Check the witness','pavua could not confirm the latest checkpoint. Review the connection and history.']
}
const progress={
  authorizeDefault:'Configuring profile authorization…',disableDefault:'Turning off the profile default…',
  copyReceipt:'Copying export receipt…',enable:'Enabling witnessing for this project…',disable:'Opting this project out…',
  sync:'Syncing checkpoints…',reconcile:'Reviewing conflicting histories…',check:'Checking history…',settings:'Opening project settings…'
}
function policy(s){
  const authorized=!!s.defaultAuthorized,off=!!s.defaultsOff
  text('profileMode',off?(authorized?'Default off · Authorized':'Default off · Not authorized')
    :authorized?'Default on · Authorized':'Default on · Approval needed')
  $('profileMode').dataset.tone=off?'off':authorized?'on':'pending'
  text('authorizeDefault',off?'Set up profile default':authorized?'Reauthorize profile':'Authorize profile')
  text('profileHelp',off?'Projects without their own setting record locally. Project-specific choices still apply.'
    :authorized?'Trusted local projects use GitHub and FreeTSA by default unless you choose otherwise for a project.'
    :'Authorize once to use GitHub and FreeTSA in trusted local projects. Until then, projects without their own setting stay local.')
  let mode,help
  if(s.enabled){
    mode=s.inherited?'On · Inherited':'On · Project setting'
    help=s.inherited?'This project follows the profile default. Opt out to keep future recording local.'
      :'This project uses its own witnessing settings, independently of the profile default.'
  }else if(s.optedOut){
    mode='Local only · Opted out'
    help='This choice overrides the profile default. Enable witnessing here to send checkpoints for this project.'
  }else{
    mode='Local only · Follows profile'
    help=off?'The profile default is off. Enable witnessing here or opt out before the default changes.'
      :authorized?'Witnessing is not active yet. Opt out before recording to keep this project local.'
      :'The profile needs approval. Opt out now to keep this project local even after approval.'
  }
  text('projectMode',mode)
  $('projectMode').dataset.tone=s.enabled?'on':'off'
  text('projectHelp',help)
}
const labels={anchored:'Milestone',commit:'Commit',pending:'Queued',delayed:'Delayed',conflict:'Conflict'}
const day=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',year:'numeric'})
const clock=new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit',second:'2-digit'})
const date=s=>{
  if(!s)return
  const time=new Date(s)
  return Number.isFinite(time.valueOf())?time:undefined
}
function el(tag,value,cls) {
  const e=document.createElement(tag)
  if(value!==undefined)e.textContent=value
  if(cls)e.className=cls
  return e
}
let previous=''
function historyRows(points,enabled) {
  const token=JSON.stringify([points,enabled])
  if(token===previous)return
  previous=token
  const list=$('history')
  const fragment=document.createDocumentFragment()
  for(const p of points.slice().reverse()) {
    if(!Object.hasOwn(labels,p.kind))continue
    const li=el('li')
    const node=el('div',undefined,'nodes')
    node.setAttribute('aria-hidden','true')
    node.append(el('span',undefined,'dot '+p.kind))
    const content=el('div')
    content.append(el('strong',labels[p.kind]+' #'+count(p.index),p.kind))
    const label=clean(p.label)
    content.append(el('small','Record #'+count(p.seq)+(label?' · '+label:'')))
    const local=date(p.time)
    const stamp=el('time')
    if(local){
      stamp.dateTime=local.toISOString()
      stamp.title=stamp.dateTime
      stamp.append(el('span',day.format(local)),el('span',clock.format(local)))
    }
    li.append(node,content,stamp)
    fragment.append(li)
  }
  list.replaceChildren(fragment)
  $('empty').hidden=!!list.childElementCount
  text('empty',enabled?'No checkpoints to show yet. A checkpoint will appear here after recording begins.':'No checkpoints to show. Local recording can continue without external timestamps.')
  $('timezone').hidden=!list.childElementCount
}
for(const id of Object.keys(progress)){
  $(id).addEventListener('click',()=>{
    if($(id).hidden||$(id).disabled)return
    api.postMessage({type:'action',id})
  })
}
text('working','Reading local status…')
text('timezone','Local time')
window.addEventListener('message',({data})=>{
  if(data?.type!=='view'&&data?.type!=='unavailable')return
  const s=data.view
  for(const id of Object.keys(progress)){
    $(id).hidden=!data.actions?.includes(id)
    $(id).disabled=!!data.working
  }
  text('error',clean(data.error))
  $('error').hidden=!data.error
  text('working',progress[data.working]||'')
  $('working').hidden=!data.working
  $('content').hidden=!s
  if(!s)return
  text('project',clean(data.folder))
  $('project').title=clean(data.folder)
  policy(s)
  const state=Object.hasOwn(states,s.state)?s.state:'failed'
  $('summary').dataset.state=state
  const pair=states[state]
  text('state',state==='connected'&&s.portable?'GitHub + FreeTSA active':pair[0])
  text('providers',!s.enabled?'Off':s.portable?'GitHub + FreeTSA':'GitHub only')
  $('awaiting').hidden=!s.portable||!s.enabled
  text('evidence','GitHub '+count(s.awaitingGitHub)+' · FreeTSA '+count(s.awaitingTSA))
  const guide=state==='conflict'&&s.recording?' Stop recording before reconciling.':state==='failed'?' Reopen the project to reload the encrypted queue.':''
  text('detail',(clean(s.detail)||pair[1])+guide)
  text('syncLabel',state==='offline'?'Retry sync':'Sync now')
  text('current',s.paused?'Paused':!s.recording?'Recording off':s.idle?'Idle':'Recording')
  for(const id of ['committed','anchored','queued','gaps','delayed'])text(id,count(s[id]))
  $('queued').classList.toggle('queue',s.queued>0)
  for(const id of ['lastChecked','lastCommit','lastMilestone']){
    const d=date(s[id])
    text(id,d?day.format(d)+' · '+clock.format(d):'—')
    $(id).title=d?d.toISOString():''
  }
  text('continuity',clean(s.continuity)||'No continuity check yet')
  text('repo',clean(s.repo)||'No repository selected')
  text('device',clean(s.device)||'No device fingerprint available')
  text('author',clean(s.author)||'No author fingerprint available')
  historyRows(s.checkpoints??[],s.enabled)
})
api.postMessage({type:'ready'})
</script>
</body></html>`
}
