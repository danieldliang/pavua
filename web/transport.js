const $ = (id) => document.getElementById(id)
const cap = (a, min, max) => Math.max(min, Math.min(a, max))
export const names = ['Editor', 'Filesystem']
export const keys = ['vscode', 'watch']
export const fmt = (s) =>
  String(s || '')
    .replaceAll('_', ' ')
    .replace(/^./, (c) => c.toUpperCase())
export const when = (t, date = false) => {
  const d = new Date(t)
  const f = (n) => String(n).padStart(2, '0')
  return (
    (date
      ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) + ' · '
      : '') +
    f(d.getHours()) +
    ':' +
    f(d.getMinutes()) +
    ':' +
    f(d.getSeconds()) +
    '.' +
    String(d.getMilliseconds()).padStart(3, '0')
  )
}
const theme = (k) =>
  getComputedStyle(document.body)
    .getPropertyValue('--' + k)
    .trim() ||
  {
    green: '#59b58e',
    blue: '#59a3ef',
    purple: '#b28ae8',
    yellow: '#e5bc5b',
    orange: '#ef9670',
    red: '#e77578',
  }[k]
export const colorKey = (label) =>
  /delete|backspace|cut/.test(label)
    ? 'red'
    : /paste|copy/.test(label)
      ? 'purple'
      : /undo|redo/.test(label)
        ? 'yellow'
        : /baseline|create|save|checkpoint/.test(label)
          ? 'green'
          : /format|complete|programmatic|external|binary|rename/.test(label)
            ? 'orange'
            : 'blue'
