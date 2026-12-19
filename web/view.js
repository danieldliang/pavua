import { renderDiff, pairScroll, selectedLines } from './diff'
import { transport, fmt, when, keys, names, colorKey } from './transport'
import { renderAnalytics } from './stats'
const api = acquireVsCodeApi()
const $ = (id) => document.getElementById(id)
const icon = (name) => node('i', 'codicon codicon-' + name)
const node = (tag, cls, value) => {
  const item = document.createElement(tag)
  if (cls) item.className = cls
  if (value !== undefined) item.textContent = String(value)
  return item
}
function button(name, cls, action, symbol) {
  const b = node('button', cls, name)
  if (symbol) b.prepend(icon(symbol))
  b.onclick = () => run(action)
  return b
}
const selectButton = (id, value) => $(id).setAttribute('aria-pressed', String(!!value))
const setText = (id, value) => {
  $(id).textContent = value
  $(id).title = value
}
const cut = (name, max = 40) => (name.length > max ? name.slice(0, max - 1) + '…' : name)
const sourceName = (k) => names[keys.indexOf(k)] ?? k
const unique = (items) => [...new Set(items)]
const sourceColors = ['blue', 'green']
const stamp = (t) =>
  new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })
const srcBadge = (source) => {
  const badge = node('span', 'chip', sourceName(source)),
    dot = node('b', 'dot')
  dot.style.background = 'var(--' + sourceColors[keys.indexOf(source)] + ')'
  badge.prepend(dot)
  return badge
}
const defaults = { caret: true, selection: true, scroll: true, follow: true, wrap: true }
// Save only presentation preferences. Paths, searches, filters, marks and
// editor content should never be persisted in the webview's state.
const previous = api.getState() || {}
const state = {
  index: 0,
  list: [],
  reports: [],
  marks: [],
  notesAt: new Map(),
  witnessAt: new Map(),
  from: undefined,
  to: undefined,
  other: undefined,
  analytics: false,
  compare: 'auto',
  parallel: false,
  live: true,
  loop: false,
  pinned: false,
  spacing: 'compact',
  granularity: 'edit',
  settings: { ...defaults },
  filter: { kinds: ['@content'], sources: [], intents: [], search: 'all', regex: false, query: '' },
}
for (const k of ['compare', 'parallel', 'pinned', 'spacing', 'granularity', 'live']) {
  if (typeof previous[k] === typeof state[k]) state[k] = previous[k]
}
for (const k of Object.keys(defaults))
  if (typeof previous.settings?.[k] === 'boolean') state.settings[k] = previous.settings[k]
let captureActive = false,
  captureScope = 'editor and filesystem changes',
  captureBusy = false,
  queuedLive = false,
  scanVersion = 0
const selected = new Set(),
  expanded = new Set()
const pending = new Map()
let sequence = 0,
  scanInfo = {},
  frame,
  scanBusy = false,
  loading = 0,
  version = 0,
  treeVersion = 0,
  frameVersion = 0,
  redraw = false,
  framePending = false,
  treeTimer,
  toastTimer
const save = () =>
  api.setState({
    compare: state.compare,
    parallel: state.parallel,
    pinned: state.pinned,
    spacing: state.spacing,
    granularity: state.granularity,
    settings: state.settings,
    live: state.live,
  })
