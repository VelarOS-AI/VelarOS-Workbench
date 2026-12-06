import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, type FileHandle, open, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'

import { AppError, createAbortError } from '@velaros-ai/velaros/core/error'
import { currentPlatform } from '@velaros-ai/velaros/core/platform'
import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'

import type {
  WorkbenchNodeArguments,
  WorkbenchNodePackageBinTarget,
  WorkbenchNodeScriptTarget,
  WorkbenchPackageManagerTarget,
  WorkbenchProcessTarget,
  WorkbenchProjectToolTarget,
  WorkbenchShellScriptTarget,
} from '../../shared/contracts/workbench'
import {
  isWorkbenchBatchToolArgument,
  readWorkbenchCmakeExecutableTarget,
  readWorkbenchDartDebugTarget,
  readWorkbenchProjectToolTarget,
  readWorkbenchShellScriptTarget,
} from '../../shared/workbenchProjectTool'
import type { WorkbenchRuntimeSelection } from '../../shared/workbenchToolchains'
import { workbenchMainText } from '../i18n/workbenchMainMessages'

import { getRelativePathInsideRoot } from './PathContainmentHelper'
import type { PathResolver } from './PathResolver'
import { environmentValue } from './ProcessEnvironment'
import { readWorkbenchMavenTestSummary } from './WorkbenchMavenTestSummary'

export interface WorkbenchCliQuery {
  readonly settled: Promise<void>
  readonly closed: Promise<void>
  stop(): void
  diagnostics(): Record<string, unknown>
}

export interface WorkbenchProcessContext {
  projectRoot: string
  cwd: string
  env: NodeJS.ProcessEnv
  runtime?: WorkbenchRuntimeSelection
  signal: AbortSignal
  pathResolver: PathResolver
  registerCliQuery(query: WorkbenchCliQuery): void
  onCliOutput?: (chunk: Buffer) => void
}

export interface WorkbenchResolvedProcess {
  file: string
  argv: string[]
  env?: NodeJS.ProcessEnv
  windowsVerbatimArguments?: boolean
  diagnosticCwd?: string
  buildOutput?: { text: string; truncated: boolean; failed?: true }
  normalizeExitCode?: (reportedCode: number) => number
  readTestSummary?: (
    output: string,
    outputStart?: string
  ) => import('@shared/contracts/workbench').WorkbenchTestRunSummary | undefined
  cleanup?: () => Promise<void>
}

interface ProjectToolLaunchOptions {
  gradleInitFile?: string
  mavenDebugProperty?: string
}

const PackageNamePattern = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/u
const PackageManagerPrograms = new Set(['bun', 'bunx', 'npm', 'npx', 'pnpm', 'yarn'])
const LauncherMaxBytes = 64 * 1024
const CliQueryMaxBytes = 64 * 1024
const CliQueryTimeoutMs = 5_000
const CliQueryTerminationMs = 1_000

function isString(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0')
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false
  for (const item of value) if (!isString(item)) return false
  return true
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

/** IPC validation preserves literal arguments and the authored shell suffix byte for byte. */
export function readWorkbenchProcessTarget(value: unknown): Nullable<WorkbenchProcessTarget> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const target = value as Record<string, unknown>
  if (!Object.hasOwn(target, 'kind')) return null

  if (target.kind === 'package-manager') {
    if (
      !hasOnlyKeys(target, ['kind', 'program', 'argv']) ||
      !Object.hasOwn(target, 'program') ||
      !Object.hasOwn(target, 'argv') ||
      !isString(target.program) ||
      !PackageManagerPrograms.has(target.program) ||
      !isStringArray(target.argv)
    )
      return null
    return {
      kind: 'package-manager',
      program: target.program as Extract<
        WorkbenchProcessTarget,
        { kind: 'package-manager' }
      >['program'],
      argv: [...target.argv],
    }
  }

  if (target.kind === 'project-tool')
    return hasOnlyKeys(target, ['kind', 'program', 'argv', 'runExecutable'])
      ? readWorkbenchProjectToolTarget(target)
      : null

  if (target.kind === 'shell-script')
    return hasOnlyKeys(target, ['kind', 'script', 'interpreter', 'action'])
      ? readWorkbenchShellScriptTarget(target)
      : null

  if (target.kind === 'python-script') {
    if (
      !hasOnlyKeys(target, ['kind', 'script', 'argv']) ||
      !Object.hasOwn(target, 'script') ||
      !Object.hasOwn(target, 'argv') ||
      !isString(target.script) ||
      target.script.length === 0 ||
      !isStringArray(target.argv)
    )
      return null
    return { kind: 'python-script', script: target.script, argv: [...target.argv] }
  }
  if (target.kind === 'python-test') {
    if (
      !hasOnlyKeys(target, ['kind', 'runner', 'argv']) ||
      (target.runner !== 'pytest' && target.runner !== 'unittest') ||
      !isStringArray(target.argv)
    )
      return null
    return { kind: 'python-test', runner: target.runner, argv: [...target.argv] }
  }

  if (target.kind !== 'node-script' && target.kind !== 'node-package-bin') return null
  const hasArgv = Object.hasOwn(target, 'argv')
  const hasArgs = Object.hasOwn(target, 'args')
  if (hasArgv === hasArgs) return null
  if (hasArgv ? !isStringArray(target.argv) : !isString(target.args)) return null
  const argumentsValue: WorkbenchNodeArguments = hasArgv
    ? { argv: [...(target.argv as string[])] }
    : { args: target.args as string }

  if (target.kind === 'node-script') {
    if (
      !hasOnlyKeys(target, ['kind', 'script', 'args', 'argv', 'testPattern']) ||
      !Object.hasOwn(target, 'script') ||
      !isString(target.script) ||
      target.script.length === 0 ||
      (Object.hasOwn(target, 'testPattern') && !isString(target.testPattern))
    )
      return null
    return {
      kind: 'node-script',
      script: target.script,
      ...argumentsValue,
      ...(isString(target.testPattern) && { testPattern: target.testPattern }),
    }
  }

  if (
    !hasOnlyKeys(target, ['kind', 'packageName', 'binName', 'args', 'argv']) ||
    !Object.hasOwn(target, 'packageName') ||
    !isString(target.packageName) ||
    !PackageNamePattern.test(target.packageName) ||
    (Object.hasOwn(target, 'binName') && (!isString(target.binName) || target.binName.length === 0))
  )
    return null
  const result: WorkbenchNodePackageBinTarget = {
    kind: 'node-package-bin',
    packageName: target.packageName,
    ...argumentsValue,
  }
  if (Object.hasOwn(target, 'binName')) result.binName = target.binName as string
  return result
}

