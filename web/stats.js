export function renderAnalytics(target, stats, { node, button, fmt, keys, names }, selectFile) {
  const data = stats
  const count = (n) => n.toLocaleString()
  const duration = (ms) => {
    const seconds = Math.floor(ms / 1000)
    if (seconds < 60) return seconds + 's'
    const minutes = Math.floor(seconds / 60)
    return minutes >= 60
      ? Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm'
      : minutes + 'm ' + (seconds % 60) + 's'
  }
  const list = document.createDocumentFragment()
  list.append(
    node('h2', '', 'Project activity'),
    node('p', 'muted', 'Selected sources · All recorded files and dates · Matching observations grouped')
  )
  const top = node('div', 'stats')
  for (const [title, label] of [
    ['Edits', count(data.edits)],
    ['Files', count(data.files)],
    ['Save observations', count(data.saves)],
    ['Active estimate', duration(data.activeMs)],
    ['Inline text', '+' + count(data.added) + ' / −' + count(data.removed)],
  ]) {
    const cell = node('div', 'muted', title)
    cell.append(node('span', 'metric', label))
    top.append(cell)
  }
  list.append(top)
  const columns = node('div', 'columns')
  function bars(title, values, color) {
    const col = node('section')
    col.append(node('h3', '', title))
    const max = Math.max(1, ...values.map((v) => v[1]))
    if (!values.length) col.append(node('p', 'muted', 'No text edits in this selection.'))
    for (const [name, value] of values) {
      const row = node('div', 'barline')
      const bar = node('div', 'bar')
      bar.style.width = (100 * value) / max + '%'
      bar.style.background = color
      const label = node('div', 'cut', name)
      label.title = name
      row.append(label, bar, node('span', '', count(value)))
      col.append(row)
    }
    columns.append(col)
  }
  bars(
    'Edits by intent',
    Object.entries(data.byIntent)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => [fmt(k), n]),
    'var(--blue)'
  )
  bars(
    'Records by source',
    keys.map((k, i) => [names[i], data.bySource[k]]),
    'var(--purple)'
  )
  list.append(columns, node('h3', '', 'Activity by day and local hour'))
  const heat = node('div', 'activity'),
    max = Math.max(1, ...data.heatmap.flat())
  heat.append(node('span'))
  for (let i = 0; i < 24; i++) heat.append(node('span', '', i % 3 === 0 ? i : ''))
  data.heatmap.forEach((row, d) => {
    const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]
    heat.append(node('span', '', day))
    row.forEach((n, h) => {
      const cell = node('div', 'square')
      cell.style.opacity = String(n ? 0.25 + 0.75 * Math.sqrt(n / max) : 0.065)
      cell.title = day + ' ' + h + ':00 · ' + count(n) + ' events'
      cell.setAttribute('aria-label', cell.title)
      heat.append(cell)
    })
  })
  list.append(heat)
  function table(name, labels, rows) {
    list.append(node('h3', '', name))
    const t = node('table'),
      head = node('tr')
    for (const label of labels) head.append(node('th', '', label))
    t.append(head)
    for (const fields of rows) {
      const tr = node('tr')
      for (const val of fields) {
        const td = node('td')
        td.append(val)
        tr.append(td)
      }
      t.append(tr)
    }
    list.append(t)
  }
  table(
    'Files by edit count · Top 50',
    ['Path', 'Edits', 'Inserted', 'Deleted'],
    data.byFile.slice(0, 50).map((file) => {
      const link = button('', '', () => selectFile(file.path))
      link.append(node('span', 'cut', file.path))
      link.title = file.path
      return [link, count(file.edits), count(file.added), count(file.removed)]
    })
  )
  table(
    'Recent sessions',
    ['Started', 'Duration', 'Events'],
    data.sessions
      .slice(-30)
      .reverse()
      .map((s) => [new Date(s.start).toLocaleString(), duration(s.end - s.start), count(s.events)])
  )
  list.append(
    node(
      'p',
      'muted',
      'Active time sums gaps up to 5 minutes. A 15-minute idle gap starts a new session. Insertions and deletions count inline text in UTF-16 units. Binary revisions and externalized text payloads may lack counts.'
    )
  )
  target.replaceChildren(list)
}