save()
function call(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++sequence
    pending.set(id, { resolve, reject })
    api.postMessage({ id, method, params })
  })
}
function notice(msg) {
  $('toast').hidden = false
  $('toast').textContent = msg
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => ($('toast').hidden = true), 5000)
}
document.addEventListener('pointerdown', () => ($('toast').hidden = true), true)
async function run(fn) {
  try {
    return await fn()
  } catch (err) {
    notice(err.message || String(err))
  }
}
function busy(n) {
  loading = Math.max(0, loading + n)
  $('progress').hidden = !loading
}
function pauseLive() {
  state.live = false
  selectButton('live', false)
}
const player = transport(
  state,
  () => {
    requestFrame()
    queueTree()
    save()
  },
  pauseLive,
  save
)
pairScroll()
function follow(file) {
  if ($('sheet').open && $('noteText')) return
  if (!file || state.pinned || file === state.file || file.toLowerCase().split('/').includes('.naimov'))
    return
  selectFile(file, true)
}
function updateCapture(active, paused = false, issue = '', mode) {
  const scope =
    mode === 'Editor only'
      ? 'editor edits'
      : mode === 'Filesystem only'
        ? 'filesystem changes'
        : 'editor edits and filesystem changes'
  captureScope = scope
  captureActive = !!active
  const control = $('capture')
  control.disabled = captureBusy
  selectButton('capture', active)
  control.classList.toggle('paused', !!paused)
  control.firstElementChild.className = 'codicon codicon-' + (active ? 'debug-stop' : 'record')
  control.lastElementChild.textContent = active ? (paused ? 'Paused · Stop' : 'Stop') : 'Record'
  control.title = active
    ? 'Stop recording this project'
    : 'Record ' +
      scope +
      ' in this project. Recording resumes here when this project reopens unless paused or stopped.'
  control.setAttribute('aria-label', control.title)
  $('recorderIssue').hidden = !issue
  $('recorderIssue').textContent = issue || ''
  if (!scanInfo.total) {
    setText('emptyTitle', active ? 'Waiting for changes' : 'Start a history')
    setText(
      'emptyInfo',
      active
        ? 'New ' + scope + ' will appear here.'
        : 'Record ' + scope + '. Recording resumes here when this project reopens unless paused or stopped.'
    )
    setText('emptyAction', active ? 'Refresh' : 'Start recording')
  }
}
async function toggleCapture() {
  if (captureBusy) return
  captureBusy = true
  $('capture').disabled = true
  $('emptyAction').disabled = true
  try {
    const data = await call(captureActive ? 'stop' : 'start')
    if (data && !scanBusy) await accept(data)
    else if (!scanBusy) await scan()
    else queuedLive = true
  } finally {
    captureBusy = false
    $('capture').disabled = false
    $('emptyAction').disabled = false
    flushLive()
  }
}
// Coalesce writer notifications while the previous frame is in flight.
// A pending notification after a burst still delivers the final state.
let witnessRefresh
function flushLive() {
  if (!queuedLive || scanBusy || captureBusy || loading || framePending || redraw || $('sheet').open) return
  queuedLive = false
  if (state.live && !player.playing()) run(() => scan(true))
}
window.addEventListener('message', ({ data }) => {
  if (!data) return
  if (data.type === 'recording') {
    scanVersion++
    updateCapture(data.active, data.paused, data.issue, data.mode)
    return
  }
  if (data.type === 'analytics') {
    switchTab(true)
    return
  }
  if (data.type === 'replay') {
    switchTab(false)
    return
  }
  if (data.type === 'follow') {
    follow(data.path)
    return
  }
  if (data.type === 'witnessChanged') {
    // A network acknowledgement changes no journal files. Refresh only
    // the markers so a running replay keeps its position and speed.
    clearTimeout(witnessRefresh)
    witnessRefresh = setTimeout(
      () =>
        run(async () => {
          const before = version
          const next = await call('witnessPositions', {})
          if (before === version) {
            indexWitness(next)
            player.draw()
          }
        }),
      100
    )
    return
  }
  if (data.type === 'tick') {
    if (state.live) {
      queuedLive = true
      flushLive()
    }
    return
  }
  const req = pending.get(data.id)
  if (!req) return
  pending.delete(data.id)
  if (data.error) req.reject(Error(data.error))
  else req.resolve(data.result)
})
function applyReports(reports) {
  state.reports = reports
  const issue =
      reports.find((r) => r.issue && r.issue !== 'Offline or missing') || reports.find((r) => r.issue),
    count = reports.filter((r) => !r.issue).length
  $('health').lastElementChild.textContent = issue
    ? 'Check history'
    : count === 1
      ? '1 store'
      : count + ' stores'
  $('health').classList.toggle('issue', !!issue)
  $('alert').hidden = !issue
  if (issue)
    $('alert').textContent =
      sourceName(issue.store.source) +
      (issue.brokenAt ? ' · First failure #' + issue.brokenAt : '') +
      ' · ' +
      issue.issue +
      (issue.issue === 'Offline or missing'
        ? ' · Reconnect the store and refresh.'
        : ' · Inspect only. Restore is blocked.')
}
function openParents(path) {
  const components = (path || '').split('/')
  for (let i = 1; i < components.length; i++) expanded.add(components.slice(0, i).join('/'))
}
async function accept(scan, initial = false) {
  if (!scan) return
  scanInfo = scan
  if (scan.recording !== undefined) updateCapture(scan.recording, scan.paused, scan.issue, scan.mode)
  state.marks = scan.bookmarks
  showMarks()
  applyReports(scan.reports)
  if (initial && !state.pinned && scan.path) state.file = scan.path
  openParents(state.file)
  setText('project', scan.project)
  await timeline(initial && !state.live ? state.time : undefined)
  if (initial && !state.list.length && state.file && scan.total && !state.pinned) {
    state.file = undefined
    await timeline()
  }
  if (initial && scan.analytics) switchTab(true)
  else if (state.analytics) await stats()
}
async function scan(quiet = false, force = false, initial = false) {
  if (scanBusy) return
  scanBusy = true
  if (!quiet) busy(1)
  try {
    if (force) notice('Checking every chain and reconstructing recorded versions…')
    const recordingVersion = scanVersion
    const data = await call('scan', { quiet, force })
    if (data && recordingVersion !== scanVersion) delete data.recording
    await accept(data, initial)
    if (force)
      notice(
        data.reports.length && data.reports.every((r) => !r.issue)
          ? 'Full verification complete.'
          : 'Review the store status for details.'
      )
  } finally {
    scanBusy = false
    if (!quiet) busy(-1)
    flushLive()
  }
}
function query() {
  return {
    ...state.filter,
    path: state.file || undefined,
    granularity: state.granularity,
    merged: !state.parallel,
  }
}
// A marker index is meaningful only for the exact timeline and filters
// returned with it. Never carry it over to a replacement list.
function indexWitness(witness) {
  const states = {
    off: 'Witness off',
    connected: 'Witness on',
    pending: 'Sync pending',
    offline: 'GitHub offline',
    conflict: 'History conflict',
    failed: 'Check witness',
  }
  state.witnessAt.clear()
  for (const marker of witness?.markers ?? []) {
    if (!Number.isSafeInteger(marker.index) || marker.index < 0 || marker.index >= state.list.length) continue
    if (!['anchored', 'commit', 'pending', 'delayed', 'conflict'].includes(marker.kind)) continue
    const group = state.witnessAt.get(marker.index) ?? []
    group.push(marker)
    state.witnessAt.set(marker.index, group)
  }
  const button = $('securityDashboard')
  const value = Object.hasOwn(states, witness?.state) ? witness.state : ''
  button.dataset.state = value
  const label = states[value] || 'Security'
  button.lastElementChild.textContent = label
  button.title = 'Open security dashboard · ' + label
  button.setAttribute('aria-label', button.title)
}
async function timeline(at, keep, requiredNote) {
  const token = ++version
  const before = at ?? state.list[state.index]?.[0]
  const other = state.list[state.other]?.[0]
  const prev = keep ?? (at === undefined ? frame?.event?.id : undefined)
  player.stop()
  busy(1)
  try {
    const result = await call('timeline', { options: query(), keep: prev, at: before })
    if (token !== version) return
    applyReports(result.reports)
    const n = result.externalCount ?? 0
    $('externalCount').hidden = !n
    setText('externalCount', n > 999 ? '999+' : String(n))
    $('external').title = 'External changes across this project · ' + n.toLocaleString() + ' groups'
    $('external').setAttribute('aria-label', $('external').title)
    const anchor = requiredNote ? new Map(result.notePositions).get(requiredNote) : undefined
    const missing = requiredNote && anchor === undefined
    state.list = missing ? [] : result.list
    indexWitness(result.witness)
    indexNotes(result.notePositions)
    const last = state.list.length - 1
    state.index = Math.max(0, state.live && at === undefined ? last : (anchor ?? result.selected ?? last))
    state.other = other !== undefined ? player.byTime(other) : Math.max(0, state.index - 1)
    $('path').textContent = state.file || 'Entire project'
    $('path').title = $('path').textContent
    document.querySelector('.pathIcon').className =
      'codicon pathIcon codicon-' + (state.file ? 'file-code' : 'folder-library')
    $('projectMode').classList.toggle('focus', !state.file)
    const hasFilters =
      state.filter.sources.length ||
      state.filter.intents.length ||
      state.filter.kinds.join() !== '@content' ||
      state.filter.query
    selectButton('filters', hasFilters)
    $('filters').lastElementChild.textContent = hasFilters ? 'Filtered' : 'Filters'
    $('share').disabled = last < 0
    $('addNote').disabled = true
    $('empty').hidden = last >= 0
    if (last < 0) {
      $('divergence').hidden = true
      $('related').hidden = true
    }
    for (const id of ['viewcontrols', 'panes', 'inspector']) $(id).hidden = last < 0
    if (last < 0) {
      frame = undefined
      pointNotes()
      const hasHistory = !!scanInfo.total
      const scope = captureScope
      setText(
        'emptyTitle',
        missing
          ? 'Note location unavailable'
          : hasHistory
            ? 'No matching events'
            : captureActive
              ? 'Waiting for changes'
              : 'Start a history'
      )
      setText(
        'emptyInfo',
        missing
          ? 'The original record is unavailable. Reconnect the history store and refresh.'
          : hasHistory
            ? 'Try all files, another event type or a different search.'
            : captureActive
              ? 'New ' + scope + ' will appear here.'
              : 'Record ' +
                scope +
                '. Recording resumes here when this project reopens unless paused or stopped.'
      )
      setText(
        'emptyAction',
        hasHistory ? 'Show all files and events' : captureActive ? 'Refresh' : 'Start recording'
      )
    }
    player.refresh()
    requestFrame()
    queueTree(state.live && !$('tree').firstChild ? 0 : 80)
    save()
  } catch (err) {
    if (token === version) {
      frame = undefined
      pointNotes()
      $('addNote').disabled = true
      state.list = []
      indexWitness()
      state.index = 0
      player.refresh()
      $('empty').hidden = false
      $('divergence').hidden = true
      for (const id of ['viewcontrols', 'panes', 'inspector']) $(id).hidden = true
      setText('emptyTitle', 'Search or history unavailable')
      setText('emptyInfo', err.message)
      setText('emptyAction', 'Reset filters')
    }
  } finally {
    busy(-1)
    flushLive()
  }
}
function frameQuery() {
  return { index: state.index, other: state.other, compare: state.compare }
}
function currentQuery() {
  if (!frame || frame.index !== state.index || frame.version !== version)
    throw Error('Wait for the current preview.')
  return {
    ...frameQuery(),
    id: frame.event.id,
    caption: when(frame.event.time, true) + ' · ' + (frame.path || 'Project'),
  }
}
function requestFrame() {
  frameVersion++
  if (redraw || framePending) return
  redraw = true
  const schedule = state.live ? queueMicrotask : requestAnimationFrame
  schedule(async () => {
    redraw = false
    if (!state.list.length) {
      flushLive()
      return
    }
    const token = frameVersion,
      index = state.index,
      current = version
    framePending = true
    try {
      const response = await call('frame', frameQuery())
      if (current !== version || (token !== frameVersion && !player.playing())) return
      frame = { ...response, index, version: current }
      paintFrame()
    } catch (e) {
      if (current !== version || token !== frameVersion) return
      frame = undefined
      pointNotes()
      $('addNote').disabled = true
      $('codeA').textContent = 'Preview unavailable · ' + e.message
      $('codeB').replaceChildren()
      $('alert').textContent = e.message + ' · Verify this store before restoring.'
      $('alert').hidden = false
      player.stop()
    } finally {
      framePending = false
      if (token !== frameVersion) requestFrame()
      else flushLive()
    }
  })
}
let announced = false
function paintFrame() {
  const f = frame,
    e = f.event
  const kind = e.intent || e.kind
  const label = state.file || 'Entire project'
  setText(
    'path',
    !state.file && f.path
      ? 'Project  /  ' + f.path
      : state.file && f.path && state.file !== f.path
        ? f.path + '  ·  ' + label
        : label
  )
  setText('labelA', stamp(e.time) + '  ·  ' + sourceName(e.source) + ' #' + e.seq)
  const collision = f.collision
  $('divergence').hidden = !collision
  $('showConflict').hidden = f.compare === 'disk'
  $('related').hidden = !f.batch || f.batch.count < 2
  if (f.batch) $('related').textContent = f.batch.count + ' changes'
  const right = {
    disk: collision ? (e.source === 'watch' ? 'Unsaved editor' : 'Disk change') : 'Last save',
    current: f.other.dirty ? 'Current buffer' : 'Current file',
    previous: 'Previous version',
    two: 'Point B',
  }[f.compare ?? state.compare]
  $('share').disabled = false
  $('addNote').disabled = !!e.speculative || !e.recordHash
  pointNotes()
  const at = state.compare === 'two' ? state.list[state.other]?.[0] : f.otherTime
  setText('labelB', right + (at !== undefined ? '  ·  ' + stamp(at) : ''))
  setText('intent', e.source === 'watch' && e.kind === 'baseline' ? 'Disk baseline' : fmt(kind))
  $('intent').style.color = 'var(--' + colorKey(kind) + ')'
  setText(
    'confidence',
    [e.confidence, e.meta?.intent_source, e.speculative ? 'Speculative' : !f.trusted ? 'Unverified' : '']
      .filter(Boolean)
      .join(' · ')
  )
  $('evidence').replaceChildren(...unique(f.evidence.map((a) => a.source)).map(srcBadge))
  $('details').firstChild.textContent = f.count > 1 ? f.count + ' records ' : 'Details '
  renderDiff(f, state.settings)
  if (!announced || scanInfo.testing) {
    announced = true
    call('presented', {
      text: scanInfo.testing ? f.selected?.text?.slice(-80) : undefined,
      kind: e.kind,
      seq: e.seq,
      index: state.index,
      path: f.path,
      count: state.list.length,
    }).catch(() => {})
  }
}
function selectFile(file, auto = false) {
  state.file = file
  openParents(file)
  if (!auto && window.innerWidth <= 890) $('rail').hidden = true
  if (state.analytics) switchTab(false)
  run(() => timeline())
}
function queueTree(delay = 80) {
  clearTimeout(treeTimer)
  const token = ++treeVersion
  treeTimer = setTimeout(
    () =>
      run(async () => {
        const result = await call('tree', {
          index: state.index,
          expanded: [...expanded],
          filter: $('fileFilter').value,
          all: !!state.allFiles,
        })
        if (token !== treeVersion) return
        const tree = $('tree')
        const old = tree.scrollTop,
          rows = document.createDocumentFragment()
        $('fileCount').textContent = result.total.toLocaleString()
        for (const item of result.paths) {
          const parts = item.path.split('/'),
            base = parts.pop()
          const line = node(
            'div',
            'treeRow' + (item.deleted ? ' deleted' : '') + (state.file === item.path ? ' focus' : '')
          )
          line.style.paddingLeft = Math.min(8 + 14 * parts.length, 85) + 'px'
          const btn = button(
            '',
            '',
            () => {
              if (item.folder) {
                if (expanded.has(item.path)) expanded.delete(item.path)
                else expanded.add(item.path)
                queueTree(0)
              } else selectFile(item.path)
            },
            item.folder
              ? expanded.has(item.path)
                ? 'chevron-down'
                : 'chevron-right'
              : item.deleted
                ? 'trash'
                : 'file-code'
          )
          btn.append(node('span', 'fileName', base))
          btn.title = item.path + (item.deleted ? ' · Deleted or moved' : '')
          if (!item.folder) {
            const box = node('input')
            box.type = 'checkbox'
            box.checked = selected.has(item.path)
            box.setAttribute('aria-label', 'Select ' + item.path + ' for restore')
            box.onchange = () => {
              if (box.checked) selected.add(item.path)
              else selected.delete(item.path)
              updateSelected()
            }
            line.append(box)
          }
          line.append(btn)
          rows.append(line)
        }
        if (!result.paths.length)
          rows.append(node('div', 'emptyNote', 'No files here at this time. Try All paths.'))
        if (result.capped) rows.append(node('div', 'emptyNote', 'Narrow the filter to see more files.'))
        tree.replaceChildren(rows)
        tree.scrollTop = old
      }),
    delay
  )
}
function updateSelected() {
  $('treeActions').hidden = !selected.size
  setText('restoreChecked', 'Restore ' + selected.size + ' selected')
}
function dialog(title) {
  player.stop()
  const el = $('sheet'),
    body = $('sheetContent')
  el.classList.remove('batches')
  body.replaceChildren()
  setText('sheetTitle', title)
  if (!el.open) el.showModal()
  return body
}
function menu(label, action, glyph) {
  return button(
    label,
    'menu',
    () => {
      $('sheet').close()
      return action()
    },
    glyph
  )
}
function check(label, on, change) {
  const el = node('label'),
    box = node('input')
  box.type = 'checkbox'
  box.checked = on
  box.onchange = () => change(box.checked)
  el.append(box, node('span', '', label))
  return el
}
function settings() {
  const body = dialog('Replay settings')
  for (const [key, label] of Object.entries({
    caret: 'Recorded cursor',
    selection: 'Recorded selections',
    scroll: 'Recorded visible ranges',
    follow: 'Follow edited lines',
    wrap: 'Wrap long lines',
  })) {
    body.append(
      check(label, state.settings[key], (on) => {
        state.settings[key] = on
        if (frame) paintFrame()
        save()
      })
    )
  }
  body.append(
    node(
      'p',
      'muted',
      'Keyboard · Space plays and pauses. J and L change direction. Arrow keys step through history. I and O mark a range. Shift-click the timeline to move B in Second point mode.'
    )
  )
}
function filters() {
  const body = dialog('Filter events')
  const sets = {
    sources: new Set(state.filter.sources),
    kinds: new Set(state.filter.kinds),
    intents: new Set(state.filter.intents),
  }
  let contentControl
  const choices = (key, items, parent = body) => {
    const wrap = node('div', 'row')
    for (const [value, label] of items) {
      const el = check(label, sets[key].has(value), (on) => {
        if (on && key === 'kinds' && value !== '@content' && sets.kinds.delete('@content'))
          contentControl.checked = false
        if (on) sets[key].add(value)
        else sets[key].delete(value)
      })
      if (value === '@content') contentControl = el.querySelector('input')
      wrap.append(el)
    }
    parent.append(wrap)
  }
  body.append(node('h3', '', 'Sources · empty includes all'))
  choices(
    'sources',
    keys.map((s, i) => [s, names[i]])
  )
  body.append(node('h3', '', 'Event types · empty includes all'))
  const groups = [
    'Content',
    'Edits',
    'Files',
    'Saves',
    'Cursor',
    'Focus',
    'Notebook',
    'Diagnostics',
    'Terminal',
    'Debug',
    'Tasks',
    'Commands',
    'AI',
    'System',
    'Speculative',
  ]
  choices(
    'kinds',
    groups.map((g) => ['@' + g.toLowerCase(), g])
  )
  if (scanInfo.intents?.length) {
    body.append(node('h3', '', 'Intent'))
    choices(
      'intents',
      scanInfo.intents.map((i) => [i, fmt(i)])
    )
  }
  const panel = node('details')
  panel.append(node('summary', '', 'Individual event types'))
  body.append(panel)
  choices(
    'kinds',
    (scanInfo.kinds ?? []).map((k) => [k, fmt(k)]),
    panel
  )
  const controls = node('div', 'row')
  const apply = async (values) => {
    Object.assign(state.filter, values)
    $('sheet').close()
    await timeline()
    if (state.analytics) await stats()
  }
  controls.append(
    button('Apply filters', 'primary', () =>
      apply(Object.fromEntries(Object.entries(sets).map(([k, s]) => [k, [...s]])))
    ),
    button('All events', '', () => apply({ sources: [], kinds: [], intents: [] })),
    button('Content only', '', () => apply({ sources: [], kinds: ['@content'], intents: [] }))
  )
  body.append(controls)
}
async function stores() {
  const body = dialog('History locations')
  body.append(
    node(
      'p',
      'muted',
      'Verification checks the independent checkpoints on this device. A live tail can still be waiting for its next checkpoint.'
    )
  )
  for (const r of state.reports) {
    const row = node('div', 'listItem')
    row.append(
      r.store.source === 'vscode' ? node('span', 'chip', 'Pavua') : srcBadge(r.store.source),
      node('strong', '', '   ' + r.store.label),
      node('div', 'muted', r.store.directory),
      node(
        'div',
        r.issue ? 'issue' : '',
        r.issue
          ? (r.brokenAt ? 'First failure #' + r.brokenAt + ' · ' : '') + r.issue
          : r.count.toLocaleString() + ' records · checkpoint #' + r.anchored
      )
    )
    body.append(row)
  }
  if (!state.reports.length) body.append(node('p', '', 'No accessible histories in this project.'))
  body.append(
    menu('Verify all chains and file contents', () => scan(false, true), 'verified'),
    menu('Storage dashboard', () => call('storage'), 'database'),
    menu('Add existing history directory', async () => accept(await call('location')), 'folder-opened')
  )
  for (const dir of scanInfo.extra ?? [])
    body.append(
      menu('Forget ' + cut(dir, 52), async () => accept(await call('location', { forget: dir })), 'close')
    )
}
function details() {
  if (!frame) return
  const body = dialog('Recorded evidence')
  const e = frame.event
  body.append(
    node('h3', '', fmt(e.intent || e.kind) + ' · ' + when(e.time, true)),
    node('div', '', frame.path || 'Project event')
  )
  if (frame.collision)
    body.append(
      node(
        'p',
        '',
        'Editor #' +
          frame.collision.editor.seq +
          ' and filesystem #' +
          frame.collision.disk.seq +
          ' diverged while the editor had unsaved changes.'
      )
    )
  if (frame.batch)
    body.append(menu('Inspect external change group', () => externalGroups(frame.batch), 'layers'))
  if (e.evidence) body.append(node('p', '', e.evidence))
  if (e.from) body.append(node('div', '', 'Moved from ' + e.from))
  for (const i of frame.evidence) {
    const row = node('div', 'listItem')
    row.append(
      srcBadge(i.source),
      node('strong', '', '  #' + i.seq + ' · ' + fmt(i.kind)),
      node('div', 'muted', when(i.time, true))
    )
    const report = state.reports.find((r) => r.store.id === i.store)
    if (report)
      row.append(
        node(
          'div',
          'muted',
          report.store.label +
            ' · ' +
            (report.issue
              ? 'Verification failed'
              : i.seq <= report.anchored
                ? 'Checkpointed'
                : 'Uncheckpointed')
        )
      )
    if (i.intent) row.append(node('div', '', fmt(i.intent) + (i.confidence ? ' · ' + i.confidence : '')))
    for (const [k, v] of Object.entries(i.meta || {}))
      row.append(node('div', '', fmt(k) + '  ·  ' + String(v)))
    body.append(row)
  }
  if (frame.count > frame.evidence.length)
    body.append(
      node(
        'p',
        '',
        'Showing the first ' +
          frame.evidence.length +
          ' observations. Use Every edit and Tracks for individual records.'
      )
    )
  if (frame.selected.hash) body.append(node('p', 'muted', 'BLAKE3 · ' + frame.selected.hash))
}
async function visitChange(event, group) {
  // Restore always addresses a visible, selected, individually verified event.
  // Going from a project-wide list to one item clears narrower search filters.
  pauseLive()
  player.stop()
  $('sheet').close()
  if (state.analytics) switchTab(false)
  state.file = event.path
  openParents(event.path)
  state.granularity = 'edit'
  $('granularity').value = 'edit'
  state.filter = { sources: [], kinds: ['@content'], intents: [], search: 'all', regex: false, query: '' }
  $('query').value = ''
  $('searchMode').value = 'all'
  $('searchbar').hidden = true
  selectButton('regex', false)
  state.compare = 'previous'
  $('compare').value = 'previous'
  $('swap').hidden = $('setB').hidden = true
  if (window.innerWidth <= 890) $('rail').hidden = true
  await timeline(event.time, event.id)
  if (!group) return
  busy(1)
  try {
    if (!state.list.length) throw Error('Select this group again after refreshing.')
    await call('restore', {
      ...frameQuery(),
      id: event.id,
      scope: 'batch',
      batchId: group.id,
      caption: 'Undo external changes · ' + when(group.start, true) + ' · ' + group.count + ' observations',
    })
    await scan()
  } finally {
    busy(-1)
  }
}
async function externalGroups(selected) {
  const body = dialog('External changes')
  $('sheet').classList.add('batches')
  body.append(
    node(
      'p',
      'muted attribution',
      'Project-wide disk changes without a matching editor save. Groups use timing and file observations. The process responsible is unknown. Select an individual change for a comparison.'
    )
  )
  const container = node('div', '')
  body.append(container)
  function render(group, expanded = false) {
    const details = node('details', 'batch'),
      heading = node('summary', '')
    const label = node('div', 'groupLabel')
    label.append(
      node(
        'strong',
        'cut',
        group.count === 1
          ? group.first
          : group.count + ' changes · ' + group.files + ' ' + (group.files === 1 ? 'file' : 'files')
      ),
      node(
        'span',
        'muted cut',
        when(group.start, true) + (group.end > group.start ? ' – ' + stamp(group.end) : '')
      )
    )
    const origin =
      group.reason === 'reconcile'
        ? 'Reconciled'
        : group.confidence === 'possible automation'
          ? 'Possibly automated'
          : 'Disk change'
    heading.append(icon('chevron-right'), label, node('span', 'chip', origin))
    details.append(heading)
    const list = node('div', '')
    details.append(list)
    let requested = false
    async function load(offset = 0) {
      const result = await call('batch', { id: group.id, offset })
      if (!details.isConnected) return
      for (const event of result.events) {
        const row = button('', 'fileRow', () => visitChange(event))
        const action =
          { binary_delta: 'Change', edit: 'Edit', create: 'Create', rename: 'Rename', delete: 'Delete' }[
            event.kind
          ] || fmt(event.kind)
        const path = event.from ? event.from + ' → ' + event.path : event.path
        row.title = action + ' · ' + path + ' · ' + when(event.time, true)
        row.append(
          node('span', 'kind', action),
          node('span', 'cut', path),
          node('span', 'muted', stamp(event.time))
        )
        list.append(row)
      }
      const next = offset + result.events.length
      if (next < result.count) {
        const more = button('More changes', 'load', async () => {
          await load(next)
          more.remove()
        })
        list.append(more)
      }
      if (offset === 0 && result.events.length) {
        const actions = node('div', 'batchActions')
        const undo = button(
          group.count === 1 ? 'Preview undo…' : 'Preview undo for entire group…',
          '',
          () => visitChange(result.events[0], group),
          'discard'
        )
        undo.disabled = state.reports.some((r) => r.issue)
        if (undo.disabled) undo.title = 'Reconnect and verify all histories first.'
        actions.append(undo)
        details.append(actions)
      }
    }
    details.ontoggle = () => {
      if (!details.open || requested) return
      requested = true
      run(async () => {
        try {
          await load()
        } catch (err) {
          requested = false
          list.replaceChildren(node('p', 'issue', err.message))
        }
      })
    }
    container.append(details)
    details.open = expanded
  }
  async function page(offset = 0) {
    const result = await call('batch', { offset })
    if (!container.isConnected) return
    if (!result.count)
      container.append(node('p', 'emptyNote', 'No additional filesystem changes in this project.'))
    for (const group of result.groups) render(group)
    const next = offset + result.groups.length
    if (next < result.count) {
      const more = button('Earlier groups', 'load', async () => {
        await page(next)
        more.remove()
      })
      container.append(more)
    }
  }
  if (selected) {
    render(selected, true)
    container.append(button('Show all groups', 'load', () => externalGroups()))
  } else await page()
}
// Notes follow the verified event rather than its timestamp. Different records
// can share a millisecond and a merged timeline point can contain several edits.
const noteRows = new Map()
let notePositions = new Map(),
  focusNote