export async function resolveWorkbenchProcessLaunch(
  target: WorkbenchProcessTarget,
  context: WorkbenchProcessContext,
  options?: { nodeArgvPrefix?: readonly string[]; pythonArgvPrefix?: readonly string[] }
): Promise<WorkbenchResolvedProcess> {
  context.signal.throwIfAborted()
  const checked = readWorkbenchProcessTarget(target)
  const nodeArgvPrefix = options?.nodeArgvPrefix ?? []
  const pythonArgvPrefix = options?.pythonArgvPrefix ?? []
  if (!checked || !isStringArray(nodeArgvPrefix) || !isStringArray(pythonArgvPrefix)) {
    throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
  }

  if (checked.kind === 'package-manager') {
    const selectedNode = context.runtime?.node ? await resolveNodeExecutable(context) : null
    const env = selectedNode ? prependRuntimeDirectory(context.env, selectedNode) : context.env
    const packageContext = selectedNode ? { ...context, env } : context
    const file = await findProgram(checked.program, packageContext)
    const launcher = await resolveProgramLauncher(file, checked.program, packageContext)
    context.signal.throwIfAborted()
    const [action, runner] = checked.argv
    const testRunner =
      checked.program === 'bun' && action === 'test'
        ? 'bun'
        : runner === 'velar' && checked.argv[2] !== 'test'
          ? undefined
          : runner
    const retryTarget = readJavaScriptTestRetryLauncher(checked)
    const readTestSummary = await prepareJavaScriptTestSummary(
      testRunner,
      context,
      action === 'run',
      retryTarget
    )
    return {
      ...launcher,
      argv: [...launcher.argv, ...checked.argv],
      ...(selectedNode && { env: launcher.env ?? env }),
      readTestSummary,
    }
  }
  if (checked.kind === 'project-tool') {
    if (checked.runExecutable) {
      const target = readWorkbenchCmakeExecutableTarget(checked)!
      const { prepareWorkbenchCmakeRun } = await import('./debug/WorkbenchNativeDebugBuild')
      return prepareWorkbenchCmakeRun(target, context)
    }
    return resolveProjectTool(checked, context)
  }
  if (checked.kind === 'shell-script') return resolveShellScript(checked, context)
  if (checked.kind === 'python-test') {
    const python = await resolvePythonExecutable(context.cwd, context)
    if (checked.runner === 'pytest') {
      const { readWorkbenchPytestSummary } = await import('./WorkbenchPytestResults')
      return {
        ...python,
        argv: [...python.argv, ...pythonArgvPrefix, '-m', checked.runner, ...checked.argv],
        readTestSummary: (output) =>
          readWorkbenchPytestSummary(output, context.projectRoot, context.cwd, checked.argv),
      }
    }
    const { readWorkbenchPythonTestSummary } = await import('@shared/workbenchTestOutput')
    return {
      ...python,
      argv: [...python.argv, ...pythonArgvPrefix, '-m', checked.runner, ...checked.argv],
      readTestSummary: (output) => readWorkbenchPythonTestSummary(checked.runner, output),
    }
  }

  const script =
    checked.kind === 'node-package-bin'
      ? await resolveWorkbenchPackageBin(
          context.cwd,
          checked.packageName,
          checked.binName ?? checked.packageName.split('/').at(-1)!
        )
      : await resolveProjectScript(checked.script, context)
  context.signal.throwIfAborted()
  if (script === null) {
    const packageName = checked.kind === 'node-package-bin' ? checked.packageName : ''
    throw new AppError(
      'NOT_FOUND',
      workbenchMainText('process.packageBinMissing', { package: packageName })
    )
  }

  if (checked.kind === 'python-script') {
    const python = await resolvePythonExecutable(dirname(script), context)
    return { ...python, argv: [...python.argv, ...pythonArgvPrefix, script, ...checked.argv] }
  }

  const node = await resolveNodeExecutable(context)
  context.signal.throwIfAborted()
  const testPattern = checked.kind === 'node-script' ? checked.testPattern : undefined
  const testArgs =
    testPattern === undefined
      ? []
      : ['--test-reporter=spec', ...(testPattern ? ['--test-name-pattern=' + testPattern] : [])]
  // Node's built-in tests also run when the test module is the entry point. In
  // that mode both execution and debugging stay in the selected Node process.
  const prefix = [...nodeArgvPrefix, ...testArgs, script]
  const isVelarTest =
    checked.kind === 'node-package-bin' &&
    checked.packageName === '@velarscript/cli' &&
    checked.binName === 'velar' &&
    checked.argv?.[0] === 'test'
  const readTestSummary =
    checked.kind === 'node-package-bin'
      ? await prepareJavaScriptTestSummary(isVelarTest ? 'velar' : checked.packageName, context)
      : testPattern === undefined
        ? undefined
        : await prepareJavaScriptTestSummary(
            'node',
            context,
            false,
            testPattern === '' && checked.argv?.length === 0 ? checked : undefined
          )
  if ('argv' in checked && checked.argv !== undefined)
    return { file: node, argv: [...prefix, ...checked.argv], readTestSummary }
  return { ...resolveRawNodeLaunch(node, prefix, checked.args!, context.env), readTestSummary }
}

async function prepareJavaScriptTestSummary(
  runner: string | undefined,
  { projectRoot, cwd }: WorkbenchProcessContext,
  fromPackageScript = false,
  retryTarget?: WorkbenchPackageManagerTarget | WorkbenchNodeScriptTarget
): Promise<WorkbenchResolvedProcess['readTestSummary']> {
  if (runner === 'velar') {
    const { readWorkbenchVelarTestSummary } = await import('./WorkbenchJavaScriptTestResults')
    return readWorkbenchVelarTestSummary
  }
  if (
    !fromPackageScript &&
    runner !== 'node' &&
    runner !== 'jest' &&
    runner !== 'vitest' &&
    runner !== 'bun' &&
    runner !== 'playwright' &&
    runner !== '@playwright/test'
  )
    return
  const { readWorkbenchJavaScriptTestSummary } = await import('./WorkbenchJavaScriptTestResults')
  return (output, outputStart) =>
    readWorkbenchJavaScriptTestSummary(
      output,
      projectRoot,
      cwd,
      fromPackageScript,
      outputStart,
      retryTarget
    )
}

function readJavaScriptTestRetryLauncher(
  target: WorkbenchPackageManagerTarget
): WorkbenchPackageManagerTarget | undefined {
  const [action, runner, command, reporter, ...selectors] = target.argv
  if (
    target.program === 'bun' &&
    action === 'test' &&
    target.argv.length === 2 &&
    runner?.startsWith('./')
  )
    return target
  if (
    runner === 'playwright' &&
    command === 'test' &&
    reporter === '--reporter=list' &&
    selectors.every((arg) => !arg.startsWith('--') || arg.startsWith('--project=')) &&
    (action === '--no-install' ||
      action === 'exec' ||
      (action === 'run' && target.program === 'yarn'))
  )
    return target
}

