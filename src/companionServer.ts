import { existsSync, readFileSync } from 'node:fs'
import * as path from 'node:path'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { Session } from './session'
import { timeline, type Frame, type Timeline } from './savedTimeline'
import { attribution, deltaPath } from './companionProfile'
import { checkStore, folderIdentity, readHistory } from './storage'
import { setSecret } from './secure'
import { exportPublication } from './publication'
import { preparePortable } from './portableWriter'
import { verifyPortable } from './portable'
import type { OpenOptions } from './model'

type Request = {
  action: string
  version?: number
  seq?: number
  hash?: string
  note?: string
  from?: number
  to?: number
}
export class Recorder {
  private active?: Session
  private warning = ''
  private version = 0
  private view: Timeline = { seq: 0, anchored: 0, gaps: 0, frames: [] }
  private seen = -1
  private dirty = () => {
    this.version++
  }
  constructor(
    readonly opts: OpenOptions,
    private stamp: string
  ) {}
  private check() {
    if (folderIdentity(this.opts.project!) !== this.stamp) throw Error('The checkout changed. Reopen pavua.')
  }
  private async refresh() {
    const revision = this.version
    if (this.seen !== revision) {
      if (this.active) this.view = await this.active.savedTimeline()
      else if (existsSync(this.opts.directory)) {
        checkStore(this.opts, 'read')
        if (existsSync(path.join(this.opts.directory, 'writer.lock')))
          throw Error('Another session owns this history.')
        this.view = timeline(this.opts)
      } else if (this.seen >= 0 && this.view.seq) throw Error('History is unavailable.')
      this.seen = revision
    }
  }
  async close() {
    const session = this.active
    this.active = undefined
    this.dirty()
    if (session) await session.close()
  }
  private async replay(frame: Frame) {
    if (frame.kind === 'delete') return 'File deleted'
    const text = this.active
      ? await this.active.replay(frame.path, frame.seq)
      : readHistory(this.opts, true, { path: frame.path, through: frame.seq }).result!
    if (text.length > 1024 * 1024 || text.includes('\0')) throw Error('Preview supports text up to 1 MiB.')
    return text
  }
  async run(req: Request) {
    if (req.action === 'stop') await this.close()
    else if (req.action === 'pause') {
      if (!this.active || this.active.paused) throw Error('Recording is not active.')
      this.active.queue({ kind: 'pause', time: Date.now() })
      this.active.paused = true
      this.dirty()
    } else {
      this.check()
      const project = this.opts.project!
      if (req.action === 'start') {
        if (this.active) throw Error('Already recording.')
        this.warning = ''
        const next: Session = new Session(
          this.opts,
          (error) => {
            if (this.active === next) this.active = undefined
            this.warning = error.message
            this.dirty()
          },
          (warning) => {
            this.warning = warning
            this.dirty()
          },
          this.dirty,
          this.dirty
        )
        await next.begin()
        this.active = next
        this.dirty()
      } else if (req.action === 'resume') {
        if (!this.active?.paused) throw Error('Pause before resuming.')
        this.active.paused = false
        this.active.queue({ kind: 'resume', time: Date.now() })
        this.active.queue({ kind: 'gap', time: Date.now(), fields: { reason: 'paused' } })
        this.dirty()
      } else if (req.action === 'verify') {
        const result = this.active ? await this.active.verify(true) : readHistory(this.opts, true)
        return { message: 'Checked ' + result.seq + ' records · checkpoint ' + result.anchored }
      } else if (['frame', 'share', 'delta'].includes(req.action)) {
        await this.refresh()
        const frame = this.view.frames.find((row) => row.seq === req.seq && row.hash === req.hash)
        if (!frame) throw Error('Choose a saved revision first.')
        if (req.action === 'frame') return { text: await this.replay(frame) }
        if (req.action === 'delta')
          return { message: await attribution(project, frame, await this.replay(frame)) }
        if (this.active) throw Error('Stop recording before sharing.')
        if (req.note !== undefined && typeof req.note !== 'string') throw Error('Invalid note.')
        const hidden: [number, number][] = []
        if (req.from !== undefined || req.to !== undefined) {
          if (
            typeof req.from !== 'number' ||
            typeof req.to !== 'number' ||
            !Number.isSafeInteger(req.from) ||
            !Number.isSafeInteger(req.to) ||
            req.from < 1 ||
            req.to < req.from ||
            req.to >= frame.seq
          )
            throw Error('Choose a range before the selected revision.')
          hidden.push([req.from, req.to])
        }
        const proof = exportPublication(
          {
            project,
            directory: this.opts.directory,
            checkpoints: this.opts.checkpoints,
            id: 'companion',
            source: 'vscode',
            label: 'pavua',
          },
          {
            through: frame.seq,
            expectedHash: frame.hash,
            paths: [frame.path],
            hidden,
            notes: req.note?.trim() ? [{ seq: frame.seq, title: 'Note', note: req.note.trim() }] : undefined,
          }
        )
        if (!proof.rows.at(-1)?.disclosure)
          throw Error('This change spans multiple paths. Choose a saved edit at one path.')
        const bytes = preparePortable(Buffer.from(JSON.stringify(proof))).finish()
        await verifyPortable(bytes)
        return Buffer.from(bytes)
      } else if (req.action !== 'status') throw Error('Unknown action.')
    }
    await this.refresh()
    return {
      version: this.seen,
      project: this.opts.project,
      storage: this.opts.directory,
      delta: existsSync(deltaPath()),
      mode: !this.active ? 'stopped' : this.active.paused ? 'paused' : 'recording',
      warning: this.active?.issue || this.warning,
      view: req.version === this.seen ? undefined : this.view,
    }
  }
}