export function transport(state, onSeek, onReset, onRedraw) {
  const canvas = $('graph'),
    range = $('scrub'),
    strip = $('strip')
  let x = [],
    req = 0,
    direction = 0,
    origin = 0,
    last = 0,
    drag = false,
    redraw = 0
  const speed = () => Number($('speed').value)
  for (const s of [0.1, 0.25, 0.5, 1, 2, 4, 8, 16, 25, 50, 100])
    $('speed').add(new Option(s + '×', String(s)))
  $('speed').value = '1'
  function closest(array, t) {
    let left = 0,
      right = array.length
    while (left < right) {
      const mid = (left + right) >>> 1
      if (array[mid] < t) left = mid + 1
      else right = mid
    }
    return left && (left === array.length || t - array[left - 1] < array[left] - t)
      ? left - 1
      : Math.min(left, array.length - 1)
  }
  function byTime(t) {
    const list = state.list
    let l = 0,
      r = list.length
    while (l < r) {
      const m = (l + r) >>> 1
      if (list[m][0] < t) l = m + 1
      else r = m
    }
    return cap(
      l > 0 && (l === list.length || t - list[l - 1][0] < list[l][0] - t) ? l - 1 : l,
      0,
      list.length - 1
    )
  }
  function stop() {
    cancelAnimationFrame(req)
    direction = 0
    req = 0
    $('play').firstElementChild.className = 'codicon codicon-play'
    $('reverse').setAttribute('aria-pressed', 'false')
  }
  function refresh() {
    stop()
    signature = ''
    witnessPixels.clear()
    for (const group of state.witnessAt.values()) group.sort((a, b) => rank(b.kind) - rank(a.kind))
    x = [0]
    for (let i = 1; i < state.list.length; i++) {
      const gap = Math.max(1, state.list[i][0] - state.list[i - 1][0])
      x.push(
        x[i - 1] + (state.spacing === 'equal' ? 170 : state.spacing === 'clock' ? gap : Math.min(gap, 1400))
      )
    }
    range.max = String(Math.max(0, state.list.length - 1))
    range.disabled = state.list.length < 2
    $('trackLabels').hidden = !state.parallel
    strip.classList.toggle('multi', state.parallel)
    $('tracksBody').classList.toggle('witnessed', !!state.witnessAt.size)
    $('tracks').setAttribute('aria-pressed', String(state.parallel))
    $('tracks').lastElementChild.textContent = state.parallel ? 'Merge' : 'Tracks'
    $('tracks').title = state.parallel
      ? 'Show one timeline with matching observations grouped'
      : 'Show separate editor and filesystem observations'
    $('tracks').setAttribute('aria-label', $('tracks').title)
    $('legend').replaceChildren()
    const labels = new Set()
    for (const kind of new Set(state.list.map((e) => e[2]))) labels.add(colorKey(kind))
    for (const [name, key] of [
      ['Typed / edit', 'blue'],
      ['Paste', 'purple'],
      ['Save / create', 'green'],
      ['Delete', 'red'],
      ['Undo / redo', 'yellow'],
      ['Other changes', 'orange'],
    ]) {
      if (!labels.has(key)) continue
      const c = document.createElement('span'),
        dot = document.createElement('b')
      c.className = 'chip'
      dot.className = 'dot'
      dot.style.background = 'var(--' + key + ')'
      c.append(dot, name)
      $('legend').append(c)
    }
    $('legend').hidden = state.parallel
    $('trackLabels').replaceChildren(
      ...names.map((name) => {
        const d = document.createElement('div')
        d.textContent = name
        return d
      })
    )
    draw()
  }
  function noteSummary(i) {
    const notes = state.notesAt.get(i)
    return notes?.length
      ? ' · Note · ' + notes[0].title + (notes.length > 1 ? ' +' + (notes.length - 1) : '')
      : ''
  }
  const witnessStyles = {
    anchored: ['green', 'Immutable milestone'],
    commit: ['blue', 'GitHub commit'],
    pending: ['yellow', 'Queued checkpoint'],
    delayed: ['orange', 'Delayed checkpoint'],
    conflict: ['red', 'History conflict'],
  }
  const rank = (kind) => ['commit', 'anchored', 'pending', 'delayed', 'conflict'].indexOf(kind)
  // Hit testing uses the same visible point as drawing, including when
  // several days of events collapse to one pixel on the current scale.
  const witnessPixels = new Map()
  function witnessSummary(i) {
    const group = state.witnessAt.get(i)
    if (!group?.length) return ''
    const summary = group
      .slice(0, 3)
      .map((m) => witnessStyles[m.kind][1] + (m.label ? ' · ' + m.label : ''))
      .join(' · ')
    return ' · ' + summary + (group.length > 3 ? ' · +' + (group.length - 3).toLocaleString() : '')
  }
  function drawWitnessLane(ctx, w, position) {
    const colors = Object.fromEntries(Object.entries(witnessStyles).map(([k, [color]]) => [k, theme(color)]))
    witnessPixels.clear()
    for (const [index, group] of state.witnessAt) {
      const x = Math.round(position(index))
      const kind = group[0].kind
      if (!witnessPixels.has(x) || rank(kind) > rank(witnessPixels.get(x).kind))
        witnessPixels.set(x, { kind, index })
    }
    ctx.fillStyle = colors.commit
    ctx.globalAlpha = 0.2
    ctx.fillRect(6, 7, w - 12, 1)
    ctx.globalAlpha = 1
    for (const [x, { kind }] of [...witnessPixels].sort((a, b) => rank(a[1].kind) - rank(b[1].kind))) {
      ctx.fillStyle = ctx.strokeStyle = colors[kind]
      ctx.lineWidth = 1.6
      ctx.beginPath()
      if (kind === 'conflict') {
        ctx.moveTo(x - 3, 4)
        ctx.lineTo(x + 3, 10)
        ctx.moveTo(x - 3, 10)
        ctx.lineTo(x + 3, 4)
        ctx.stroke()
      } else if (kind === 'anchored' || kind === 'delayed') {
        ctx.moveTo(x, 2)
        ctx.lineTo(x + 5, 7)
        ctx.lineTo(x, 12)
        ctx.lineTo(x - 5, 7)
        ctx.closePath()
        if (kind === 'anchored') ctx.fill()
        else ctx.stroke()
      } else {
        ctx.arc(x, 7, kind === 'pending' ? 3.4 : 2.8, 0, 2 * Math.PI)
        if (kind === 'pending') ctx.stroke()
        else ctx.fill()
      }
    }
  }
  function draw() {
    const n = state.list.length,
      i = state.index
    const row = state.list[i]
    range.value = String(i)
    range.setAttribute(
      'aria-valuetext',
      row ? when(row[0], true) + ' ' + fmt(row[2]) + witnessSummary(i) + noteSummary(i) : 'No history'
    )
    const security = $('securityDashboard')
    security.title = 'Open security dashboard · ' + security.lastElementChild.textContent + witnessSummary(i)
    security.setAttribute('aria-label', security.title)
    $('timestamp').textContent = row ? when(row[0], true) : 'No events'
    $('position').textContent = n ? (i + 1).toLocaleString() + ' / ' + n.toLocaleString() : ''
    $('clearRange').hidden = state.from == null && state.to == null
    for (const [id, at] of [
      ['rangeStart', state.from],
      ['rangeEnd', state.to],
    ]) {
      $(id).setAttribute('aria-pressed', String(at != null))
      $(id).title = at == null ? 'Set ' + $(id).textContent + ' point' : when(at, true)
    }
    if (!redraw) redraw = requestAnimationFrame(paint)
  }
  const layer = document.createElement('canvas')
  let signature = ''
  function paint() {
    redraw = 0
    const lane = state.witnessAt.size ? 14 : 0
    const w = strip.clientWidth,
      height = strip.clientHeight,
      h = height - lane
    if (w <= 12 || h <= 0) return
    const ratio = window.devicePixelRatio || 1
    if (canvas.width !== Math.round(w * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(w * ratio)
      canvas.height = Math.round(height * ratio)
    }
    const ctx = canvas.getContext('2d')
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    ctx.clearRect(0, 0, w, height)
    ctx.translate(0, lane)
    const n = state.list.length
    const position = (i) => 6 + ((w - 12) * x[i]) / (x.at(-1) || 1)
    const tracks = state.parallel ? names.length : 1,
      th = h / tracks
    const palette = ['blue', 'green', 'purple', 'orange'].map(theme)
    const styles = getComputedStyle(document.body)
    const fg = styles.getPropertyValue('--playhead').trim() || '#999'
    for (let lane = 0; lane < tracks; lane++) {
      const center = Math.round((lane + 0.5) * th)
      ctx.globalAlpha = 0.12
      ctx.fillStyle = fg
      ctx.fillRect(0, center, w, 1)
      for (let tick = 6; tick < w; tick += 16) {
        ctx.fillRect(tick, center - 2, 1, 5)
      }
    }
    if (!n) return
    const px = Math.round(position(state.index))
    ctx.globalAlpha = 0.075
    ctx.fillStyle = palette[1]
    ctx.fillRect(0, 0, px, h)
    if (state.from != null || state.to != null) {
      const a = state.from == null ? 0 : position(byTime(state.from)),
        b = state.to == null ? w : position(byTime(state.to))
      ctx.globalAlpha = 0.16
      ctx.fillStyle = palette[0]
      ctx.fillRect(Math.min(a, b), 0, Math.abs(b - a), h)
    }
    // Paint the tracks once per data/layout/theme change. A drag then only
    // moves the markers on top, even on histories with many thousands of events.
    const key = JSON.stringify([
      w,
      h,
      lane,
      ratio,
      palette,
      fg,
      theme('red'),
      theme('yellow'),
      state.parallel,
    ])
    if (signature !== key) {
      layer.width = canvas.width
      layer.height = canvas.height
      const offscreen = layer.getContext('2d')
      offscreen.setTransform(ratio, 0, 0, ratio, 0, 0)
      if (lane) drawWitnessLane(offscreen, w, position)
      offscreen.translate(0, lane)
      const colors = new Map()
      offscreen.globalAlpha = 0.86
      for (let k = 0; k < n; k++) {
        const [, mask, kind, size] = state.list[k],
          px = position(k)
        if (!colors.has(kind)) colors.set(kind, theme(colorKey(kind)))
        for (let t = 0; t < tracks; t++) {
          if (state.parallel && !(mask & (1 << t))) continue
          offscreen.fillStyle = state.parallel ? palette[t] : colors.get(kind)
          const peak = kind === 'save' || kind === 'baseline' || kind === 'create'
          const height = th * (peak ? 0.78 : Math.min(0.68, 0.29 + Math.log2(size + 1) * 0.095))
          const width = n > 400 ? 1.5 : peak ? 5 : 3
          const left = Math.round(px) - width / 2
          const top = t * th + (th - height) / 2
          if (n > 400) offscreen.fillRect(left, top, width, height)
          else {
            offscreen.beginPath()
            offscreen.roundRect(left, top, width, height, width / 2)
            offscreen.fill()
          }
        }
      }
      signature = key
    }
    ctx.globalAlpha = 1
    ctx.drawImage(layer, 0, -lane, w, height)
    for (const b of state.marks) {
      if (b.kind === 'note' || b.time < state.list[0][0] || b.time > state.list.at(-1)[0]) continue
      ctx.fillStyle = theme('yellow')
      const px = position(byTime(b.time))
      ctx.beginPath()
      ctx.moveTo(px - 5, 0)
      ctx.lineTo(px + 5, 0)
      ctx.lineTo(px, 7)
      ctx.fill()
    }
    if (state.compare === 'two' && state.other != null) {
      ctx.fillStyle = palette[2]
      ctx.fillRect(position(state.other) - 1, 0, 2, h)
    }
    ctx.fillStyle = fg
    ctx.fillRect(px - 1, 0, 2, h)
    ctx.beginPath()
    ctx.moveTo(px - 5, 0)
    ctx.lineTo(px + 5, 0)
    ctx.lineTo(px + 5, 5)
    ctx.lineTo(px, 10)
    ctx.lineTo(px - 5, 5)
    ctx.fill()
    // Notes have their own lane at the bottom. Pin them to actual visible
    // positions, never to a nearby timestamp after filtering.
    ctx.fillStyle = palette[2]
    for (const i of state.notesAt.keys()) {
      const at = Math.round(position(i))
      ctx.beginPath()
      ctx.roundRect(at - 5, h - 11, 10, 7, 2)
      ctx.fill()
      ctx.beginPath()
      ctx.moveTo(at - 3, h - 4)
      ctx.lineTo(at + 1, h - 4)
      ctx.lineTo(at - 3, h)
      ctx.fill()
    }
  }
  function seek(i) {
    if (!state.list.length) return
    const next = cap(i, 0, state.list.length - 1)
    if (next !== state.index) {
      state.index = next
      draw()
      onSeek()
    }
  }
  function jump(i) {
    stop()
    onReset()
    seek(i)
  }
  function play(d) {
    if (!state.list.length) return
    if (direction === d) {
      stop()
      return
    }
    stop()
    onReset()
    direction = d
    $('play').firstElementChild.className = 'codicon codicon-debug-pause'
    $('reverse').setAttribute('aria-pressed', String(d === -1))
    const a = state.from != null ? byTime(state.from) : 0
    const b = state.to != null ? byTime(state.to) : state.list.length - 1
    const lo = Math.min(a, b),
      hi = Math.max(a, b)
    if (lo === hi) {
      seek(lo)
      stop()
      return
    }
    if (state.index < lo || state.index > hi || state.index === (d > 0 ? hi : lo)) seek(d > 0 ? lo : hi)
    origin = x[state.index]
    last = performance.now()
    function advance(now) {
      origin += Math.max(0, now - last) * speed() * d
      last = now
      let i = closest(x, origin)
      if (d > 0 && x[i] > origin) i--
      if (d < 0 && x[i] < origin) i++
      seek(cap(i, lo, hi))
      if ((d > 0 && origin >= x[hi]) || (d < 0 && origin <= x[lo])) {
        if (!state.loop) {
          stop()
          return
        }
        origin = x[d > 0 ? lo : hi]
      }
      req = requestAnimationFrame(advance)
    }
    req = requestAnimationFrame(advance)
  }
  function pointer(e) {
    const box = strip.getBoundingClientRect()
    const width = Math.max(1, box.width - 12)
    const pixel = cap(e.clientX - box.left - 6, 0, width)
    let index = closest(x, (pixel / width) * x.at(-1))
    const witness = state.witnessAt.size && e.clientY < box.top + 14
    if (witness) {
      let best = 6
      for (const [at, marker] of witnessPixels) {
        const distance = Math.abs(at - 6 - pixel)
        if (distance < best) {
          best = distance
          index = marker.index
        }
      }
    } else if (e.clientY >= box.bottom - 12) {
      let best = 6
      for (const i of state.notesAt.keys()) {
        const distance = Math.abs((x[i] / (x.at(-1) || 1)) * width - pixel)
        if (distance < best) {
          best = distance
          index = i
        }
      }
    }
    return index
  }
  range.addEventListener('pointerdown', (e) => {
    if (!state.list.length) return
    e.preventDefault()
    range.focus()
    range.setPointerCapture(e.pointerId)
    if (e.shiftKey && state.compare === 'two') {
      state.other = pointer(e)
      draw()
      onSeek()
      return
    }
    drag = true
    jump(pointer(e))
  })
  range.addEventListener('pointermove', (e) => {
    if (!state.list.length) return
    const i = pointer(e),
      v = state.list[i]
    if (drag) seek(i)
    const tip = $('tip')
    tip.hidden = false
    tip.textContent = when(v[0]) + ' · ' + fmt(v[2]) + ' · ' + (i + 1) + witnessSummary(i) + noteSummary(i)
    tip.style.left =
      cap(e.clientX - strip.getBoundingClientRect().left - 70, 0, strip.clientWidth - tip.offsetWidth) + 'px'
  })
  for (const type of ['pointercancel', 'pointerup', 'lostpointercapture', 'pointerleave'])
    range.addEventListener(type, () => {
      if (type !== 'pointerleave') drag = false
      $('tip').hidden = true
    })
  range.addEventListener('input', () => jump(range.valueAsNumber))
  $('first').onclick = () => jump(0)
  $('last').onclick = () => jump(state.list.length - 1)
  $('previous').onclick = () => jump(state.index - 1)
  $('next').onclick = () => jump(state.index + 1)
  $('play').onclick = () => (direction ? stop() : play(1))
  $('reverse').onclick = () => play(-1)
  $('loop').onclick = () => {
    state.loop = !state.loop
    $('loop').setAttribute('aria-pressed', String(state.loop))
  }
  $('speed').onchange = () => {
    last = performance.now()
  }
  $('spacing').onchange = () => {
    state.spacing = $('spacing').value
    refresh()
    onRedraw()
  }
  $('rangeStart').onclick = () => {
    state.from = state.list[state.index]?.[0]
    draw()
  }
  $('rangeEnd').onclick = () => {
    state.to = state.list[state.index]?.[0]
    draw()
  }
  $('clearRange').onclick = () => {
    state.from = state.to = undefined
    draw()
  }
  document.addEventListener('keydown', (e) => {
    if (
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      $('sheet').open ||
      e.target.closest('input:not([type=range]),select,textarea') ||
      (e.key === ' ' && e.target.closest('button')) ||
      state.analytics
    )
      return
    const key = {
      ArrowLeft: 'previous',
      ArrowRight: 'next',
      Home: 'first',
      End: 'last',
      ' ': 'play',
      j: 'reverse',
      k: 'play',
      l: 'play',
      i: 'rangeStart',
      o: 'rangeEnd',
    }[e.key]
    if (key) {
      e.preventDefault()
      if (e.key === 'k') stop()
      else if (e.key === 'l') play(1)
      else $(key).click()
    }
  })
  new ResizeObserver(draw).observe(strip)
  new MutationObserver(draw).observe(document.body, { attributeFilter: ['class'] })
  return { draw, refresh, stop, jump, byTime, playing: () => !!direction }
}
