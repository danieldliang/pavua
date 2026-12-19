// All platforms produce a self-contained page and an importable library with a Node CLI.
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const dest = resolve(process.env.PAVUA_READER_DIR || join(root, 'dist'))
mkdirSync(dest, { recursive: true })
const read = (name) => readFileSync(join(root, name), 'utf8').replace(/\r\n?/g, '\n')
const hash = (code) => createHash('sha256').update(code).digest('base64')
const common = {
  absWorkingDir: root,
  bundle: true,
  minify: true,
  write: false,
  charset: 'utf8',
  legalComments: 'eof',
  plugins: [
    {
      name: 'no-recording',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/(?:secure|chain|reader)$/ }, (args) =>
          dirname(args.importer) === join(root, 'src')
            ? { path: join(root, 'web/browserShimSecret.js') }
            : undefined
        )
      },
    },
  ],
}
async function compile(entry, options = {}) {
  const result = await build({
    ...common,
    platform: 'browser',
    target: 'es2022',
    entryPoints: [entry],
    ...options,
  })
  if (result.outputFiles.length !== 1) throw Error('Expected a single verifier bundle.')
  return result.outputFiles[0].text
}
const engine = await compile('src/independent.ts', { platform: 'node', target: 'node22', format: 'cjs' })
writeFileSync(join(dest, 'pavua-verifier.cjs'), engine)
// The CLI uses the same adjacent library as API callers. Bundle argument
// handling and the hash implementation, with no dependency installation at runtime.
const cli = await compile('scripts/verify-cli.mjs', {
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['./pavua-verifier.cjs'],
})
writeFileSync(join(dest, 'pavua-verify.cjs'), cli, { mode: 0o755 })
const browserOptions = {
  alias: { 'node:crypto': join(root, 'web/browserShimCrypto.js') },
  inject: [join(root, 'web/browserShimBuffer.js')],
}
const browserEngine = await compile('src/independent.ts', { ...browserOptions, format: 'esm' })
writeFileSync(join(dest, 'pavua-verifier.mjs'), browserEngine)
const worker = await compile('web/offline.worker.js', browserOptions)
const js = await compile('web/offline.js', {
  define: {
    OFFLINE_WORKER: JSON.stringify(Buffer.from(worker).toString('base64')),
  },
})
const css = read('web/offline.css')
const notices = [read('LICENSE'), read('THIRD_PARTY_NOTICES.txt')]
  .join('\n\n')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
if (/<\/script/i.test(js) || /<\/style/i.test(css)) throw Error('HTML boundary in reader bundle.')
const stamp = join(root, 'SOURCE_COMMIT.txt')
const commit =
  process.env.PAVUA_SOURCE_COMMIT || (existsSync(stamp) ? read('SOURCE_COMMIT.txt').trim() : 'local')
if (!/^(?:local|[a-f0-9]{40})$/.test(commit)) throw Error('Invalid source commit')
const demo = readFileSync(join(root, 'web/example.json')).toString('base64')
const page = read('web/offline.html')
  .replace('__SOURCE_COMMIT__', commit)
  .replace('__DEMO_B64__', demo)
  .replace('__JS_HASH__', hash(js))
  .replace('__CSS_HASH__', hash(css))
  .replace('__CSS__', () => css)
  .replace('__JS__', () => js)
  .replace('__NOTICES__', () => notices)
const html = join(dest, 'Pavua-Verify.html')
writeFileSync(html, page)
console.log(html, statSync(html).size, 'bytes')
