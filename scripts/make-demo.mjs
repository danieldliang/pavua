// Regenerate the built-in viewer example only when intentionally updating public examples.
// Each run uses a fresh ephemeral synthetic identity. No private key is retained.
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
const temp = mkdtempSync(join(tmpdir(), 'pavua-examples-'))
try {
  const file = join(temp, 'fixture.cjs')
  await build({
    entryPoints: ['scripts/demo-source.ts'],
    bundle: true,
    platform: 'node',
    target: 'node22',
    outfile: file,
  })
  execFileSync(process.execPath, [file, resolve('web/example.json')], {
    cwd: temp,
    stdio: 'inherit',
    env: { ...process.env, HOME: temp, USERPROFILE: temp, LOCALAPPDATA: temp, APPDATA: temp },
  })
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 4 })
}