async function resolveProjectTool(
  { program, argv }: WorkbenchProjectToolTarget,
  context: WorkbenchProcessContext,
  options: ProjectToolLaunchOptions = {}
): Promise<WorkbenchResolvedProcess> {
  if (program === 'java') return resolveWorkbenchJavaSource(argv[0]!, argv.slice(1), context)
  if (program === 'clang-check') {
    const { resolveWorkbenchCppCheck } = await import('./WorkbenchCppCheck')
    return resolveWorkbenchCppCheck(argv[0]!, context)
  }
  if (program === 'dart' || program === 'flutter') {
    if (readWorkbenchDartDebugTarget({ program, argv })?.test) {
      const { prepareWorkbenchDartTestRun } = await import('./WorkbenchDartTestResults')
      return prepareWorkbenchDartTestRun(program, argv, context)
    }
    const process = await resolveWorkbenchDartTool(program, argv, context)
    return argv[0] === 'test'
      ? { ...process, readTestSummary: await prepareWorkbenchProjectTestSummary(program, argv) }
      : process
  }
  if (program !== 'mvn' && program !== 'gradle') {
    const candidates = program === 'make' ? ['make', 'gmake', 'mingw32-make'] : [program]
    const file = await findNativeProgram(candidates, context)
    const diagnosticCwd =
      program === 'cargo' ? await locateCargoWorkspace(file, argv, context) : undefined
    const readTestSummary =
      program === 'go' && argv[0] === 'test'
        ? (await import('@shared/workbenchTestOutput')).readWorkbenchGoTestSummary
        : await prepareWorkbenchProjectTestSummary(program, argv)
    return { file, argv, diagnosticCwd, readTestSummary }
  }

  const windows = process.platform === 'win32'
  const wrapperName =
    program === 'mvn' ? (windows ? 'mvnw.cmd' : 'mvnw') : windows ? 'gradlew.bat' : 'gradlew'
  let wrapper: string | null = null
  for (let directory = context.cwd; ; directory = dirname(directory)) {
    context.signal.throwIfAborted()
    const scope = getRelativePathInsideRoot(context.projectRoot, directory)
    if (scope === null) break
    const candidate = await optionalRealpath(join(directory, wrapperName))
    if (
      candidate &&
      getRelativePathInsideRoot(context.projectRoot, candidate) !== null &&
      (await optionalStat(candidate))?.isFile()
    ) {
      wrapper = candidate
      break
    }
    if (scope === '.') break
  }
  const file = wrapper ?? (await findProgram(program, context))
  context.signal.throwIfAborted()
  const { gradleInitFile, mavenDebugProperty } = options
  const nativeArguments = [
    ...(gradleInitFile ? ['--init-script', gradleInitFile] : []),
    ...(mavenDebugProperty ? [mavenDebugProperty] : []),
    ...argv,
  ]
  const result =
    program === 'mvn' && argv.includes('test')
      ? {
          readTestSummary: (output: string) =>
            readWorkbenchMavenTestSummary(output, context.projectRoot),
        }
      : {}
  if (!windows)
    return wrapper
      ? { file: '/bin/sh', argv: [file, ...nativeArguments], ...result }
      : { file, argv: nativeArguments, ...result }

  if (!/\.(?:bat|cmd)$/iu.test(file)) {
    await requireNativeExecutable(file, program)
    return { file, argv: nativeArguments, ...result }
  }
  return { ...resolveBatchTool(file, argv, program, context, options), ...result }
}

export async function prepareWorkbenchProjectTestSummary(
  program: WorkbenchProjectToolTarget['program'],
  argv: string[]
): Promise<WorkbenchResolvedProcess['readTestSummary']> {
  const test = argv.includes('test')
  if (
    program !== 'ctest' &&
    !(
      test &&
      (program === 'cargo' ||
        program === 'dotnet' ||
        program === 'swift' ||
        program === 'dart' ||
        program === 'flutter')
    )
  )
    return
  const { readWorkbenchProjectToolTestSummary } = await import('./WorkbenchProjectTestResults')
  return (output) =>
    readWorkbenchProjectToolTestSummary({ kind: 'project-tool', program, argv }, output)
}

async function locateCargoWorkspace(
  cargo: string,
  argv: string[],
  context: WorkbenchProcessContext
): Promise<string | undefined> {
  const delimiterIndex = argv.indexOf('--')
  const flags = delimiterIndex === -1 ? argv : argv.slice(0, delimiterIndex)
  const manifestFlag = flags.findIndex(
    (arg) => arg === '--manifest-path' || arg.startsWith('--manifest-path=')
  )
  const manifestArgs =
    manifestFlag < 0
      ? []
      : flags.slice(
          manifestFlag,
          manifestFlag + (flags[manifestFlag] === '--manifest-path' ? 2 : 1)
        )
  try {
    const manifest = (
      await queryCli(
        cargo,
        ['locate-project', '--workspace', '--message-format', 'plain', ...manifestArgs],
        'cargo',
        context
      )
    ).trim()
    return isAbsolute(manifest) ? dirname(await realpath(manifest)) : undefined
  } catch {
    // arch-guard:silent-catch-ok Let Cargo report project errors in the actual run.
    context.signal.throwIfAborted()
    return undefined
  }
}

export function resolveWorkbenchPreparedGradleProcess(
  argv: string[],
  initFile: string,
  context: WorkbenchProcessContext
): Promise<WorkbenchResolvedProcess> {
  const target = readWorkbenchProjectToolTarget({
    program: 'gradle',
    argv: ['--no-configuration-cache', ...argv],
  })
  if (!target) throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
  return resolveProjectTool(target, context, { gradleInitFile: initFile })
}

export function resolveWorkbenchMavenDebugProcess(
  argv: string[],
  context: WorkbenchProcessContext,
  mavenDebugProperty?: string
): Promise<WorkbenchResolvedProcess> {
  const target = readWorkbenchProjectToolTarget({ program: 'mvn', argv })
  if (!target) throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
  return resolveProjectTool(target, context, { mavenDebugProperty })
}

export async function resolveWorkbenchJavaSource(
  script: string,
  args: readonly string[],
  context: WorkbenchProcessContext,
  jvmArguments: readonly string[] = []
): Promise<WorkbenchResolvedProcess> {
  if (!/\.java$/iu.test(script))
    throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
  const source = await resolveProjectScript(script, context)
  return {
    file: await resolveWorkbenchJavaExecutable(context),
    argv: [...jvmArguments, source, ...args],
  }
}

export async function resolveWorkbenchJavaExecutable(
  context: WorkbenchProcessContext
): Promise<string> {
  const javaHome = environmentValue(context.env, 'JAVA_HOME')
  const file = javaHome
    ? await resolveSelectedRuntime(
        join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'),
        'java',
        context
      )
    : await findNativeProgram(['java'], context)
  return file
}

export async function resolveWorkbenchDartTool(
  program: 'dart' | 'flutter',
  argv: string[],
  context: WorkbenchProcessContext
): Promise<WorkbenchResolvedProcess> {
  const windows = process.platform === 'win32'
  const file = await findProgram(program, context)
  if (!windows || !/\.(?:bat|cmd)$/iu.test(file)) return { file, argv }
  if (program === 'dart') {
    const executable = join(dirname(file), 'cache', 'dart-sdk', 'bin', 'dart.exe')
    if ((await optionalStat(executable))?.isFile()) {
      await requireNativeExecutable(executable, program)
      return { file: executable, argv }
    }
  }
  return resolveBatchTool(file, argv, program, context)
}

