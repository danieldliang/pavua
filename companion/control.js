const $ = (id) => document.getElementById(id)
const token = location.hash.slice(1)
history.replaceState(null, '', '/')
let version = -1,
  mode = '',
  frames = [],
  revision,
  follow = true,
  delta = false,
  closed = false,
  busy = false,
  waiting = false,
  epoch = 0
const labels = { recording: 'Recording', paused: 'Paused', stopped: 'Stopped' }
const warn = (msg) => {
  $('warning').textContent = msg
  $('warning').hidden = !msg
}
function request(action, fields = {}) {
  return fetch('/api', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, version, ...fields }),
    keepalive: action === 'exit',
  })
}
async function call(action, fields) {
  const result = await request(action, fields)
  if (result.status === 403) throw Error('Open the companion again to get a fresh private link.')
  if (!result.ok) throw Error((await result.json()).error)
  return action === 'share' ? result.blob() : result.json()
}
const selection = () => ({ seq: revision.seq, hash: revision.hash })
let timer
function show(index) {
  const sequence = ++epoch
  clearTimeout(timer)
  $('message').textContent = ''
  revision = frames[index]
  if (!revision) return
  $('seek').max = frames.length - 1
  $('seek').value = index
  $('prev').disabled = index === 0
  $('next').disabled = index === frames.length - 1
  $('latest').disabled = index === frames.length - 1
  $('revision').textContent =
    '#' +
    revision.seq +
    ' · ' +
    revision.kind.replace('_', ' ') +
    ' · ' +
    (index + 1) +
    ' of ' +
    frames.length
  $('time').textContent = new Date(revision.t).toLocaleString()
  $('delta').hidden = !delta || index !== frames.length - 1 || revision.kind === 'delete'
  $('code').textContent = 'Loading…'
  timer = setTimeout(async () => {
    try {
      const data = await call('frame', selection())
      if (epoch === sequence) $('code').textContent = data.text
    } catch (e) {
      if (epoch === sequence) $('code').textContent = e.message
    }
  }, 60)
}
let all = []
function chooseFile() {
  frames = all.filter((f) => f.path === $('file').value)
  const pinned = follow ? -1 : frames.findIndex((f) => f.hash === revision?.hash)
  show(pinned === -1 ? frames.length - 1 : pinned)
}
function render(data) {
  version = data.version
  mode = data.mode
  delta = data.delta
  $('mode').textContent = labels[mode]
  $('mode').dataset.mode = mode
  $('title').textContent = data.project.split(/[\\/]/).at(-1)
  $('path').textContent = data.project
  $('store').textContent = data.storage
  $('toggle').textContent = { recording: 'Pause', paused: 'Resume', stopped: 'Start recording' }[mode]
  $('toggle').disabled = false
  $('stop').hidden = mode === 'stopped'
  $('share').hidden = mode !== 'stopped'
  warn(data.warning)
  if (!data.view) return
  const { frames: rows, gaps } = data.view
  const file = $('file'),
    prior = file.value
  const paths = [...new Set(rows.map((r) => r.path))].sort()
  all = rows
  file.replaceChildren(...paths.map((name) => new Option(name, name)))
  file.value = paths.includes(prior) ? prior : rows.at(-1)?.path || ''
  $('empty').hidden = !!rows.length
  $('history').hidden = !rows.length
  if (rows.length) {
    const same = !follow && revision && rows.some((r) => r.hash === revision.hash)
    if (same) {
      frames = all.filter((f) => f.path === prior)
      $('seek').max = frames.length - 1
      $('next').disabled = $('latest').disabled = Number($('seek').value) === frames.length - 1
      $('delta').hidden = !delta || !$('latest').disabled || revision.kind === 'delete'
    } else chooseFile()
  }
  $('store').textContent = data.storage + ' · ' + gaps + ' recorded gaps'
}
async function control(action = 'status') {
  if (closed || busy || (waiting && action === 'status')) return
  if (action === 'status') waiting = true
  else busy = true
  try {
    const data = await call(action)
    if (data.version >= version && !closed) render(data)
  } catch (e) {
    warn(e.message)
  } finally {
    if (action === 'status') waiting = false
    else busy = false
  }
}
$('toggle').onclick = () => control({ recording: 'pause', paused: 'resume', stopped: 'start' }[mode])
$('stop').onclick = () => control('stop')
$('file').onchange = () => {
  follow = true
  chooseFile()
}
$('seek').oninput = () => {
  follow = false
  show(Number($('seek').value))
}
$('prev').onclick = () => {
  follow = false
  show(Number($('seek').value) - 1)
}
$('next').onclick = () => {
  follow = false
  show(Number($('seek').value) + 1)
}
$('latest').onclick = () => {
  follow = true
  show(frames.length - 1)
}
for (const id of ['verify', 'delta'])
  $(id).onclick = async () => {
    const at = epoch
    $('message').textContent = 'Checking…'
    try {
      const data = await call(id, selection())
      if (epoch === at) $('message').textContent = (id === 'delta' ? 'Delta · lines · ' : '') + data.message
    } catch (e) {
      if (epoch === at) $('message').textContent = e.message
    }
  }
$('share').onclick = () => {
  $('scope').textContent = revision.path + ' · through record #' + revision.seq
  for (const id of ['note', 'from', 'to']) $(id).value = ''
  $('problem').textContent = ''
  $('dialog').showModal()
}
$('cancel').onclick = () => $('dialog').close()
$('download').onclick = async () => {
  $('download').disabled = true
  try {
    const blob = await call('share', {
      ...selection(),
      note: $('note').value,
      from: $('from').value ? Number($('from').value) : undefined,
      to: $('to').value ? Number($('to').value) : undefined,
    })
    const a = document.createElement('a')
    a.download = 'pavua-' + revision.seq + '.pavua-share'
    a.href = URL.createObjectURL(blob)
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 30000)
    $('dialog').close()
  } catch (e) {
    $('problem').textContent = e.message
  } finally {
    $('download').disabled = false
  }
}
function exit() {
  if (closed) return
  closed = true
  request('exit').catch(() => {})
  $('mode').textContent = 'Closing'
  document.querySelector('main').replaceChildren('Session closed. You can close this tab.')
}
$('exit').onclick = exit
window.addEventListener('pagehide', exit)
control()
setInterval(() => control(), 1500)
