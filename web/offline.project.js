import { blake3 } from '@noble/hashes/blake3.js'
import { MAX_PUBLICATION_BYTES, MAX_SNAPSHOT_BYTES } from '../src/publication'

// Match the signed Windows journal's case-insensitive path keys. Never resolve
// a path from a share or an archive against the recipient's file system.
const key = (path) => path.toLowerCase()
export const MAX_ENTRIES = 10_000

function validate(path) {
  if (
    typeof path !== 'string' ||
    path.length > 4096 ||
    /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\\:\uD800-\uDFFF]/u.test(path) ||
    path.split('/').some((s) => !s || s === '.' || s === '..' || /[. ]$/.test(s) || s.length > 255)
  )
    throw Error('Use a project with unambiguous relative paths and no control characters.')
}

export function folderEntries(selected) {
  if (!selected.length) throw Error('No files selected. Select the project folder or a ZIP.')
  if (selected.length > MAX_ENTRIES) throw Error('Choose a folder with at most 10,000 files.')
  let root
  return selected.map(({ relative, file }) => {
    const i = relative.indexOf('/')
    if (i < 1 || !(file instanceof File) || relative.slice(relative.lastIndexOf('/') + 1) !== file.name)
      throw Error('Folder paths are unavailable. Choose a ZIP instead.')
    root ??= relative.slice(0, i)
    if (root !== relative.slice(0, i)) throw Error('Select one project folder at a time.')
    return {
      path: relative.slice(i + 1),
      size: file.size,
      read: async () => new Uint8Array(await file.arrayBuffer()),
    }
  })
}

// Only remove an archive wrapper when every regular file is inside it,
// at least one signed path then lines up, and no path matches at the root.
function zipRoot(entries, signed) {
  if (!entries.length) return ''
  const first = entries[0].path
  const root = first.slice(0, first.indexOf('/') + 1)
  if (!root || !entries.every((e) => e.path.startsWith(root))) return ''
  if (entries.some((e) => signed.has(key(e.path)))) return ''
  return entries.some((e) => signed.has(key(e.path.slice(root.length)))) ? root : ''
}

function indexEntries(entries, root) {
  const files = new Map()
  for (const entry of entries) {
    const path = entry.path.slice(root.length)
    const id = key(path)
    if (files.has(id))
      throw Error(
        'Ambiguous paths in this project. Check for duplicate file names, including case differences.'
      )
    files.set(id, entry)
  }
  const keys = Array.from(files.keys(), (path) => path + '/').sort()
  if (keys.some((path, i) => i && path.startsWith(keys[i - 1])))
    throw Error('A project path is both a file and a folder.')
  return files
}

export async function compareProject(expected, entries, source, progress = () => {}) {
  if (!expected.length) throw Error('This share has no disclosed paths to compare.')
  if (entries.length > MAX_ENTRIES) throw Error('Choose a project with at most 10,000 files.')
  let pathBytes = 0
  for (const entry of entries) {
    validate(entry.path)
    pathBytes += entry.path.length
    if (pathBytes > 4 * 1024 * 1024) throw Error('The combined project paths are too long.')
  }
  const signed = new Set(expected.map((f) => key(f.path)))
  if (signed.size !== expected.length) throw Error('The share has ambiguous file paths.')
  const root = source === 'zip' ? zipRoot(entries, signed) : ''
  const remaining = indexEntries(entries, root)
  const counts = { matched: 0, different: 0, missing: 0, extra: 0, unverified: 0, deleted: 0, unexpected: 0 }
  const files = []
  let budget = MAX_PUBLICATION_BYTES
  for (const f of expected) {
    progress(files.length, expected.length)
    const entry = remaining.get(key(f.path))
    remaining.delete(key(f.path))
    let status
    if (f.status === 'deleted') status = entry ? 'unexpected' : 'deleted'
    else if (f.status !== 'verified' || !f.digest) status = 'unverified'
    else if (!entry) status = 'missing'
    else {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_SNAPSHOT_BYTES)
        throw Error('A file to compare exceeds 16 MiB. Check smaller files individually.')
      budget -= entry.size
      if (budget < 0)
        throw Error('Files to compare exceed 96 MiB in total. Check smaller files individually.')
      const bytes = await entry.read()
      if (!(bytes instanceof Uint8Array) || bytes.length !== entry.size)
        throw Error('A file could not be read completely. Select the project again.')
      const digest = Buffer.from(blake3(bytes)).toString('hex')
      status = digest === f.digest ? 'matched' : 'different'
    }
    counts[status]++
    files.push({ path: f.path, status, ...(status === 'unverified' ? { reason: f.status } : {}) })
  }
  const extras = Array.from(remaining.values(), (e) => e.path.slice(root.length)).sort()
  counts.extra = extras.length
  const outcome =
    counts.different || counts.missing || counts.unexpected
      ? 'mismatch'
      : counts.unverified || counts.extra || !counts.matched
        ? 'incomplete'
        : 'matched'
  // The export contains signed paths only. Folder names and unrecognized
  // local paths are for display in this session and stay out of the report.
  return { report: { source, wrapped: !!root, outcome, counts, files }, extras, root }
}

export function addProjectReport(base, report) {
  return {
    ...base,
    projectFiles: report.outcome === 'incomplete' ? 'unchecked' : report.outcome,
    comparisons: report.files
      .filter((f) => f.status === 'matched' || f.status === 'different')
      .map((f) => ({ path: f.path, matches: f.status === 'matched' })),
    projectComparison: report,
  }
}
