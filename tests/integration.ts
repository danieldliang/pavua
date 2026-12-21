import { Worker } from 'node:worker_threads'
import { shareTag } from '../src/githubWitness'
import { verifyPublication } from '../src/publication'
import { eligibleNotes, publicNote, readMarkers, type TimelineNote } from '../src/timelineNotes'
import { unlockProfile, readRecovery, saveRecovery } from '../src/profileKeys'
import { hasSecret, fingerprint, workerSecret } from '../src/secure'
import * as v from 'vscode'
import * as path from 'node:path'
import * as fs from 'node:fs'
import * as assert from 'node:assert/strict'
import { zstdCompressSync } from 'node:zlib'
import { inspect, rows, hash } from '../src/chain'
import { commands } from '../src/commands'
import type { Session } from '../src/session'

interface TestApi {
  readonly hasSession: boolean
  readonly status: boolean
  reconnect(): void
  nextCheck: WeakMap<Session, number>
  browser: {
    open(uri: v.Uri): Promise<{
      client: { call<T = any>(method: string, args?: unknown): Promise<T> }
      panel: v.WebviewPanel
      request(method: string, params: any): Promise<any>
      pinKey: string
      testFrames: { path?: string; index: number; count: number; kind: string; seq: number; text?: string }[]
    }>
  }
  sessions: Map<string, Session>
  start(f?: v.WorkspaceFolder): Promise<Session>
  configure(folder: v.WorkspaceFolder, base?: string, automatic?: boolean): Promise<void>
  historyList(): Promise<{ history: Pick<Session, 'options' | 'verify' | 'replay'> }[]>
  pause(s: Session): void
  resume(s: Session): Promise<void>
  stop(s: Session, preserve?: boolean): Promise<void>
  autoStart(f: v.WorkspaceFolder): Promise<void>
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
export async function run() {
  const testDir = process.env.PAVUA_TEST_ROOT!
  const folder = v.workspace.workspaceFolders?.[0]
  assert.ok(testDir && fs.existsSync(path.join(testDir, '.synthetic')))
  assert.equal(
    path.resolve(process.env.LOCALAPPDATA!).toLowerCase(),
    path.join(testDir, 'local').toLowerCase()
  )
  assert.ok(folder && folder.uri.fsPath.toLowerCase() === path.join(testDir, 'sandbox').toLowerCase())
  assert.equal(v.workspace.isTrusted, true)
  const ext = v.extensions.getExtension<TestApi>('pavua.pavua-vscode')
  assert.ok(ext)
  const api = await ext.activate()
  if (process.env.PAVUA_PORTABLE_FIXTURE) {
    const dir = process.env.PAVUA_PORTABLE_FIXTURE
    const file = path.join(dir, 'test.pavua-share')
    const pins = JSON.parse(fs.readFileSync(path.join(dir, 'pins.json'), 'utf8'))
    async function loadShare(expected: unknown) {
      const w = new Worker(path.join(ext!.extensionPath, 'dist', 'shareWorker.js'), {
        workerData: { kind: 'readShare', file, pins: expected },
      })
      try {
        return await new Promise<any>((resolve, reject) => {
          w.once('message', resolve)
          w.once('error', reject)
        })
      } finally {
        await w.terminate()
      }
    }
    const loaded = await loadShare(pins)
    assert.equal(loaded.portable?.report.state, 'verified')
    assert.equal(loaded.portable.events.length, 2)
    assert.ok(loaded.portable.events.every((e: any) => e.github && e.freeTSA))
    const single = await loadShare({})
    assert.equal(single.portable.report.state, 'verified')
    assert.deepEqual(single.portable.report.matched, [])
    assert.equal(single.portable.report.fullName, loaded.portable.report.fullName)
    assert.equal(single.portable.report.ownerId, pins.ownerId)
    assert.equal(single.portable.report.repoId, pins.repoId)
    assert.equal(single.signerPinned, false)
    assert.equal(single.receiptPinned, false)
    assert.equal(single.portable.manifestPinned, false)
    assert.deepEqual(single.portable.events, loaded.portable.events)
    for (const field of ['key', 'receipt', 'manifest']) {
      assert.equal((await loadShare({ [field]: '0'.repeat(64) })).type, 'invalid')
    }
    console.log('PORTABLE verified both providers from one file, rejected each wrong optional value')
  }
  assert.ok(api)
  const context = (api as unknown as { context: v.ExtensionContext }).context
  await unlockProfile(context)
  assert.ok(hasSecret())
  const keyFile = v.Uri.file(path.join(testDir, 'offline.pavua-key'))
  await saveRecovery(context, keyFile)
  const newFile = v.Uri.file(path.join(testDir, 'backup.pavua-key'))
  await saveRecovery(context, newFile)
  assert.deepEqual(await readRecovery(newFile), await readRecovery(keyFile))
  const recovery = await readRecovery(keyFile)
  assert.equal(recovery.fingerprint, fingerprint())
  assert.ok(recovery.secret === workerSecret())
  await assert.rejects(saveRecovery(context, keyFile), /exist/i)
  await assert.rejects(saveRecovery(context, v.Uri.joinPath(folder.uri, 'reject.pavua-key')), /outside/)
  const allCommands = await v.commands.getCommands(false)
  for (const { command } of ext.packageJSON.contributes.commands) {
    assert.ok(allCommands.includes(command), 'Missing command handler for ' + command)
  }
  assert.equal(api.hasSession, false)
  const supported = Object.fromEntries(
    [
      'type',
      'default:type',
      'compositionStart',
      'compositionEnd',
      'compositionType',
      'replacePreviousChar',
      ...Object.values(commands),
    ].map((c) => [c, allCommands.includes(c)])
  )
  assert.equal(typeof zstdCompressSync, 'function')
  assert.equal(hash('abc'), '6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85')
  assert.equal(fs.existsSync(path.join(folder.uri.fsPath, '.pavua')), false)
  const outside = await v.workspace.openTextDocument(v.Uri.file(path.join(testDir, 'outside.txt')))
  const uri = v.Uri.joinPath(folder.uri, 'test Ω.txt')
  const document = await v.workspace.openTextDocument(uri)
  const editor = await v.window.showTextDocument(document)
  const s = await api.start(folder)
  assert.equal(api.hasSession, true)
  try {
    const where = document.positionAt(document.getText().length)
    editor.selection = new v.Selection(where, where)
    await sleep(100)
    await v.commands.executeCommand('type', { text: '!' })
    assert.ok(document.getText().endsWith('!'))
    await v.commands.executeCommand('undo')
    assert.ok(!document.getText().endsWith('!'))
    await v.commands.executeCommand('redo')
    assert.ok(document.getText().endsWith('!'))
    await editor.edit((builder) => {
      builder.insert(new v.Position(0, 0), 'λ')
      builder.replace(new v.Range(0, 2, 0, 3), 'xyz')
    })
    await v.commands.executeCommand('pavua.intent.duplicate_lines_down')
    await sleep(1300)
    await document.save()
    const pre = await s.verify(true)
    assert.ok(pre.count >= 10)
    api.pause(s)
    assert.equal(api.status, false)
    assert.equal(api.hasSession, true, 'Paused sessions can still be stopped')
    await editor.edit((b) => b.insert(new v.Position(0, 0), 'PAUSED-SYNTHETIC'))
    await editor.edit((b) => b.delete(new v.Range(0, 0, 0, 16)))
    await editor.edit((b) => b.insert(new v.Position(0, 0), '🟢'))
    const conflict = v.commands.registerCommand('type', (...args: unknown[]) =>
      v.commands.executeCommand('default:type', ...args)
    )
    try {
      await api.resume(s)
    } finally {
      conflict.dispose()
    }
    api.pause(s)
    await api.resume(s)
    const loose = new v.WorkspaceEdit()
    loose.insert(outside.uri, new v.Position(0, 0), 'UNRELATED-SYNTHETIC')
    assert.ok(await v.workspace.applyEdit(loose))
    await outside.save()
    await editor.edit((b) => b.insert(new v.Position(0, 0), '終'))
    await document.save()
    const actual = document.getText()
    const check = await s.verify(true)
    assert.equal(await s.replay('test Ω.txt', check.seq), actual)
    const renamed = v.Uri.joinPath(folder.uri, 'renamed Ω.txt')
    const rename = new v.WorkspaceEdit()
    rename.renameFile(uri, renamed)
    assert.ok(await v.workspace.applyEdit(rename))
    const fresh = await v.workspace.openTextDocument(renamed)
    await v.window.showTextDocument(fresh)
    const final = await s.verify(true)
    assert.equal(await s.replay('renamed Ω.txt', final.seq), actual)
    const combined = [...rows(s.options.directory)]
    assert.ok(
      combined.some((e) => e.channel === 'watch' && e.path?.data === 'test Ω.txt'),
      'Missing in-process filesystem baseline'
    )
    assert.ok(combined.every((e) => e.hash_algorithm === 'sha256'))
    assert.ok(!fs.existsSync(path.join(folder.uri.fsPath, '.pavua')))
    const events = combined.filter((e) => !e.channel)
    assert.ok(events.some((e) => e.kind === 'edit' && e.intent === 'gap_reconcile'))
    assert.ok(events.some((e) => e.kind === 'edit' && e.intent === 'typed' && e.intent_source === 'command'))
    assert.ok(events.some((e) => e.kind === 'intent_capture_degraded' && e.reason === 'type_in_use'))
    assert.equal(
      events.find((e) => e.kind === 'rename')?.file_id,
      events.find((e) => e.kind === 'baseline')?.file_id
    )
    const documentIds = events.filter((e) => e.path?.data.endsWith('Ω.txt')).map((e) => e.file_id)
    assert.equal(
      new Set(documentIds).size,
      1,
      'rename should keep one file identity through tab and open events'
    )
    const serialized = JSON.stringify(events)
    assert.doesNotMatch(serialized, /UNRELATED-SYNTHETIC|PAUSED-SYNTHETIC|outside\.txt/)
    for (const kind of [
      'open',
      'baseline',
      'edit',
      'save',
      'selection',
      'doc_checkpoint',
      'pause',
      'resume',
      'gap',
      'editor_command',
    ])
      assert.ok(
        events.some((e) => e.kind === kind),
        'missing ' + kind
      )
    for (const intent of ['typed', 'undo', 'redo', 'duplicate_lines_down'])
      assert.ok(
        events.some((e) => e.kind === 'edit' && e.intent === intent),
        'missing ' + intent
      )
    assert.ok(events.some((e) => e.kind === 'edit' && e.hunks?.length === 2))
    assert.ok(events.some((e) => e.kind === 'doc_checkpoint' && e.reason === 'idle'))
    const extra = await api.start()
    try {
      const self = await v.workspace.openTextDocument(
        v.Uri.file(path.join(extra.options.directory, 'last-sequence'))
      )
      assert.ok(self)
      const after = await extra.verify(true)
      const extraEvents = [...rows(extra.options.directory)]
      assert.ok(extraEvents.some((e) => e.path?.data.endsWith('outside.txt')))
      assert.ok(!extraEvents.some((e) => e.path?.data.endsWith('renamed Ω.txt')))
      assert.ok(!extraEvents.some((e) => e.path?.data.endsWith('last-sequence')))
      assert.ok(after.count > 1)
    } finally {
      await api.stop(extra)
      assert.equal(api.hasSession, true, 'Stopping loose history must leave the project running')
    }
    const report = {
      vscode: v.version,
      node: process.version,
      supported,
      zstd: true,
      blake3: true,
      records: final.count,
      intents: events.filter((e) => e.kind === 'edit').map((e) => e.intent),
      verified: true,
    }
    console.log(JSON.stringify(report))
    fs.writeFileSync(path.join(testDir, 'result.json'), JSON.stringify(report, null, 2))
  } finally {
    await api.stop(s)
    assert.equal(api.hasSession, false)
  }
  assert.equal(inspect(s.options, true).lastKind, 'tool_stop')
  await storageAndEditing(api, folder, testDir)
  await browserSmoke(api, folder, testDir)
  await oneButton(api, folder, testDir)
  const sourceKey = 'sources.' + folder.uri.toString()
  await context.globalState.update(sourceKey, 'disk')
  await v.commands.executeCommand('pavua.start')
  try {
    assert.equal(api.sessions.get(folder.uri.toString())?.options.capture, 'disk')
    assert.equal(api.status, false)
    assert.equal(api.hasSession, true, 'Filesystem-only capture must offer Stop')
  } finally {
    await v.commands.executeCommand('pavua.stop')
    await context.globalState.update(sourceKey, undefined)
  }
  assert.equal(api.hasSession, false)
  const afterStop = v.commands.registerCommand('type', (...args: unknown[]) =>
    v.commands.executeCommand('default:type', ...args)
  )
  afterStop.dispose()
}

async function browserSmoke(api: TestApi, folder: v.WorkspaceFolder, root: string) {
  // Include both histories, workspace contents and unsaved edits. The browser
  // may build a disposable index in local app data outside these directories.
  const snapshot = () => {
    const files = new Map<string, string>()
    function visit(dir: string) {
      for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, item.name)
        assert.ok(!item.isSymbolicLink(), 'Unexpected link in disposable fixture')
        files.set(file, item.isFile() ? hash(fs.readFileSync(file)) : '<directory>')
        if (item.isDirectory()) visit(file)
      }
    }
    visit(folder.uri.fsPath)
    visit(path.join(root, 'Demo SSD Ω'))
    const dirty = new Map(
      v.workspace.textDocuments.filter((d) => d.isDirty).map((d) => [d.uri.toString(), hash(d.getText())])
    )
    return { files, dirty }
  }
  assert.equal(api.sessions.size, 0)
  const before = snapshot()
  await v.commands.executeCommand('pavua.browser', folder.uri)
  const tab = await api.browser.open(folder.uri)
  try {
    const deadline = Date.now() + 30_000
    while (!tab.testFrames.length && Date.now() < deadline) {
      assert.equal(api.sessions.size, 0, 'Browsing must not start a recording')
      await sleep(100)
    }
    // The webview sends this only after the history worker, timeline, frame
    // and diff renderer have all finished their first real request.
    const frame = tab.testFrames[0]
    assert.ok(frame, 'The history browser did not present a frame within 30 seconds')
    assert.ok(Number.isSafeInteger(frame.count) && frame.count > 1)
    assert.ok(Number.isSafeInteger(frame.index) && frame.index >= 0 && frame.index < frame.count)
    assert.ok(
      frame.path && ['test Ω.txt', 'renamed Ω.txt', 'inventory.ts', 'shipping.ts'].includes(frame.path)
    )
    assert.equal(api.sessions.size, 0)
    console.log('BROWSER ' + JSON.stringify(frame))
    fs.writeFileSync(path.join(root, 'browser.json'), JSON.stringify(frame, null, 2))
  } finally {
    tab.panel.dispose()
  }
  assert.equal(api.sessions.size, 0)
  assert.deepEqual(snapshot(), before, 'Opening history changed the workspace or a journal')
}