function resolveBatchTool(
  file: string,
  argv: string[],
  program: string,
  context: WorkbenchProcessContext,
  { gradleInitFile, mavenDebugProperty }: ProjectToolLaunchOptions = {}
): WorkbenchResolvedProcess {
  if (!argv.every(isWorkbenchBatchToolArgument)) throw unsupportedLauncher(program)
  const systemRoot = environmentValue(context.env, 'SYSTEMROOT') || 'C:\\Windows'
  const arguments_ = argv.map((argument) => (argument.includes(' ') ? `"${argument}"` : argument))
  // 文件路径通过环境变量传递，避免把目录里的百分号和其他符号拼进 cmd 源码。
  return {
    file: join(systemRoot, 'System32', 'cmd.exe'),
    argv: [
      '/d',
      '/s',
      '/v:off',
      '/c',
      `"chcp 65001 >nul & "%VELAROS_PROJECT_TOOL_FILE%" ${gradleInitFile ? '--init-script "%VELAROS_GRADLE_INIT_FILE%" ' : ''}${mavenDebugProperty ? '"%VELAROS_MAVEN_DEBUG_PROPERTY%" ' : ''}${arguments_.join(' ')}"`,
    ],
    env: {
      ...context.env,
      VELAROS_PROJECT_TOOL_FILE: file,
      ...(gradleInitFile && { VELAROS_GRADLE_INIT_FILE: gradleInitFile }),
      ...(mavenDebugProperty && { VELAROS_MAVEN_DEBUG_PROPERTY: mavenDebugProperty }),
    },
    windowsVerbatimArguments: true,
  }
}

export async function findNativeProgram(
  programs: readonly string[],
  context: WorkbenchProcessContext,
  allow?: (file: string) => boolean
): Promise<string> {
  for (const program of programs) {
    try {
      return await findProgram(
        program,
        context,
        async (file) => (!allow || allow(file)) && isNativeHeader(await readFileHead(file))
      )
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'NOT_FOUND') throw error
    }
  }
  throw new AppError(
    'NOT_FOUND',
    workbenchMainText('process.programMissing', { program: programs[0]! })
  )
}

export async function resolveWorkbenchDelveExecutable(
  context: WorkbenchProcessContext
): Promise<string> {
  const goBin = environmentValue(context.env, 'GOBIN')
  const goPaths = environmentValue(context.env, 'GOPATH')?.split(delimiter).filter(Boolean)
  const directories = goBin
    ? [goBin]
    : (goPaths?.length ? goPaths : [join(homedir(), 'go')]).map((path) => join(path, 'bin'))
  const path = environmentValue(context.env, 'PATH')
  // Keep the caller's PATH order and use Go's default installation directory as a fallback.
  const pathKey =
    Object.keys(context.env).find((key) =>
      process.platform === 'win32' ? key.toLowerCase() === 'path' : key === 'PATH'
    ) ?? 'PATH'
  return findNativeProgram(['dlv'], {
    ...context,
    env: { ...context.env, [pathKey]: [...(path ? [path] : []), ...directories].join(delimiter) },
  })
}

export async function prepareWorkbenchDotnetDebugProject(
  project: string,
  context: WorkbenchProcessContext
): Promise<{ adapter: string; program: string }> {
  const { realPath, adapter, dotnet, framework, outputType } = await resolveDotnetDebugProject(
    project,
    context
  )
  if (outputType !== 'Exe' && outputType !== 'WinExe')
    throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
  const output = await queryCli(
    dotnet,
    [
      'build',
      realPath,
      '--nologo',
      '--verbosity:quiet',
      '--disable-build-servers',
      '-target:Build',
      '-property:Configuration=Debug',
      `-property:TargetFramework=${framework}`,
      '-getProperty:TargetPath',
    ],
    'dotnet',
    context,
    120_000
  )
  const program = output.trim().split(/\r?\n/u).at(-1)?.trim()
  if (!program || !isAbsolute(program) || !/\.dll$/iu.test(program))
    throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
  const built = await context.pathResolver.resolveInsideProject(context.projectRoot, program)
  if (!(await stat(built.realPath)).isFile())
    throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
  return { adapter, program: built.realPath }
}

export async function prepareWorkbenchDotnetDebugTest(
  target: { project: string; framework?: string; filter?: string },
  context: WorkbenchProcessContext
): Promise<{ adapter: string; runner: WorkbenchResolvedProcess }> {
  const { realPath, adapter, dotnet, framework } = await resolveDotnetDebugProject(
    target.project,
    context,
    target.framework
  )
  return {
    adapter,
    runner: {
      file: dotnet,
      readTestSummary: await prepareWorkbenchProjectTestSummary('dotnet', ['test']),
      argv: [
        'test',
        realPath,
        '--nologo',
        '--disable-build-servers',
        '--configuration',
        'Debug',
        '--framework',
        framework,
        ...(target.filter ? ['--filter', target.filter] : []),
      ],
    },
  }
}

async function resolveDotnetDebugProject(
  project: string,
  context: WorkbenchProcessContext,
  requestedFramework?: string
) {
  const absolute = resolve(context.cwd, project)
  if (getRelativePathInsideRoot(context.projectRoot, absolute) === null)
    throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
  const { realPath } = await context.pathResolver.resolveInsideProject(
    context.projectRoot,
    absolute
  )
  const adapter = await findNativeProgram(['netcoredbg'], context)
  const dotnet = await findNativeProgram(['dotnet'], context)
  const properties = await queryCli(
    dotnet,
    [
      'msbuild',
      realPath,
      '-nologo',
      '-property:Configuration=Debug',
      '-getProperty:TargetFramework,TargetFrameworks,OutputType',
    ],
    'dotnet',
    context,
    30_000
  )
  const parsed: unknown = JSON.parse(properties.trim())
  const values = isRecord(parsed) && isRecord(parsed.Properties) ? parsed.Properties : null
  const frameworks = [values?.TargetFramework, values?.TargetFrameworks]
    .filter((value): value is string => typeof value === 'string')
    .join(';')
    .split(';')
  const framework = frameworks.find(
    (value) =>
      (!requestedFramework || requestedFramework === value) &&
      /^net(?:coreapp)?\d+\.\d+(?:-windows[\d.]*)?$/iu.test(value) &&
      (process.platform === 'win32' || !/-windows/iu.test(value))
  )
  if (!framework) throw new AppError('VALIDATION', workbenchMainText('process.invalidTarget'))
  return { realPath, adapter, dotnet, framework, outputType: values?.OutputType }
}

async function resolveShellScript(
  { interpreter, script, action }: WorkbenchShellScriptTarget,
  context: WorkbenchProcessContext
): Promise<WorkbenchResolvedProcess> {
  const scriptPath = await resolveProjectScript(script, context)
  const windows = process.platform === 'win32'
  if (interpreter === 'pwsh') {
    const file = await findNativeProgram(windows ? ['pwsh', 'powershell'] : ['pwsh'], context)
    const argv = ['-NoLogo', '-NoProfile']
    if (action === 'run') return { file, argv: [...argv, '-File', scriptPath] }

    const parse = [
      '$errors = $null',
      '[void][System.Management.Automation.Language.Parser]::ParseFile($env:VELAROS_CHECK_SCRIPT, [ref]$null, [ref]$errors)',
      'foreach ($item in $errors) { [Console]::Error.WriteLine(("{0}:{1}:{2}: error: {3}" -f $item.Extent.File, $item.Extent.StartLineNumber, $item.Extent.StartColumnNumber, $item.Message)) }',
      'if ($errors.Count) { exit 1 }',
    ].join('; ')
    return {
      file,
      argv: [
        ...argv,
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(parse, 'utf16le').toString('base64'),
      ],
      env: { ...context.env, VELAROS_CHECK_SCRIPT: scriptPath },
    }
  }
  const systemRoot = environmentValue(context.env, 'SYSTEMROOT') || 'C:\\Windows'
  const wslLauncher = join(systemRoot, 'System32', 'bash.exe').toLowerCase()
  const file = await findNativeProgram(
    [interpreter],
    context,
    (candidate) => !windows || candidate.toLowerCase() !== wslLauncher
  )
  return {
    file,
    argv: [
      ...(action === 'check' ? ['-n'] : []),
      windows ? scriptPath.replaceAll('\\', '/') : scriptPath,
    ],
  }
}