// The browser gets a per-launch capability in a fragment. No project paths,
// cookies or tokens in HTTP URLs. Only the selected checkout is addressable.
export async function serve(recorder: Recorder, assets: string) {
  const token = randomBytes(32).toString('hex')
  let host = '',
    queue = Promise.resolve(),
    closing = false,
    last = Date.now()
  const files = new Map(
    ['/', '/control.js', '/control.css', '/pavua.svg'].map((key, i) => [
      key,
      {
        data: readFileSync(path.join(assets, i ? key.slice(1) : 'index.html')),
        type: ['text/html', 'text/javascript', 'text/css', 'image/svg+xml'][i],
      },
    ])
  )
  const server = createServer(async (req, res) => {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    )
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    const deny = (code = 403) => {
      res.writeHead(code)
      res.end()
    }
    if (!host || req.headers.host !== host || closing) return deny()
    const asset = files.get(req.url || '')
    if (req.method === 'GET' && asset) {
      res.setHeader('Content-Type', asset.type + '; charset=utf-8')
      res.end(asset.data)
      return
    }
    if (
      req.method !== 'POST' ||
      req.url !== '/api' ||
      req.headers.origin !== 'http://' + host ||
      req.headers.authorization !== 'Bearer ' + token ||
      req.headers['content-type'] !== 'application/json'
    )
      return deny()
    let input: Request
    try {
      let size = 0
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        if ((size += chunk.length) > 16384) return deny(413)
        chunks.push(chunk)
      }
      input = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (!input || typeof input.action !== 'string') return deny(400)
    } catch {
      return deny(400)
    }
    if (closing) return deny()
    last = Date.now()
    if (input.action === 'exit') {
      res.end('{}')
      void shutdown()
      return
    }
    queue = queue.then(async () => {
      try {
        const value = await recorder.run(input)
        if (Buffer.isBuffer(value)) {
          res.setHeader('Content-Type', 'application/octet-stream')
          res.end(value)
        } else {
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify(value))
        }
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: (e as Error).message }))
      }
    })
  })
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('Could not open local controls.')
  host = '127.0.0.1:' + address.port
  const watchdog = setInterval(() => {
    if (Date.now() - last > 150000) void shutdown()
  }, 10000)
  async function shutdown() {
    if (closing) return
    closing = true
    clearInterval(watchdog)
    server.close()
    await queue
    try {
      await recorder.close()
    } finally {
      setSecret()
      // Browsers can preconnect without sending a request. Drain the journal
      // first, then release those sockets even if the tab stays open.
      server.closeAllConnections()
    }
  }
  return { url: 'http://' + host + '/#' + token, shutdown }
}
