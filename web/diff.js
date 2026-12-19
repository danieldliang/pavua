import { diffArrays } from 'diff'
const el = (id) => document.getElementById(id)
const text = (tag, cls, value) => {
  const e = document.createElement(tag)
  e.className = cls
  if (value !== undefined) e.textContent = value
  return e
}
const lines = (s) => s.replaceAll('\r\n', '\n').replaceAll('\r', '\n').split('\n')
const comparePos = (a, b) => a[0] - b[0] || a[1] - b[1]
function fragments(a, b) {
  let start = 0,
    end = 0
  while (start < Math.min(a.length, b.length) && a[start] === b[start]) start++
  while (end < Math.min(a.length, b.length) - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  return [start, a.length - end]
}
function line(n, s, css, peer, cursors, settings) {
  const row = text('div', 'line ' + css)
  if (n === undefined) {
    row.classList.add('addBlank')
    return row
  }
  row.dataset.line = n + 1
  row.append(text('span', 'ln', String(n + 1)))
  const body = text('span', 'txt')
  row.append(body)
  let spans = [],
    carets = [],
    cuts = new Set([0, s.length])
  if (css && peer !== undefined) {
    const [a, b] = fragments(s, peer)
    if (a !== b) {
      spans.push([a, b, 'fragment'])
      cuts.add(a)
      cuts.add(b)
    }
  }
  for (const cur of cursors || []) {
    if (!cur.active || !cur.anchor) continue
    if (settings.caret && cur.active[0] === n) {
      const pos = Math.min(s.length, Math.max(0, cur.active[1]))
      cuts.add(pos)
      carets.push(pos)
      row.classList.add('playhead')
    }
    if (settings.selection) {
      const [start, end] = [cur.active, cur.anchor].sort(comparePos)
      if (n < start[0] || n > end[0]) continue
      const a = n === start[0] ? Math.min(s.length, start[1]) : 0
      const b = n === end[0] ? Math.min(s.length, end[1]) : s.length
      if (b > a) {
        cuts.add(a)
        cuts.add(b)
        spans.push([a, b, 'selection'])
      }
    }
  }
  const ordered = [...cuts].sort((a, b) => a - b)
  for (const [i, offset] of ordered.entries()) {
    if (carets.includes(offset)) body.append(text('span', 'caret'))
    const end = ordered[i + 1]
    if (end !== undefined) {
      const cls = spans
        .filter(([a, b]) => offset >= a && offset < b)
        .map((x) => x[2])
        .join(' ')
      if (cls) body.append(text('span', cls, s.slice(offset, end)))
      else body.append(document.createTextNode(s.slice(offset, end)))
    }
  }
  return row
}
function explain(f) {
  if (f.absent) return 'This version has no file content.'
  if (f.large) return 'Large file · Inline previews are limited to 1 MiB.'
  if (f.binary) return 'Binary file · Use Export to inspect the original bytes.'
}
function diffRows(left, right) {
  const parts = diffArrays(right, left, { timeout: 36, maxEditLength: 2500 })
  const rows = []
  if (!parts) {
    for (let i = 0; i < Math.max(left.length, right.length); i++)
      rows.push([i < left.length ? i : undefined, i < right.length ? i : undefined, left[i] !== right[i]])
    return rows
  }
  let a = 0,
    b = 0
  for (let i = 0; i < parts.length; i++) {
    const chunk = parts[i]
    if (!chunk.added && !chunk.removed) {
      for (let j = 0; j < chunk.count; j++) rows.push([a++, b++, false])
    } else {
      const countB = chunk.removed ? chunk.count : 0
      const countA = chunk.added ? chunk.count : parts[i + 1]?.added ? parts[++i].count : 0
      for (let n = 0; n < Math.max(countA, countB); n++)
        rows.push([n < countA ? a++ : undefined, n < countB ? b++ : undefined, true])
    }
  }
  return rows
}
let active = ''
export function renderDiff(frame, settings) {
  const a = frame.selected,
    b = frame.other
  const pane = el('codeA'),
    peer = el('codeB')
  el('panes').classList.toggle('wrap', settings.wrap)
  const describeSize = (s) =>
    s.absent ? '—' : s.large ? (s.size / (1024 * 1024)).toFixed(2) + ' MiB' : s.size.toLocaleString() + ' B'
  el('sizeA').textContent = describeSize(a)
  el('sizeB').textContent = describeSize(b)
  const left = explain(a) ? [] : lines(a.text),
    right = explain(b) ? [] : lines(b.text)
  const aligned = diffRows(left, right)
  const cursors = frame.selections || []
  const head = cursors[0]?.active?.[0]
  let focus = head === undefined ? -1 : aligned.findIndex(([n]) => n === head)
  if (settings.scroll && frame.visible?.length) {
    const v = frame.visible[0]
    if (head === undefined || head < v.start || head > v.end)
      focus = aligned.findIndex(([n]) => n === v.start)
  }
  if (focus < 0) focus = aligned.findIndex((r) => r[2])
  if (focus < 0) focus = 0
  const start = aligned.length > 3000 ? Math.max(0, Math.min(focus - 420, aligned.length - 1000)) : 0
  const end = aligned.length > 3000 ? start + 1000 : aligned.length
  const colA = document.createDocumentFragment(),
    colB = document.createDocumentFragment()
  let added = 0,
    removed = 0
  if (start)
    for (const col of [colA, colB])
      col.append(text('div', 'emptyNote', 'Excerpt · Open read-only document for all lines'))
  for (let i = start; i < end; i++) {
    const [ai, bi, change] = aligned[i]
    if (change && ai !== undefined) added++
    if (change && bi !== undefined) removed++
    colA.append(line(ai, left[ai], change ? 'plus' : '', right[bi], cursors, settings))
    colB.append(line(bi, right[bi], change ? 'minus' : '', left[ai], [], settings))
  }
  if (end < aligned.length)
    for (const col of [colA, colB]) col.append(text('div', 'emptyNote', 'More lines in read-only document'))
  const prevX = pane.scrollLeft,
    prevY = pane.scrollTop,
    otherY = peer.scrollTop
  pane.replaceChildren(explain(a) ? text('div', 'emptyNote', explain(a)) : colA)
  peer.replaceChildren(explain(b) ? text('div', 'emptyNote', explain(b)) : colB)
  if (active !== frame.path) {
    pane.scrollTop = 0
    peer.scrollTop = 0
    active = frame.path
  } else {
    pane.scrollTop = prevY
    pane.scrollLeft = prevX
    peer.scrollTop = otherY
  }
  if (settings.follow || settings.scroll) {
    const item = pane.children[focus - start + (start ? 1 : 0)]
    if (item) {
      const top = item.getBoundingClientRect().top - pane.getBoundingClientRect().top
      if (top < 0 || top + item.offsetHeight > pane.clientHeight) {
        pane.scrollTop += top - pane.clientHeight * 0.4
        peer.scrollTop = pane.scrollTop
      }
      const caret = item.querySelector('.caret')
      if (caret && !settings.wrap) {
        const x = caret.getBoundingClientRect().left - pane.getBoundingClientRect().left
        if (x < 0 || x > pane.clientWidth - 15) pane.scrollLeft += x - pane.clientWidth * 0.6
      }
    }
  }
  el('panes').title = added + ' added lines, ' + removed + ' removed lines in the displayed comparison'
}
export function selectedLines() {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed) return
  function at(node) {
    const e = node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement
    return e && el('codeA').contains(e) ? Number(e.closest('.line')?.dataset.line) : 0
  }
  const a = at(selection.anchorNode),
    b = at(selection.focusNode)
  if (a && b) return Math.min(a, b) + '-' + Math.max(a, b)
}
export function pairScroll() {
  let owner
  for (const id of ['codeA', 'codeB']) {
    const pane = el(id),
      other = el(id === 'codeA' ? 'codeB' : 'codeA')
    pane.addEventListener('pointerenter', () => (owner = pane))
    pane.addEventListener('scroll', () => {
      if (owner === pane) {
        other.scrollTop = pane.scrollTop
        other.scrollLeft = pane.scrollLeft
      }
    })
  }
}