async function resolveProjectScript(
  script: string,
  context: WorkbenchProcessContext
): Promise<string> {
  const lexicalPath = resolve(context.projectRoot, script)
  context.pathResolver.assertAllowedProjectPath(context.projectRoot, lexicalPath, script)
  const file = await realpath(lexicalPath)
  context.pathResolver.assertAllowedProjectPath(context.projectRoot, file, script)
  if (!(await stat(file)).isFile()) {
    throw new AppError('VALIDATION', workbenchMainText('process.scriptNotFile', { path: script }))
  }
  return file
}

function resolveRawNodeLaunch(
  node: string,
  prefix: string[],
  args: string,
  env: NodeJS.ProcessEnv
): WorkbenchResolvedProcess {
  const shellPath = currentPlatform.getPreferredShellPath(env)
  const kind = currentPlatform.getShellKind(shellPath)
  const shellOptions = { env, shellPath, kind }
  const command = [node, ...prefix]
    .map((value) => currentPlatform.quoteShellArg(value, shellOptions))
    .join(' ')
  const invocation = `${kind === 'powershell' || kind === 'pwsh' ? '& ' : ''}${command} ${args}`
  const spec = currentPlatform.getShellCommandSpec(invocation, shellOptions)
  return {
    file: spec.file,
    argv: spec.args,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  }
}

/** Resolve an installed package's declared Node bin, including hoisted and symlinked packages. */
export async function resolveWorkbenchPackageBin(
  startDirectory: string,
  packageName: string,
  binName: string
): Promise<Nullable<string>> {
  if (!PackageNamePattern.test(packageName) || !isString(binName) || binName.length === 0)
    return null
  for (let directory = resolve(startDirectory); ; directory = dirname(directory)) {
    const packageDirectory = join(directory, 'node_modules', packageName)
    const manifest = await readOptionalFile(join(packageDirectory, 'package.json'))
    if (manifest !== null) {
      let value: unknown
      try {
        value = JSON.parse(manifest)
      } catch {
        // arch-guard:silent-catch-ok An invalid nearest package cannot provide a runnable bin.
        return null
      }
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
      const { name, bin } = value as { name?: unknown; bin?: unknown }
      const declaredBinName = isString(name)
        ? join('/', basename(name.replace(/\\|:/gu, '/'))).slice(1)
        : null
      const entry =
        typeof bin === 'string'
          ? binName === declaredBinName
            ? bin
            : null
          : bin !== null &&
              typeof bin === 'object' &&
              !Array.isArray(bin) &&
              Object.hasOwn(bin, binName)
            ? (bin as Record<string, unknown>)[binName]
            : null
      if (!isString(entry) || entry.length === 0) return null
      const lexicalBin = resolve(packageDirectory, entry)
      if (getRelativePathInsideRoot(packageDirectory, lexicalBin) === null) return null
      const packageRoot = await realpath(packageDirectory)
      const file = await optionalRealpath(lexicalBin)
      if (file === null || getRelativePathInsideRoot(packageRoot, file) === null) return null
      if (!(await stat(file)).isFile()) return null
      if (!(await isNodeScript(file))) {
        throw new AppError(
          'UNAVAILABLE',
          workbenchMainText('process.packageBinNotNode', { package: packageName })
        )
      }
      return file
    }
    if (dirname(directory) === directory) return null
  }
}

async function findProgram(
  program: string,
  context: WorkbenchProcessContext,
  accept?: (file: string) => Promise<boolean>
): Promise<string> {
  context.signal.throwIfAborted()
  const path = environmentValue(context.env, 'PATH')
  const directories = path === undefined ? [] : path.split(delimiter)
  if (process.platform === 'win32') directories.unshift(context.cwd)
  const candidates = currentPlatform
    .buildExecutableCandidates(program, {
      ...context.env,
      PATHEXT: environmentValue(context.env, 'PATHEXT'),
    })
    .filter((candidate) => process.platform !== 'win32' || candidate !== program)
  let denied: unknown
  for (const directory of directories) {
    const unquoted =
      process.platform === 'win32' && directory.startsWith('"') && directory.endsWith('"')
        ? directory.slice(1, -1)
        : directory
    for (const candidate of candidates) {
      context.signal.throwIfAborted()
      const file = resolve(context.cwd, unquoted, candidate)
      const metadata = await optionalStat(file)
      if (!metadata?.isFile()) continue
      if (process.platform !== 'win32') {
        try {
          await access(file, constants.X_OK)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EACCES') throw error
          denied = error
          continue
        }
      }
      if (!accept || (await accept(file))) return file
    }
  }
  if (denied) throw denied
  throw new AppError('NOT_FOUND', workbenchMainText('process.programMissing', { program }))
}

async function resolveNodeExecutable(context: WorkbenchProcessContext): Promise<string> {
  if (context.runtime?.node) return resolveSelectedRuntime(context.runtime.node, 'Node.js', context)
  const file = await findProgram('node', context)
  await requireNativeExecutable(file, 'node')
  return file
}

export async function resolvePythonExecutable(
  fromDirectory: string,
  context: WorkbenchProcessContext
): Promise<WorkbenchResolvedProcess> {
  if (context.runtime?.python)
    return {
      file: await resolveSelectedRuntime(context.runtime.python, 'Python', context),
      argv: [],
    }
  const windows = process.platform === 'win32'
  const executable = windows ? ['Scripts', 'python.exe'] : ['bin', 'python']
  // Keep the interpreter's invocation path. Resolving its symlink would lose pyvenv.cfg.
  for (let directory = fromDirectory; ; directory = dirname(directory)) {
    context.signal.throwIfAborted()
    const scope = getRelativePathInsideRoot(context.projectRoot, directory)
    if (scope === null) break
    const environment = join(directory, '.venv')
    if ((await optionalStat(join(environment, 'pyvenv.cfg')))?.isFile()) {
      const file = join(environment, ...executable)
      if ((await optionalStat(file))?.isFile()) {
        await requireNativeExecutable(file, 'Python')
        context.signal.throwIfAborted()
        return { file, argv: [] }
      }
    }
    if (scope === '.') break
  }

  const programs = windows ? ['python', 'python3', 'py'] : ['python3', 'python']
  for (const program of programs) {
    try {
      const file = await findProgram(program, context, async (candidate) =>
        isNativeHeader(await readFileHead(candidate))
      )
      context.signal.throwIfAborted()
      return { file, argv: program === 'py' ? ['-3'] : [] }
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'NOT_FOUND') throw error
    }
  }
  throw new AppError(
    'NOT_FOUND',
    workbenchMainText('process.programMissing', { program: 'Python' })
  )
}

