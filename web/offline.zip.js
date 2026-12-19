// Deliberately limited to classic ZIPs. Verify the directory and every local
// header up front. Read payloads only on request, without extracting to disk.
const MiB = 1024 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const crcTable = Uint32Array.from({ length: 256 }, (_, c) => {
  for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
  return c
})

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]
  return (crc ^ 0xffffffff) >>> 0
}

class ZipError extends Error {}
function check(ok, why = 'Malformed or unsupported ZIP.') {
  if (!ok) throw new ZipError(why + ' Select the original project folder or a standard unencrypted ZIP.')
}
async function bytes(blob, start, size) {
  check(start >= 0 && size >= 0 && start + size <= blob.size)
  const result = new Uint8Array(await blob.slice(start, start + size).arrayBuffer())
  check(result.length === size)
  return result
}
function reader(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  return {
    u16: (at) => view.getUint16(at, true),
    u32: (at) => view.getUint32(at, true),
  }
}

// Reject alternate names, encryption, Unix link metadata and ZIP64 extensions.
// Timestamps and other non-path metadata need not be interpreted.
function extras(data) {
  const { u16 } = reader(data)
  for (let off = 0; off < data.length;) {
    check(off + 4 <= data.length)
    check(![1, 0x7075, 0x756e, 0x9901].includes(u16(off)))
    off += 4 + u16(off + 2)
    check(off <= data.length)
  }
}
function safeName(raw, flags) {
  check(raw.length && raw.length <= 4096)
  check(flags & 0x800 || raw.every((b) => b < 128), 'ZIP names must use UTF-8.')
  const name = utf8.decode(raw)
  const path = name.endsWith('/') ? name.slice(0, -1) : name
  check(
    !/[\0-\x1f\x7f\\:*?"<>|]/u.test(path) && path.split('/').every((part) => part && !/[. ]$/u.test(part)),
    'Unsafe ZIP path.'
  )
  return path
}

async function contents(blob, entry) {
  const { method, size, packed, crc, start } = entry
  check(size <= 16 * MiB && packed <= 32 * MiB, 'This ZIP entry exceeds the comparison limit.')
  try {
    const data = await bytes(blob, start, packed)
    let output = data
    if (method === 8) {
      // Bound even a single native decode operation if the declared size lies.
      let offset = 0
      const input = new ReadableStream({
        pull(controller) {
          if (offset === data.length) return controller.close()
          const next = Math.min(offset + 8192, data.length)
          controller.enqueue(data.subarray(offset, next))
          offset = next
        },
      })
      const stream = input.pipeThrough(new DecompressionStream('deflate-raw'))
      output = new Uint8Array(size)
      let used = 0
      await stream.pipeTo(
        new WritableStream({
          write(chunk) {
            check(used + chunk.length <= size, 'ZIP entry exceeds its declared size.')
            output.set(chunk, used)
            used += chunk.length
          },
        })
      )
      check(used === size, 'Incorrect ZIP entry size.')
    }
    check(crc32(output) === crc, 'ZIP entry failed its checksum.')
    return output
  } catch (e) {
    if (e instanceof ZipError) throw e
    check(false, 'Cannot read this ZIP entry in this browser.')
  }
}

async function local(blob, entry, end) {
  const { offset, name, flags, method, packed, size, crc } = entry
  const { u16, u32 } = reader(await bytes(blob, offset, 30))
  check(u32(0) === 0x04034b50 && u16(6) === flags && u16(8) === method)
  const descriptor = flags & 8
  for (const [at, expected] of [
    [14, crc],
    [18, packed],
    [22, size],
  ])
    check(u32(at) === expected || (descriptor && u32(at) === 0))
  const len = u16(26)
  const extra = u16(28)
  check(len === name.length)
  const start = offset + 30 + len + extra
  const trailer = end - start - packed
  check(descriptor ? trailer === 12 || trailer === 16 : trailer === 0)
  const tail = await bytes(blob, offset + 30, len + extra)
  check(name.every((b, i) => b === tail[i]))
  extras(tail.subarray(len))
  if (descriptor) {
    const desc = reader(await bytes(blob, start + packed, trailer))
    const pos = trailer - 12
    check(!pos || desc.u32(0) === 0x08074b50)
    check(desc.u32(pos) === crc && desc.u32(pos + 4) === packed && desc.u32(pos + 8) === size)
  }
  entry.start = start
}

async function directory(file) {
  check(file instanceof Blob && file.size <= 512 * MiB, 'ZIP files must be at most 512 MiB.')
  const base = Math.max(0, file.size - 65535 - 22)
  const tail = await bytes(file, base, file.size - base)
  const footer = reader(tail)
  let end = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (footer.u32(i) !== 0x06054b50 || i + 22 + footer.u16(i + 20) !== tail.length) continue
    check(end === -1)
    end = i
  }
  check(end >= 0 && footer.u32(end + 4) === 0)
  const count = footer.u16(end + 10)
  const length = footer.u32(end + 12)
  const start = footer.u32(end + 16)
  check(footer.u16(end + 8) === count && start + length === base + end)
  check(count <= 10000 && length <= 16 * MiB, 'ZIP directory exceeds the 10,000-entry or 16 MiB limit.')
  const data = await bytes(file, start, length)
  const { u16, u32 } = reader(data)
  const entries = []
  const paths = new Map()
  let at = 0
  let metadata = 0
  for (let i = 0; i < count; i++) {
    check(at + 46 <= data.length && u32(at) === 0x02014b50 && u16(at + 34) === 0)
    const flags = u16(at + 8),
      method = u16(at + 10)
    const crc = u32(at + 16),
      packed = u32(at + 20),
      size = u32(at + 24)
    const len = u16(at + 28),
      extra = u16(at + 30),
      comment = u16(at + 32)
    const attrs = u32(at + 38),
      offset = u32(at + 42)
    check(!(flags & ~0x80e) && (method === 0 || method === 8), 'Encrypted or unsupported ZIP entry.')
    check(method || (packed === size && !(flags & 6)))
    check(size !== 0xffffffff && offset + 30 + packed <= start)
    at += 46
    check(at + len + extra + comment <= data.length)
    const name = data.subarray(at, at + len)
    const path = safeName(name, flags)
    extras(data.subarray(at + len, at + len + extra))
    at += len + extra + comment
    const isDir = name[name.length - 1] === 47
    const type = (attrs >>> 16) & 0xf000
    check(!type || type === (isDir ? 0x4000 : 0x8000), 'Links and special files are unsupported.')
    check(!(attrs & 0x408) && (isDir ? !size && !crc : !(attrs & 16)))
    const key = path.normalize('NFC').toLowerCase() + '/'
    check(!paths.has(key), 'Duplicate or ambiguous ZIP paths.')
    paths.set(key, isDir)
    entries.push({ path, isDir, name, offset, flags, method, packed, size, crc })
    metadata += 30 + name.length
  }
  check(at === length)
  const keys = [...paths.keys()].sort()
  for (let i = 1; i < keys.length; i++)
    check(paths.get(keys[i - 1]) || !keys[i].startsWith(keys[i - 1]), 'Conflicting file and folder in ZIP.')
  entries.sort((a, b) => a.offset - b.offset)
  check((entries[0]?.offset ?? start) === 0)
  const next = (i) => entries[i + 1]?.offset ?? start
  // Count local extra fields and descriptors before issuing any more reads.
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const n = next(i) - e.offset - e.packed - 30 - e.name.length
    check(n >= 0 && (metadata += n) <= 16 * MiB)
  }
  for (let i = 0; i < entries.length; i += 16)
    await Promise.all(entries.slice(i, i + 16).map((e, j) => local(file, e, next(i + j))))
  return entries
    .filter((e) => !e.isDir)
    .map((e) => ({
      path: e.path,
      size: e.size,
      read: () => contents(file, e),
    }))
}
export async function zipEntries(file) {
  try {
    return await directory(file)
  } catch (e) {
    if (e instanceof ZipError) throw e
    check(false, 'Cannot read this ZIP directory.')
  }
}
