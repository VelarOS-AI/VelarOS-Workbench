// Prepare the same official Python archive consumed by Desktop's offline and Cloud installers.
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { access, copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export function workbenchMedia(value = process.env.VELAROS_WORKBENCH_MEDIA ?? 'pro') {
  if (!['lite', 'pro', 'core'].includes(value)) throw new Error('Invalid ADE packaging media.')
  return value
}

const target = `${process.platform}-${process.arch}`
const maxArchiveSize = 512 * 1024 ** 2
const featureRelativePath = 'features/plugin-archives'

function selectPython(value, nativeTarget) {
  const dependency = value?.plugins?.python
  const artifact = dependency?.platforms?.[nativeTarget]
  if (
    !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(dependency?.version ?? '') ||
    !artifact ||
    artifact.file !== `python-${nativeTarget}-${dependency.version}.tar.gz` ||
    !Number.isSafeInteger(artifact.size) ||
    artifact.size <= 0 ||
    artifact.size > maxArchiveSize ||
    !/^[a-f0-9]{64}$/u.test(artifact.sha256)
  )
    throw new Error(`Official Python Feature is unavailable for ${nativeTarget}.`)
  return { version: dependency.version, artifact }
}

function manifestName(nativeTarget) {
  return `manifest-${nativeTarget}.json`
}

async function assertArchive(path, artifact) {
  const hash = createHash('sha256')
  if ((await stat(path)).size !== artifact.size) throw new Error('Invalid Python Feature size.')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  if (hash.digest('hex') !== artifact.sha256) throw new Error('Invalid Python Feature checksum.')
}

export async function preparePythonFeature(stage, media = workbenchMedia()) {
  if (media !== 'pro') return
  const directory = join(stage, featureRelativePath)
  const name = manifestName(target)
  const local = process.env.VELAROS_FEATURE_ARCHIVES_DIR
  const endpoint = (
    process.env.VELAROS_FEATURE_CATALOG_BASE_URL || 'https://global.velaros.cn/api'
  ).replace(/\/+$/u, '')
  const signal = AbortSignal.timeout(300_000)
  let value
  if (local) value = JSON.parse(await readFile(join(local, name), 'utf8'))
  else {
    if (process.env.VELAROS_OFFLINE_BUILD === '1')
      throw new Error(
        'Point VELAROS_FEATURE_ARCHIVES_DIR to the official offline Feature archives.'
      )
    const response = await fetch(`${endpoint}/v1/plugins/manifest.json`, {
      signal,
      redirect: 'error',
    })
    if (!response.ok) throw new Error(`Feature catalog request returned HTTP ${response.status}.`)
    value = await response.json()
  }
  const { version, artifact } = selectPython(value, target)
  await mkdir(directory, { recursive: true })
  const destination = join(directory, artifact.file)
  if (local) await copyFile(join(local, artifact.file), destination)
  else {
    const response = await fetch(`${endpoint}/v1/plugins/${artifact.file}`, { signal })
    if (!response.ok || !response.body)
      throw new Error(`Python Feature download returned HTTP ${response.status}.`)
    let size = 0
    const bounded = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length
        if (size > artifact.size) return done(new Error('Oversized Python Feature download.'))
        done(null, chunk)
      },
    })
    await pipeline(Readable.fromWeb(response.body), bounded, createWriteStream(destination), {
      signal,
    })
  }
  await assertArchive(destination, artifact)
  const manifest = { plugins: { python: { version, platforms: { [target]: artifact } } } }
  await writeFile(join(directory, name), `${JSON.stringify(manifest, null, 2)}\n`)
}

async function assertAbsent(path) {
  try {
    await access(path)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  throw new Error(`Unexpected resources in ADE media: ${path}`)
}

export async function assertPackagedPythonFeature(
  resources,
  platform,
  arch,
  media = workbenchMedia()
) {
  await assertAbsent(join(resources, 'python-runtime'))
  const directory = join(resources, featureRelativePath)
  if (media !== 'pro') {
    await assertAbsent(directory)
    return
  }
  const nativeTarget = `${platform}-${arch}`
  const value = JSON.parse(await readFile(join(directory, manifestName(nativeTarget)), 'utf8'))
  const { artifact } = selectPython(value, nativeTarget)
  await assertArchive(join(directory, artifact.file), artifact)
}