function prependRuntimeDirectory(env: NodeJS.ProcessEnv, executable: string): NodeJS.ProcessEnv {
  const key =
    Object.keys(env).find((name) =>
      process.platform === 'win32' ? name.toUpperCase() === 'PATH' : name === 'PATH'
    ) ?? 'PATH'
  return {
    ...env,
    [key]: [dirname(executable), environmentValue(env, 'PATH')].filter(Boolean).join(delimiter),
  }
}

async function resolveSelectedRuntime(
  path: string,
  program: string,
  context: WorkbenchProcessContext
): Promise<string> {
  const file = resolve(context.projectRoot, path)
  if (!(await optionalStat(file))?.isFile())
    throw new AppError('NOT_FOUND', workbenchMainText('process.programMissing', { program: file }))
  if (process.platform !== 'win32') await access(file, constants.X_OK)
  await requireNativeExecutable(file, program)
  context.signal.throwIfAborted()
  return file
}

async function requireNativeExecutable(file: string, program: string): Promise<void> {
  if (!isNativeHeader(await readFileHead(file))) throw unsupportedLauncher(program)
}

async function resolveProgramLauncher(
  file: string,
  program: string,
  context: WorkbenchProcessContext
): Promise<WorkbenchResolvedProcess> {
  context.signal.throwIfAborted()
  const { header, source } = await readLauncher(file, program)
  if (isNativeHeader(header)) return { file, argv: [] }
  if (process.platform !== 'win32') {
    const shebang = readNodeShebang(header)
    if (shebang !== null) {
      if (context.runtime?.node) {
        const directive = shebang.slice(2).trim()
        const interpreter = directive.split(/[ \t]/u, 1)[0]!
        if (basename(interpreter) !== 'env') {
          const options = directive.slice(interpreter.length).trim()
          return {
            file: await resolveNodeExecutable(context),
            argv: options ? [options, file] : [file],
          }
        }
      }
      return { file, argv: [] }
    }
    throw unsupportedLauncher(program)
  }
  if (extname(file).toLowerCase() !== '.cmd') throw unsupportedLauncher(program)
  if (source === null) throw unsupportedLauncher(program)
  if ((program === 'npm' || program === 'npx') && source === npmInstallerShim(program))
    return resolveNpmInstaller(file, program, context)
  const shim = readNodeCommandShim(source)
  if (shim === null) throw unsupportedLauncher(program)
  const localNode = context.runtime?.node ? null : await resolveLocalShimNode(file)
  const env =
    shim.removeJavaScriptExtension === 'always' || localNode === null
      ? withoutJavaScriptPathExtension(context.env)
      : undefined
  const node = localNode ?? (await resolveNodeExecutable(env ? { ...context, env } : context))
  const script = resolve(dirname(file), shim.script)
  if (!(await optionalStat(script))?.isFile() || !(await isNodeScript(script)))
    throw unsupportedLauncher(program)
  return { file: node, argv: [...shim.nodeArgv, script], env }
}

async function readLauncher(
  file: string,
  program: string
): Promise<{ header: Buffer; source: Nullable<string> }> {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(LauncherMaxBytes + 1)
    let length = await fillFileBuffer(handle, buffer, 0, 4_096)
    const header = buffer.subarray(0, length)
    if (
      isNativeHeader(header) ||
      process.platform !== 'win32' ||
      extname(file).toLowerCase() !== '.cmd'
    )
      return { header, source: null }
    length = await fillFileBuffer(handle, buffer, length, buffer.length)
    if (length > LauncherMaxBytes) throw unsupportedLauncher(program)
    return {
      header,
      source: buffer.subarray(0, length).toString('utf8').replace(/\r\n/gu, '\n').trim(),
    }
  } finally {
    await handle.close()
  }
}

async function fillFileBuffer(
  handle: FileHandle,
  buffer: Buffer,
  offset: number,
  limit: number
): Promise<number> {
  let cursor = offset
  while (cursor < limit) {
    const { bytesRead } = await handle.read(buffer, cursor, limit - cursor, cursor)
    if (bytesRead === 0) break
    cursor += bytesRead
  }
  return cursor
}

function withoutJavaScriptPathExtension(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const derived = { ...env }
  for (const key of Object.keys(derived)) if (key.toUpperCase() === 'PATHEXT') delete derived[key]
  const extensions = (environmentValue(env, 'PATHEXT') ?? '').replace(/;\.JS;/giu, ';')
  if (extensions) derived.PATHEXT = extensions
  return derived
}

/** This is the complete npm installer template, not a guessed neighboring npm installation. */
function npmInstallerShim(program: 'npm' | 'npx'): string {
  const variable = program === 'npm' ? 'NPM' : 'NPX'
  return `:: Created by npm, please don't edit manually.
@ECHO OFF

SETLOCAL

SET "NODE_EXE=%~dp0\\node.exe"
IF NOT EXIST "%NODE_EXE%" (
  SET "NODE_EXE=node"
)

SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"
SET "${variable}_CLI_JS=%~dp0\\node_modules\\npm\\bin\\${program}-cli.js"
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (
  SET "NPM_PREFIX_${variable}_CLI_JS=%%F\\node_modules\\npm\\bin\\${program}-cli.js"
)
IF EXIST "%NPM_PREFIX_${variable}_CLI_JS%" (
  SET "${variable}_CLI_JS=%NPM_PREFIX_${variable}_CLI_JS%"
)

"%NODE_EXE%" "%${variable}_CLI_JS%" %*`
}

async function resolveNpmInstaller(
  shim: string,
  program: 'npm' | 'npx',
  context: WorkbenchProcessContext
): Promise<WorkbenchResolvedProcess> {
  const localNode = context.runtime?.node ? null : await resolveLocalShimNode(shim)
  const node = localNode ?? (await resolveNodeExecutable(context))
  const prefixScript = join(dirname(shim), 'node_modules', 'npm', 'bin', 'npm-prefix.js')
  if (!(await optionalStat(prefixScript))?.isFile() || !(await isNodeScript(prefixScript)))
    throw unsupportedLauncher(program)
  const output = await queryCli(node, [prefixScript], program, context)
  const prefix = output.replace(/\r?\n$/u, '')
  if (!isString(prefix) || !isAbsolute(prefix) || /[\r\n]/u.test(prefix)) {
    throw new AppError('UNAVAILABLE', workbenchMainText('process.cliQueryFailed', { program }))
  }
  const redirected = join(prefix, 'node_modules', 'npm', 'bin', `${program}-cli.js`)
  const file = (await optionalStat(redirected))
    ? redirected
    : join(dirname(shim), 'node_modules', 'npm', 'bin', `${program}-cli.js`)
  if (!(await optionalStat(file))?.isFile() || !(await isNodeScript(file)))
    throw unsupportedLauncher(program)
  return { file: node, argv: [file] }
}

async function resolveLocalShimNode(shim: string): Promise<Nullable<string>> {
  const local = join(dirname(shim), 'node.exe')
  if (await optionalStat(local)) {
    await requireNativeExecutable(local, 'node')
    return local
  }
  return null
}

