// All snapshot bytes are untrusted, even after a successful signature check.
const $ = (id) => document.getElementById(id)
const visibleText = (s) =>
  s.replace(
    /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,
    (c) => '[U+' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0') + ']'
  )

export function preview(data) {
  if (data.kind === 'text') return visibleText(data.text) || 'Empty file.'
  const messages = {
    withheld: 'No snapshot was disclosed for this record.',
    deleted: 'File deleted at this record.',
    binary: 'Binary file. The signed bytes were checked. No text preview is available.',
    large:
      'The snapshot is larger than 1 MiB. The signed bytes were checked without displaying the full file.',
  }
  return messages[data.kind]
}

function side(text, kind, number) {
  const cell = document.createElement('div')
  if (text === undefined) return cell
  cell.className = kind
  if (number) {
    const gutter = document.createElement('span')
    gutter.textContent = (kind === 'add' ? '+ ' : kind === 'remove' ? '− ' : '') + number
    cell.append(gutter)
  }
  const code = document.createElement('code')
  code.textContent = text
  cell.append(code)
  return cell
}

function aligned(changes) {
  let removed = [],
    added = [],
    left = 0,
    right = 0,
    minus = 0,
    plus = 0
  const result = document.createDocumentFragment()
  const row = (a, b, changed) => {
    const pair = document.createElement('div')
    pair.className = 'parallel'
    pair.append(
      side(a, changed ? 'remove' : '', a === undefined ? null : ++left),
      side(b, changed ? 'add' : '', b === undefined ? null : ++right)
    )
    result.append(pair)
  }
  const flush = () => {
    minus += removed.length
    plus += added.length
    for (let i = 0; i < Math.max(removed.length, added.length); i++) row(removed[i], added[i], true)
    removed = []
    added = []
  }
  for (const { value, added: insert, removed: del } of changes) {
    if (!insert && !del) flush()
    const lines = value.split('\n')
    const ends = value.endsWith('\n')
    if (ends) lines.pop()
    for (const [i, raw] of lines.entries()) {
      const crlf = raw.endsWith('\r') && (ends || i !== lines.length - 1)
      const line = visibleText(crlf ? raw.slice(0, -1) : raw)
      // Show the difference even when the only change was a line ending.
      const suffix = !ends && i === lines.length - 1 ? ' ⟨no newline⟩' : crlf ? ' ⟨CRLF⟩' : ''
      if (insert) added.push(line + suffix)
      else if (del) removed.push(line + suffix)
      else row(line, line, false)
    }
  }
  flush()
  $('diff').replaceChildren(result)
  return '− ' + minus + ' removed  ·  + ' + plus + ' added'
}

export function revisionViewer(send, stop, currentIndex) {
  let rows = [],
    indices = [],
    seek,
    revision = 0
  const sides = ['left', 'right']
  function clear() {
    clearTimeout(seek)
    revision++
    $('diff').replaceChildren()
    $('diffSummary').textContent = ''
    for (const name of sides) {
      $(name + 'Seq').textContent = $(name + 'File').textContent = ''
      $(name + 'Revision').removeAttribute('aria-valuetext')
    }
  }
  function show() {
    clear()
    if ($('pair').hidden || indices.length < 2) return
    const [left, right] = sides.map((name) => {
      const input = $(name + 'Revision')
      const index = indices[Number(input.value)]
      const [seq, path, kind] = rows[index]
      const label = visibleText(path + ' · ' + kind.replaceAll('_', ' '))
      $(name + 'Seq').textContent = '#' + seq
      $(name + 'File').textContent = label
      input.setAttribute('aria-valuetext', 'Record ' + seq + ' · ' + label)
      return index
    })
    $('diffSummary').textContent = 'Comparing signed snapshots…'
    seek = setTimeout(() => send({ type: 'revisions', revision, left, right }), 50)
  }
  function toggle(open) {
    if (open) stop()
    $('layout').classList.toggle('comparing', open)
    $('single').hidden = $('position').hidden = open
    $('pair').hidden = !open
    $('revisions').setAttribute('aria-expanded', String(open))
    $('revisions').textContent = open ? 'Return to replay' : 'Compare revisions'
    show()
  }
  function initialPair() {
    const current = currentIndex()
    const index = indices.findLastIndex((i) => i <= current)
    const right = Math.max(1, index)
    const path = rows[indices[right]][1].toLowerCase()
    let left = indices.indexOf(rows[indices[right]][7])
    if (left < 0) {
      left = right - 1
      while (left >= 0 && rows[indices[left]][1].toLowerCase() !== path) left--
    }
    $('leftRevision').max = $('rightRevision').max = String(indices.length - 1)
    $('leftRevision').value = String(left < 0 ? right - 1 : left)
    $('rightRevision').value = String(right)
  }
  $('revisions').onclick = () => {
    if ($('pair').hidden) initialPair()
    toggle($('pair').hidden)
  }
  for (const name of sides) $(name + 'Revision').oninput = show
  return {
    reset() {
      rows = indices = []
      toggle(false)
    },
    replay() {
      if (!$('pair').hidden) toggle(false)
    },
    set(history, filtered) {
      rows = history
      indices = filtered.filter((i) => rows[i][1])
      $('revisions').disabled = indices.length < 2
      $('pairHint').hidden = indices.length >= 2
      if (indices.length < 2) {
        toggle(false)
        return
      }
      if (!$('pair').hidden) {
        initialPair()
        show()
      }
    },
    draw(data) {
      if (revision !== data.revision || $('pair').hidden) return
      let message
      if (data.type === 'error') message = 'Comparison unavailable. ' + data.message
      else if (data.changes) message = aligned(data.changes)
      else {
        const pair = document.createElement('div')
        pair.className = 'parallel'
        pair.append(side(preview(data.left), 'plain'), side(preview(data.right), 'plain'))
        $('diff').replaceChildren(pair)
        message = data.same
          ? data.left.kind === 'deleted'
            ? 'The file is absent in both revisions.'
            : 'The disclosed bytes match.'
          : 'The revisions differ. Line highlighting is unavailable for these snapshots.'
      }
      $('diffSummary').textContent = message
      $('diff').scrollTop = 0
    },
  }
}
