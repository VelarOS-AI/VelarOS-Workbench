import type { WorkbenchProjectToolTarget, WorkbenchShellScriptTarget } from './contracts/workbench'
import type { WorkbenchNativeDebugTarget } from './workbenchDebugger'

const Programs = [
  'cargo',
  'clang-check',
  'cmake',
  'ctest',
  'dart',
  'dotnet',
  'flutter',
  'go',
  'gradle',
  'java',
  'make',
  'mvn',
  'swift',
] as const satisfies readonly WorkbenchProjectToolTarget['program'][]

/** Maven 和 Gradle 在 Windows 上可能通过批处理启动，只接受不含 shell 元字符的任务参数。 */
export function readWorkbenchProjectToolTarget(value: {
  program?: unknown
  argv?: unknown
  runExecutable?: unknown
}): WorkbenchProjectToolTarget | null {
  const { argv, runExecutable } = value
  const program = Programs.find((candidate) => candidate === value.program)
  if (!program || !Array.isArray(argv) || !argv.length) return null
  const safeArgument =
    program === 'mvn' || program === 'gradle'
      ? isWorkbenchBatchToolArgument
      : (arg: string) => /^[^\0]+$/u.test(arg)
  const arguments_ = [...(argv as unknown[])]
  if (
    !arguments_.every(
      (argument): argument is string => typeof argument === 'string' && safeArgument(argument)
    )
  )
    return null
  const process: WorkbenchProjectToolTarget = { kind: 'project-tool', program, argv: arguments_ }
  if (program === 'clang-check' && (arguments_.length !== 1 || /[\r\n]/u.test(arguments_[0]!)))
    return null
  if (runExecutable !== undefined) {
    if (runExecutable !== true || !readWorkbenchCmakeExecutableTarget(process)) return null
    process.runExecutable = true
  }
  return process
}

export function readWorkbenchCmakeExecutableTarget({
  program,
  argv,
}: Pick<WorkbenchProjectToolTarget, 'program' | 'argv'>):
  | Extract<WorkbenchNativeDebugTarget, { kind: 'cmake-executable' }>
  | undefined {
  if (program !== 'cmake') return undefined
  // Keep a preset or build directory with spaces as one argument.
  const command = argv.join('\0')
  const preset =
    /^--build\0--preset\0(?!-)([^\0\r\n]{1,160})(?:\0--target\0(\w[\w.+-]{0,159}))?$/u.exec(command)
  if (preset) {
    const [, buildPreset, target] = preset
    return { kind: 'cmake-executable', buildPreset: buildPreset!, ...(target && { target }) }
  }
  const build =
    /^--build\0(?!-)([^\0\r\n]{1,1000})\0--config\0(\w[\w.-]{0,79})\0--target\0(\w[\w.+-]{0,159})$/u.exec(
      command
    )
  if (build) {
    const [, buildDirectory, configuration, target] = build
    return {
      kind: 'cmake-executable',
      buildDirectory: buildDirectory!,
      configuration: configuration!,
      target: target!,
    }
  }
  return undefined
}

export function isWorkbenchBatchToolArgument(value: string): boolean {
  // CMD launchers may re-expand their arguments. Limit the fallback to simple tokens.
  return /^[\p{L}\p{N}_.$:=/#,+ -]+$/u.test(value)
}

export interface WorkbenchJvmProjectDebugTarget {
  kind: 'jvm-project'
  program: 'gradle' | 'mvn'
  argv: string[]
}

const GradleDebugArguments =
  /^(?::(?:[\p{L}\p{N}_.-]+:)*)?(?:run|bootRun|test)(?:\0--console=plain)*(?:\0--tests\0[\p{L}\p{N}_.$ -]+)*$/u
const MavenDebugArguments =
  /^(?:spring-boot:run|(?:-pl\0\.\/[^\0]+\0-am\0)?test(?:\0-Dtest=[\p{L}\p{N}_.$#, -]+\0-Dsurefire\.failIfNoSpecifiedTests=false)?|compile\0exec:java\0-Dexec\.mainClass=[\p{L}\p{N}_.$]+)$/u

export function readWorkbenchJvmProjectDebugTarget(
  target: Pick<WorkbenchProjectToolTarget, 'program' | 'argv'>
): WorkbenchJvmProjectDebugTarget | undefined {
  const { program, argv } = target
  if (program !== 'gradle' && program !== 'mvn') return undefined
  // An argument separator preserves spaces in the selected Maven module path.
  const supported = program === 'gradle' ? GradleDebugArguments : MavenDebugArguments
  return supported.test(argv.join('\0')) ? { kind: 'jvm-project', program, argv } : undefined
}

export interface WorkbenchDartDebugTarget {
  kind: 'dart-debug'
  program: 'dart' | 'flutter'
  script: string
  args: string[]
  test: boolean
  device?: string
}

export function readWorkbenchDartDebugTarget(
  target: Pick<WorkbenchProjectToolTarget, 'program' | 'argv'>
): WorkbenchDartDebugTarget | undefined {
  const { program, argv } = target
  if (program !== 'dart' && program !== 'flutter') return undefined
  const [action, ...parameters] = argv
  const isDartFile = (path: string) => /^(?!-)[^\0\r\n]+\.dart$/iu.test(path)
  if (action === 'run') {
    const [flag, id] = parameters
    const selectDevice = program === 'flutter' && (flag === '-d' || flag === '--device-id')
    if (selectDevice && (!id || !isWorkbenchFlutterDevice(id))) return undefined
    const [script, ...args] = selectDevice ? parameters.slice(2) : parameters
    if (script && isDartFile(script))
      return {
        kind: 'dart-debug',
        program,
        script,
        args,
        test: false,
        ...(selectDevice && { device: id }),
      }
    return undefined
  }
  const [script, ...args] = parameters
  if (action !== 'test' || script !== '--reporter' || args[0] !== 'expanded') return undefined
  const [, testFile = 'test'] = args
  if (args.length <= 2 && (testFile === 'test' || isDartFile(testFile)))
    return { kind: 'dart-debug', program, script: testFile, args: [], test: true }
  return undefined
}

export function isWorkbenchFlutterDevice(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/u.test(value)
}

export function isWorkbenchNativeTargetName(value: unknown): value is string {
  return typeof value === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,159}$/u.test(value)
}

export function isWorkbenchCargoFeatures(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 4000 &&
    /^[\p{XID_Start}0-9_][\p{XID_Continue}.+\-/?, ]*$/u.test(value)
  )
}

export function readWorkbenchShellScriptTarget(value: {
  script?: unknown
  interpreter?: unknown
  action?: unknown
}): WorkbenchShellScriptTarget | null {
  const { script, interpreter, action } = value
  if (
    typeof script !== 'string' ||
    !script ||
    /[\0\r\n]/u.test(script) ||
    (interpreter !== 'bash' && interpreter !== 'sh' && interpreter !== 'pwsh') ||
    (action !== 'run' && action !== 'check')
  )
    return null
  return { kind: 'shell-script', script, interpreter, action }
}