async function storageAndEditing(api: TestApi, folder: v.WorkspaceFolder, root: string) {
  const drive = path.join(root, 'Demo SSD Ω')
  const offline = path.join(root, 'Demo Offline')
  assert.ok(
    path.dirname(drive) === root &&
      path.dirname(offline) === root &&
      fs.existsSync(path.join(root, '.synthetic'))
  )
  // Antivirus and indexing can retain a transient sharing lock on an archive
  // directory on Windows. Retry only these two marked, synthetic test paths.
  const setConnected = async (connected: boolean) => {
    const [from, to] = connected ? [offline, drive] : [drive, offline]
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(from, to)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (!code || !['EPERM', 'EACCES', 'EBUSY'].includes(code) || attempt >= 12) throw error
        await sleep(Math.min(2000, 50 * 2 ** attempt))
      }
    }
  }
  fs.mkdirSync(drive)
  await assert.rejects(api.configure(folder, folder.uri.fsPath), /outside/)
  await api.configure(folder, drive, false)
  await setConnected(false)
  await assert.rejects(api.start(folder), /Fallback is disabled/)
  await setConnected(true)
  await api.configure(folder, drive, true)
  const active = await api.start(folder)
  const extDir = active.options.directory
  assert.equal(active.options.storage?.kind, 'external')
  assert.ok(extDir.toLowerCase().startsWith(drive.toLowerCase() + path.sep))
  const name = 'inventory.ts'
  const uri = v.Uri.joinPath(folder.uri, name)
  fs.writeFileSync(uri.fsPath, '// Shipping inventory\r\n')
  const doc = await v.workspace.openTextDocument(uri)
  const editor = await v.window.showTextDocument(doc, { preview: false })
  const seconds = Number(process.env.PAVUA_SOAK_SECONDS ?? 0)
  const started = Date.now()
  let count = 0,
    changes = 0
  const serviceTimes: number[] = []
  let pasted = ''
  // Only this disposable test host replaces the paste destination. This still
  // runs the extension command and real VS Code document changes, while keeping
  // the user's system clipboard untouched.
  const paste = v.commands.registerCommand('editor.action.clipboardPasteAction', () =>
    editor.edit((b) => b.replace(editor.selection, pasted))
  )
  let actual = ''
  try {
    await assert.rejects(api.configure(folder), /Stop history/)
    do {
      const end = doc.positionAt(doc.getText().length)
      editor.selection = new v.Selection(end, end)
      await sleep(50)
      const declaration = 'export const box' + count + ' = '
      for (const c of declaration) {
        const t = performance.now()
        await v.commands.executeCommand('type', { text: c })
        serviceTimes.push(performance.now() - t)
        if (seconds) await sleep(70 + ((changes++ * 11) % 90))
      }
      pasted = "{ product: 'Ω " + count + "', stock: " + (20 + count) + ' };\r\n'
      await v.commands.executeCommand('pavua.intent.pasted')
      assert.ok(doc.getText().endsWith(declaration + pasted))
      if (count % 3 === 0) {
        await v.commands.executeCommand('undo')
        assert.ok(!doc.getText().endsWith(pasted))
        await v.commands.executeCommand('redo')
        assert.ok(doc.getText().endsWith(pasted))
      }
      if (count % 5 === 0) {
        const begin = new v.Position(0, 3)
        const finish = new v.Position(0, 11)
        editor.selection = new v.Selection(begin, finish)
        await sleep(seconds ? 450 : 30)
        editor.revealRange(new v.Range(begin, finish), v.TextEditorRevealType.AtTop)
      }
      if (count === 0 || count % 10 === 0) {
        api.pause(active)
        await editor.edit((b) => b.insert(new v.Position(0, 0), 'PAUSED-SECRET'))
        await editor.edit((b) => b.delete(new v.Range(0, 0, 0, 13)))
        await editor.edit((b) => b.insert(new v.Position(0, 3), '✔'))
        await api.resume(active)
      }
      if (count % 2 === 0) assert.ok(await doc.save())
      if (count % 4 === 0) {
        if (seconds) await sleep(1450)
        const state = await active.verify(true)
        assert.equal(await active.replay(name, state.seq), doc.getText())
        console.log(
          'SYNTHETIC ' +
            JSON.stringify({
              elapsed: Math.round((Date.now() - started) / 1000),
              cycles: count + 1,
              records: state.count,
            })
        )
      }
      if (seconds) await sleep(360 + ((count * 87) % 700))
      count++
    } while (Date.now() - started < seconds * 1000)
    actual = doc.getText()
    assert.ok(await doc.save())
    const rename = new v.WorkspaceEdit()
    const newUri = v.Uri.joinPath(folder.uri, 'shipping.ts')
    rename.renameFile(uri, newUri)
    assert.ok(await v.workspace.applyEdit(rename))
    const moved = await v.workspace.openTextDocument(newUri)
    await v.window.showTextDocument(moved)
    const state = await active.verify(true)
    assert.equal(await active.replay('shipping.ts', state.seq), actual)
  } finally {
    paste.dispose()
    await api.stop(active)
  }
  const elapsedMs = Date.now() - started
  const events = [...rows(extDir)].filter((e) => !e.channel)
  const changesOnly = events.filter((e) => e.kind === 'edit')
  const pastes = changesOnly.filter((e) => e.intent === 'pasted' && e.intent_source === 'command')
  assert.equal(pastes.length, count)
  assert.ok(events.some((e) => e.kind === 'selection'))
  assert.ok(changesOnly.some((e) => e.intent === 'undo'))
  assert.ok(changesOnly.some((e) => e.intent === 'redo'))
  assert.ok(changesOnly.some((e) => e.intent === 'gap_reconcile'))
  assert.ok(!events.some((e) => e.kind === 'gap' && e.reason === 'mirror_resync'))
  assert.doesNotMatch(JSON.stringify(events), /PAUSED-SECRET/)
  const checkpointed = inspect(active.options, true)
  assert.equal(checkpointed.anchored, checkpointed.seq)
  await setConnected(false)
  const fallback = await api.start(folder)
  assert.equal(fallback.options.storage?.kind, 'fallback')
  await api.stop(fallback)
  const localEvents = [...rows(fallback.options.directory)]
  assert.ok(
    localEvents.some(
      (e) => e.kind === 'storage_start' && e.location === 'fallback' && e.previous_head === checkpointed.head
    )
  )
  assert.ok(localEvents.some((e) => e.kind === 'gap' && e.reason === 'storage_fallback'))
  await setConnected(true)
  const back = await api.start(folder)
  assert.equal(back.options.storage?.kind, 'external')
  await api.stop(back)
  const list = await api.historyList()
  const historical = list.find((it) => it.history.options.directory === extDir)!.history
  assert.ok((await historical.verify(true)).anchored > checkpointed.seq)
  assert.equal(await historical.replay('shipping.ts', checkpointed.seq), actual)
  const owner = path.join(extDir, 'owner.json')
  const binding = fs.readFileSync(owner)
  fs.writeFileSync(owner, '{}')
  await assert.rejects(api.start(folder), /different project or store/)
  fs.writeFileSync(owner, binding)
  // Unplug a synthetic parent while a real worker is open. Its stale drive lock
  // must not prevent the same host from returning after a successful local fallback.
  const live = await api.start(folder)
  await live.verify(true)
  await setConnected(false)
  const until = Date.now() + 20000
  let switched: Session | undefined
  while (!switched && Date.now() < until) {
    await sleep(200)
    switched = [...api.sessions.values()].find((s) => s.options.storage?.kind === 'fallback')
  }
  assert.ok(switched, 'Expected fallback while the worker was active')
  await switched.verify(true)
  // Present an empty, unrelated folder at exactly the registered path.
  fs.mkdirSync(drive)
  try {
    api.reconnect()
    await sleep(100)
    assert.ok(api.nextCheck.has(switched))
    assert.ok([...api.sessions.values()].includes(switched))
    assert.deepEqual(fs.readdirSync(drive), [])
    await switched.verify(true)
  } finally {
    fs.renameSync(drive, path.join(root, 'replacement'))
    api.nextCheck.delete(switched)
  }
  await setConnected(true)
  // A wrong drive at the same location must never interrupt local capture.
  fs.writeFileSync(owner, '{}')
  try {
    api.reconnect()
    await sleep(120)
    assert.ok(api.nextCheck.has(switched))
    assert.ok([...api.sessions.values()].includes(switched))
    await switched.verify(true)
    assert.equal(fs.readFileSync(owner, 'utf8'), '{}')
  } finally {
    fs.writeFileSync(owner, binding)
    api.nextCheck.delete(switched)
  }
  const draft = await v.workspace.openTextDocument(v.Uri.joinPath(folder.uri, 'shipping.ts'))
  const draftBefore = draft.getText()
  api.reconnect()
  const buffering = Date.now() + 10000
  while (!switched.switching && Date.now() < buffering) await sleep(5)
  assert.ok(switched.switching, 'Editor buffer should be active during verified copy')
  const during = new v.WorkspaceEdit()
  during.insert(draft.uri, draft.positionAt(draftBefore.length), '// during migration')
  assert.ok(await v.workspace.applyEdit(during))
  const reconnected = Date.now() + 30000
  let restored: Session | undefined
  while (!restored && Date.now() < reconnected) {
    await sleep(200)
    restored = [...api.sessions.values()].find((s) => s.options.directory === extDir)
  }
  assert.ok(restored, 'Expected automatic reconciliation and return to the original store')
  try {
    assert.equal(restored.options.storage?.kind, 'external')
    await restored.verify(true)
    assert.equal(
      await restored.replay('shipping.ts', Number.MAX_SAFE_INTEGER),
      draftBefore + '// during migration'
    )
    const events = [...rows(restored.options.directory)]
    assert.ok(events.some((e) => e.kind === 'gap' && e.reason === 'storage_switch'))
    assert.ok(
      events.some((e) => e.kind === 'edit' && e.path?.data === 'shipping.ts' && e.observed_at),
      'Edit should have crossed the switch'
    )
    await draft.save()
  } finally {
    await api.stop(restored)
  }
  serviceTimes.sort((a, b) => a - b)
  const report = {
    elapsedMs,
    cycles: count,
    records: events.length,
    edits: changesOnly.length,
    pastes: pastes.length,
    typed: changesOnly.filter((e) => e.intent === 'typed' && e.intent_source === 'command').length,
    typingCommands: serviceTimes.length,
    typingP50ms: +serviceTimes[Math.floor(serviceTimes.length * 0.5)].toFixed(2),
    typingP95ms: +serviceTimes[Math.floor(serviceTimes.length * 0.95)].toFixed(2),
    save: events.filter((e) => e.kind === 'save').length,
    selections: events.filter((e) => e.kind === 'selection').length,
    idleChecks: events.filter((e) => e.kind === 'doc_checkpoint' && e.reason === 'idle').length,
    renames: events.filter((e) => e.kind === 'rename').length,
    replay: true,
    fallback: true,
    reconnected: true,
    liveFallback: true,
    bufferedEdit: true,
    rejectedForeignDrive: true,
  }
  console.log('SESSION ' + JSON.stringify(report))
  fs.writeFileSync(path.join(root, 'session.json'), JSON.stringify(report, null, 2))
}

