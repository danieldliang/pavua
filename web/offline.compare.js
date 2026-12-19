const $ = (id) => document.getElementById(id)
const labels = {
  different: 'Different',
  missing: 'Missing',
  unexpected: 'Present after deletion',
  unverified: 'Unverified',
  extra: 'Extra',
  deleted: 'Absent as recorded',
  matched: 'Matched',
}
const order = Object.keys(labels)
const pageSize = 100

export function projectPanel(start, cancel) {
  let rows = [],
    visible = [],
    shown = 0
  const folderSupported = 'webkitdirectory' in $('projectFolder')
  const list = $('projectList')
  const filter = $('projectFilter')
  $('chooseFolder').hidden = !folderSupported
  $('chooseFolder').onclick = () => $('projectFolder').click()
  $('chooseZip').onclick = () => $('projectZip').click()
  $('projectFolder').onchange = (e) => {
    // Capture relative names before crossing the structured clone boundary.
    const selection = e.target.files
    const files =
      selection.length > 10_000
        ? undefined
        : Array.from(selection, (file) => ({ relative: file.webkitRelativePath, file }))
    e.target.value = ''
    start({ source: 'folder', files })
  }
  $('projectZip').onchange = (e) => {
    const file = e.target.files[0]
    e.target.value = ''
    if (file) start({ source: 'zip', file })
  }
  $('cancelProject').onclick = cancel

  function reset() {
    rows = visible = []
    filter.replaceChildren()
    list.replaceChildren()
    $('projectResults').hidden = $('projectPending').hidden = $('cancelProject').hidden = true
    for (const id of ['projectStatus', 'projectScope', 'projectSummary', 'projectOutcome']) {
      $(id).textContent = ''
      delete $(id).dataset.kind
    }
  }
  function enable(available) {
    $('chooseZip').disabled = $('chooseFolder').disabled = !available
    $('projectHint').textContent = !available
      ? 'This share has no disclosed file paths to compare.'
      : 'Check files against the signed cutoff on this device.' +
        (folderSupported ? '' : ' Use a ZIP in this browser.')
  }
  function status(message, error = false) {
    $('projectPending').hidden = false
    $('projectStatus').dataset.kind = error ? 'error' : ''
    $('projectStatus').textContent = message
    $('cancelProject').hidden = error
  }
  function more() {
    const end = Math.min(visible.length, shown + pageSize)
    const part = document.createDocumentFragment()
    for (; shown < end; shown++) {
      const { path, status, reason } = visible[shown]
      const row = document.createElement('li')
      const tag = document.createElement('strong')
      tag.dataset.status = status
      tag.textContent =
        reason === 'gap' ? 'Recording gap' : reason === 'redacted' ? 'Redacted' : labels[status]
      const name = document.createElement('bdi')
      name.textContent = path
      row.append(tag, name)
      part.append(row)
    }
    list.append(part)
    $('moreProject').hidden = shown === visible.length
    $('moreProject').textContent = 'Show more files (' + (visible.length - shown) + ' left)'
  }
  function apply() {
    visible = filter.value === 'all' ? rows : rows.filter((f) => f.status === filter.value)
    list.replaceChildren()
    shown = 0
    more()
    list.scrollTop = 0
  }
  filter.onchange = apply
  $('moreProject').onclick = more

  function render({ verificationReport, root, extras }) {
    reset()
    const { counts, outcome, files, source } = verificationReport.projectComparison
    const mismatch = outcome === 'mismatch'
    const match = outcome === 'matched'
    $('projectOutcome').dataset.kind = match ? 'good' : mismatch ? 'error' : 'review'
    $('projectOutcome').textContent = mismatch
      ? 'Files differ from the signed cutoff'
      : match
        ? 'All disclosed final files match'
        : counts.matched
          ? 'Disclosed files match with limits'
          : 'No file bytes could be verified'
    const summary = ['matched', 'different', 'missing', 'extra', 'unverified', 'deleted', 'unexpected']
    $('projectSummary').textContent = summary
      .filter((k) => counts[k] || k === 'matched')
      .map((k) => counts[k] + ' ' + labels[k].toLowerCase())
      .join(' · ')
    const base = source === 'folder' ? 'Selected folder' : root ? 'ZIP folder “' + root + '”' : 'ZIP root'
    $('projectScope').textContent =
      base +
      ' · Record #' +
      verificationReport.through +
      '. Checks apply only to known paths. Extra files have no corresponding disclosed path. Their names stay out of the report.'
    rows = [...files, ...extras.map((path) => ({ path, status: 'extra' }))]
    rows.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))
    filter.add(new Option('All paths (' + rows.length + ')', 'all'))
    for (const k of order) if (counts[k]) filter.add(new Option(labels[k] + ' (' + counts[k] + ')', k))
    apply()
    $('projectResults').hidden = false
    return match ? 'good' : mismatch ? 'error' : 'review'
  }
  return { reset, enable, status, render }
}
