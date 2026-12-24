// 用途：为签名后的 macOS 核心 ZIP 记录可从本机重建的 Electron 和原生文件字节区间。
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dump, JSON_SCHEMA, load } from 'js-yaml'
import { openPromise } from 'yauzl'

const ArchiveAppPrefix = 'VelarOS ADE.app/'
const ReusablePath = /^Contents\/(?:Frameworks|Resources\/app\.asar\.unpacked)\//u
const MinimumCompressedBytes = 64 * 1024
const MaximumEntries = 128

/** 以已完成签名的 ZIP 为准，记录压缩后字节的实际摘要与位置。 */
export async function readMacCoreUpdateReuse(path) {
  const zip = await openPromise(path, { strictFileNames: true })
  try {
    const entries = []
    for await (const entry of zip.eachEntry()) {
      const type = (entry.externalFileAttributes >>> 16) & constants.S_IFMT
      if (
        !entry.fileName.startsWith(ArchiveAppPrefix) ||
        type !== constants.S_IFREG ||
        ![0, 8].includes(entry.compressionMethod) ||
        entry.compressedSize < MinimumCompressedBytes
      )
        continue
      const relative = entry.fileName.slice(ArchiveAppPrefix.length)
      if (!ReusablePath.test(relative)) continue
      assert(entries.length < MaximumEntries, '核心复用清单超过条目上限')
      const { fileDataStart: start } = await zip.readLocalFileHeaderPromise(entry, {
        minimal: true,
      })
      const hash = createHash('sha256')
      const stream = await zip.openReadStreamPromise(entry, { decodeFileData: false })
      for await (const chunk of stream) hash.update(chunk)
      entries.push({
        path: relative,
        start,
        size: entry.compressedSize,
        sourceSize: entry.uncompressedSize,
        method: entry.compressionMethod,
        sha256: hash.digest('hex'),
      })
    }
    return entries.length ? { version: 1, entries } : undefined
  } finally {
    zip.close()
  }
}

export async function attachMacCoreUpdateReuse(metadataPath) {
  const metadata = load(await readFile(metadataPath, 'utf8'), { schema: JSON_SCHEMA })
  const archives = metadata.files.filter(({ url }) =>
    /^VelarOS-Workbench-[A-Za-z0-9._+-]+\.zip$/u.test(url)
  )
  if (archives.length !== 1) throw new Error('The ADE macOS update must select one native ZIP.')
  const reuse = await readMacCoreUpdateReuse(join(dirname(metadataPath), archives[0].url))
  if (!reuse) return
  const temporary = `${metadataPath}.${randomUUID()}.tmp`
  try {
    metadata.velarosCoreReuse = reuse
    await writeFile(temporary, dump(metadata, { lineWidth: -1, noRefs: true }), { flag: 'wx' })
    await rename(temporary, metadataPath)
  } finally {
    await rm(temporary, { force: true })
  }
}