async function oneButton(api: TestApi, folder: v.WorkspaceFolder, root: string) {
  const id = folder.uri.toString(),
    project = folder.uri.fsPath
  const waitFor = async (predicate: () => boolean, timeout = 20000) => {
    const end = Date.now() + timeout
    while (!predicate() && Date.now() < end) await sleep(10)
    assert.ok(predicate(), 'Timed out waiting for ' + predicate.toString())
  }
  const file = 'live.ts',
    uri = v.Uri.joinPath(folder.uri, file)
  fs.writeFileSync(uri.fsPath, '// live editor')
  const document = await v.workspace.openTextDocument(uri)
  await v.window.showTextDocument(document, { preview: false })
  await v.commands.executeCommand('pavua.start', folder.uri)
  const session = api.sessions.get(id)
  assert.ok(session && session.options.capture === 'both', 'One action must enable both inputs')
  const tab = await api.browser.open(uri)
  assert.equal(api.hasSession, true, 'History focus must not hide Stop')
  const timings: number[] = []
  try {
    await waitFor(() => tab.testFrames.some((f) => f.path === file))
    await sleep(250)
    for (let i = 0; i < 8; i++) {
      const n = tab.testFrames.length
      const start = performance.now()
      const edit = new v.WorkspaceEdit()
      edit.insert(uri, document.positionAt(document.getText().length), String(i))
      assert.ok(await v.workspace.applyEdit(edit))
      await waitFor(
        () =>
          tab.testFrames
            .slice(n)
            .some((f) => f.path === file && f.kind === 'edit' && f.text === document.getText()),
        6500
      )
      timings.push(Math.round(performance.now() - start))
    }
    assert.ok(document.isDirty)
    assert.equal(fs.readFileSync(uri.fsPath, 'utf8'), '// live editor')
    // Bind the share to a real historical frame rather than the dirty file's
    // latest contents. Use the history worker launched by the packaged UI.
    const old = tab.testFrames.find((f) => f.path === file && f.text === '// live editor0123')
    assert.ok(old)
    const index = old.index
    const frame = await tab.client.call('frame', { index, compare: 'disk' })
    assert.equal(frame.event.seq, old.seq)
    const cursor = { index, id: frame.event.id }
    const add = {
      index,
      event: frame.event.id,
      recordHash: frame.event.recordHash,
      title: 'Check the cutoff',
      note: 'A local-only draft.',
    }
    await assert.rejects(tab.request('saveNote', { ...add, recordHash: '0'.repeat(64) }), /changed/)
    const created: TimelineNote[] = await tab.request('saveNote', add)
    assert.equal(created.length, 1)
    const body = 'A reviewed edit.\nThis was the fourth digit.'
    const updated: TimelineNote[] = await tab.request('saveNote', {
      id: created[0].id,
      title: add.title,
      note: body,
      recordHash: '0'.repeat(64),
      seq: 99,
    })
    const selectedNote = updated[0]
    assert.equal(selectedNote.seq, old.seq)
    assert.equal(selectedNote.recordHash, frame.event.recordHash)
    const extra: TimelineNote[] = await tab.request('saveNote', {
      ...add,
      title: 'Personal reminder',
      note: 'NOT-IN-SHARE',
    })
    const raw = (api as unknown as { context: v.ExtensionContext }).context.globalState.get<string>(
      tab.pinKey
    )!
    assert.ok(!raw.includes(add.title) && !raw.includes('NOT-IN-SHARE') && !raw.includes(body))
    assert.deepEqual(readMarkers(raw, tab.pinKey), extra)
    const plan = await tab.client.call('shareOptions', {
      ...cursor,
      noteHashes: extra.map((n) => n.recordHash),
    })
    assert.equal(eligibleNotes(extra, plan.candidates, [file], []).length, 2)
    assert.equal(eligibleNotes(extra, plan.candidates, [file], [[old.seq, old.seq]]).length, 0)
    assert.equal(eligibleNotes(extra, plan.candidates, [], []).length, 0)
    assert.ok(plan.paths.includes(file))
    const prepared = await tab.client.call('prepareShare', {
      ...cursor,
      expectedHash: plan.expectedHash,
      through: plan.through,
      paths: [file],
      hidden: [],
      notes: [publicNote(selectedNote)],
    })
    assert.equal(prepared.noteCount, 1)
    assert.equal(prepared.shareTag, shareTag(prepared.bytes))
    assert.match(prepared.shareTag, /^pavua-v1-[a-f0-9]{64}$/)
    assert.ok((await v.commands.getCommands()).includes('pavua.witnessShare'))
    assert.ok((await v.commands.getCommands()).includes('pavua.setupGitHub'))
    assert.ok(!Buffer.from(prepared.bytes).includes('NOT-IN-SHARE'))
    assert.ok(!Buffer.from(prepared.bytes).includes(selectedNote.recordHash))
    const pins = { key: fingerprint(), receipt: prepared.receipt }
    const earlier = verifyPublication(prepared.bytes, { ...pins, files: { [file]: Buffer.from(old.text!) } })
    assert.equal(earlier.through, old.seq)
    assert.equal(prepared.journalId, earlier.journalId)
    const commands = await v.commands.getCommands()
    for (const name of [
      'enableWitness',
      'disableWitness',
      'witnessDashboard',
      'authorizeDefaultWitness',
      'disableDefaultWitness',
    ])
      assert.ok(commands.includes('pavua.' + name))
    const rowReceipt = JSON.parse(Buffer.from(prepared.bytes).toString('utf8')).rows.at(-1).receipt
    const marked = await tab.client.call('timeline', { pins: [rowReceipt, '0'.repeat(64)] })
    assert.equal(marked.pinPositions.length, 1)
    assert.equal(marked.pinPositions[0][0], rowReceipt)
    assert.ok(marked.list[marked.pinPositions[0][1]])
    assert.deepEqual(await tab.client.call('witnessPositions', { pins: [rowReceipt] }), marked.pinPositions)
    assert.ok(earlier.pinned)
    assert.deepEqual(earlier.notes, [{ seq: old.seq, title: add.title, note: body }])
    assert.throws(
      () =>
        verifyPublication(prepared.bytes, { ...pins, files: { [file]: Buffer.from(document.getText()) } }),
      /differs/
    )
    assert.ok(!Buffer.from(prepared.bytes).includes('shipping.ts'))
    const stored = fs.readdirSync(session.options.directory).filter((n) => n.endsWith('.jsonl'))
    for (const name of stored) {
      const bytes = fs.readFileSync(path.join(session.options.directory, name))
      assert.ok(
        !bytes.includes(file) && !bytes.includes('// live editor') && !bytes.includes(workerSecret()!),
        'Plaintext in secure store'
      )
    }
    assert.ok(await document.save())
    const batch = path.join(project, 'external')
    fs.mkdirSync(batch)
    for (let i = 0; i < 35; i++) fs.writeFileSync(path.join(batch, i + '.ts'), 'export const x = ' + i)
    await waitFor(() => {
      try {
        return (
          new Set(
            [...rows(session.options.directory)]
              .filter((e) => e.channel === 'watch' && e.path?.data.startsWith('external/'))
              .map((e) => e.path?.data)
          ).size === 35
        )
      } catch {
        return false
      }
    })
    await session.verify(true)
    assert.equal(await session.replay('external/28.ts', Number.MAX_SAFE_INTEGER), 'export const x = 28')
    const both = [...rows(session.options.directory)].filter((e) => e.path?.data === file)
    const saved = both.find((e) => e.kind === 'save')
    assert.ok(
      saved?.after && both.some((e) => e.channel === 'watch' && e.after === saved.after),
      'Both observations must cover the saved digest'
    )
    assert.equal(await session.replay(file, Number.MAX_SAFE_INTEGER), document.getText())
  } finally {
    tab.panel.dispose()
    await api.stop(session, true)
  }
  const during = path.join(project, 'while-closed.txt')
  fs.writeFileSync(during, 'changed during downtime')
  await api.autoStart(folder)
  const again = api.sessions.get(id)
  assert.ok(again, 'Reopen must remember an explicitly started project')
  assert.equal(api.hasSession, true, 'Automatic starts must offer Stop')
  await waitFor(() => {
    try {
      return [...rows(again.options.directory)].some(
        (e) => e.channel === 'watch' && e.path?.data === 'while-closed.txt'
      )
    } catch {
      return false
    }
  })
  await v.commands.executeCommand('pavua.stopFolder', folder.uri)
  assert.equal(api.hasSession, false)
  await api.autoStart(folder)
  assert.equal(api.sessions.size, 0, 'Explicit stop must forget auto-start')
  const verify = inspect(again.options, true)
  assert.equal(verify.anchored, verify.seq)
  await v.commands.executeCommand('pavua.storage')
  const report = {
    signedPrefix: true,
    signedNotes: true,
    privateNotesExcluded: true,
    protectedStorage: true,
    rejectedLaterFile: true,
    twoSources: true,
    liveMs: timings,
    externalFiles: 35,
    reopen: true,
    downtime: true,
    explicitStop: true,
    verified: verify.count,
  }
  console.log('UNIFIED ' + JSON.stringify(report))
  fs.writeFileSync(path.join(root, 'unified.json'), JSON.stringify(report))
}
