'use strict'
// Run from the checkout root with node scripts/test-witness-settings.cjs on Windows.
// Exercise the actual service, policy, encrypted profile and queue. All providers are synthetic.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { createHash } = require('node:crypto')
const root = process.cwd()
const { build } = require(path.join(root, 'node_modules/esbuild'))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pavua-settings-'))
const sha = (s) => createHash('sha256').update(s).digest('hex')
const repo = { id: 303, ownerId: 101, private: true, fullName: 'test-user/pavua-witness' }
const token = 'github_pat_' + 'synthetic'.repeat(4)
const uri = (fsPath) => ({ fsPath, scheme: 'file', authority: '', toString: () => fsPath })
const nothing = () => {}
let method, choice, approve, offline, picks, dialogs, calls, oauth
function contact() {
  calls++
  if (offline) throw Error('Simulated provider outage')
}
const mocks = {
  vscode: {
    env: { machineId: 'simulated' },
    workspace: { isTrusted: true },
    ExtensionMode: { Production: 1, Test: 3 },
    StatusBarAlignment: { Left: 1 },
    ThemeColor: class {},
    authentication: {
      async getSession(provider, scopes, options) {
        assert.equal(provider, 'github')
        assert.deepEqual(scopes, ['repo'])
        oauth.push(options)
        return { accessToken: 'synthetic-oauth' }
      },
    },
    window: {
      createStatusBarItem: () => ({ dispose: nothing, show: nothing, hide: nothing }),
      showInformationMessage: async () => undefined,
      async showQuickPick(items) {
        picks++
        return items.find((x) => x.method === choice)
      },
      async showInputBox(opts) {
        assert.equal(opts.password, true)
        return token
      },
      async showWarningMessage(_, opts, ...items) {
        if (opts?.modal) {
          dialogs.push(items[0])
          if (approve) return items[0]
        }
      },
    },
  },
  github: {
    GitHubLimitError: class extends Error {},
    GitHubApi: class {
      constructor(value) {
        assert.equal(value, method === 'token' ? token : 'synthetic-oauth')
      }
      async signedInOwner() {
        return { id: 101, login: 'test-user' }
      }
      async resolve(name) {
        assert.equal(name, repo.fullName)
        return repo
      }
      async requireImmutable(r) {
        assert.deepEqual(r, repo)
      }
      async writeCheckpoint() {
        contact()
        return 'created'
      }
      async publish(_, tag) {
        contact()
        this.proof = {
          repo,
          tag,
          releaseId: 1,
          publishedAt: new Date().toISOString(),
          url: 'https://example.invalid/',
        }
        return this.proof
      }
      async verify(_, tag) {
        contact()
        assert.equal(this.proof.tag, tag)
        return this.proof
      }
      async attestation(w) {
        contact()
        return JSON.stringify({ synthetic: true, tag: w.tag })
      }
    },
  },
  time: {
    async stampFreeTSA(hash, active) {
      assert.ok(active())
      assert.match(hash, /^[a-f0-9]{64}$/)
      contact()
      return { response: Buffer.from('synthetic').toString('base64'), nonce: 'ab'.repeat(16) }
    },
  },
}
async function bundle() {
  const outfile = path.join(dir, 'service.cjs')
  globalThis.__pavuaTest = mocks
  await build({
    stdin: {
      contents:
        "export {WitnessService} from './src/witnessService';export {unlockProfile} from './src/profileKeys';export {setSecret} from './src/secure'",
      resolveDir: root,
      loader: 'ts',
    },
    platform: 'node',
    target: 'node22',
    bundle: true,
    format: 'cjs',
    outfile,
    plugins: [
      {
        name: 'synthetic-providers',
        setup(b) {
          for (const [filter, id] of [
            [/^vscode$/, 'vscode'],
            [/^\.\/githubApi$/, 'github'],
            [/^\.\/timeClient$/, 'time'],
          ])
            b.onResolve({ filter }, () => ({ path: id, namespace: 'test' }))
          b.onLoad({ filter: /.*/, namespace: 'test' }, (s) => ({
            contents: 'module.exports=globalThis.__pavuaTest.' + s.path,
          }))
        },
      },
    ],
  })
  assert.doesNotMatch(fs.readFileSync(outfile, 'utf8'), /api\.github\.com|freetsa\.org\/tsr/)
  globalThis.fetch = require('node:net').Socket.prototype.connect = () => assert.fail('Unexpected network')
  return require(outfile)
}
async function run(app) {
  choice = method
  approve = offline = false
  calls = picks = 0
  dialogs = []
  oauth = []
  const profile = path.join(dir, method)
  const folders = ['A', 'B', 'C', 'D', 'E'].map((name) => {
    const p = path.join(dir, method + name)
    fs.mkdirSync(p)
    return { name, uri: uri(p) }
  })
  const [a, b, c, d, e] = folders
  mocks.vscode.workspace.workspaceFolders = folders
  const states = new Map(),
    secrets = new Map()
  const context = {
    subscriptions: [],
    globalStorageUri: uri(profile),
    extensionMode: 1,
    secrets: {
      get: async (k) => secrets.get(k),
      store: async (k, v) => secrets.set(k, v),
      delete: async (k) => secrets.delete(k),
    },
    globalState: { get: (k, v) => states.get(k) ?? v, update: async (k, v) => states.set(k, v) },
  }
  const make = () =>
    new app.WitnessService(context, {
      current: nothing,
      location: (f) => ({ directory: path.join(f.uri.fsPath, 'history') }),
      refresh: nothing,
    })
  let svc
  async function restart() {
    if (svc) await svc.shutdown()
    app.setSecret()
    await app.unlockProfile(context)
    svc = make()
  }
  const project = (f) => svc.projects.get(f.uri.toString())
  const view = (f) => svc.view(project(f))
  const send = (f, seq = 1) =>
    svc.accept(f, {
      journalId: sha(f.name),
      seq,
      receipt: sha(f.name + seq),
      reason: seq === 1 ? 'start' : 'stop',
      edits: 1,
    })
  const settle = async (f) => {
    const p = project(f)
    await Promise.allSettled([p.task, p.timing])
  }
  try {
    await restart()
    await svc.prepare(a, false)
    assert.equal(picks, 0)
    await svc.prepare(a, true) // cancel scope confirmation
    assert.equal(view(a).enabled, false)
    assert.ok(![...secrets.values()].includes(token))
    assert.equal(calls, 0)
    choice = 'local'
    await svc.prepare(b, true)
    assert.equal(view(b).optedOut, true)
    choice = method
    approve = true
    await Promise.all([svc.prepare(c, true), svc.prepare(d, true)])
    assert.deepEqual(dialogs, ['Authorize defaults', 'Authorize defaults'])
    assert.equal(view(c).enabled, true)
    assert.equal(view(d).enabled, true)
    assert.ok(!JSON.stringify([...states]).includes(token))
    const approved = picks
    offline = true
    send(c)
    await settle(c)
    assert.equal(view(c).queued, 1)
    assert.equal(view(c).state, 'offline')
    await restart()
    offline = false
    const before = calls
    await svc.prepare(c, false)
    svc.pulse()
    await settle(c)
    await restart()
    assert.equal(calls, before, 'Passive view, timer or shutdown sent a queued checkpoint')
    await svc.prepare(c, true, true)
    await settle(c)
    assert.equal(view(c).queued, 0)
    assert.equal(view(c).state, 'connected', view(c).detail)
    assert.ok(calls >= before + 4, 'Expected both witnesses to receive the new checkpoint')
    if (method === 'token') {
      assert.equal(oauth.length, 0)
      assert.ok([...secrets.values()].includes(token))
    } else {
      assert.equal(oauth.filter((x) => x.createIfNone).length, 2)
      assert.equal(oauth.at(-1).silent, true)
    }
    await svc.prepare(b, true)
    assert.equal(view(b).enabled, false)
    await svc.prepare(e, true)
    assert.equal(view(e).enabled, true)
    assert.equal(picks, approved)
    const other = make()
    try {
      await other.action(e, 'disable')
      const sent = calls
      send(e)
      await settle(e)
      assert.equal(view(e).queued, 0, 'Stale window queued an opted-out event')
      await other.action(c, 'disableDefault')
      send(c, 2)
      await settle(c)
      assert.equal(view(c).queued, 0, 'Stale window ignored profile revocation')
      await restart()
      await svc.prepare(c, true)
      send(c, 3)
      await settle(c)
      assert.equal(view(c).enabled, false)
      assert.equal(view(c).queued, 0)
      assert.equal(calls, sent)
    } finally {
      await other.shutdown()
    }
    await svc.action(c, 'authorizeDefault')
    await svc.prepare(e, true)
    assert.equal(view(e).enabled, false, 'Project opt-out must survive reauthorization')
    await svc.action(e, 'enable')
    assert.equal(view(e).enabled, true)
    assert.equal(picks, approved + 1, 'Re-enable should reuse the profile')
    console.log('PASS witness profile settings · ' + method)
  } finally {
    await svc?.shutdown()
    for (const d of context.subscriptions) d.dispose()
    app.setSecret()
  }
}
async function main() {
  assert.equal(process.platform, 'win32', 'The desktop profile requires Windows')
  Object.assign(process.env, { APPDATA: dir, LOCALAPPDATA: dir, HOME: dir, USERPROFILE: dir })
  delete process.env.PAVUA_EXAMPLE_ROOT
  const app = await bundle()
  for (method of ['token', 'oauth']) await run(app)
}
main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(() => {
    if (path.dirname(dir) === os.tmpdir() && fs.realpathSync.native(dir) === dir)
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
