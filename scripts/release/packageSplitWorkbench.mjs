// Build ADE Lite and Pro with the same application identity and stage one upgrade archive.
import { spawn } from 'node:child_process'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readMacCoreUpdateReuse } from '@velaros-ai/host-runtime/macCoreUpdateReuse.mjs'
import { dump, JSON_SCHEMA, load } from 'js-yaml'

const root = fileURLToPath(new URL('../..', import.meta.url))
const hostTarget = { darwin: 'mac', win32: 'win', linux: 'linux' }[process.platform]
const packageTarget = { darwin: '--mac', win32: '--win', linux: '--linux' }[process.platform]
const nativeMetadata = { darwin: 'latest-mac.yml', win32: 'latest.yml', linux: 'latest-linux.yml' }[
  process.platform
]
const installerExtensions = {
  darwin: ['.dmg'],
  win32: ['.exe'],
  linux: ['.AppImage', '.deb'],
}[process.platform]

function command(args, environment) {
  return new Promise((complete, fail) => {
    const child = spawn(process.execPath, args, { cwd: root, env: environment, stdio: 'inherit' })
    child.once('error', fail)
    child.once('exit', (status) => {
      if (status === 0) complete()
      else fail(new Error(`${args.join(' ')} exited with ${status}.`))
    })
  })
}

function renameLite(name) {
  return name.replace(/(\.dmg|\.exe|\.AppImage|\.deb)(\.blockmap)?$/u, '-lite$1$2')
}

async function list(directory) {
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.startsWith('VelarOS-Workbench-'))
    .map((entry) => entry.name)
}

async function readMetadata(directory) {
  return load(await readFile(join(directory, nativeMetadata), 'utf8'), { schema: JSON_SCHEMA })
}

function mapLiteMetadata(metadata, names) {
  return {
    ...metadata,
    path: names.get(metadata.path) ?? metadata.path,
    files: metadata.files.map((file) => ({ ...file, url: names.get(file.url) ?? file.url })),
  }
}

export async function stageWorkbenchMedia(pro, lite, stage) {
  const [proFiles, liteFiles, proData, liteData] = await Promise.all([
    list(pro),
    list(lite),
    readMetadata(pro),
    readMetadata(lite),
  ])
  const isInstaller = (name) => installerExtensions.some((extension) => name.endsWith(extension))
  const isRelated = (name) => isInstaller(name.replace(/\.blockmap$/u, ''))
  if (!proFiles.some(isInstaller) || !liteFiles.some(isInstaller))
    throw new Error('Expected both ADE Lite and Pro installers.')
  const liteNames = new Map(liteFiles.filter(isRelated).map((name) => [name, renameLite(name)]))
  const extension = process.platform === 'linux' ? '.AppImage' : '.zip'
  const core = liteData.files.find(({ url }) => url.endsWith(extension))
  const complete = proData.files.find(({ url }) => url.endsWith(extension))
  if (!core || !complete || core.url !== complete.url || !liteFiles.includes(core.url))
    throw new Error(
      'The update media must contain both the shared core and the compatible full update.'
    )
  if (extension === '.zip') {
    const name = core.url.replace(/\.zip$/u, '-core.zip')
    liteNames.set(core.url, name)
    if (liteFiles.includes(`${core.url}.blockmap`))
      liteNames.set(`${core.url}.blockmap`, `${name}.blockmap`)
  }
  for (const name of proFiles) await copyFile(join(pro, name), join(stage, name))
  for (const [name, destination] of liteNames)
    await copyFile(join(lite, name), join(stage, destination))
  const liteInstallers = mapLiteMetadata(liteData, liteNames).files.filter(({ url }) =>
    url.endsWith('-lite.dmg')
  )
  const coreName = liteNames.get(core.url)
  const coreReuse =
    process.platform === 'darwin'
      ? await readMacCoreUpdateReuse(join(stage, coreName), 'VelarOS ADE.app')
      : undefined
  if (process.platform === 'darwin' && coreReuse?.version !== 2) {
    throw new Error('The notarized ADE core ZIP must provide block-level reuse metadata.')
  }
  const { frameworkReplacement, ...reuse } = coreReuse ?? {}
  const metadata = {
    ...proData,
    files: [...proData.files, ...liteInstallers],
    velarosCore: {
      url: coreName,
      sha512: core.sha512,
      size: core.size,
    },
    ...(coreReuse ? { velarosCoreReuse: reuse } : {}),
    ...(frameworkReplacement ? { velarosFrameworkReplacement: frameworkReplacement } : {}),
  }
  await writeFile(join(stage, nativeMetadata), dump(metadata, { lineWidth: -1, noRefs: true }))
}

async function main(args) {
  if (!hostTarget) throw new Error('Unsupported ADE release host.')
  if (args[0] === '--') args.shift()
  const output = resolve(root, 'artifacts/desktop')
  const parent = await mkdtemp(join(root, 'artifacts', 'workbench-split-'))
  const buildProfile = async (media) => {
    const directory = join(parent, media)
    const environment = {
      ...process.env,
      VELAROS_WORKBENCH_MEDIA: media,
      VELAROS_WORKBENCH_OUTPUT: directory,
    }
    await command(['scripts/release/prepareNodeRuntime.mjs'], environment)
    const outputFlag = `--config.directories.output=${directory}`
    if (hostTarget === 'mac') {
      await command(['scripts/release/packageMac.mjs', outputFlag, ...args], environment)
    } else {
      await command(['scripts/release/ensureTerminalBackends.mjs', process.platform], environment)
      await command(
        [
          'node_modules/electron-builder/cli.js',
          '--config',
          'electron-builder.config.mjs',
          packageTarget,
          '--publish',
          'never',
          outputFlag,
          ...args,
        ],
        environment
      )
      if (hostTarget === 'win')
        await command(['scripts/release/finalizeWindowsUpdate.mjs'], environment)
    }
    return directory
  }
  let preservePrevious = false
  try {
    const pro = await buildProfile('pro')
    const lite = await buildProfile('lite')
    const stage = join(parent, 'stage')
    await mkdir(stage)
    await stageWorkbenchMedia(pro, lite, stage)
    // Keep the unpacked program used by the release workflow's existing startup checks.
    for (const entry of await readdir(pro, { withFileTypes: true })) {
      if (entry.isDirectory()) await rename(join(pro, entry.name), join(stage, entry.name))
    }
    const previous = join(parent, 'previous')
    try {
      await rename(output, previous)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    try {
      await rename(stage, output)
    } catch (error) {
      try {
        await rename(previous, output)
      } catch (restoreError) {
        if (restoreError.code !== 'ENOENT') {
          preservePrevious = true
          throw new AggregateError(
            [error, restoreError],
            `Previous media is retained at ${previous}`
          )
        }
      }
      throw error
    }
    console.log(`ADE Lite, Pro, and update media are ready in ${basename(output)}.`)
  } finally {
    if (!preservePrevious) await rm(parent, { recursive: true, force: true })
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await mkdir(join(root, 'artifacts'), { recursive: true })
  await main(process.argv.slice(2))
}
