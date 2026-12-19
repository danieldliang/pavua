import { namespaces } from './compat'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { hash } from './chain'
import { earlierCopy, canonical, isInside, projectId, storeId, type Locations } from './storage'
import type { Report, Source, Store } from './browserModel'
import { findArchive } from './vaultArchive'

export const sources: Source[] = ['vscode', 'watch']
export interface Discovery {
  stores: Store[]
  notices: Report[]
  fingerprint: string
}
export type Home = { local: string; rust: string }
export const titles: Record<Source, string> = {
  vscode: 'Editor',
  watch: 'Filesystem',
}
const epoch = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
function normal(p: string) {
  return path.resolve(p.replace(/^\\\\\?\\(?=[a-z]:\\)/i, ''))
}
export async function realDirectory(dir: string) {
  const physical = await fs.realpath(dir)
  if (canonical(physical) !== canonical(dir) || (await fs.lstat(dir)).isSymbolicLink())
    throw Error('History path resolves through a link. Select its physical location.')
  return physical
}

export async function discover(
  project: string,
  locations: Locations,
  extra: string[],
  homes: Home
): Promise<Discovery> {
  const key = projectId(project).slice(0, 24)
  const roots = new Map<
    string,
    { dir: string; source: Source; home: string; label: string; owner?: string }
  >()
  const notices: Report[] = []
  const stores: Store[] = []
  const fingerprints: string[] = []
  function add(source: Source, dir: string, label: string, owner?: string) {
    const home = source === 'vscode' ? homes.local : homes.rust
    const p = normal(dir)
    if (!roots.get(canonical(p))?.owner) roots.set(canonical(p), { dir: p, source, home, label, owner })
  }
  for (const source of sources)
    for (const space of namespaces) {
      add(source, path.join(project, '.' + space, source), 'Project')
      for (const base of extra) {
        const direct = path.basename(base).toLowerCase()
        if (direct === source) add(source, base, 'Selected')
        if (!sources.includes(direct as Source))
          add(source, path.join(base, space, key, source), 'Selected parent')
      }
      if (source === 'vscode') {
        if (locations.last && path.basename(locations.last).toLowerCase() === 'vscode')
          add(source, locations.last, 'Previous')
        for (const p of [...locations.known, locations.selected])
          if (p) add(source, path.join(p, space, key, source), 'External')
        add(source, path.join(homes.local, space, key, source), 'On this device')
      } else {
        const cfg = path.join(homes.rust, space, 'checkpoints', source, key + '-storage.json')
        try {
          const s = JSON.parse(await fs.readFile(cfg, 'utf8'))
          for (const volume of [s.last, s.preferred])
            if (volume?.parent && volume.id)
              add(source, path.join(volume.parent, space, key, source), 'External', volume.id)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
            const store = {
              source,
              project,
              id: hash(cfg),
              directory: cfg,
              checkpoints: path.dirname(cfg),
              label: 'Storage settings',
            }
            notices.push({ store, count: 0, anchored: 0, issue: 'Cannot read storage preferences' })
          }
        }
      }
    }
  const available: string[] = []
  const missing: Store[] = []
  for (const { dir, source, label, home, owner } of roots.values()) {
    const space =
      namespaces.find(
        (n) =>
          canonical(dir).endsWith('/.' + n + '/' + source) ||
          canonical(dir).endsWith('/' + n + '/' + key + '/' + source)
      ) ?? 'pavua'
    const make = (directory: string, detail: string): Store => ({
      source,
      project,
      directory,
      checkpoints: path.join(home, space, 'checkpoints', source),
      id: hash(canonical(directory)).slice(0, 24),
      label: detail,
    })
    try {
      if (label !== 'Project' && isInside(project, dir)) {
        if (canonical(path.join(project, '.' + space, source)) !== canonical(dir))
          throw Error('External store overlaps this workspace')
      }
      if (source === 'vscode') {
        const pending = earlierCopy(dir)
        if (pending)
          notices.push({
            store: make(dir, 'Interrupted conversion'),
            count: 0,
            anchored: 0,
            issue:
              'Encryption cleanup incomplete. Earlier files may still be readable at ' +
              pending +
              ' · active location ' +
              dir,
          })
      }
      await realDirectory(dir)
      if (source === 'vscode') available.push(dir)
      if (owner) {
        const marker = path.join(dir, 'owner.uuid')
        if ((await fs.lstat(marker)).isSymbolicLink() || (await fs.readFile(marker, 'utf8')) !== owner)
          throw Error('Storage ownership mismatch')
      }
      const list = await fs.readdir(dir, { withFileTypes: true })
      const pointer = list.find((f) => f.name === 'ACTIVE')
      const active = pointer?.isFile() ? (await fs.readFile(path.join(dir, pointer.name), 'utf8')).trim() : ''
      if (pointer && !epoch.test(active)) throw Error('Invalid recovery pointer')
      const dirs = [
        dir,
        ...list
          .filter(
            (f) =>
              f.isDirectory() &&
              (source === 'vscode'
                ? /^damaged-\d+-/.test(f.name) && epoch.test(f.name.replace(/^damaged-\d+-/, ''))
                : epoch.test(f.name))
          )
          .map((f) => path.join(dir, f.name)),
      ]
      for (const folder of dirs) {
        const files = (folder === dir ? list : await fs.readdir(folder, { withFileTypes: true })).filter(
          (f) => /^log-\d{4}-\d\d-\d\d\.jsonl(\.zst)?$/.test(f.name)
        )
        if (!files.length) continue
        const detail =
          active && path.basename(folder) === active
            ? label + ' · recovery'
            : folder !== dir || active
              ? label + ' · previous'
              : label
        const store = make(folder, detail)
        stores.push(store)
        const recent = files
          .map((f) => f.name)
          .sort()
          .at(-1)!
        const info = await fs.lstat(path.join(folder, recent))
        let pin = ''
        const localStore = canonical(dir) === canonical(path.join(project, '.' + space, source))
        const identity =
          path.toNamespacedPath(project).toLowerCase() +
          (localStore ? '' : '\0' + path.toNamespacedPath(dir).toLowerCase())
        const anchor =
          source === 'vscode'
            ? storeId(dir) + '.jsonl' + (folder === dir ? '' : '.' + path.basename(folder))
            : hash(identity) + '-' + (folder === dir ? 'original' : path.basename(folder)) + '.jsonl'
        try {
          const st = await fs.stat(path.join(store.checkpoints, anchor))
          pin = st.size + '@' + st.mtimeMs
        } catch {
          /* reader diagnoses missing checkpoints */
        }
        fingerprints.push([store.id, recent, files.length, info.size, info.mtimeMs, pin].join(':'))
      }
      if (source === 'vscode' && !stores.some((s) => canonical(s.directory) === canonical(dir))) {
        const current = make(dir, label)
        try {
          const pin = await fs.lstat(path.join(current.checkpoints, storeId(dir) + '.jsonl'))
          if (pin.size > 0) throw Error('Journal missing at a previously recorded location.')
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
        }
      }
      if (active && !dirs.some((d) => path.basename(d) === active))
        throw Error('Active recovery history missing')
    } catch (e) {
      const absent = ['ENOENT', 'ENOTDIR', 'ENODEV'].includes((e as NodeJS.ErrnoException).code ?? '')
      if (absent && source === 'vscode') missing.push(make(dir, label))
      if (
        absent &&
        (space !== 'pavua' ||
          label === 'Project' ||
          label === 'Selected parent' ||
          label === 'On this device')
      )
        continue
      notices.push({
        store: make(dir, label),
        count: 0,
        anchored: 0,
        issue: absent ? 'Offline or missing' : (e as Error).message,
      })
    }
  }
  // Prefer the original writer while present. A migrated snapshot is a
  // fallback only when the original is unavailable and all pins still match.
  for (const old of missing) {
    if (stores.some((s) => s.id === old.id)) continue
    try {
      const pin = await fs.lstat(path.join(old.checkpoints, storeId(old.directory) + '.jsonl'))
      if (!pin.isFile() || pin.isSymbolicLink()) throw Error('Invalid device checkpoint.')
      if (!notices.some((n) => n.store.id === old.id))
        notices.push({ store: old, count: 0, anchored: 0, issue: 'Offline or missing' })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        notices.push({ store: old, count: 0, anchored: 0, issue: (e as Error).message })
      continue
    }
    for (const destination of available) {
      try {
        const copy = await findArchive(project, old.checkpoints, destination, old.directory)
        if (!copy) continue
        stores.push(copy.store)
        fingerprints.push([old.id, destination, copy.receipt.head].join(':'))
        const offline = notices.findIndex((n) => n.store.id === old.id && n.issue === 'Offline or missing')
        if (offline >= 0) notices.splice(offline, 1)
        break
      } catch (e) {
        notices.push({ store: old, count: 0, anchored: 0, issue: (e as Error).message })
        break
      }
    }
  }
  return { stores, notices, fingerprint: fingerprints.sort().join('|') + JSON.stringify(notices) }
}