function readNodeCommandShim(source: string): Nullable<{
  script: string
  nodeArgv: string[]
  removeJavaScriptExtension: 'always' | 'without-local-node'
}> {
  const current =
    /^@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT \/b\n:start\nSETLOCAL\nCALL :find_dp0\n\nIF EXIST "%dp0%\\node\.exe" \(\n {2}SET "_prog=%dp0%\\node\.exe"\n\) ELSE \(\n {2}SET "_prog=node"\n\)\n\nendLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & set PATHEXT=%PATHEXT:;\.JS;=;% & "%_prog%" ([^\n]*?) "%dp0%\\([^"\n]+)" %\*$/iu.exec(
      source
    )
  const direct =
    /^@IF EXIST "%~dp0\\node\.exe" \(\n[ \t]+"%~dp0\\node\.exe" ([^\n]*?) "%~dp0\\([^"\n]+)" %\*\n\) ELSE \(\n[ \t]+@SETLOCAL\n[ \t]+@SET PATHEXT=%PATHEXT:;\.JS;=;%\n[ \t]+node \1 "%~dp0\\\2" %\*\n\)$/iu.exec(
      source
    )
  const match = current ?? direct
  if (match === null || /[%!^&|<>\0]/u.test(match[2]!)) return null
  const flags = match[1]!.trim()
  if (flags && !/^[A-Za-z0-9_./:=+,-]+(?:[ \t]+[A-Za-z0-9_./:=+,-]+)*$/u.test(flags)) return null
  return {
    script: match[2]!,
    nodeArgv: flags ? flags.split(/[ \t]+/u) : [],
    removeJavaScriptExtension: current ? 'always' : 'without-local-node',
  }
}

function readNodeShebang(header: Buffer): Nullable<string> {
  const line = header.toString('utf8').split(/\r?\n/u, 1)[0]!
  if (!line.startsWith('#!')) return null
  const words = line
    .slice(2)
    .trim()
    .split(/[ \t]+/u)
  const interpreter = words[0]!
  if (isAbsolute(interpreter) && basename(interpreter) === 'node') return line
  if (isAbsolute(interpreter) && basename(interpreter) === 'env') {
    const program = words[1] === '-S' ? words[2] : words[1]
    if (program === 'node') return line
  }
  return null
}

async function isNodeScript(file: string): Promise<boolean> {
  const header = await readFileHead(file)
  if (isNativeHeader(header)) return false
  if (header.subarray(0, 2).toString() === '#!') return readNodeShebang(header) !== null
  return ['.js', '.cjs', '.mjs'].includes(extname(file).toLowerCase())
}

function isNativeHeader(header: Buffer): boolean {
  if (header.length < 4) return false
  if (process.platform === 'win32') return header[0] === 0x4d && header[1] === 0x5a
  const magic = header.readUInt32BE(0)
  if (process.platform !== 'darwin') return magic === 0x7f454c46
  return (
    magic === 0xfeedface ||
    magic === 0xfeedfacf ||
    magic === 0xcefaedfe ||
    magic === 0xcffaedfe ||
    magic === 0xcafebabe ||
    magic === 0xbebafeca ||
    magic === 0xcafebabf ||
    magic === 0xbfbafeca
  )
}

