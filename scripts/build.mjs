import { build } from 'esbuild'
import { copyFileSync, readdirSync, writeFileSync, readFileSync } from 'node:fs'

const licenses = [
  '@noble/curves/LICENSE',
  '@peculiar/utils/LICENSE',
  'asn1js/LICENSE',
  'base64-js/LICENSE',
  'buffer/LICENSE',
  'bytestreamjs/LICENSE',
  'ieee754/LICENSE',
  'pkijs/LICENSE',
  'snappyjs/LICENSE',
  '@noble/hashes/LICENSE',
  '@vscode/codicons/LICENSE',
  '@vscode/codicons/LICENSE-CODE',
  'diff/LICENSE',
]
writeFileSync(
  'THIRD_PARTY_NOTICES.txt',
  licenses
    .map(
      (file) =>
        file +
        '\n' +
        readFileSync('node_modules/' + file, 'utf8')
          .replace(/\r\n/g, '\n')
          .replace(/[ \t]+$/gm, '')
          .trim()
    )
    .join('\n\n') + '\n'
)
await build({
  entryPoints: [
    'src/extension.ts',
    'src/worker.ts',
    'src/cli.ts',
    'src/companion.ts',
    'src/historyWorker.ts',
    'src/diskWorker.ts',
    'src/vaultWorker.ts',
    'src/shareWorker.ts',
    ...readdirSync('tests')
      .filter((file) => file.endsWith('.test.ts'))
      .map((file) => 'tests/' + file),
    'tests/integration.ts',
    'tests/benchmark.ts',
    'tests/prefix-benchmark.ts',
  ],
  bundle: true,
  outdir: 'dist',
  entryNames: '[name]',
  external: ['vscode'],
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  logLevel: 'info',
})

await build({
  entryPoints: ['web/view.js'],
  bundle: true,
  platform: 'browser',
  target: 'chrome120',
  outfile: 'dist/view.js',
  logLevel: 'info',
})
for (const name of ['browser.css', 'browser.html']) copyFileSync('web/' + name, 'dist/' + name)
for (const name of ['codicon.css', 'codicon.ttf'])
  copyFileSync('node_modules/@vscode/codicons/dist/' + name, 'dist/' + name)

for (const file of ['control.css', 'control.js', 'index.html'])
  copyFileSync('companion/' + file, 'dist/' + file)
copyFileSync('media/pavua.svg', 'dist/pavua.svg')
