import * as fs from 'node:fs'
import * as path from 'node:path'
import { execFileSync, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ensureFolder, plain, days } from './chain'
import { readSafe, writeNew, localPath } from './restorePaths'
import {
  folderIdentity,
  canonical,
  initialLocations,
  isInside,
  optionsFor,
  projectId,
  validateBase,
} from './storage'
import { newSecret, parseRecovery, recoveryDocument, setSecret } from './secure'
import { privatePart, namespaces } from './compat'
import { allowedName } from './diskTypes'
import type { OpenOptions } from './model'
import type { Frame } from './savedTimeline'

const windows = () => path.join(process.env.SystemRoot!, 'System32')
const ps = (command: string, input = '') =>
  execFileSync(
    path.join(windows(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      '-NoProfile',
      '-NoLogo',
      '-NonInteractive',
      '-STA',
      '-Command',
      "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);" + command,
    ],
    { input, encoding: 'utf8', windowsHide: true, cwd: windows() }
  ).trim()
export function pickFolder(storage = false) {
  const result = ps(
    "Add-Type -AssemblyName System.Windows.Forms;$d=New-Object Windows.Forms.FolderBrowserDialog;$d.Description='" +
      (storage
        ? 'Choose a separate history folder with at least 2 GiB free'
        : 'Choose the checkout to record in Delta or Zed') +
      "'; if ($d.ShowDialog() -eq 'OK'){[Console]::Write($d.SelectedPath)}"
  )
  if (!result) throw Error('No folder selected.')
  return result
}
export function launch(url: string) {
  // Only a loopback origin and random hexadecimal fragment reach this call.
  if (!/^http:\/\/127\.0\.0\.1:\d+\/#[a-f0-9]{64}$/.test(url)) throw Error('Invalid control address')
  ps("Start-Process -FilePath '" + url + "'")
}
function protect(action: 'Protect' | 'Unprotect', value: string) {
  return ps(
    'Add-Type -AssemblyName System.Security;$x=[Convert]::FromBase64String([Console]::In.ReadToEnd());$b=[Security.Cryptography.ProtectedData]::' +
      action +
      "($x,[Text.Encoding]::UTF8.GetBytes('pavua/companion/profile/v1'),[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Write([Convert]::ToBase64String($b))",
    value
  )
}
function available(parent: string) {
  const info = fs.statfsSync(parent)
  return info.bavail * info.bsize >= 2 * 1024 ** 3
}
const local = () => process.env.LOCALAPPDATA!
export const deltaPath = () => path.join(local(), 'Programs', 'Delta', 'bin', 'delta.exe')
export const home = () => path.join(local(), 'pavua', 'companion')
export async function profile(input: string, storage?: string, restore?: string) {
  if (process.platform !== 'win32') throw Error('The companion requires Windows.')
  const project = localPath(path.resolve(input))
  const root = home()
  if (
    path.parse(project).root === project ||
    project.split(path.sep).some(privatePart) ||
    namespaces.some(
      (n) => isInside(project, path.join(local(), n)) || isInside(path.join(local(), n), project)
    )
  )
    throw Error('Choose one local project folder outside history storage.')
  const stamp = folderIdentity(project)
  for (const p of [path.join(local(), 'pavua'), root]) {
    ensureFolder(p)
    folderIdentity(p)
  }
  const id = projectId(project)
  const location = path.join(root, id + '.json')
  const key = path.join(root, id + '.dpapi')
  const saved = await readSafe(location, 8192)
  let base: string
  if (saved) {
    const savedLocation = JSON.parse(saved.data.toString('utf8'))
    base = validateBase(project, savedLocation.base)
    if (
      folderIdentity(base) !== savedLocation.identity ||
      (storage && canonical(base) !== canonical(storage))
    )
      throw Error('Reconnect the original history location. The saved location has changed.')
  } else {
    const choice = storage || (available(root) ? root : pickFolder(true))
    base = validateBase(project, path.resolve(choice))
    if (!available(base)) throw Error('Choose a history drive with at least 2 GiB free.')
  }
  const opts: OpenOptions = {
    ...optionsFor(
      project,
      path.join(root, 'checkpoints', 'vscode'),
      { ...initialLocations(), selected: base, selectedIdentity: folderIdentity(base) },
      base
    ),
    capture: 'disk',
  }
  if (isInside(opts.directory, project)) throw Error('Choose a checkout outside the recording folder.')
  const wrapped = await readSafe(key, 16384)
  if (wrapped) {
    if (restore) throw Error('A local key already exists. Existing keys cannot be replaced.')
    setSecret(protect('Unprotect', wrapped.data.toString('ascii')))
  } else {
    if (!restore && (saved || fs.existsSync(opts.directory)))
      throw Error('History key missing. Use --restore with the matching recovery key.')
    const recovery = restore ? await readSafe(localPath(path.resolve(restore)), 2048) : null
    if (restore && isInside(project, path.resolve(restore)))
      throw Error('Keep the recovery key outside the checkout.')
    if (restore && !recovery) throw Error('Cannot read the recovery key.')
    const secret = recovery ? parseRecovery(recovery.data.toString()).secret : newSecret()
    recovery?.data.fill(0)
    setSecret(secret)
    if (restore && fs.existsSync(opts.directory) && days(opts.directory).length) {
      const { readHistory } = await import('./storage')
      readHistory(opts, true)
    }
    const data = protect('Protect', secret)
    if (protect('Unprotect', data) !== secret) throw Error('Cannot protect the local history key.')
    await writeNew(key, Buffer.from(data))
  }
  if (!saved) await writeNew(location, Buffer.from(JSON.stringify({ base, identity: folderIdentity(base) })))
  return { opts, stamp }
}
export async function backup(file: string, options: OpenOptions) {
  const target = localPath(path.resolve(file))
  if (
    !target.endsWith('.pavua-key') ||
    isInside(options.project!, target) ||
    isInside(path.dirname(options.directory), target)
  )
    throw Error('Save a new .pavua-key file offline, outside this checkout and history.')
  const bytes = Buffer.from(recoveryDocument())
  try {
    await writeNew(target, bytes)
  } finally {
    bytes.fill(0)
  }
}

// Delta's live attribution is optional and untrusted. It never goes into
// signatures or shares. Retain only counts, never prompts, usernames or links.
export function summarizeDelta(data: unknown, name: string, snapshot: string) {
  const parsed = data as {
    schema_version: number
    path: string
    lines: Array<{ line: number; content: string; edits: Array<{ kind: string }> }>
  }
  const lines = snapshot.replace(/\r\n/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (
    parsed.schema_version !== 2 ||
    parsed.path !== name ||
    !Array.isArray(parsed.lines) ||
    parsed.lines.length !== lines.length ||
    parsed.lines.some(
      (line, i) => line.line !== i + 1 || line.content !== lines[i] || !Array.isArray(line.edits)
    )
  )
    throw Error('Delta returned a different file version. Select the latest saved change.')
  const kinds = new Map([
    ['file_edit', 'File tool'],
    ['terminal', 'Terminal'],
    ['claude_code', 'Claude Code'],
    ['pi', 'Pi'],
    ['acp', 'ACP'],
    ['user', 'User'],
  ])
  const counts = new Map<string, number>()
  for (const line of parsed.lines) {
    const labels = new Set(line.edits.map((e) => kinds.get(e.kind) ?? 'Other'))
    if (!labels.size) labels.add('Unattributed')
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts].map(([label, count]) => label + ' ' + count).join(' · ') || 'Empty file'
}
export async function attribution(project: string, frame: Frame, snapshot: string) {
  const exe = deltaPath()
  plain(exe)
  if (!allowedName(frame.path) || frame.path.includes('\\')) throw Error('Invalid path.')
  const file = localPath(path.join(project, frame.path))
  if (!isInside(project, file)) throw Error('Outside checkout.')
  const current = await readSafe(file, 1024 * 1024)
  if (!current || current.data.toString('utf8') !== snapshot)
    throw Error('Select the current saved version to see Delta attribution.')
  let data
  try {
    const { stdout } = await promisify(execFile)(
      exe,
      ['blame', '--json=v2', '--repository', project, '--', frame.path],
      { windowsHide: true, cwd: windows(), timeout: 15000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }
    )
    data = JSON.parse(stdout)
  } catch {
    throw Error('Delta could not attribute this checkout. Open its Git root and try again.')
  }
  return summarizeDelta(data, frame.path, snapshot)
}