function indexNotes(positions) {
  notePositions = new Map(positions || [])
  state.notesAt.clear()
  for (const m of state.marks) {
    if (m.kind !== 'note') continue
    const i = notePositions.get(m.id)
    if (!Number.isSafeInteger(i) || !state.list[i]) continue
    if (!state.notesAt.has(i)) state.notesAt.set(i, [])
    state.notesAt.get(i).push(m)
  }
}
function noteActions(m) {
  return [
    ['Edit note', 'edit', () => editNote(m)],
    ['Delete note', 'trash', () => deleteNote(m)],
  ].map(([label, glyph, action]) => {
    const control = button('', 'icon', action, glyph)
    control.title = label
    control.setAttribute('aria-label', label + ' “' + m.title + '”')
    return control
  })
}
function pointNotes() {
  const container = $('pointNotes')
  const notes = frame?.version === version ? state.notesAt.get(frame.index) || [] : []
  container.hidden = !notes.length
  container.replaceChildren()
  for (const row of $('marks').querySelectorAll('.activeNote')) row.classList.remove('activeNote')
  let target
  for (const m of notes) {
    noteRows.get(m.id)?.classList.add('activeNote')
    const card = node('article', 'pointNote')
    const header = node('div', 'row')
    header.append(
      icon('comment'),
      node('strong', '', m.title),
      node('span', 'muted', '#' + m.seq),
      ...noteActions(m)
    )
    card.append(header, node('div', 'noteBody', m.note))
    if (focusNote === m.id) target = card
    container.append(card)
  }
  container.scrollTop = target ? target.offsetTop : 0
  focusNote = undefined
}
async function visitNote(m) {
  player.stop()
  pauseLive()
  if (state.analytics) switchTab(false)
  if (window.innerWidth <= 890) $('rail').hidden = true
  focusNote = m.id
  const i = notePositions.get(m.id)
  if (state.list[i]?.[3] === 1) {
    player.jump(i)
    if (frame?.index === i && frame.version === version) pointNotes()
    save()
    return
  }
  // A filtered or grouped point needs individual observations in view.
  state.granularity = 'edit'
  state.parallel = true
  state.file = m.file || undefined
  openParents(state.file)
  state.filter = { sources: [], kinds: [], intents: [], query: '', regex: false, search: 'all' }
  $('granularity').value = 'edit'
  $('query').value = ''
  $('searchMode').value = 'all'
  $('searchbar').hidden = true
  selectButton('regex', false)
  await timeline(m.time, m.event, m.id)
}
function applyNotes(marks, anchor) {
  if (!Array.isArray(marks)) return
  const positions = new Map()
  for (const m of marks) {
    if (m.kind !== 'note') continue
    const same = anchor && m.event === anchor.event && m.recordHash === anchor.recordHash
    const i = same ? anchor.index : notePositions.get(m.id)
    if (i !== undefined) positions.set(m.id, i)
    if (same && !notePositions.has(m.id)) focusNote = m.id
  }
  state.marks = marks
  indexNotes(positions)
  showMarks()
  pointNotes()
}
async function deleteNote(m) {
  player.stop()
  applyNotes(await call('saveNote', { id: m.id, remove: true }))
}
function editNote(m) {
  player.stop()
  pauseLive()
  save()
  const anchor = m
    ? { id: m.id }
    : { index: currentQuery().index, event: frame.event.id, recordHash: frame.event.recordHash }
  const body = dialog(m ? 'Edit note' : 'Add note')
  const title = node('input'),
    text = node('textarea')
  title.id = 'noteTitle'
  title.maxLength = 120
  title.value = m?.title ?? ''
  title.placeholder = 'Give this moment a title'
  title.autocomplete = 'off'
  text.id = 'noteText'
  text.rows = 5
  text.maxLength = 3000
  text.value = m?.note ?? ''
  text.placeholder = 'Explain the change, a decision or something to revisit.'
  text.autocomplete = 'off'
  const label = (name, field) => {
    const el = node('label', '', name)
    el.htmlFor = field.id
    field.required = true
    return el
  }
  const titleLabel = label('Title', title),
    textLabel = label('Note', text)
  const count = node('small')
  textLabel.append(count)
  const error = node('div', 'issue')
  error.setAttribute('role', 'alert')
  const cancel = button('Cancel', '', () => $('sheet').close())
  cancel.id = 'cancelNote'
  const submit = button(m ? 'Save changes' : 'Save note', 'primary', async () => {
    if (submit.disabled) return
    submit.disabled = true
    cancel.disabled = $('dismiss').disabled = true
    text.readOnly = title.readOnly = true
    try {
      const marks = await call('saveNote', { ...anchor, title: title.value.trim(), note: text.value.trim() })
      if (m) focusNote = m.id
      applyNotes(marks, m ? undefined : anchor)
      $('sheet').close()
    } catch (e) {
      error.textContent = e.message || 'Could not save this note.'
      submit.disabled = false
    } finally {
      text.readOnly = title.readOnly = false
      cancel.disabled = $('dismiss').disabled = false
    }
  })
  submit.id = 'saveNote'
  submit.title = 'Save note (Ctrl+Enter)'
  const validate = () => {
    const illegal = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\p{Cs}]/u
    const invalid =
      /[\t\n\u2028\u2029]/u.test(title.value) || illegal.test(title.value) || illegal.test(text.value)
    submit.disabled = invalid || !title.value.trim() || !text.value.trim()
    error.textContent = invalid ? 'Remove control or text direction characters.' : ''
    count.textContent = text.value.length + ' / 3,000'
  }
  title.oninput = text.oninput = validate
  title.onkeydown = text.onkeydown = (e) => {
    if (e.isComposing || e.key !== 'Enter') return
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault()
      submit.click()
    } else if (e.target === title) text.focus()
  }
  const actions = node('div', 'row noteButtons')
  actions.append(cancel, submit)
  const info = m || frame.event
  const where = m ? m.file : frame.event.path
  const location = ['Record #' + info.seq, when(info.time, true), where].filter(Boolean).join(' · ')
  body.append(
    node('p', 'muted', location),
    titleLabel,
    title,
    textLabel,
    text,
    node(
      'p',
      'muted',
      'Private by default. In Share / Redact you can include notes on revisions you disclose.'
    ),
    error,
    actions
  )
  validate()
  title.focus()
}
function showMarks() {
  const container = $('marks')
  noteRows.clear()
  container.replaceChildren()
  if (!state.marks.length)
    container.append(node('div', 'emptyNote', 'Choose Add note on a replay point, or bookmark a range.'))
  for (const m of state.marks) {
    if (m.kind === 'note') {
      const row = node('div', 'mark noteMark')
      const open = button('', '', () => visitNote(m), 'comment')
      const labels = node('span', 'notePreview')
      labels.append(
        node('strong', 'cut', m.title),
        node('small', 'cut', m.note),
        node('small', 'cut', '#' + m.seq + ' · ' + stamp(m.time))
      )
      open.append(labels)
      open.title = [when(m.time, true), m.file, m.title, m.note].filter(Boolean).join('\n')
      row.append(open, ...noteActions(m))
      noteRows.set(m.id, row)
      container.append(row)
      continue
    }
    const row = node('div', 'mark')
    const open = button(
      '',
      '',
      async () => {
        pauseLive()
        if (state.analytics) switchTab(false)
        state.from = m.end !== undefined ? m.time : undefined
        state.to = m.end
        state.file = m.file || undefined
        openParents(state.file)
        await timeline(m.time, m.event)
      },
      'bookmark'
    )
    open.append(node('span', 'cut', m.title))
    open.title = [when(m.time, true), m.end ? when(m.end, true) : '', m.file, m.note]
      .filter(Boolean)
      .join('\n')
    const edit = button('', 'icon', () => mark(m), 'edit')
    edit.title = 'Edit bookmark'
    const remove = button('', 'icon', () => mark({ ...m, remove: true }), 'close')
    remove.title = 'Remove bookmark'
    row.append(open, edit, remove)
    container.append(row)
  }
  player.draw()
}
async function mark(existing) {
  player.stop()
  if (!state.list.length && !existing) return
  const t = state.list[state.index]?.[0],
    a = state.from ?? t,
    b = state.to ?? t
  const changes = existing ?? {
    time: Math.min(a, b),
    end: a !== b ? Math.max(a, b) : undefined,
    event: a === b ? frame?.event.id : undefined,
    file: state.file,
  }
  const marks = await call('marks', changes)
  if (marks) {
    state.marks = marks
    showMarks()
    pointNotes()
    $('rail').hidden = false
  }
}
async function modify(method, scope, lines) {
  player.stop()
  pauseLive()
  const args = method === 'undo' ? {} : { ...currentQuery(), scope, paths: [...selected], range: lines }
  busy(1)
  try {
    await call(method, args)
    if (method !== 'export') await scan()
  } finally {
    busy(-1)
  }
}
let lineHint
function restoreMenu() {
  const body = dialog('Restore and export')
  const blocked = state.reports.some((r) => r.issue && r.issue !== 'Offline or missing')
  if (blocked)
    body.append(
      node('p', 'issue', 'A history failed verification. Restore and export from this view are disabled.')
    )
  else if (frame) {
    body.append(
      node('p', '', cut(frame.path || 'Project', 110) + ' · ' + when(frame.event.time, true)),
      menu('Export selected revision…', () => modify('export', 'file'), 'export'),
      menu('Export project at this point…', () => modify('export', 'project'), 'folder-opened'),
      menu('Restore file…', () => modify('restore', 'file'), 'file'),
      menu(
        'Restore lines' + (lineHint ? ' ' + lineHint : '') + '…',
        () => modify('restore', 'lines', lineHint),
        'list-selection'
      )
    )
    if (frame.batch)
      body.append(menu('Review external changes and undo…', () => externalGroups(frame.batch), 'layers'))
    if (selected.size)
      body.append(
        menu('Restore ' + selected.size + ' checked files…', () => modify('restore', 'selected'), 'check-all')
      )
    body.append(menu('Restore tracked project state…', () => modify('restore', 'project'), 'history'))
    body.append(
      node(
        'p',
        'muted',
        'Restore opens a preview. Project restores use the selected sources and include recorded deletions. Unrecorded paths stay untouched. A deleted file can be recovered from its previous version.'
      )
    )
  }
  body.append(menu('Undo from a safety snapshot…', () => modify('undo'), 'discard'))
}
async function stats() {
  const data = await call('stats')
  renderAnalytics(
    $('analytics'),
    data,
    { node, button, when, fmt, keys, names, sourceName, srcBadge },
    selectFile
  )
}
function switchTab(analytics) {
  state.analytics = analytics
  $('toast').hidden = true
  if (analytics) player.stop()
  $('analytics').hidden = !analytics
  $('replay').hidden = analytics
  $('timeline').hidden = analytics
  selectButton('analyticsTab', analytics)
  selectButton('historyTab', !analytics)
  $('analyticsTab').classList.toggle('active', analytics)
  $('historyTab').classList.toggle('active', !analytics)
  for (const id of ['find', 'restore']) $(id).hidden = analytics
  $('searchbar').hidden = analytics || !state.filter.query
  if (analytics) run(stats)
  else player.draw()
}
function reset() {
  state.filter = { sources: [], kinds: [], intents: [], query: '', regex: false, search: 'all' }
  state.file = undefined
  state.granularity = 'edit'
  $('granularity').value = 'edit'
  $('query').value = ''
  $('searchbar').hidden = true
  selectButton('regex', false)
  return timeline()
}
function search() {
  state.filter.query = $('query').value
  state.filter.search = $('searchMode').value
  return timeline()
}
function initialize() {
  const compact = window.matchMedia('(max-width: 890px)')
  const fitRail = () => {
    $('rail').hidden = compact.matches
  }
  fitRail()
  compact.addEventListener('change', fitRail)
  $('sheet').addEventListener('cancel', (e) => {
    if ($('dismiss').disabled) e.preventDefault()
  })
  $('sheet').addEventListener('close', () => {
    if (!$('sheet').open && $('noteText')) $('sheetContent').replaceChildren()
    flushLive()
  })
  $('compare').value = state.compare
  $('setB').hidden = $('swap').hidden = state.compare !== 'two'
  $('spacing').value = state.spacing
  $('granularity').value = state.granularity
  $('query').value = state.filter.query
  $('searchMode').value = state.filter.search
  $('searchbar').hidden = !state.filter.query
  setText('pinLabel', state.pinned ? 'Pinned' : 'Follow')
  selectButton('pin', state.pinned)
  selectButton('regex', state.filter.regex)
  selectButton('live', state.live)
  for (const b of document.querySelectorAll('button[title]'))
    if (!b.getAttribute('aria-label')) b.setAttribute('aria-label', b.title)
  const events = {
    filesToggle: () => {
      $('rail').hidden = !$('rail').hidden
    },
    historyTab: () => switchTab(false),
    analyticsTab: () => switchTab(true),
    pin: () => {
      state.pinned = !state.pinned
      selectButton('pin', state.pinned)
      setText('pinLabel', state.pinned ? 'Pinned' : 'Follow')
      save()
    },
    health: stores,
    securityDashboard: () => {
      player.stop()
      return call('securityDashboard')
    },
    capture: toggleCapture,
    external: () => externalGroups(),
    share: async () => {
      player.stop()
      pauseLive()
      const { index, id } = currentQuery()
      $('share').disabled = true
      try {
        await call('share', { index, id })
      } finally {
        $('share').disabled = !state.list.length
      }
    },
    related: () => externalGroups(frame?.batch),
    showConflict: () => {
      $('compare').value = 'disk'
      $('compare').dispatchEvent(new Event('change'))
    },
    emptyBrowse: stores,
    emptyAction: () => (scanInfo.total ? reset() : captureActive ? scan() : toggleCapture()),
    projectMode: () => selectFile(undefined),
    live: async () => {
      state.live = !state.live
      selectButton('live', state.live)
      player.stop()
      if (state.live) {
        await scan()
        state.index = Math.max(0, state.list.length - 1)
        player.draw()
        requestFrame()
        queueTree(0)
      }
      save()
    },
    allFiles: () => {
      state.allFiles = !state.allFiles
      selectButton('allFiles', state.allFiles)
      queueTree(0)
    },
    restoreChecked: () => modify('restore', 'selected'),
    clearChecked: () => {
      selected.clear()
      updateSelected()
      queueTree(0)
    },
    find: () => {
      $('searchbar').hidden = false
      $('query').focus()
    },
    runSearch: search,
    clearSearch: () => {
      $('query').value = ''
      $('searchbar').hidden = true
      return search()
    },
    regex: () => {
      state.filter.regex = !state.filter.regex
      selectButton('regex', state.filter.regex)
    },
    details,
    filters,
    viewSettings: settings,
    sync: async () => {
      if (!scanBusy) await scan()
    },
    dismiss: () => $('sheet').close(),
    setB: () => {
      state.other = state.index
      player.draw()
      requestFrame()
    },
    swap: () => {
      const i = state.index
      state.index = state.other
      state.other = i
      pauseLive()
      player.draw()
      requestFrame()
      queueTree(0)
    },
    virtual: () => call('open', currentQuery()),
    nativeDiff: () => call('diff', currentQuery()),
    addNote: () => editNote(),
    bookmark: () => mark(),
    addMark: () => mark(),
    restore: restoreMenu,
    tracks: () => {
      state.parallel = !state.parallel
      return timeline()
    },
  }
  for (const [id, fn] of Object.entries(events)) $(id).onclick = () => run(fn)
  $('restore').onpointerdown = () => {
    lineHint = selectedLines()
  }
  $('fileFilter').oninput = () => queueTree()
  $('compare').onchange = () => {
    state.compare = $('compare').value
    $('setB').hidden = $('swap').hidden = state.compare !== 'two'
    if (state.compare === 'two') {
      state.other = state.index
      pauseLive()
      notice('B is fixed here. Scrub A or Shift-click the timeline to move B.')
    }
    player.draw()
    requestFrame()
    save()
  }
  $('granularity').onchange = () => {
    state.granularity = $('granularity').value
    run(() => timeline())
  }
  $('query').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') run(search)
    if (e.key === 'Escape') $('clearSearch').click()
  })
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !state.analytics && !$('sheet').open) {
      e.preventDefault()
      $('find').click()
    }
  })
  run(() => scan(false, false, true))
}
initialize()
