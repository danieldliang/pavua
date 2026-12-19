import * as fs from 'node:fs'
import * as path from 'node:path'
import { anchorFile, days, ensureFolder, HASH, hash, inspect, plain, type Snapshot } from './chain'
import type { OpenOptions } from './model'

export interface Locations {
  selected?: string
  selectedIdentity?: string
  automaticFallback: boolean
  known: string[]
  last?: string
}

export const initialLocations = (): Locations => ({ automaticFallback: false, known: [] })
export const canonical = (input: string) =>
  path
    .resolve(input)
    .replaceAll('\\', '/')
    .replace(/^\/\/\?\//, '')
    .toLowerCase()
export const projectId = (project: string) => hash(canonical(fs.realpathSync.native(project)))
export const storeId = (directory: string) => hash(path.resolve(directory).toLowerCase())
export const externalPath = (parent: string, id: string) =>
  path.join(parent, 'naimov', id.slice(0, 24), 'vscode')
export function isInside(parent: string, child: string) {
  const rel = path.relative(parent, child)
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

// Reuse of a drive letter or folder name is not evidence that the same
// device is back. The owner record alone cannot protect a pristine drive.
export function folderIdentity(root: string) {
  const st = fs.lstatSync(root, { bigint: true })
  if (!st.isDirectory() || canonical(fs.realpathSync.native(root)) !== canonical(root))
    throw Error('Choose a physical directory without links.')
  return [st.dev, st.ino, st.birthtimeNs].join('-')
}
export function validateBase(project: string, base: string) {
  if (!path.isAbsolute(base) || /^\\\\/.test(base)) throw Error('Choose an absolute local drive path')
  if (!fs.lstatSync(base).isDirectory())
    throw Error('History parent must be a real directory, without links.')
  const physical = fs.realpathSync.native(base)
  const root = fs.realpathSync.native(project)
  if (canonical(base) !== canonical(physical))
    throw Error('The history parent passes through a link. Select its actual location.')
  if (isInside(root, physical) || isInside(root, externalPath(physical, projectId(project))))
    throw Error('Choose a history parent outside the recorded workspace.')
  return physical
}

export function optionsFor(
  project: string,
  checkpoints: string,
  config: Locations,
  base?: string,
  fallback = false
): OpenOptions {
  const id = projectId(project)
  return {
    project,
    checkpoints,
    requireAnchors: true,
    directory: base ? externalPath(base, id) : path.join(project, '.naimov', 'vscode'),
    storage: {
      kind: fallback ? 'fallback' : base ? 'external' : 'project',
      base,
      baseIdentity:
        base && config.selected && canonical(base) === canonical(config.selected)
          ? config.selectedIdentity
          : undefined,
      projectId: id,
      automaticFallback: config.automaticFallback,
      previousDirectory: config.last,
      requestedDirectory: fallback && config.selected ? externalPath(config.selected, id) : undefined,
    },
  }
}

// Derive the per-user storage root from the same isolated home as device
// checkpoints. Older fixtures may pass a custom checkpoints directory.
export function centralBase(checkpoints: string) {
  const parent = path.dirname(checkpoints)
  return path.basename(parent).toLowerCase() === 'checkpoints' &&
    path.basename(path.dirname(parent)).toLowerCase() === 'naimov'
    ? path.dirname(path.dirname(parent))
    : parent
}

export function centralOptions(project: string, checkpoints: string, config: Locations, fallback = false) {
  const base = validateBase(project, centralBase(checkpoints))
  return optionsFor(project, checkpoints, config, base, fallback)
}

// Config.last is a *store*, while selected/known are *parents*. Never treat
// .../naimov/<key>/vscode as the parent of another store.
export function baseForStore(project: string, directory: string) {
  if (canonical(directory) === canonical(path.join(project, '.naimov', 'vscode'))) return
  const base = path.resolve(directory, '../../..')
  if (
    !path.isAbsolute(directory) ||
    canonical(externalPath(base, projectId(project))) !== canonical(directory)
  )
    throw Error('Unexpected project history directory.')
  return base
}

// An unavailable parent permits a preauthorized fallback. Invalid ownership,
// damaged histories, verification failures and conflicting writers never do.
export function unavailable(base: string) {
  try {
    fs.statSync(base)
    return false
  } catch (err) {
    return ['ENOENT', 'ENODEV', 'EIO', 'EPERM', 'EACCES', 'ENXIO', 'UNKNOWN'].includes(
      (err as NodeJS.ErrnoException).code ?? ''
    )
  }
}
export function missingPreferredBase(base: string, identity?: string) {
  if (unavailable(base)) return true
  if (!identity) return false
  try {
    return folderIdentity(base) !== identity
  } catch {
    return true
  }
}
export function activeOptions(project: string, checkpoints: string, config: Locations) {
  const { selected } = config
  if (!selected) return centralOptions(project, checkpoints, config)
  if (unavailable(selected)) {
    if (!config.automaticFallback)
      throw Error('History drive is unavailable. Fallback is disabled. Reconnect it or choose local storage.')
    return centralOptions(project, checkpoints, config, true)
  }
  validateBase(project, selected)
  if (config.selectedIdentity && folderIdentity(selected) !== config.selectedIdentity) {
    if (config.automaticFallback) return centralOptions(project, checkpoints, config, true)
    throw Error(
      'The selected history folder was replaced. Reconnect the original drive or choose a location again.'
    )
  }
  return optionsFor(project, checkpoints, config, selected)
}

// A power cut during an explicitly requested conversion can leave a named
// earlier directory. Never initialize a replacement or hide that copy.
export function earlierCopy(root: string) {
  if (path.basename(root) !== 'vscode') return
  const parent = path.dirname(root)
  if (!fs.lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return
  const earlier = fs.readdirSync(parent).find((name) => /^vscode\.earlier-[\da-f-]{36}$/i.test(name))
  if (earlier) return path.join(parent, earlier)
}
export function checkStore(options: OpenOptions, mode: 'read' | 'start') {
  if (mode === 'start') {
    const pending = earlierCopy(options.directory)
    if (pending)
      throw Error(
        'Interrupted encryption. Preserve the earlier copy at ' +
          pending +
          ' and check the expected location ' +
          options.directory +
          ' before recording.'
      )
  }
  const plan = options.storage
  if (!plan) return
  const root = options.project!
  const id = projectId(root)
  if (plan.projectId !== id) throw Error('Project identity changed.')
  const external = plan.base
  if (external && plan.baseIdentity && folderIdentity(external) !== plan.baseIdentity)
    throw Error('The selected history folder was replaced. Reconnect the original drive.')
  const expected = external
    ? externalPath(validateBase(root, external), id)
    : path.join(root, '.naimov', 'vscode')
  if (canonical(expected) !== canonical(options.directory)) throw Error('Unexpected history directory.')
  const components = external
    ? [path.join(external, 'naimov'), path.dirname(expected), expected]
    : [path.dirname(expected), expected]
  for (const folder of components) {
    if (mode === 'start') ensureFolder(folder)
    else if (!fs.lstatSync(folder).isDirectory()) throw Error('Linked history component ' + folder)
  }
  if (!external) {
    if (
      !days(expected).length &&
      fs.readdirSync(expected).some((name) => !['writer.lock', 'tool.log', 'private.v1'].includes(name))
    )
      throw Error(
        'Refusing unrecognized or incomplete project history. Check the existing files before resuming.'
      )
    return
  }
  const owner = path.join(expected, 'owner.json')
  const binding = { v: 1, tool: 'vscode', project: id, store: storeId(expected) }
  if (fs.existsSync(owner)) {
    plain(owner)
    const found = JSON.parse(fs.readFileSync(owner, 'utf8'))
    if (
      found?.v !== 1 ||
      found?.tool !== 'vscode' ||
      found?.project !== binding.project ||
      found?.store !== binding.store
    )
      throw Error('History belongs to a different project or store. No files were changed.')
  } else {
    if (mode === 'read' || fs.readdirSync(expected).length || fs.existsSync(anchorFile(options)))
      throw Error('Refusing unowned or previously used external history. Reconnect the correct drive.')
    fs.writeFileSync(owner, JSON.stringify(binding) + '\n', { flag: 'wx', flush: true })
  }
}

export function transition(options: OpenOptions) {
  const plan = options.storage
  if (!plan) return
  const here = storeId(options.directory)
  const fields: Record<string, unknown> = { location: plan.kind, store_id: here, project_id: plan.projectId }
  if (plan.requestedDirectory) fields.requested_store = storeId(plan.requestedDirectory)
  if (plan.previousDirectory && storeId(plan.previousDirectory) !== here) {
    const previous = storeId(plan.previousDirectory)
    const anchor = path.join(options.checkpoints, previous + '.jsonl')
    plain(anchor)
    const tail = fs.readFileSync(anchor, 'utf8').trimEnd().split('\n').at(-1)
    const value = tail && JSON.parse(tail)
    if (!value || !HASH.test(value.hash) || !Number.isSafeInteger(value.seq))
      throw Error('Invalid previous storage checkpoint.')
    fields.previous_store = previous
    fields.previous_seq = value.seq
    fields.previous_head = value.hash
  }
  return fields
}

export function readHistory(options: OpenOptions, full: boolean, target?: Snapshot) {
  checkStore(options, 'read')
  if (fs.existsSync(path.join(options.directory, 'writer.lock')))
    throw Error('This store has a writer lock. Verify from its active session.')
  if (!days(options.directory).length) throw Error('No recorded history here.')
  return inspect({ ...options, requireAnchors: true }, full, target)
}
