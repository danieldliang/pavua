import { previous, keyFile } from './compat'
import * as v from 'vscode'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { atomic, HASH, plain } from './chain'
import { canonical, isInside } from './storage'
import { localPath, readSafe, writeNew } from './restorePaths'
import {
  fingerprint,
  hasSecret,
  newSecret,
  parseRecovery,
  recoveryDocument,
  secretId,
  setSecret,
} from './secure'

const slot = (id: string) => 'pavua.private.v1.' + id
const pointer = (context: v.ExtensionContext) => path.join(context.globalStorageUri.fsPath, 'active-key-v1')
function localProfile(context: v.ExtensionContext) {
  if (!v.workspace.isTrusted || v.env.remoteName || process.platform !== 'win32')
    throw Error('A trusted, local Windows profile is required.')
  // The desktop extension host also exposes a local profile via vscode-userdata.
  if (
    !['file', 'vscode-userdata'].includes(context.globalStorageUri.scheme) ||
    context.globalStorageUri.authority ||
    !path.isAbsolute(context.globalStorageUri.fsPath)
  )
    throw Error('A local profile directory is required.')
}
function physicalProfile(context: v.ExtensionContext) {
  localProfile(context)
  const root = context.globalStorageUri.fsPath
  if (!fs.lstatSync(root).isDirectory() || canonical(fs.realpathSync.native(root)) !== canonical(root))
    throw Error('Profile location must be a physical directory.')
}
function idAt(file: string) {
  plain(file)
  const id = fs.readFileSync(file, 'utf8').trim()
  if (!HASH.test(id)) throw Error('The pavua key identifier is damaged. Restore your offline recovery key.')
  return id
}
async function storeKey(context: v.ExtensionContext, secret: string) {
  const id = secretId(secret)
  const old = await context.secrets.get(slot(id))
  if (old !== undefined && old !== secret)
    throw Error('Could not select this key. The saved credential is inconsistent.')
  if (!old) await context.secrets.store(slot(id), secret)
  if ((await context.secrets.get(slot(id))) !== secret)
    throw Error('VS Code could not save the pavua credential.')
  return id
}