async function readFileHead(file: string): Promise<Buffer> {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(4_096)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function unsupportedLauncher(program: string): AppError {
  return new AppError('UNAVAILABLE', workbenchMainText('process.unsupportedLauncher', { program }))
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

async function optionalStat(file: string): Promise<Nullable<Awaited<ReturnType<typeof stat>>>> {
  try {
    return await stat(file)
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

async function optionalRealpath(file: string): Promise<Nullable<string>> {
  try {
    return await realpath(file)
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

async function readOptionalFile(file: string): Promise<Nullable<string>> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

/** Register ownership before spawning; request completion and confirmed resource closure are separate receipts. */
export async function queryCli(
  file: string,
  argv: string[],
  program: string,
  context: WorkbenchProcessContext,
  timeoutMs = CliQueryTimeoutMs,
  maxBytes = CliQueryMaxBytes,
  options?: { stdin?: string; acceptedExitCodes?: readonly number[] }
): Promise<string> {
  context.signal.throwIfAborted()
  const query = new CliQuery(program, context, timeoutMs, maxBytes, options?.acceptedExitCodes)
  try {
    context.registerCliQuery(query)
  } catch (error) {
    query.rejectBeforeSpawn(error)
    return query.result
  }
  query.start(file, argv, context.env, options?.stdin)
  return query.result
}

class CliQuery implements WorkbenchCliQuery {
  readonly settled: Promise<void>
  readonly closed: Promise<void>
  readonly result: Promise<string>
  private readonly id = randomUUID()
  private readonly deadline: number
  private readonly chunks: Buffer[] = []
  private readonly failures: unknown[] = []
  private readonly cleanupErrors: unknown[] = []
  private readonly killAttempts: Array<Record<string, unknown>> = []
  private readonly stopTimer: ReturnType<typeof setTimeout>
  private readonly deadlineTimer: ReturnType<typeof setTimeout>
  private resolveSettled!: () => void
  private resolveClosed!: () => void
  private resolveResult!: (output: string) => void
  private rejectResult!: (error: unknown) => void
  private child?: ChildProcess
  private terminationChild?: ChildProcess
  private noChild = false
  private queryClosed = false
  private terminationClosed = false
  private closedConfirmed = false
  private requestSettled = false
  private terminationStarted = false
  private bytes = 0
  private exitCode: Nullable<number> = null
  private exitSignal: Nullable<NodeJS.Signals> = null
  private terminationExitCode: Nullable<number> = null
  private terminationExitSignal: Nullable<NodeJS.Signals> = null
  private readonly onAbort = (): void => {
    this.stop()
  }

  constructor(
    private readonly program: string,
    private readonly context: WorkbenchProcessContext,
    timeoutMs: number,
    private readonly maxBytes: number,
    private readonly acceptedExitCodes: readonly number[] = [0]
  ) {
    this.deadline = Date.now() + timeoutMs
    this.settled = new Promise((resolve) => {
      this.resolveSettled = resolve
    })
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve
    })
    this.result = new Promise((resolve, reject) => {
      this.resolveResult = resolve
      this.rejectResult = reject
    })
    this.stopTimer = setTimeout(
      () => {
        this.failures.push(this.timeoutError())
        this.beginTermination()
      },
      Math.max(0, this.deadline - CliQueryTerminationMs - Date.now())
    )
    this.deadlineTimer = setTimeout(
      () => {
        if (this.failures.length === 0) this.failures.push(this.timeoutError())
        this.beginTermination()
        this.forceKillOwnedProcesses()
        this.finishRequest()
      },
      Math.max(0, this.deadline - Date.now())
    )
    context.signal.addEventListener('abort', this.onAbort, { once: true })
  }

  public start(file: string, argv: string[], env: NodeJS.ProcessEnv, stdin?: string): void {
    if (this.requestSettled) return
    if (this.context.signal.aborted) {
      this.stop()
      return
    }
    if (Date.now() >= this.deadline - CliQueryTerminationMs) {
      this.rejectBeforeSpawn(this.timeoutError())
      return
    }
    let child: ChildProcess
    try {
      child = spawn(file, argv, {
        cwd: this.context.cwd,
        env,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      this.rejectBeforeSpawn(this.queryError(error))
      return
    }
    this.child = child
    child.stdout?.on('data', (chunk: Buffer) => this.consume(chunk, true))
    child.stderr?.on('data', (chunk: Buffer) => this.consume(chunk, false))
    child.on('error', (error: unknown) => {
      this.failures.push(this.queryError(error))
      this.beginTermination()
    })
    child.once('close', (code, signal) => {
      this.queryClosed = true
      this.exitCode = code
      this.exitSignal = signal
      if (
        (code === null || !this.acceptedExitCodes.includes(code) || signal !== null) &&
        this.failures.length === 0
      )
        this.failures.push(this.queryError())
      this.confirmClosed()
    })
    // A missing module or a formatter that ignores the input may close stdin first.
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(stdin)
  }

  public rejectBeforeSpawn(error: unknown): void {
    this.failures.push(error)
    this.noChild = true
    this.confirmClosed()
  }

  public stop(): void {
    if (this.closedConfirmed) return
    if (this.failures.length === 0)
      this.failures.push(
        this.context.signal.aborted ? this.context.signal.reason : createAbortError()
      )
    this.beginTermination()
    if (this.requestSettled) this.forceKillOwnedProcesses()
  }

  public diagnostics(): Record<string, unknown> {
    return {
      id: this.id,
      pid: this.child?.pid ?? null,
      program: this.program,
      cwd: this.context.cwd,
      projectRoot: this.context.projectRoot,
      deadline: this.deadline,
      settled: this.requestSettled,
      closed: this.closedConfirmed,
      queryClosed: this.noChild || this.queryClosed,
      exitCode: this.exitCode,
      exitSignal: this.exitSignal,
      errors: this.failures.map((error) => AppError.from(error).toJSON()),
      termination: {
        started: this.terminationStarted,
        pid: this.terminationChild?.pid ?? null,
        closed: !this.terminationChild || this.terminationClosed,
        exitCode: this.terminationExitCode,
        signal: this.terminationExitSignal,
        attempts: [...this.killAttempts],
        errors: this.cleanupErrors.map((error) => AppError.from(error).toJSON()),
      },
    }
  }

  private consume(chunk: Buffer, stdout: boolean): void {
    if (!this.requestSettled) this.context.onCliOutput?.(chunk)
    this.bytes += chunk.length
    if (this.bytes > this.maxBytes) {
      if (!this.failures.some((error) => error instanceof AppError && error.code === 'LIMIT')) {
        this.failures.push(new AppError('LIMIT', workbenchMainText('process.cliQueryTooLarge')))
      }
      this.beginTermination()
    } else if (stdout && !this.requestSettled) this.chunks.push(chunk)
  }

  private beginTermination(): void {
    if (this.terminationStarted || this.closedConfirmed) return
    this.terminationStarted = true
    if (!this.child) {
      this.noChild = true
      this.confirmClosed()
      return
    }
    if (this.queryClosed) {
      this.confirmClosed()
      return
    }
    if (process.platform !== 'win32') {
      this.killQueryGroup()
      return
    }
    if (!this.child.pid) return
    if (Date.now() >= this.deadline) {
      this.killChild(this.child, this.queryClosed)
      return
    }
    try {
      const termination = spawn('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      this.terminationChild = termination
      termination.stdout?.resume()
      termination.stderr?.resume()
      termination.on('error', (error: unknown) => {
        this.cleanupErrors.push(error)
        this.killChild(this.child, this.queryClosed)
      })
      termination.once('close', (code, signal) => {
        this.terminationClosed = true
        this.terminationExitCode = code
        this.terminationExitSignal = signal
        if (code !== 0 || signal !== null) {
          this.cleanupErrors.push(
            this.queryError({ terminationExitCode: code, terminationSignal: signal })
          )
          this.killChild(this.child, this.queryClosed)
        }
        this.confirmClosed()
      })
    } catch (error) {
      this.cleanupErrors.push(error)
      this.killChild(this.child, this.queryClosed)
    }
  }

  private forceKillOwnedProcesses(): void {
    if (!this.queryClosed && this.child) {
      if (process.platform === 'win32') this.killChild(this.child, false)
      else this.killQueryGroup()
    }
    this.killChild(this.terminationChild, this.terminationClosed)
  }

  private killQueryGroup(): void {
    if (!this.child?.pid || this.queryClosed) return
    try {
      process.kill(-this.child.pid, 'SIGKILL')
      this.killAttempts.push({
        target: 'query-group',
        pid: this.child.pid,
        accepted: true,
        at: Date.now(),
      })
    } catch (error) {
      this.killAttempts.push({
        target: 'query-group',
        pid: this.child.pid,
        error: AppError.from(error).toJSON(),
        at: Date.now(),
      })
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') this.cleanupErrors.push(error)
      this.killChild(this.child, this.queryClosed)
    }
  }

  private killChild(child: ChildProcess | undefined, closed: boolean): void {
    if (!child || closed) return
    try {
      const accepted = child.kill('SIGKILL')
      this.killAttempts.push({
        target: child === this.child ? 'query' : 'termination',
        pid: child.pid ?? null,
        accepted,
        at: Date.now(),
      })
    } catch (error) {
      this.killAttempts.push({
        target: child === this.child ? 'query' : 'termination',
        pid: child.pid ?? null,
        error: AppError.from(error).toJSON(),
        at: Date.now(),
      })
      this.cleanupErrors.push(error)
    }
  }

  private confirmClosed(): void {
    if ((!this.noChild && !this.queryClosed) || (this.terminationChild && !this.terminationClosed))
      return
    this.closedConfirmed = true
    this.resolveClosed()
    this.finishRequest()
  }

  private finishRequest(): void {
    if (this.requestSettled) return
    this.requestSettled = true
    clearTimeout(this.stopTimer)
    clearTimeout(this.deadlineTimer)
    this.context.signal.removeEventListener('abort', this.onAbort)
    const failures = [...this.failures, ...this.cleanupErrors]
    if (failures.length === 0 && !this.context.signal.aborted && Date.now() >= this.deadline)
      failures.push(this.timeoutError())
    if (this.context.signal.aborted && !failures.includes(this.context.signal.reason))
      failures.push(this.context.signal.reason)
    if (!this.closedConfirmed) failures.push(this.timeoutError())
    if (failures.length === 0) this.resolveResult(Buffer.concat(this.chunks).toString('utf8'))
    else if (failures.length === 1) this.rejectResult(failures[0])
    else {
      const primary = this.context.signal.aborted ? this.context.signal.reason : failures[0]
      const code = this.context.signal.aborted ? 'CANCELLED' : AppError.from(primary).code
      this.rejectResult(
        new AppError(
          code,
          AppError.getMessage(primary),
          new AggregateError(failures, 'CLI query and cleanup failed'),
          this.diagnostics()
        )
      )
    }
    this.chunks.length = 0
    this.resolveSettled()
  }

  private timeoutError(): AppError {
    return new AppError(
      'TIMEOUT',
      workbenchMainText('process.cliQueryTimedOut'),
      undefined,
      this.diagnostics()
    )
  }

  private queryError(cause?: unknown): AppError {
    return new AppError(
      'UNAVAILABLE',
      workbenchMainText('process.cliQueryFailed', { program: this.program }),
      cause
    )
  }
}
