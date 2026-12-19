// Scan before materializing untrusted JSON. The grammar and UTF-8 checks
// remain with the native parsers. No regex over historical text or snapshots.
export function parseEvidenceJson(raw: string): unknown {
  const stack: { names?: Set<string>; remaining: number }[] = []
  let containers = 0
  const fail = (): never => {
    throw Error('Ambiguous or excessive share JSON.')
  }
  for (let i = 0; i < raw.length; i++) {
    const current = stack[stack.length - 1]
    const code = raw.charCodeAt(i)
    if (code === 34) {
      const start = i
      while (++i < raw.length) {
        const ch = raw.charCodeAt(i)
        if (ch === 34) break
        if (ch === 92) i++
      }
      if (i >= raw.length || i - start > 24 * 1024 * 1024) fail()
      let end = i + 1
      while (end < raw.length && raw.charCodeAt(end) <= 32) end++
      if (raw.charCodeAt(end) === 58) {
        if (!current?.names || i - start > 128) fail()
        const key = JSON.parse(raw.slice(start, i + 1))
        if (current.names!.has(key)) fail()
        current.names!.add(key)
      }
    } else if (code === 123 || code === 91) {
      if (stack.length >= 16 || ++containers > 300000) fail()
      stack.push(code === 123 ? { names: new Set(), remaining: 32 } : { remaining: 100000 })
    } else if (code === 125 || code === 93) {
      if (!current || (code === 125) !== !!current.names) fail()
      stack.pop()
    } else if (code === 44 && (!current || --current.remaining < 1)) fail()
  }
  if (stack.length) fail()
  try {
    return JSON.parse(raw)
  } catch {
    throw Error('Invalid share JSON.')
  }
}
