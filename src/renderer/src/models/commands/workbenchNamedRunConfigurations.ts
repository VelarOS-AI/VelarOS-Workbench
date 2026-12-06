/**
 * 运行配置可以使用 shell 原文、可调试的 Node.js 程序或检测任务的结构化启动参数。
 *
 * 这里读写本机配置和项目配置的本机环境变量。共享定义由 workbenchSharedRunConfigurations 读写。
 * 读出来的每一项都重新校验：
 * 认不出的项丢掉，工作目录不在项目里的退回项目根，环境变量不合规的整表清空——存储里的东西可能来自更早的版本
 * 或者被手改过，不能原样信。
 *
 * 这个模块在工作区外壳包里（▶ 要读配置、跑配置），只放读写与运行用得到的；对话框里编辑草稿的那部分在
 * `workbenchRunConfigurationDrafts.ts`，随对话框按需加载。
 */
import { AppError, isArray, isString, Log, Result } from '@velaros-ai/velaros/core'
import type { Result as ResultType } from '@velaros-ai/velaros/core/result'
import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'

import type { WorkbenchProcessTarget } from '@shared/contracts/workbench'
import { isWorkbenchDebugPort, type WorkbenchDebuggerLaunchTarget } from '@shared/workbenchDebugger'
import {
  isWorkbenchCargoFeatures,
  isWorkbenchNativeTargetName,
  readWorkbenchCmakeExecutableTarget,
  readWorkbenchDartDebugTarget,
  readWorkbenchJvmProjectDebugTarget,
} from '@shared/workbenchProjectTool'
import {
  readWorkbenchRunEnvironment,
  type WorkbenchRunEnvironment,
} from '@shared/workbenchRunEnvironment'

import { createLocalStorageJsonStore, type StorageLike } from '../../support/localStorageJsonStore'

import {
  describeWorkbenchProcessTarget,
  readWorkbenchGeneratedRunLaunch,
  type WorkbenchRunCommand,
  type WorkbenchRunSessionLaunchOptions,
  workbenchRunCommandKey,
} from './workbenchCommandLines'

type WorkbenchRunSessionDebugTarget = Extract<
  WorkbenchDebuggerLaunchTarget,
  { kind: 'node-script' }
>

/** `detected` 复用启动器的结构化目标，保留原始参数边界。 */
type WorkbenchAttachConfigurationType = 'attach-node' | 'attach-jvm'
export type WorkbenchRunConfigurationType =
  | 'command'
  | 'node'
  | 'python'
  | 'detected'
  | WorkbenchAttachConfigurationType

export function isWorkbenchAttachConfiguration(
  type: unknown
): type is WorkbenchAttachConfigurationType {
  return type === 'attach-node' || type === 'attach-jvm'
}

export function readWorkbenchAttachPort(value: string): number | null {
  const port = Number(value)
  return /^\d{1,5}$/u.test(value.trim()) && isWorkbenchDebugPort(port) ? port : null
}
export type WorkbenchRunConfigurationStorage = 'project' | 'temporary'

export interface WorkbenchNamedRunConfiguration {
  id: string
  name: string
  type: WorkbenchRunConfigurationType
  /** `command` 型：在 shell 里执行的命令；`node` 型是空串。 */
  command: string
  /** `node` 型：要跑的脚本，项目里的相对路径（`/` 分隔）；`command` 型是空串。 */
  script: string
  /** `node` 型：传给脚本的参数，shell 里的原文。 */
  args: string
  /** 工作目录：项目里的相对路径（`/` 分隔），空串是项目根。 */
  cwd: string
  /** 环境变量，盖在终端环境之上。 */
  env: WorkbenchRunEnvironment
  storage?: WorkbenchRunConfigurationStorage
  process?: WorkbenchProcessTarget
}

export const WORKBENCH_RUN_CONFIGURATIONS_CHANGED_EVENT =
  'velaros:workbench-run-configurations-changed'
export const RUN_CONFIGURATIONS_STORAGE_KEY = 'velaros.workbench.run-configurations.v1'
export const WorkbenchRunConfigurationNameMaxLength = 80

export const MaxWorkbenchRunConfigurationsPerScope = 50
const MaxTemporaryConfigurations = 5
const MaxIdLength = 120
const MaxCommandLength = 8_000
const MaxCwdLength = 1_000
const log = Log.tag('workbench-run-configurations')