// Only a public fingerprint goes in the profile directory. SecretStorage
// retains each credential separately so restoring another never erases it.
export async function unlockProfile(context: v.ExtensionContext) {
  localProfile(context)
  const file = pointer(context)
  const root = path.dirname(file)
  fs.mkdirSync(root, { recursive: true })
  physicalProfile(context)
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    const prior = path.join(path.dirname(root), previous + '.' + previous + '-vscode', 'active-key-v1')
    if (fs.existsSync(prior)) {
      // Never mint an unrelated identity over a previous profile.
      throw Error('Restore your saved recovery key to finish upgrading.')
    }
    const id = await storeKey(context, newSecret())
    // Concurrent first windows must agree on the winner. Never overwrite
    // another window's identity or silently replace a missing credential.
    physicalProfile(context)
    try {
      fs.writeFileSync(file, id + '\n', { flag: 'wx', flush: true })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  const id = idAt(file)
  const secret = await context.secrets.get(slot(id))
  if (!secret || secretId(secret) !== id)
    throw Error('Unable to unlock pavua. Restore your offline recovery key in this VS Code profile.')
  setSecret(secret)
}
export function assertProfile(context: v.ExtensionContext) {
  physicalProfile(context)
  if (!hasSecret() || idAt(pointer(context)) !== fingerprint())
    throw Error('Profile key changed or unavailable. Reload this window before recording.')
}
function target(uri: v.Uri) {
  if (uri.scheme !== 'file' || !keyFile(uri.fsPath))
    throw Error('Choose a local .pavua-key file.')
  const file = localPath(uri.fsPath)
  if (v.workspace.workspaceFolders?.some((f) => f.uri.scheme === 'file' && isInside(f.uri.fsPath, file)))
    throw Error('Keep the recovery key outside every workspace and separate from your history.')
  return file
}
export async function saveRecovery(context: v.ExtensionContext, uri: v.Uri) {
  assertProfile(context)
  const file = target(uri)
  const data = Buffer.from(recoveryDocument())
  try {
    await writeNew(file, data)
    const saved = await readSafe(file, 2048)
    if (
      !saved ||
      !data.equals(saved.data) ||
      parseRecovery(saved.data.toString()).fingerprint !== fingerprint()
    )
      throw Error('Recovery file verification failed. Keep the original profile.')
    await context.globalState.update('keyBackup.' + fingerprint(), true)
    saved.data.fill(0)
  } finally {
    data.fill(0)
  }
}
export async function readRecovery(uri: v.Uri) {
  const copy = await readSafe(target(uri), 2048)
  if (!copy) throw Error('Missing recovery key file.')
  try {
    return parseRecovery(copy.data.toString('utf8'))
  } finally {
    copy.data.fill(0)
  }
}
const filters = { 'pavua recovery key': ['pavua-key'] }
export function keyCommands(context: v.ExtensionContext, busy: () => boolean) {
  const command = (name: string, fn: () => Promise<void>) =>
    context.subscriptions.push(
      v.commands.registerCommand('pavua.' + name, async () => {
        try {
          physicalProfile(context)
          await fn()
        } catch (e) {
          void v.window.showErrorMessage('pavua · ' + (e as Error).message)
        }
      })
    )
  command('saveRecoveryKey', async () => {
    assertProfile(context)
    if (
      (await v.window.showWarningMessage(
        'Save an unencrypted recovery key?',
        {
          modal: true,
          detail:
            'Anyone with this file can decrypt and sign history under this identity. Choose an offline location separate from your recordings. Keep the key private. Never send it to a recipient.',
        },
        'Choose a new file'
      )) !== 'Choose a new file'
    )
      return
    const uri = await v.window.showSaveDialog({
      title: 'Save recovery key outside all workspaces',
      saveLabel: 'Save offline key',
      filters,
    })
    if (!uri) return
    await saveRecovery(context, uri)
    void v.window.showInformationMessage('pavua · The recovery key was saved and checked. Keep it offline.')
  })
  command('restoreRecoveryKey', async () => {
    if (busy()) throw Error('Stop all recordings before switching keys.')
    const files = await v.window.showOpenDialog({
      title: 'Open a private pavua recovery key',
      canSelectMany: false,
      canSelectFiles: true,
      canSelectFolders: false,
      filters: { 'pavua recovery keys': ['pavua-key', previous + '-key'] },
    })
    if (!files?.length) return
    const key = await readRecovery(files[0])
    if (hasSecret() && key.fingerprint === fingerprint()) {
      void v.window.showInformationMessage('pavua · This recovery key matches the active signing identity.')
      return
    }
    if (
      (await v.window.showWarningMessage(
        'Use this recovery key after reloading VS Code?',
        {
          modal: true,
          detail:
            'Signing fingerprint\n' +
            key.fingerprint +
            '\n\nBack up your current key first. Other saved credentials stay in SecretStorage. This changes the active key for this profile. Reload all pavua windows after switching.',
        },
        'Use recovery key'
      )) !== 'Use recovery key'
    )
      return
    if (busy()) throw Error('Stop recording first.')
    physicalProfile(context)
    await storeKey(context, key.secret)
    if (busy()) throw Error('Stop recording first.')
    physicalProfile(context)
    const file = pointer(context)
    plain(file, true)
    atomic(file, key.fingerprint + '\n')
    await context.globalState.update('keyBackup.' + key.fingerprint, true)
    if (
      (await v.window.showInformationMessage('pavua · Key selected. Reload to use it.', 'Reload window')) ===
      'Reload window'
    )
      await v.commands.executeCommand('workbench.action.reloadWindow')
  })
  command('security', async () => {
    const options = [
      {
        label: 'Save offline recovery key…',
        description:
          hasSecret() && context.globalState.get('keyBackup.' + fingerprint())
            ? 'Previously saved'
            : 'Save before changing profiles',
        cmd: 'saveRecoveryKey',
      },
      {
        label: 'Restore recovery key…',
        description: 'Use your private recovery file',
        cmd: 'restoreRecoveryKey',
      },
      { label: 'Show signing fingerprint', description: 'Safe to send separately', cmd: 'fingerprint' },
      { label: 'Verify shared history…', description: 'Check another person’s export', cmd: 'verifyShare' },
    ]
    const choice = await v.window.showQuickPick(options, {
      title: 'pavua · Encryption and verification',
      placeHolder: hasSecret()
        ? 'Unlocked · AES-256-GCM · Ed25519 software key'
        : 'Locked · restore your recovery key',
    })
    if (!choice) return
    if (choice.cmd !== 'fingerprint') {
      await v.commands.executeCommand('pavua.' + choice.cmd)
      return
    }
    assertProfile(context)
    const id = fingerprint()
    if (
      (await v.window.showInformationMessage(
        'pavua · Public signing fingerprint',
        {
          modal: true,
          detail:
            id +
            '\n\nCompare this public value using a separate trusted channel. Do not share the recovery key.',
        },
        'Copy fingerprint'
      )) === 'Copy fingerprint'
    )
      await v.env.clipboard.writeText(id)
  })
}
export function remindBackup(context: v.ExtensionContext) {
  if (
    context.extensionMode === v.ExtensionMode.Test ||
    !hasSecret() ||
    context.globalState.get('keyBackup.' + fingerprint()) ||
    context.globalState.get('reminded.' + fingerprint())
  )
    return
  void context.globalState.update('reminded.' + fingerprint(), true)
  void v.window
    .showInformationMessage(
      'pavua · New history is encrypted. Save a recovery key now to prevent permanent loss if this profile is lost.',
      'Save recovery key'
    )
    .then((action) => {
      if (action === 'Save recovery key') void v.commands.executeCommand('pavua.saveRecoveryKey')
    })
}
