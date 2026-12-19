import { labels, origin, source } from './offline.common'
import { preview, revisionViewer } from './offline.revisions'
import { projectPanel } from './offline.compare'

const $ = (id) => document.getElementById(id)
const safe = (value) =>
  String(value).replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
    '�'
  )
function text(id, value) {
  $(id).textContent = safe(value)
}
function el(tag, value) {
  const node = document.createElement(tag)
  if (value !== undefined) node.textContent = safe(value)
  return node
}
const pinNames = ['key', 'receipt', 'manifest', 'ownerId', 'repoId']
const stamp = (value) => new Date(value).toISOString().replace('T', ' ').replace('Z', ' UTC')
const pretty = (value) => safe(value).replaceAll('_', ' ')
const count = (n) => n.toLocaleString()
const workerURL = URL.createObjectURL(
  new Blob([Uint8Array.from(atob(OFFLINE_WORKER), (c) => c.charCodeAt(0))], { type: 'text/javascript' })
)
let currentFile,
  demoFile,
  worker,
  session,
  visible = [],
  cursor = 0,
  timer,
  comparison = 0,
  seek
const revisions = revisionViewer(
  (msg) => worker?.postMessage(msg),
  stop,
  () => visible[cursor]
)
const project = projectPanel(startProject, compareSlot)
function status(msg, kind) {
  $('status').hidden = !msg
  $('status').dataset.kind = kind ?? ''
  text('status', msg)
}
function stop() {
  clearInterval(timer)
  timer = undefined
  text('play', 'Play')
}
function discard() {
  stop()
  project.reset()
  revisions.reset()
  clearTimeout(seek)
  worker?.terminate()
  session = worker = undefined
  comparison++
  visible = []
  $('result').hidden = true
  $('download').disabled = true
  for (const id of [
    'code',
    'events',
    'checks',
    'numbers',
    'noteArea',
    'identity',
    'match',
    'reportStatus',
    'target',
    'filter',
    'jump',
    'path',
    'meta',
    'through',
    'origin',
    'basis',
    'detail',
    'title',
    'position',
  ])
    $(id).replaceChildren()
  $('verdict').removeAttribute('data-state')
}
function refreshInputs() {
  const n = pinNames.filter((id) => $(id).value.trim()).length
  $('resetPins').hidden = !n
  text('pinHint', n ? n + ' selected' : 'Optional')
}
function clearInputs() {
  for (const id of pinNames) $(id).value = ''
  refreshInputs()
}
function closeShare() {
  const fromDemo = !!demoFile
  discard()
  currentFile = demoFile = undefined
  setDemoMode(false)
  $('opened').hidden = $('again').hidden = true
  $('start').hidden = false
  if (!fromDemo) clearInputs()
  $('pins').open = fromDemo && !$('resetPins').hidden
  text('filename', '')
  status('')
  $(fromDemo ? 'demo' : 'pick').focus()
}
function setDemoMode(active) {
  document.body.classList.toggle('demoMode', active)
  $('pins').hidden = active
  $('demoBadge').hidden = $('demoControls').hidden = !active
  text('clear', active ? 'Close demo' : 'Close file')
  text('another', active ? 'Open a share' : 'Open another')
  text('download', active ? 'Download demo report' : 'Download report')
}
function fail(message) {
  discard()
  if (!$('resetPins').hidden) $('pins').open = true
  status('Verification failed. ' + message, 'error')
  $('again').disabled = false
}
function selected() {
  const i = visible[cursor]
  return session && session.rows[i]
}
function jump(to) {
  cursor = Math.max(0, Math.min(to, visible.length - 1))
  const row = selected()
  if (!row) return
  const [seq, path, kind, time, source, intent, from] = row
  text('position', '#' + seq + ' · ' + count(cursor + 1) + ' of ' + count(visible.length))
  $('slider').value = String(cursor)
  $('slider').setAttribute('aria-valuetext', 'Record ' + seq + (path ? ' · ' + path : ' · ' + pretty(kind)))
  $('prev').disabled = cursor === 0
  $('next').disabled = cursor === visible.length - 1
  text(
    'path',
    path
      ? (from ? from + ' → ' : '') + path
      : kind === 'edit'
        ? 'Undisclosed edit'
        : kind === 'gap'
          ? 'Recording gap'
          : kind === 'pause'
            ? 'Recording paused'
            : 'Signed record'
  )
  const info = [source === 'watch' ? 'Filesystem' : 'VS Code', pretty(kind)]
  if (intent) info.push(pretty(intent))
  if (time) info.push('Recorded ' + stamp(time))
  if (session.markers.has(seq)) info.push('Checkpoint · ' + session.markers.get(seq))
  text('meta', info.join('   ·   '))
  const area = $('noteArea')
  area.replaceChildren()
  for (const note of session.notes)
    if (note.seq === seq) {
      const card = el('article')
      card.append(el('strong', note.title), el('p', note.note), el('small', 'Signed export note'))
      area.append(card)
    }
  $('code').dataset.kind = 'message'
  text(
    'code',
    path
      ? 'Reading snapshot…'
      : kind === 'edit'
        ? 'Redacted edit. Its signed commitment remains in the history. The file contents are hidden.'
        : 'No snapshot was disclosed for this record.'
  )
  $('code').scrollTop = $('code').scrollLeft = 0
  clearTimeout(seek)
  if (path) seek = setTimeout(() => worker?.postMessage({ type: 'frame', index: visible[cursor] }), 18)
}
function drawFrame(data) {
  if (visible[cursor] !== data.index) return
  $('code').dataset.kind = data.kind === 'text' && data.text ? 'text' : 'message'
  $('code').textContent = preview(data)
}
function applyFilter(seq) {
  stop()
  const mode = $('filter').value
  const path = (
    mode.startsWith('path-') ? session.result.files[Number(mode.slice(5))]?.path : ''
  )?.toLowerCase()
  visible = []
  for (const [i, row] of session.rows.entries()) {
    if (mode === 'all' || (mode === 'opened' && row[1]) || (path && row[1]?.toLowerCase() === path))
      visible.push(i)
  }
  $('slider').max = String(Math.max(0, visible.length - 1))
  $('play').disabled = $('slider').disabled = visible.length < 2
  const at = seq === undefined ? -1 : visible.findIndex((i) => session.rows[i][0] === seq)
  jump(at >= 0 ? at : visible.length - 1)
  revisions.set(session.rows, visible)
}
function compareSlot() {
  if (!session) return
  project.reset()
  worker.postMessage({ type: 'cancelProject' })
  comparison++
  session.compared = undefined
  $('download').disabled = false
  text('reportStatus', '')
  const file = session.result.files[Number($('target').value)]
  $('choose').disabled = file?.status !== 'verified'
  showComparison(
    !file
      ? 'No files were disclosed.'
      : file.status === 'verified'
        ? ''
        : 'No comparison available. Final state is ' + file.status + '.'
  )
}
function showComparison(msg, kind = '') {
  $('match').dataset.kind = kind
  text('match', msg)
}
function startProject(selection) {
  if (!worker || !session || !session.result.files.length) return
  compareSlot()
  if (selection.source === 'folder' && !selection.files) {
    project.status('Choose a folder with at most 10,000 files.', true)
    return
  }
  project.status(selection.source === 'zip' ? 'Reading the ZIP directory…' : 'Checking folder paths…')
  $('download').disabled = true
  try {
    worker.postMessage({ type: 'project', ticket: comparison, ...selection })
  } catch {
    $('download').disabled = false
    project.status('The browser could not read this selection. Choose the files again.', true)
  }
}
function render(data) {
  const { result: r, rows, events, notes } = data
  session = { ...data, markers: new Map() }
  $('verdict').dataset.state = r.state
  const demo = currentFile === demoFile
  text(
    'title',
    demo && r.state === 'local' ? 'Demo signatures verified' : (labels[r.state] ?? 'Review required')
  )
  text('origin', origin(r))
  text('basis', demo ? '' : source(r))
  text(
    'detail',
    demo && r.state === 'local'
      ? 'This synthetic history has valid local signatures and no independent timestamps.'
      : r.detail
  )
  text('through', 'Signed cutoff #' + count(r.through))
  for (const [title, n] of [
    ['disclosed', r.disclosed],
    ['hidden', r.hidden],
    ['gaps', r.gaps],
    ['notes', r.notes],
    ['checkpoints', r.checkpoints],
    ['files', r.files.length],
  ]) {
    const part = el('span')
    part.append(el('strong', count(n)), n === 1 && title.endsWith('s') ? title.slice(0, -1) : title)
    $('numbers').append(part)
  }
  for (const row of r.rows) {
    const item = el('div')
    item.dataset.level = row.level
    const label = el('strong', row.label)
    if (row.level !== 'neutral')
      label.append(el('span', { pass: 'Pass', warn: 'Review', fail: 'Failed' }[row.level]))
    item.append(label, el('p', row.value))
    $('checks').append(item)
  }
  for (const [name, value, key] of [
    ['Signer fingerprint', r.fingerprint, 'key'],
    ['Endpoint receipt', r.receipt, 'receipt'],
    ['Manifest digest', r.manifest, 'manifest'],
    ['GitHub owner ID', r.ownerId, 'ownerId'],
    ['GitHub repository ID', r.repoId, 'repoId'],
  ]) {
    if (value !== undefined)
      $('identity').append(
        el('strong', name + (r.supplied.includes(key) ? ' · matched expected value' : ' · from file')),
        el('p', value)
      )
  }
  $('milestones').hidden = !events.length
  for (const e of events) {
    const item = el('div')
    const sources =
      [e.github ? 'GitHub' : '', e.freeTSA ? 'FreeTSA' : ''].filter(Boolean).join(' + ') || 'No time proof'
    session.markers.set(e.seq, sources + (e.delayed ? ' · delayed' : ''))
    const link = el('button', '#' + e.seq + ' · ' + pretty(e.kind) + (e.delayed ? ' · delayed' : ''))
    link.onclick = () => {
      revisions.replay()
      $('filter').value = 'all'
      applyFilter(e.seq)
      $('slider').focus()
      $('fileinfo').scrollIntoView({ block: 'center' })
    }
    item.append(link)
    if (e.github) item.append(el('p', 'GitHub · ' + stamp(e.github)))
    if (e.freeTSA) item.append(el('p', 'FreeTSA · ' + stamp(e.freeTSA)))
    if (!e.github && !e.freeTSA) item.append(el('p', 'No timestamp proof'))
    $('events').append(item)
  }
  $('target').disabled = !r.files.length
  project.enable(!!r.files.length)
  $('filter').append(new Option('All signed records', 'all'))
  if (r.disclosed) $('filter').append(new Option('Disclosed snapshots', 'opened'))
  const visiblePaths = new Set(rows.filter((row) => row[1]).map((row) => row[1].toLowerCase()))
  for (const [i, f] of r.files.entries()) {
    $('target').append(new Option(safe(f.path) + ' · ' + f.status, String(i)))
    if (visiblePaths.has(f.path.toLowerCase())) $('filter').append(new Option(safe(f.path), 'path-' + i))
  }
  const first = r.files.findIndex((f) => f.status === 'verified')
  if (first >= 0) $('target').value = String(first)
  $('jump').hidden = !notes.length
  $('jump').append(new Option('Jump to a note', ''))
  for (const n of notes) $('jump').append(new Option('#' + n.seq + ' · ' + safe(n.title), String(n.seq)))
  $('result').hidden = false
  $('pins').open = false
  $('again').disabled = false
  status('')
  compareSlot()
  if (demo) {
    session.hiddenEdit = rows.find((row) => !row[1] && row[2] === 'edit')?.[0]
    $('demoHidden').hidden = session.hiddenEdit === undefined
    $('demoNote').hidden = !notes.length
  }
  applyFilter(demo && notes.length ? notes[0].seq : rows.findLast((row) => row[1])?.[0])
  $('title').focus({ preventScroll: true })
}
async function openShare(file) {
  if (!file) return
  discard()
  if (file !== demoFile) demoFile = undefined
  setDemoMode(!!demoFile)
  currentFile = file
  $('start').hidden = true
  $('opened').hidden = $('again').hidden = false
  text('filename', file.name)
  $('again').disabled = true
  status('Checking signatures and timestamps on this device…')
  try {
    const task = (worker = new Worker(workerURL))
    task.onerror = () => {
      if (worker === task)
        fail(
          'The local verification worker could not run. Use a current browser or the command-line verifier.'
        )
    }
    task.onmessage = ({ data }) => {
      if (worker !== task) return
      if (data.type === 'verified') render(data)
      else if (data.type === 'frame') drawFrame(data)
      else if (data.revision !== undefined) revisions.draw(data)
      else if (data.ticket !== undefined) {
        if (data.ticket !== comparison) return
        if (data.type === 'projectProgress') {
          project.status('Checking files… ' + data.done + ' of ' + data.total)
          return
        }
        $('download').disabled = false
        if (data.type === 'projectResult') {
          session.compared = data.verificationReport
          $('reportStatus').dataset.kind = project.render(data)
          text(
            'reportStatus',
            $('projectOutcome').textContent + '. The report includes the project comparison.'
          )
        } else if (data.type === 'error' && data.project) project.status(data.message, true)
        else if (data.type === 'error') showComparison(data.message, 'error')
        else {
          session.compared = data.verificationReport
          text(
            'reportStatus',
            data.matches ? 'Report includes a matching final file.' : 'Report includes a final file mismatch.'
          )
          $('reportStatus').dataset.kind = data.matches ? 'good' : 'error'
          showComparison(
            data.name +
              (data.matches ? ' matches the signed final bytes.' : ' differs from the signed final bytes.'),
            data.matches ? 'good' : 'error'
          )
        }
      } else if (data.type === 'error') fail(data.message)
    }
    if (file.size > 160 * 1024 * 1024) return fail('Choose a share within the supported size limit.')
    const bytes = await file.arrayBuffer()
    if (worker !== task) return
    task.postMessage(
      {
        type: 'verify',
        bytes,
        // The built-in sample is separate from any recipient expectations
        // entered for a real share. A file's name or contents cannot opt in.
        pins: file === demoFile ? {} : Object.fromEntries(pinNames.map((id) => [id, $(id).value])),
      },
      [bytes]
    )
  } catch {
    fail('The browser blocked offline verification. Use the command-line verifier.')
  }
}
for (const id of pinNames)
  $(id).addEventListener('input', () => {
    refreshInputs()
    if (!currentFile) return
    discard()
    status('Expected values changed. Verify again to refresh all results.')
    $('again').disabled = false
  })