/**
 * 工作目录（以及 Node 程序的脚本）收成项目里的相对路径：分隔符统一成 `/`，去掉开头的 `./` 和结尾的 `/`；
 * `.`、空白都是项目根（空串）。绝对路径、带 `..` 的路径不在项目里，返回 null。真去起进程时主进程还会按真实
 * 路径再查一遍。
 */
export function normalizeWorkbenchRunConfigurationCwd(input: string): Nullable<string> {
  const normalized = input.trim().replace(/\\/gu, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return null

  const segments = normalized.split('/').filter((segment) => segment && segment !== '.')
  if (segments.includes('..')) return null
  const cwd = segments.join('/')
  return cwd.length > MaxCwdLength ? null : cwd
}

export function parseWorkbenchPythonArguments(args: string): string[] | null {
  if (!args.trim()) return []
  try {
    const values: unknown = JSON.parse(args)
    return Array.isArray(values) &&
      values.every((value) => typeof value === 'string' && !value.includes('\0'))
      ? (values as string[])
      : null
  } catch {
    return null
  }
}

/**
 * 把一份外来的数据读成配置；缺名称、缺 id、命令型缺命令、Node 程序缺脚本（或者脚本不在项目里、长得离谱）的
 * 不算数，返回 null。种类认不出来的当命令型。
 */
export function normalizeWorkbenchNamedRunConfiguration(
  value: unknown
): Nullable<WorkbenchNamedRunConfiguration> {
  if (!isRecord(value)) return null

  const id = isString(value.id) ? value.id.trim() : ''
  const name = isString(value.name) ? value.name.trim() : ''
  if (!id || id.length > MaxIdLength) return null
  if (!name || name.length > WorkbenchRunConfigurationNameMaxLength) return null

  const shared = {
    id,
    name,
    cwd: (isString(value.cwd) ? normalizeWorkbenchRunConfigurationCwd(value.cwd) : null) ?? '',
    env: readWorkbenchRunEnvironment(value.env) ?? {},
    ...(value.storage === 'project' || value.storage === 'temporary'
      ? { storage: value.storage as WorkbenchRunConfigurationStorage }
      : {}),
  }
  if (value.type === 'detected') {
    const process = readWorkbenchGeneratedRunLaunch({ process: value.process })?.process
    if (!process || JSON.stringify(process).length > MaxCommandLength * 2) return null
    return { ...shared, type: 'detected', command: '', script: '', args: '', process }
  }
  if (isWorkbenchAttachConfiguration(value.type)) {
    const port = isString(value.command) ? readWorkbenchAttachPort(value.command) : null
    return port
      ? { ...shared, type: value.type, command: String(port), script: '', args: '' }
      : null
  }
  // Older versions treated an unknown type carrying a command as a shell run.
  if (
    value.type === 'node' ||
    (value.type === 'python' && (!isString(value.command) || !value.command.trim()))
  ) {
    const script = isString(value.script)
      ? normalizeWorkbenchRunConfigurationCwd(value.script)
      : null
    const args = isString(value.args) ? value.args.trim() : ''
    if (
      !script ||
      args.length > MaxCommandLength ||
      (value.type === 'python' && parseWorkbenchPythonArguments(args) === null)
    )
      return null

    return { ...shared, type: value.type, command: '', script, args }
  }

  const command = isString(value.command) ? value.command.trim() : ''
  if (!command || command.length > MaxCommandLength) return null

  return { ...shared, type: 'command', command, script: '', args: '' }
}

export function normalizeWorkbenchRunConfigurationList(
  value: unknown
): WorkbenchNamedRunConfiguration[] {
  if (!isArray(value)) return []

  const seenIds = new Set<string>()
  const configurations: WorkbenchNamedRunConfiguration[] = []
  for (const item of value) {
    const configuration = normalizeWorkbenchNamedRunConfiguration(item)
    if (!configuration || seenIds.has(configuration.id)) continue

    seenIds.add(configuration.id)
    configurations.push(configuration)
    if (configurations.length >= MaxWorkbenchRunConfigurationsPerScope) break
  }
  return configurations
}

function normalizeConfigurationMap(
  value: unknown
): Record<string, WorkbenchNamedRunConfiguration[]> {
  if (!isRecord(value)) return {}

  const result: Record<string, WorkbenchNamedRunConfiguration[]> = {}
  for (const [projectId, list] of Object.entries(value)) {
    const configurations = normalizeWorkbenchRunConfigurationList(list).filter(
      (configuration) => configuration.storage !== 'temporary'
    )
    if (configurations.length > 0) result[projectId] = configurations
  }
  return result
}

const workbenchRunConfigurationStore = createLocalStorageJsonStore<
  Record<string, WorkbenchNamedRunConfiguration[]>
>({
  key: RUN_CONFIGURATIONS_STORAGE_KEY,
  fallback: () => ({}),
  normalize: normalizeConfigurationMap,
  log,
  readErrorMessage: '读取 workbench 运行配置失败，当作没有配置',
})

export function readWorkbenchNamedRunConfigurations(
  projectId: LooseOptional<string>,
  storage?: StorageLike
): WorkbenchNamedRunConfiguration[] {
  if (!projectId) return []

  return workbenchRunConfigurationStore.read(storage)[projectId] ?? []
}

/** 在最新原表上替换当前项目；读写失败时保留旧数据，只在落盘成功后通知窗口。 */
export function saveWorkbenchNamedRunConfigurations(
  projectId: string,
  configurations: readonly WorkbenchNamedRunConfiguration[],
  storage?: StorageLike,
  target: LooseOptional<Pick<Window, 'dispatchEvent'>> = globalThis.window
): ResultType<WorkbenchNamedRunConfiguration[]> {
  try {
    const resolved = storage ?? globalThis.localStorage
    if (!resolved) throw new Error('Workbench local storage is unavailable in this host')
    const raw = resolved.getItem(RUN_CONFIGURATIONS_STORAGE_KEY)
    const stored: unknown = raw === null ? {} : JSON.parse(raw)
    if (!isRecord(stored)) throw new TypeError('Workbench run configurations must be an object')

    const normalized = normalizeWorkbenchRunConfigurationList(
      configurations.filter((configuration) => configuration.storage !== 'temporary')
    )
    const map = { ...stored }
    if (normalized.length > 0) map[projectId] = normalized
    else delete map[projectId]
    resolved.setItem(RUN_CONFIGURATIONS_STORAGE_KEY, JSON.stringify(map))
    target?.dispatchEvent(
      new CustomEvent(WORKBENCH_RUN_CONFIGURATIONS_CHANGED_EVENT, { detail: { projectId } })
    )
    return Result.ok(normalized)
  } catch (error) {
    log.warn('写入 workbench 运行配置失败，保留原存储', { error })
    return Result.fail(AppError.from(error))
  }
}

/** `path` 相对 `directory` 怎么写（都是项目里的相对路径，`/` 分隔）。 */
function relativeToDirectory(path: string, directory: string): string {
  if (!directory) return path

  const pathSegments = path.split('/')
  const directorySegments = directory.split('/')
  let shared = 0
  while (
    shared < directorySegments.length &&
    shared < pathSegments.length - 1 &&
    pathSegments[shared] === directorySegments[shared]
  )
    shared += 1
  return [...directorySegments.slice(shared).map(() => '..'), ...pathSegments.slice(shared)].join(
    '/'
  )
}

/**
 * 这份配置显示的命令行：命令型就是用户原文；Node 程序的脚本显示成相对工作目录的路径。
 * Node 的真实脚本与 raw args 由 launch 单独交给主进程，不执行这段显示文本。
 */
export function buildWorkbenchRunConfigurationCommand(
  configuration: WorkbenchNamedRunConfiguration
): string {
  if (isWorkbenchAttachConfiguration(configuration.type))
    return `${configuration.type.slice(7)} 127.0.0.1:${configuration.command}`
  if (configuration.type === 'detected' && configuration.process)
    return describeWorkbenchProcessTarget(configuration.process)
  if (configuration.type === 'python')
    return describeWorkbenchProcessTarget({
      kind: 'python-script',
      script: relativeToDirectory(configuration.script, configuration.cwd),
      argv: parseWorkbenchPythonArguments(configuration.args) ?? [],
    })
  if (configuration.type !== 'node') return configuration.command

  return describeWorkbenchProcessTarget({
    kind: 'node-script',
    script: relativeToDirectory(configuration.script, configuration.cwd),
    args: configuration.args,
  })
}

/** 菜单里名字下面的那行小字：命令，不在项目根跑的再带上目录。 */
export function describeWorkbenchRunConfiguration(
  configuration: WorkbenchNamedRunConfiguration
): string {
  const command = buildWorkbenchRunConfigurationCommand(configuration)
  return configuration.cwd ? `${command} · ${configuration.cwd}` : command
}

/** Identify structured project tasks that resolve to one debug target. */
export function workbenchProjectDebugTarget(process: WorkbenchProcessTarget | undefined):
  | Extract<
      WorkbenchDebuggerLaunchTarget,
      {
        kind:
          | 'go-package'
          | 'jvm-source'
          | 'jvm-project'
          | 'dotnet-project'
          | 'dotnet-test'
          | 'cargo-binary'
          | 'cargo-test'
          | 'cmake-executable'
          | 'dart-debug'
          | 'swift-package'
      }
    >
  | undefined {
  if (process?.kind !== 'project-tool') return undefined
  const [action, ...args] = process.argv
  if (process.program === 'java' && action && /\.java$/iu.test(action))
    return { kind: 'jvm-source', script: action, args }
  if (process.program === 'mvn' || process.program === 'gradle')
    return readWorkbenchJvmProjectDebugTarget(process)
  if (process.program === 'dart' || process.program === 'flutter')
    return readWorkbenchDartDebugTarget(process)
  if (process.program === 'swift' && action === 'run' && isWorkbenchNativeTargetName(args[0]))
    return { kind: 'swift-package', product: args[0], args: args.slice(1) }
  if (process.program === 'cargo' && (action === 'run' || action === 'test')) {
    const separator = args.indexOf('--')
    const options = {
      args: separator < 0 ? [] : args.slice(separator + 1),
    } as { args: string[]; features?: string; profile?: string }
    const limit = separator < 0 ? args.length : separator
    let select: '--lib' | '--bin' | '--example' | '--test' | undefined
    let name: string | undefined
    for (let index = 0; index < limit; index += 1) {
      const flag = args[index]
      if (flag === '--lib' && !select) {
        select = flag
        continue
      }
      if (flag === '--release' && !options.profile) {
        options.profile = 'release'
        continue
      }
      const value = ++index < limit ? args[index] : undefined
      if (flag === '--features' && !options.features && isWorkbenchCargoFeatures(value))
        options.features = value
      else if (flag === '--profile' && !options.profile && isWorkbenchNativeTargetName(value))
        options.profile = value
      else if (
        !select &&
        (flag === '--bin' || flag === '--example' || flag === '--test') &&
        isWorkbenchNativeTargetName(value)
      ) {
        select = flag
        name = value
      } else return undefined
    }
    if (action === 'test') {
      if (select === '--lib') return { kind: 'cargo-test', select, ...options }
      if (select === '--test' || select === '--bin')
        return { kind: 'cargo-test', select, name, ...options }
      return undefined
    }
    if (!select) return { kind: 'cargo-binary', ...options }
    if (select === '--example') return { kind: 'cargo-binary', example: name, ...options }
    if (select === '--bin') return { kind: 'cargo-binary', binary: name, ...options }
    return undefined
  }
  if (process.program === 'cmake') return readWorkbenchCmakeExecutableTarget(process)
  if (process.program === 'dotnet') {
    if (action === 'test') {
      const [project, ...flags] = args
      if (!project || !/\.(?:cs|fs|vb)proj$/iu.test(project)) return undefined
      let framework: string | undefined
      let filter: string | undefined
      for (let index = 0; index < flags.length; index += 2) {
        const flag = flags[index]
        const value = flags[index + 1]
        if (!value || value.startsWith('-')) return undefined
        if (flag === '--filter' && !filter) filter = value
        else if ((flag === '--framework' || flag === '-f') && !framework) framework = value
        else return undefined
      }
      return {
        kind: 'dotnet-test',
        project,
        ...(framework && { framework }),
        ...(filter && { filter }),
      }
    }
    const [flag, project, delimiter, ...programArgs] = args
    return action === 'run' &&
      flag === '--project' &&
      project &&
      /\.(?:cs|fs|vb)proj$/iu.test(project) &&
      (args.length === 2 || delimiter === '--')
      ? { kind: 'dotnet-project', project, args: programArgs }
      : undefined
  }
  if (process.program !== 'go') return undefined
  if (action === 'run' && args[0] === '.')
    return { kind: 'go-package', mode: 'debug', args: args.slice(1) }
  if (action === 'test' && args.at(-1) === '.') {
    const flags = args.slice(0, -1)
    const debugArgs: string[] = []
    for (let index = 0; index < flags.length; index++) {
      const flag = flags[index]
      if (flag === '-v' || flag === '-fullpath') debugArgs.push('-test.' + flag.slice(1))
      else if (flag === '-run' && flags[index + 1]) debugArgs.push('-test.run', flags[++index]!)
      else return undefined
    }
    return { kind: 'go-package', mode: 'test', args: debugArgs }
  }
  return undefined
}

/**
 * 跑这份配置时命令之外要交给运行卡的：出自哪份配置，加上它的工作目录、环境变量（没有的不给）。`debug` 是
 * 调试而不是运行——只有 Node 程序能调试，别的种类照常运行。
 */
export function buildWorkbenchRunConfigurationLaunch(
  configuration: WorkbenchNamedRunConfiguration,
  debug = false
): WorkbenchRunSessionLaunchOptions {
  const launch: WorkbenchRunSessionLaunchOptions = { configurationId: configuration.id }
  if (configuration.cwd) launch.cwd = configuration.cwd
  if (Object.keys(configuration.env).length > 0) launch.env = configuration.env
  if (isWorkbenchAttachConfiguration(configuration.type)) {
    launch.debug = {
      target: {
        kind: 'local-attach',
        protocol: configuration.type === 'attach-node' ? 'node' : 'jvm',
        port: Number(configuration.command),
      },
    }
  }
  if (configuration.type === 'detected' && configuration.process) {
    const target = configuration.process
    const debugTarget =
      target.kind === 'python-script' ||
      target.kind === 'python-test' ||
      (target.kind === 'node-script' && target.testPattern !== undefined)
        ? target
        : workbenchProjectDebugTarget(target)
    if (debug && debugTarget) launch.debug = { target: debugTarget }
    if (
      !debug ||
      !debugTarget ||
      debugTarget.kind === 'dotnet-test' ||
      debugTarget.kind === 'cargo-test'
    )
      launch.process = target
  }
  if (configuration.type === 'node') {
    const target: WorkbenchRunSessionDebugTarget = {
      kind: 'node-script',
      script: configuration.script,
      args: configuration.args,
    }
    if (debug) launch.debug = { target }
    else launch.process = target
  }
  if (configuration.type === 'python') {
    const target = {
      kind: 'python-script' as const,
      script: configuration.script,
      argv: parseWorkbenchPythonArguments(configuration.args) ?? [],
    }
    if (debug) launch.debug = { target }
    else launch.process = target
  }
  return launch
}

export function canDebugWorkbenchRunConfiguration(
  configuration: WorkbenchNamedRunConfiguration
): boolean {
  return (
    isWorkbenchAttachConfiguration(configuration.type) ||
    configuration.type === 'node' ||
    configuration.type === 'python' ||
    (configuration.type === 'detected' &&
      (configuration.process?.kind === 'python-script' ||
        configuration.process?.kind === 'python-test' ||
        !!workbenchProjectDebugTarget(configuration.process)))
  )
}

export function rememberWorkbenchTemporaryRun(
  current: WorkbenchNamedRunConfiguration[],
  run: WorkbenchRunCommand
): WorkbenchNamedRunConfiguration[] {
  const launch = run.launch
  if (launch?.debug || launch?.configurationId) return current
  const key = workbenchRunCommandKey(run.command, launch)
  const existing = current.find((configuration) => {
    const { configurationId: _id, ...target } = buildWorkbenchRunConfigurationLaunch(configuration)
    return (
      workbenchRunCommandKey(buildWorkbenchRunConfigurationCommand(configuration), target) === key
    )
  })
  if (existing === current[0] && existing) return current
  const entry =
    existing ??
    normalizeWorkbenchNamedRunConfiguration({
      id: `temporary-${globalThis.crypto.randomUUID()}`,
      name: (run.label || run.command).trim().slice(0, WorkbenchRunConfigurationNameMaxLength),
      type: launch?.process ? 'detected' : 'command',
      command: run.command,
      process: launch?.process,
      cwd: launch?.cwd,
      env: launch?.env,
      storage: 'temporary',
    })
  if (!entry) return current
  return [entry, ...current.filter(({ id }) => id !== entry.id)].slice(
    0,
    MaxTemporaryConfigurations
  )
}
