import { randomUUID } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dump, JSON_SCHEMA, load } from 'js-yaml'
import { readMacCoreUpdateReuse } from '@velaros-ai/host-runtime/macCoreUpdateReuse.mjs'

export async function attachMacCoreUpdateReuse(metadataPath) {
  const metadata = load(await readFile(metadataPath, 'utf8'), { schema: JSON_SCHEMA })
  const archives = metadata.files.filter(({ url }) =>
    /^VelarOS-Workbench-[A-Za-z0-9._+-]+\.zip$/u.test(url)
  )
  if (archives.length !== 1) throw new Error('The ADE macOS update must select one native ZIP.')
  const reuse = await readMacCoreUpdateReuse(
    join(dirname(metadataPath), archives[0].url),
    'VelarOS ADE.app'
  )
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
