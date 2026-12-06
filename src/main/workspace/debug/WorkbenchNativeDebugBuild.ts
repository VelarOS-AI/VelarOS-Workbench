import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { AppError } from '@velaros-ai/velaros/core/error'
import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'

import {
  readWorkbenchCmakeBuildPreset,
  readWorkbenchCmakePresets,
} from '@shared/workbenchCmakePresets'
import type { WorkbenchNativeDebugTarget } from '@shared/workbenchDebugger'

import { workbenchMainText } from '../../i18n/workbenchMainMessages'
import { getRelativePathInsideRoot } from '../PathContainmentHelper'
import { environmentValue } from '../ProcessEnvironment'
import { buildTerminalEnvironment } from '../terminal/TerminalSessions'
import {
  findNativeProgram,
  queryCli,
  type WorkbenchProcessContext,
  type WorkbenchResolvedProcess,
} from '../WorkbenchProcessLaunch'

const BuildTimeoutMs = 120_000
const MaxOutputBytes = 16 * 1024 * 1024

function invalidTarget(): never {
  throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
}

function readObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : []
}

async function buildCargoExecutable(
  target: Extract<WorkbenchNativeDebugTarget, { kind: 'cargo-binary' | 'cargo-test' }>,
  context: WorkbenchProcessContext
) {
  const cargo = await findNativeProgram(['cargo'], context)
  const test = target.kind === 'cargo-test' ? target : undefined
  // Cargo's default-run setting can name one of several binaries. Limit the launch to
  // the current package so a workspace dependency cannot be mistaken for its entry point.
  const metadata = readObject(
    await queryCli(
      cargo,
      ['metadata', '--no-deps', '--format-version', '1'],
      'cargo',
      context,
      30_000,
      MaxOutputBytes
    )
  )
  const manifest = join(context.cwd, 'Cargo.toml')
  const selected = records(metadata?.packages).find(
    (item) =>
      typeof item.manifest_path === 'string' && relative(manifest, item.manifest_path) === ''
  )
  if (!selected || typeof selected.id !== 'string') invalidTarget()
  const packageId = selected.id
  const defaultRun = typeof selected.default_run === 'string' ? selected.default_run : undefined
  const example = target.kind === 'cargo-binary' ? target.example : undefined
  const preferred =
    target.kind === 'cargo-binary' ? (example ?? target.binary ?? defaultRun) : target.name
  const selection = test
    ? ['test', '--no-run', test.select, ...(test.name ? [test.name] : [])]
    : ['build', ...(preferred ? [example ? '--example' : '--bin', preferred] : ['--bins'])]
  if (target.features) selection.push('--features', target.features)
  if (target.profile) selection.push('--profile', target.profile)

  const output = await queryCli(
    cargo,
    [...selection, '--message-format=json-render-diagnostics'],
    'cargo',
    context,
    BuildTimeoutMs,
    MaxOutputBytes
  )
  const artifacts = new Set<string>()
  for (const line of output.split(/\r?\n/u)) {
    const message = readObject(line)
    const artifact = message?.target
    const profile = message?.profile
    if (
      message?.reason === 'compiler-artifact' &&
      message.package_id === packageId &&
      isRecord(artifact) &&
      Array.isArray(artifact.kind) &&
      (test?.select === '--lib' ||
        artifact.kind.includes(test?.select === '--test' ? 'test' : example ? 'example' : 'bin')) &&
      (!test || test.select === '--test' || (isRecord(profile) && profile.test === true)) &&
      (!preferred || preferred === artifact.name) &&
      typeof message.executable === 'string'
    )
      artifacts.add(message.executable)
  }
  if (artifacts.size !== 1) invalidTarget()
  const workspace = metadata?.workspace_root
  return {
    artifact: artifacts.values().next().value!,
    diagnosticCwd: typeof workspace === 'string' && isAbsolute(workspace) ? workspace : undefined,
  }
}

