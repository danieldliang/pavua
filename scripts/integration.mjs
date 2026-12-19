import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const extension = fileURLToPath(new URL('../', import.meta.url))
const base = path.join(extension, '.test')
fs.mkdirSync(base, { recursive: true })
const root = fs.mkdtempSync(path.join(base, 'code-'))
const sandbox = path.join(root, 'sandbox')
const local = path.join(root, 'local')
for (const dir of [sandbox, local, 'profile', 'extensions', 'roaming', 'temp', 'home'])
  fs.mkdirSync(path.resolve(root, dir))
fs.mkdirSync(path.join(root, 'profile', 'User'), { recursive: true })
fs.writeFileSync(
  path.join(root, 'profile', 'User', 'settings.json'),
  JSON.stringify({
    'chat.disableAIFeatures': true,
    'telemetry.telemetryLevel': 'off',
    'workbench.startupEditor': 'none',
    'git.enabled': false,
    'extensions.autoCheckUpdates': false,
    'extensions.autoUpdate': false,
  })
)
fs.writeFileSync(path.join(root, '.synthetic'), '')
fs.writeFileSync(path.join(sandbox, 'test Ω.txt'), 'hello 🌐')
fs.writeFileSync(path.join(root, 'outside.txt'), 'EXTERNAL')
const executable =
  process.env.NAIMOV_CODE_EXE ??
  path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe')
assert.ok(fs.existsSync(executable), 'Set NAIMOV_CODE_EXE to the path of Code.exe')
const env = {
  ...process.env,
  NAIMOV_TEST_ROOT: root,
  NAIMOV_LOCAL: local,
  LOCALAPPDATA: local,
  APPDATA: path.join(root, 'roaming'),
  TEMP: path.join(root, 'temp'),
  TMP: path.join(root, 'temp'),
  HOME: path.join(root, 'home'),
  USERPROFILE: path.join(root, 'home'),
}
for (const name of Object.keys(env))
  if (/^(VSCODE_|ELECTRON_RUN_AS_NODE|NODE_OPTIONS)/i.test(name)) delete env[name]
const args = [
  '--user-data-dir=' + path.join(root, 'profile'),
  '--extensions-dir=' + path.join(root, 'extensions'),
  '--extensionDevelopmentPath=' + path.resolve(process.argv[2] ?? extension),
  '--extensionTestsPath=' + path.join(extension, 'dist', 'integration.js'),
  '--disable-extensions',
  '--disable-workspace-trust',
  '--disable-telemetry',
  '--disable-updates',
  '--skip-welcome',
  '--skip-release-notes',
  '--disable-gpu',
  '--new-window',
  sandbox,
]
console.log('Testing inside ' + root)
const child = spawn(executable, args, {
  env,
  windowsHide: true,
  stdio: ['ignore', 'inherit', 'inherit'],
  timeout: 120000 + Number(process.env.NAIMOV_SOAK_SECONDS ?? 0) * 1000,
})
const exit = await new Promise((resolve, reject) => {
  child.once('error', reject)
  child.once('exit', resolve)
})
assert.equal(exit, 0, 'VS Code test host failed in ' + root)
console.log(fs.readFileSync(path.join(root, 'result.json'), 'utf8'))
if (process.env.NAIMOV_KEEP_TEST_PROFILE !== '1') {
  assert.ok(
    path.dirname(root) === base &&
      path.basename(root).startsWith('code-') &&
      fs.existsSync(path.join(root, '.synthetic'))
  )
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
}
