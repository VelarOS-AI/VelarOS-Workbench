import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { type FileHandle, lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'
import { promisify } from 'node:util'

import { Log } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { openPromise } from 'yauzl'

import type { CoreUpdateReuseEntry } from './CoreUpdateReuse'

const zipSingleFile = promisify(execFile)
const log = Log.tag('CoreUpdateAssembly')

interface CoreUpdateAssemblyOptions {
  readonly app: string
  readonly entries: readonly CoreUpdateReuseEntry[]
  readonly fetchArtifact: (init: RequestInit) => Promise<Response>
  readonly signal: AbortSignal
  readonly onProgress: (assembledBytes: number) => void
}

interface LocalBytes {
  readonly path: string
  readonly offset: number
}

/** 文件位置由已校验的目录给出，压缩后的字节也必须与目录摘要一致。 */
async function matchLocalBytes(
  app: string,
  entry: CoreUpdateReuseEntry,
  temporaryZip: string,
  signal: AbortSignal
): Promise<LocalBytes | null> {
  const source = join(app, entry.path)
  const info = await lstat(source)
  if (!info.isFile() || info.size !== entry.sourceSize || (await realpath(source)) !== source)
    return null

  const local =
    entry.method === 0
      ? { path: source, offset: 0 }
      : await compressLocalFile(source, temporaryZip, entry, signal)
  if (!local) return null
  const bytes = createReadStream(local.path, {
    start: local.offset,
    end: local.offset + entry.size - 1,
    signal,
  })
  const hash = createHash('sha256')
  for await (const chunk of bytes) hash.update(chunk)
  return hash.digest('hex') === entry.sha256 ? local : null
}

/** macOS 的 electron-builder ZIP 使用系统 Info-ZIP 的等级 7。 */
async function compressLocalFile(
  source: string,
  output: string,
  entry: CoreUpdateReuseEntry,
  signal: AbortSignal
): Promise<LocalBytes | null> {
  await zipSingleFile('/usr/bin/zip', ['-q', '-j', '-7', output, source], {
    env: { ...process.env, ZIPOPT: '' },
    timeout: 60_000,
    signal,
  })
  const zip = await openPromise(output)
  try {
    for await (const member of zip.eachEntry()) {
      if (
        member.compressionMethod !== entry.method ||
        member.compressedSize !== entry.size ||
        member.uncompressedSize !== entry.sourceSize
      )
        return null
      const { fileDataStart } = await zip.readLocalFileHeaderPromise(member, { minimal: true })
      return { path: output, offset: fileDataStart }
    }
    return null
  } finally {
    zip.close()
  }
}

export async function writeUpdateChunk(file: FileHandle, chunk: Uint8Array, offset: number) {
  let written = 0
  while (written < chunk.byteLength) {
    const result = await file.write(chunk, written, chunk.byteLength - written, offset + written)
    if (result.bytesWritten === 0) throw new AppError('UNAVAILABLE', 'Update file write stalled.')
    written += result.bytesWritten
  }
  return offset + written
}

async function appendSpan(
  file: FileHandle,
  stream: Readable,
  start: number,
  end: number,
  options: CoreUpdateAssemblyOptions
) {
  let cursor = start
  for await (const chunk of stream) {
    const bytes = chunk as Buffer
    options.signal.throwIfAborted()
    if (cursor + bytes.byteLength > end)
      throw new AppError('SECURITY', 'Core update segment exceeds its declared size.')
    cursor = await writeUpdateChunk(file, bytes, cursor)
    options.onProgress(cursor)
  }
  if (cursor !== end) throw new AppError('NETWORK', 'Core update segment is incomplete.')
}

async function downloadSpan(
  file: FileHandle,
  start: number,
  end: number,
  size: number,
  options: CoreUpdateAssemblyOptions
) {
  if (start === end) return
  const range = `bytes ${start}-${end - 1}/${size}`
  const response = await options.fetchArtifact({
    headers: { Range: `bytes=${start}-${end - 1}`, 'Accept-Encoding': 'identity' },
    signal: options.signal,
  })
  if (
    response.status !== 206 ||
    response.headers.get('content-range') !== range ||
    !response.body
  ) {
    await response.body?.cancel()
    throw new AppError('UNAVAILABLE', 'The update server did not return the requested byte range.')
  }
  const stream = Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>, {
    signal: options.signal,
  })
  await appendSpan(file, stream, start, end, options)
}

/** 顺序写入同一缓存前缀，暂停后可以从已写入的位置继续。 */
export async function assembleCoreUpdate(
  file: FileHandle,
  partialPath: string,
  start: number,
  size: number,
  options: CoreUpdateAssemblyOptions
): Promise<boolean> {
  const app = await realpath(options.app)
  const temporary = await mkdtemp(join(dirname(partialPath), 'core-reuse-'))
  try {
    let cursor = start
    let reused = false
    for (const entry of options.entries) {
      options.signal.throwIfAborted()
      const end = entry.start + entry.size
      if (end <= cursor) continue
      const temporaryZip = join(temporary, `${entry.start}.zip`)
      const local = await matchLocalBytes(app, entry, temporaryZip, options.signal).catch(
        (error: unknown) => {
          options.signal.throwIfAborted()
          log.debug('本机核心文件无法复用，将下载目标字节', { path: entry.path, error })
          return null
        }
      )
      if (!local) continue
      const copyStart = Math.max(cursor, entry.start)
      await downloadSpan(file, cursor, copyStart, size, options)
      const stream = createReadStream(local.path, {
        start: local.offset + copyStart - entry.start,
        end: local.offset + entry.size - 1,
        signal: options.signal,
      })
      await appendSpan(file, stream, copyStart, end, options)
      cursor = end
      reused = true
    }
    if (reused) await downloadSpan(file, cursor, size, size, options)
    return reused
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