async function ensureBuildDirectory(
  context: WorkbenchProcessContext,
  directory: string
): Promise<string> {
  const scope = getRelativePathInsideRoot(context.projectRoot, directory)
  if (scope === null) invalidTarget()
  let parent = context.projectRoot
  for (const part of scope.split(sep)) {
    const next = join(parent, part)
    await mkdir(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    parent = (await context.pathResolver.resolveInsideProject(context.projectRoot, next)).realPath
  }
  return parent
}

async function readCmakeReply(context: WorkbenchProcessContext, directory: string, name: unknown) {
  if (typeof name !== 'string' || basename(name) !== name || !name.endsWith('.json'))
    invalidTarget()
  const { realPath } = await context.pathResolver.resolveInsideProject(
    context.projectRoot,
    join(directory, name)
  )
  if ((await stat(realPath)).size > MaxOutputBytes) invalidTarget()
  return readObject(await readFile(realPath, 'utf8'))
}

async function configureCmakePreset(cmake: string, name: string, context: WorkbenchProcessContext) {
  const cwd = getRelativePathInsideRoot(context.projectRoot, context.cwd)
  if (cwd === null) invalidTarget()
  const presets = await readWorkbenchCmakePresets(
    ['CMakePresets.json', 'CMakeUserPresets.json'].map((file) =>
      join(cwd, file).replaceAll('\\', '/')
    ),
    async (path) => {
      const { realPath } = await context.pathResolver.resolveInsideProject(
        context.projectRoot,
        path
      )
      return (await stat(realPath)).size <= MaxOutputBytes ? readFile(realPath, 'utf8') : null
    }
  )
  const preset = readWorkbenchCmakeBuildPreset(presets, name)
  if (!preset) invalidTarget()
  // Let CMake expand the preset and pick its build tree, including generator and environment settings.
  const args = ['--preset', preset.configurePreset]
  const output = await queryCli(cmake, args, 'cmake', context, BuildTimeoutMs, MaxOutputBytes)
  const directory = /^-- Build files have been written to: (.+)$/mu.exec(output.trim())?.[1]?.trim()
  if (!directory || !isAbsolute(directory)) invalidTarget()
  const { realPath: build } = await context.pathResolver.resolveInsideProject(
    context.projectRoot,
    directory
  )
  return {
    build,
    args,
    configuration: preset.configuration,
    targets: preset.targets.map((target) => target.replaceAll('${presetName}', name)),
  }
}

async function buildCmakeExecutable(
  target: Extract<WorkbenchNativeDebugTarget, { kind: 'cmake-executable' }>,
  context: WorkbenchProcessContext
): Promise<string> {
  const cmake = await findNativeProgram(['cmake'], context)
  const preset =
    'buildPreset' in target
      ? await configureCmakePreset(cmake, target.buildPreset, context)
      : undefined
  const build =
    'buildDirectory' in target
      ? await ensureBuildDirectory(context, resolve(context.cwd, target.buildDirectory))
      : preset!.build
  const api = join(build, '.cmake', 'api', 'v1')
  const queryDirectory = await ensureBuildDirectory(
    context,
    join(api, 'query', 'client-velaros-workbench')
  )
  const query = join(queryDirectory, 'codemodel-v2')
  const createdQuery = await writeFile(query, '', { flag: 'wx' }).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
      return false
    }
  )
  // CMake keeps toolchain and cache settings when it refreshes an existing build tree.
  const hasCache = await stat(join(build, 'CMakeCache.txt')).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    }
  )
  if ('buildDirectory' in target) {
    await queryCli(
      cmake,
      [
        '-S',
        context.cwd,
        '-B',
        build,
        ...(!hasCache ? [`-DCMAKE_BUILD_TYPE=${target.configuration}`] : []),
      ],
      'cmake',
      context,
      BuildTimeoutMs
    )
  } else if (createdQuery) {
    // CMake answers a new file API query at the next generation step.
    await queryCli(cmake, preset!.args, 'cmake', context, BuildTimeoutMs, MaxOutputBytes)
  }
  const reply = (
    await context.pathResolver.resolveInsideProject(context.projectRoot, join(api, 'reply'))
  ).realPath
  const files = await readdir(reply)
  const index = await readCmakeReply(
    context,
    reply,
    files
      .filter((name) => name.startsWith('index-') && name.endsWith('.json'))
      .sort()
      .at(-1)
  )
  const model = records(index?.objects).find(({ kind }) => kind === 'codemodel')
  const codemodel = await readCmakeReply(context, reply, model?.jsonFile)
  const configurations = records(codemodel?.configurations)
  const requestedConfig = 'configuration' in target ? target.configuration : preset?.configuration
  const configuration =
    configurations.find(({ name }) => name === (requestedConfig ?? 'Debug')) ??
    (!requestedConfig || configurations.length === 1 ? configurations[0] : undefined)
  if (!configuration) invalidTarget()
  const names = target.target
    ? [target.target]
    : (preset?.targets ?? []).filter((name) => name !== 'all' && name !== 'ALL_BUILD')
  const artifacts = new Set<string>()
  for (const reference of records(configuration.targets)) {
    if (names.length && !names.some((name) => name === reference.name)) continue
    const executable = await readCmakeReply(context, reply, reference.jsonFile)
    const artifact = records(executable?.artifacts)[0]?.path
    if (executable?.type !== 'EXECUTABLE' || typeof artifact !== 'string') continue
    artifacts.add(artifact)
    if (artifacts.size > 1) invalidTarget()
  }
  if (artifacts.size !== 1) invalidTarget()
  const buildArgs = 'buildPreset' in target ? ['--preset', target.buildPreset] : [build]
  const configName = requestedConfig ?? configuration.name
  await queryCli(
    cmake,
    [
      '--build',
      ...buildArgs,
      ...(typeof configName === 'string' && configName ? ['--config', configName] : []),
      ...(target.target ? ['--target', target.target] : []),
    ],
    'cmake',
    context,
    BuildTimeoutMs
  )
  return resolve(build, artifacts.values().next().value!)
}

