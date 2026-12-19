import { setSecret } from './secure'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { parentPort, workerData } from 'node:worker_threads'
import { Journal } from './journal'
import { checkStore, readHistory } from './storage'
import { inspect } from './chain'
import type { Answer, Message, OpenOptions, WitnessFeed } from './model'

function inspectReceipts(options: OpenOptions) {
  const stopped = () => {
    checkStore(options, 'read')
    if (lstatSync(join(options.directory, 'writer.lock'), { throwIfNoEntry: false }))
      throw Error('Stop recording before comparing witness histories.')
  }
  stopped()
  const receipts: string[] = []
  // inspect validates each signature, its predecessor, sequence and checkpoint
  // before returning. Never expose partially checked rows to the host.
  const { privacy, seq, receipt } = inspect({ ...options, requireAnchors: true }, false, undefined, (row) => {
    if (row.publication) receipts.push((row.publication as { receipt: string }).receipt)
  })
  stopped()
  if (!privacy || !receipt || receipts.length !== seq - privacy.first + 1 || receipts.at(-1) !== receipt)
    throw Error('A verified, signed history is required to compare witness histories.')
  return { journalId: privacy.journalId, first: privacy.first, receipts }
}

setSecret(workerData?.secret)
let journal: Journal | undefined
const updates: WitnessFeed[] = []
parentPort!.on('message', ({ id, request }: { id: number; request: Message }) => {
  const answer: Answer = { id }
  try {
    if (request.type === 'read' || request.type === 'receipts') {
      if (journal) throw Error('Cannot inspect an unrelated store in the writer.')
      answer.result =
        request.type === 'read'
          ? readHistory(request.options, request.full, request.target)
          : inspectReceipts(request.options)
    } else if (request.type === 'begin') {
      if (journal) throw Error('Duplicate begin')
      journal = new Journal(request.options, undefined, request.witness ? updates : undefined)
    } else {
      if (!journal) throw Error('History writer is closed')
      switch (request.type) {
        case 'tick':
          journal.tick()
          break
        case 'batch':
          journal.write(request.items)
          break
        case 'verify':
          checkStore(journal.options, 'read')
          if (request.timeline) {
            const { timeline } = require('./savedTimeline') as typeof import('./savedTimeline')
            answer.result = timeline(journal.options)
          } else answer.result = inspect(journal.options, request.full, request.target)
          break
        case 'close':
          journal.close()
          journal = undefined
          break
      }
    }
    if (journal?.warning) {
      answer.warning = journal.warning
      journal.warning = undefined
    }
  } catch (e) {
    answer.error = (e as Error).message
    if (journal && request.type !== 'close') {
      try {
        journal.log(answer.error)
      } catch {
        // A failed ownership check also forbids writing diagnostics here.
      }
      if (request.type !== 'verify') {
        try {
          journal.release()
        } catch {
          // A second disconnection during cleanup must not suppress the reply.
          answer.warning = 'Could not release a history lock. Check the drive before resuming.'
        }
        journal = undefined
      }
    } else if (request.type === 'close') journal = undefined
  }
  // A later error in a batch cannot undo an earlier successful flush.
  if (updates.length) answer.witness = updates.splice(0)
  parentPort!.postMessage(answer)
})
