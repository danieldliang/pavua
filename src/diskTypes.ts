import { privatePart, keyFile } from './compat'
import type { Activity } from './model'

export type DiskReason = 'startup' | 'change' | 'rescan' | 'resume' | 'shutdown'
export type DiskBatch = { id: string; reason: DiskReason; multiple: boolean }
export type FileStamp = {
  size: number
  mtime_ns: string
  mode: number
  identity?: string
}

export type DiskUpdate =
  | { op: 'inventory'; names: string[]; unreadable: string[]; batch: DiskBatch }
  | { op: 'finish'; batch: DiskBatch }
  | { op: 'chunk'; key: string; bytes: Uint8Array }
  | ({ op: 'file'; path: string; meta: FileStamp; batch: DiskBatch } & (
      { bytes: Uint8Array } | { chunks: string[]; digest: string }
    ))

declare module './model' {
  interface Activity {
    disk?: DiskUpdate
  }
}

export type DiskCommand = 'start' | 'resume' | 'close'
export type ToWatcher =
  { type: 'request'; id: number; command: DiskCommand } | { type: 'ack'; error?: string }
export type FromWatcher =
  | { type: 'reply'; id: number; error?: string }
  | { type: 'items'; items: Activity[] }
  | { type: 'health'; issue?: string }
  | { type: 'failed'; issue: string }

export const CHUNK_SIZE = 1024 * 1024
export const SINGLE_BLOB_LIMIT = 2 * CHUNK_SIZE
export const diskKey = (name: string) => name.toLowerCase()

// Filter before notifying the extension host and again before storage. Windows can
// normalize trailing periods and spaces or redirect a colon to an alternate stream.
export function allowedName(relative: string) {
  return (
    !!relative &&
    !/[\x00-\x1f<>:"\\|?*\uD800-\uDFFF]/u.test(relative) &&
    relative
      .split('/')
      .every(
        (part) =>
          !!part &&
          !/[ .]$/.test(part) &&
          !keyFile(part) && !privatePart(part) &&
          !/^\.(?:git|jj|svn|hg)$/i.test(part) &&
          !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part)
      )
  )
}