export async function prepareWorkbenchCmakeRun(
  target: Extract<WorkbenchNativeDebugTarget, { kind: 'cmake-executable' }>,
  context: WorkbenchProcessContext
): Promise<WorkbenchResolvedProcess> {
  const limit = 96 * 1024
  let output = Buffer.alloc(0)
  let truncated = false
  try {
    const artifact = await buildCmakeExecutable(target, {
      ...context,
      onCliOutput: (chunk) => {
        const combined = Buffer.concat([output, chunk])
        truncated ||= combined.length > limit
        output = combined.subarray(Math.max(0, combined.length - limit))
      },
    })
    return {
      file: await resolveBuiltProgram(artifact, context),
      argv: [],
      buildOutput: { text: output.toString(), truncated },
    }
  } catch (error) {
    context.signal.throwIfAborted()
    if (!output.length) throw error
    return {
      file: 'cmake',
      argv: [],
      buildOutput: {
        text: `${output.toString()}\n${AppError.getMessage(error)}\n`,
        truncated,
        failed: true,
      },
    }
  }
}

async function buildSwiftProduct(
  swift: string,
  product: string,
  context: WorkbenchProcessContext
): Promise<string> {
  const args = ['build', '--configuration', 'debug', '--product', product]
  await queryCli(swift, args, 'swift', context, BuildTimeoutMs, MaxOutputBytes)
  const output = await queryCli(swift, [...args, '--show-bin-path'], 'swift', context)
  const directory = output.trim().split(/\r?\n/u).at(-1)
  if (!directory || !isAbsolute(directory)) invalidTarget()
  return join(directory, process.platform === 'win32' ? product + '.exe' : product)
}

export async function prepareWorkbenchNativeDebug(
  target: WorkbenchNativeDebugTarget,
  context: WorkbenchProcessContext
) {
  const swift = target.kind === 'swift-package' ? await findNativeProgram(['swift'], context) : null
  let adapter: string
  try {
    const path = [swift && dirname(swift), environmentValue(context.env, 'PATH')]
      .filter(Boolean)
      .join(delimiter)
    adapter = await findNativeProgram(
      ['lldb-dap', 'lldb-vscode'],
      swift
        ? {
            ...context,
            env: buildTerminalEnvironment(context.env, process.platform, { PATH: path }),
          }
        : context
    )
  } catch (error) {
    if (process.platform !== 'darwin' || !(error instanceof AppError) || error.code !== 'NOT_FOUND')
      throw error
    const xcrun = await findNativeProgram(['xcrun'], context)
    const file = (await queryCli(xcrun, ['--find', 'lldb-dap'], 'xcrun', context)).trim()
    if (!isAbsolute(file)) throw error
    const path = [environmentValue(context.env, 'PATH'), resolve(file, '..')]
      .filter(Boolean)
      .join(delimiter)
    adapter = await findNativeProgram(['lldb-dap'], {
      ...context,
      env: { ...context.env, PATH: path },
    })
  }
  const { artifact, diagnosticCwd } =
    target.kind === 'cargo-binary' || target.kind === 'cargo-test'
      ? await buildCargoExecutable(target, context)
      : {
          artifact:
            target.kind === 'cmake-executable'
              ? await buildCmakeExecutable(target, context)
              : await buildSwiftProduct(swift!, target.product, context),
          diagnosticCwd: undefined,
        }
  return { adapter, program: await resolveBuiltProgram(artifact, context), diagnosticCwd }
}

async function resolveBuiltProgram(artifact: string, context: WorkbenchProcessContext) {
  if (!isAbsolute(artifact)) invalidTarget()
  const { realPath: program } = await context.pathResolver.resolveInsideProject(
    context.projectRoot,
    artifact
  )
  if (!(await stat(program)).isFile()) invalidTarget()
  return program
}