$('again').onclick = () => openShare(currentFile)
$('resetPins').onclick = () => {
  clearInputs()
  if (currentFile) openShare(currentFile)
}
$('pick').onclick = $('another').onclick = () => $('share').click()
$('demo').onclick = () => {
  try {
    const base64 = $('demoData').content.textContent.trim()
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    if (!bytes.length) throw Error()
    demoFile = new File([bytes], 'Demo.pavua-share', { type: 'application/json' })
    openShare(demoFile)
  } catch {
    demoFile = undefined
    status('The built-in example is unavailable. You can still open your own share.', 'error')
  }
}
$('share').onchange = () => {
  openShare($('share').files[0])
  $('share').value = ''
}
$('clear').onclick = closeShare
$('filter').onchange = () => applyFilter()
$('jump').onchange = () => {
  if (!$('jump').value) return
  revisions.replay()
  $('filter').value = 'all'
  applyFilter(Number($('jump').value))
  $('jump').value = ''
}
$('prev').onclick = () => {
  stop()
  jump(cursor - 1)
}
$('next').onclick = () => {
  stop()
  jump(cursor + 1)
}
$('slider').oninput = () => {
  stop()
  jump(Number($('slider').value))
}
$('play').onclick = () => {
  if (timer) {
    stop()
    return
  }
  if (cursor === visible.length - 1) jump(0)
  text('play', 'Pause')
  timer = setInterval(() => {
    jump(cursor + 1)
    if (cursor === visible.length - 1) stop()
  }, 850)
}
function goToDemoRecord(seq) {
  if (!demoFile || !session || seq === undefined) return
  revisions.replay()
  $('filter').value = 'all'
  applyFilter(seq)
  $('slider').focus({ preventScroll: true })
  $('history').scrollIntoView({ block: 'start' })
}
$('demoNote').onclick = () => {
  if (!demoFile || !session) return
  const next = session.notes.find((note) => note.seq > selected()?.[0]) ?? session.notes[0]
  goToDemoRecord(next?.seq)
}
$('demoHidden').onclick = () => goToDemoRecord(session?.hiddenEdit)
$('demoReplay').onclick = () => {
  if (!demoFile || !session) return
  goToDemoRecord(session.rows.find((row) => row[1] || row[2] === 'edit')?.[0] ?? session.rows[0]?.[0])
  $('play').click()
}
$('target').onchange = compareSlot
$('choose').onclick = () => $('candidate').click()
$('candidate').onchange = async () => {
  const file = $('candidate').files[0]
  $('candidate').value = ''
  if (!file || !worker) return
  compareSlot()
  $('download').disabled = true
  text('reportStatus', '')
  showComparison('Comparing bytes…')
  const ticket = ++comparison,
    task = worker,
    index = Number($('target').value)
  try {
    if (file.size > 16 * 1024 * 1024) throw Error()
    const bytes = await file.arrayBuffer()
    if (worker === task && ticket === comparison)
      task.postMessage({ type: 'compare', bytes, name: file.name, index, ticket }, [bytes])
  } catch {
    if (worker !== task || ticket !== comparison) return
    $('download').disabled = false
    showComparison('Choose a readable file up to 16 MiB.', 'error')
  }
}
$('download').onclick = () => {
  if (!session || $('download').disabled) return
  const json = JSON.stringify(session.compared ?? session.verificationReport, null, 2) + '\n'
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
  const anchor = el('a')
  anchor.href = url
  anchor.download = demoFile ? 'pavua-demo-verification.json' : 'pavua-verification.json'
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stop()
})
window.addEventListener('dragover', (e) => {
  e.preventDefault()
  document.body.classList.add('fileHover')
})
window.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) document.body.classList.remove('fileHover')
})
window.addEventListener('drop', (e) => {
  e.preventDefault()
  document.body.classList.remove('fileHover')
  const file = e.dataTransfer.files[0]
  if (session && file && /\.zip$/i.test(file.name)) startProject({ source: 'zip', file })
  else openShare(file)
})
