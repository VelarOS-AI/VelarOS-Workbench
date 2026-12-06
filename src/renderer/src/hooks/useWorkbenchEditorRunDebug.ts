/**
 * 编辑器里「运行 / 调试」相关的扩展：测试文件的 ▶ 栏（运行与调试），JavaScript / TypeScript 文件行号上的断点，
 * 调试停下时高亮的那一行和悬停看值。编辑器组件只管把这里给的扩展挂进一个 compartment，认运行器、拼命令、
 * 记结果、存断点、问调试会话都不在组件里。
 */
import { useEffect, useMemo, useState } from 'react'
import { goLanguage } from '@codemirror/lang-go'
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import type { EditorState, Extension } from '@codemirror/state'
import { type EditorView, ViewPlugin } from '@codemirror/view'

import type {
  WorkbenchDirectoryEntry,
  WorkbenchProjectToolTarget,
} from '@shared/contracts/workbench'
import { type WorkbenchHostRuntime } from '../host/WorkbenchHost'
import { useWorkbenchI18n } from '../i18n/WorkbenchLocalizationProvider'
import {
  buildWorkbenchProcessRunCommand,
  type WorkbenchRunCommand,
  type WorkbenchRunSessionLaunchOptions,
} from '../models/commands/workbenchCommandLines'
import { workbenchProjectDebugTarget } from '../models/commands/workbenchNamedRunConfigurations'
import {
  detectWorkbenchManagedTestTarget,
  selectWorkbenchManagedTests,
} from '../models/commands/workbenchManagedTestTargets'
import {
  buildWorkbenchPythonTestCommand,
  detectWorkbenchPythonTestProject,
  isWorkbenchPythonTestPath,
} from '../models/commands/workbenchPythonTests'
import { launchWorkbenchRunSession } from '../models/commands/workbenchRunSessionBridge'
import { usesWorkbenchUnittest } from '../models/editor/workbenchPythonTestBlocks'
import {
  buildWorkbenchTestDebugTarget,
  buildWorkbenchTestRunCommand,
  detectWorkbenchTestRunner,
  isWorkbenchJavaScriptTestFilePath,
  pickWorkbenchTestRunner,
  readWorkbenchTestRunnerImport,
  type WorkbenchTestRunnerDetection,
  type WorkbenchTestRunnerProbe,
} from '../models/commands/workbenchTestRunner'
import {
  isWorkbenchDebuggableFilePath,
  readWorkbenchBreakpointLines,
  setWorkbenchBreakpointLines,
  subscribeWorkbenchBreakpoints,
} from '../models/debug/workbenchBreakpoints'
import {
  getWorkbenchDebugSession,
  readWorkbenchDebugPausedLine,
  workbenchBreakpointKey,
} from '../models/debug/workbenchDebugSession'
import { createWorkbenchBreakpointGutterExtension } from '../models/editor/workbenchBreakpointGutter'
import { createWorkbenchDebugHoverExtension } from '../models/editor/workbenchDebugHover'
import { createWorkbenchDebugPausedLineExtension } from '../models/editor/workbenchDebugPausedLine'
import { focusWorkbenchEditorActions } from '../models/editor/workbenchEditorActions'
import type { WorkbenchTestBlock } from '../models/editor/workbenchTestBlocks'
import { collectWorkbenchPythonTestBlocks } from '../models/editor/workbenchPythonTestBlocks'
import { collectWorkbenchManagedTestBlocks } from '../models/editor/workbenchManagedTestBlocks'
import { collectWorkbenchRustTestBlocks } from '../models/editor/workbenchRustTestBlocks'
import {
  createWorkbenchTestRunGutterExtension,
  type WorkbenchTestRunTarget,
} from '../models/editor/workbenchTestRunGutter'
import {
  readWorkbenchTestRunStatus,
  subscribeWorkbenchTestRunResults,
  trackWorkbenchTestRun,
  workbenchTestRunResultKey,
} from '../models/editor/workbenchTestRunResults'

interface UseWorkbenchEditorRunDebugOptions {
  projectRoot: string
  path: Nullable<string>
  /** 编辑器整个不能用时不标 ▶。 */
  disabled: boolean
  /** 工作区在编辑器之外被改动的次数：变了就重新认一次运行器（`package.json`、配置文件可能变了）。 */
  externalRevision: number
  hostRuntime: WorkbenchHostRuntime
}

type TestDetection =
  | ({ kind: 'javascript' } & WorkbenchTestRunnerDetection)
  | { kind: 'python'; cwd: string; prefersPytest: boolean }
  | { kind: 'rust'; cwd: string; argv: string[] }
  | { kind: ManagedTestLanguage; cwd: string; process: WorkbenchProjectToolTarget }

type ManagedTestLanguage = 'java' | 'kotlin' | 'dotnet'

function isManaged(language: TestDetection['kind']): language is ManagedTestLanguage {
  return language === 'java' || language === 'kotlin' || language === 'dotnet'
}

interface CachedDetection {
  revision: number
  detection: Promise<Nullable<TestDetection>>
}

/** Python 按目录识别。JS/TS 还需要读取测试文件的导入。 */
const detections = new Map<string, CachedDetection>()
const MaxCachedDetections = 64
const GoTestPath = /_test\.go$/u

function collectGoTests(
  state: EditorState,
  from: number,
  to: number,
  tree = syntaxTree(state)
): WorkbenchTestBlock[] {
  const tests: WorkbenchTestBlock[] = []
  tree.iterate({
    from,
    to,
    enter(node) {
      if (node.name !== 'FunctionDecl') return
      const declaration = node.node
      const name = declaration.getChild('DefName')
      const parameters = declaration.getChild('Parameters')
      const args = parameters?.getChildren('Parameter')
      const arg = args?.[0]
      const pointer = arg?.getChild('PointerType')
      const type =
        pointer?.getChild('QualifiedType')?.getChild('TypeName') ?? pointer?.getChild('TypeName')
      if (
        !name ||
        args?.length !== 1 ||
        (arg?.getChildren('DefName').length ?? 0) > 1 ||
        !type ||
        state.sliceDoc(type.from, type.to) !== 'T' ||
        declaration.getChild('TypeParams')
      )
        return false
      const title = state.sliceDoc(name.from, name.to)
      if (/^Test(?!\p{Ll})[\p{L}\p{Nd}_]*$/u.test(title))
        tests.push({ kind: 'test', title, pattern: title, from: node.from, to: node.to })
      return false
    },
  })
  return tests
}

function directoryOf(path: string): string {
  const normalized = path.replace(/\\/gu, '/')
  return normalized.slice(0, Math.max(0, normalized.lastIndexOf('/')))
}

function fileNameOf(path: string): string {
  return path.replace(/\\/gu, '/').split('/').at(-1) ?? path
}

function detectionKey(projectRoot: string, language: TestDetection['kind'], path: string): string {
  return [projectRoot, language, language === 'python' ? directoryOf(path) : path].join('\0')
}

async function detectRustTestTarget(
  path: string,
  probe: WorkbenchTestRunnerProbe,
  listDirectory: (path: string) => Promise<readonly WorkbenchDirectoryEntry[]>
): Promise<Nullable<TestDetection>> {
  const source = path.replaceAll('\\', '/')
  const candidates: string[] = []
  for (let directory = directoryOf(source); ; directory = directoryOf(directory)) {
    candidates.push(directory ? directory + '/Cargo.toml' : 'Cargo.toml')
    if (!directory) break
  }
  const existing = new Set(await probe.findExistingFiles(candidates))
  const manifest = candidates.find((candidate) => existing.has(candidate))
  if (!manifest) return null
  const { addWorkbenchGoCargoTasks } = await import('../models/commands/workbenchGoCargoTasks')
  let target: Nullable<TestDetection> = null
  await addWorkbenchGoCargoTasks(
    [],
    probe.readFile,
    listDirectory,
    (program, kind, _name, file, argv, cwd) => {
      if (program === 'cargo' && kind === 'test' && file === source)
        target = { kind: 'rust', cwd, argv }
    },
    [
      {
        path: manifest,
        name: 'Cargo.toml',
        type: 'file',
        size: null,
        modifiedAt: null,
        hasChildren: false,
      },
    ],
    true
  )
  return target
}

function detectCached(
  projectRoot: string,
  path: string,
  revision: number,
  hostRuntime: WorkbenchHostRuntime,
  language: TestDetection['kind']
): Promise<Nullable<TestDetection>> {
  const key = detectionKey(projectRoot, language, path)
  const cached = detections.get(key)
  if (cached?.revision === revision) return cached.detection

  const probe: WorkbenchTestRunnerProbe = {
    findExistingFiles: async (paths) => {
      const result = await hostRuntime.kernel.project.findExistingWorkbenchFiles({
        projectRoot,
        paths,
      })
      return result.ok ? result.data.paths : []
    },
    readFile: async (filePath) => {
      const result = await hostRuntime.kernel.project.readWorkbenchFile({
        projectRoot,
        path: filePath,
        maxChars: 200_000,
      })
      return result.ok ? result.data.content : null
    },
  }
  const listDirectory = async (folder: string): Promise<readonly WorkbenchDirectoryEntry[]> => {
    const result = await hostRuntime.kernel.project.listWorkbenchDirectory({
      projectRoot,
      path: folder,
      limit: 200,
    })
    return result.ok ? result.data.entries : []
  }
  const detection: Promise<Nullable<TestDetection>> =
    language === 'python'
      ? detectWorkbenchPythonTestProject(path, probe)
          .then((project): TestDetection => ({ kind: 'python', ...project }))
          .catch(() => null)
      : language === 'rust'
        ? detectRustTestTarget(path, probe, listDirectory).catch(() => null)
        : isManaged(language)
          ? probe
              .readFile(path)
              .then(async (source): Promise<Nullable<TestDetection>> => {
                if (!source || !/(?:@|\[)[\w., \t]*(?:Test|Fact|Theory)/u.test(source)) return null
                const target = await detectWorkbenchManagedTestTarget(
                  path.replaceAll('\\', '/'),
                  language,
                  probe,
                  listDirectory
                )
                return target && { kind: language, ...target }
              })
              .catch(() => null)
          : probe
              .readFile(path)
              .then((source) => detectWorkbenchTestRunner(path, probe, source))
              .then(
                (project): Nullable<TestDetection> => project && { kind: 'javascript', ...project }
              )
              .catch(() => null)
  detections.delete(key)
  detections.set(key, { revision, detection })
  while (detections.size > MaxCachedDetections) {
    const oldest = detections.keys().next().value
    if (oldest === undefined) break
    detections.delete(oldest)
  }
  return detection
}

/** 解析当前测试文件的项目和运行器。 */
function useWorkbenchTestRunnerDetection({
  projectRoot,
  path,
  externalRevision,
  hostRuntime,
}: Omit<UseWorkbenchEditorRunDebugOptions, 'disabled'>): Nullable<TestDetection> {
  const language = path?.endsWith('.rs')
    ? 'rust'
    : path?.endsWith('.java')
      ? 'java'
      : path?.endsWith('.kt')
        ? 'kotlin'
        : path?.endsWith('.cs')
          ? 'dotnet'
          : isWorkbenchPythonTestPath(path)
            ? 'python'
            : isWorkbenchJavaScriptTestFilePath(path)
              ? 'javascript'
              : null
  const scope = language && path ? detectionKey(projectRoot, language, path) : null
  // 结果按内容记：重认一遍结论没变时不换对象，▶ 栏不必重建。
  const [detected, setDetected] = useState<{ scope: string; serialized: string }>()

  useEffect(() => {
    if (!path || !scope || !language) return undefined

    let cancelled = false
    void detectCached(projectRoot, path, externalRevision, hostRuntime, language).then(
      (detection) => {
        if (cancelled) return
        const serialized = JSON.stringify(detection)
        setDetected((current) =>
          current?.scope === scope && current.serialized === serialized
            ? current
            : { scope, serialized }
        )
      }
    )
    return () => {
      cancelled = true
    }
  }, [externalRevision, hostRuntime, language, projectRoot, scope, path])

  const serialized = scope && detected?.scope === scope ? detected.serialized : null
  return useMemo(
    () => (serialized ? (JSON.parse(serialized) as Nullable<TestDetection>) : null),
    [serialized]
  )
}

/**
 * 命令面板里「眼前这个编辑器」的动作归最近得到焦点的编辑器（编辑区可以拆成左右两组）：焦点进来就登记一下。
 */
const focusedEditorTracker = ViewPlugin.fromClass(
  class {
    public constructor(view: EditorView) {
      if (view.hasFocus) focusWorkbenchEditorActions(view)
    }
  },
  {
    eventHandlers: {
      focus(_event, view) {
        focusWorkbenchEditorActions(view)
      },
    },
  }
)

/** 测试文件的 ▶ 栏：认出了运行器才有。 */
function useWorkbenchTestRunExtension({
  projectRoot,
  path,
  disabled,
  externalRevision,
  hostRuntime,
}: UseWorkbenchEditorRunDebugOptions): Extension {
  const { t } = useWorkbenchI18n()
  const detection = useWorkbenchTestRunnerDetection({
    projectRoot,
    path,
    externalRevision,
    hostRuntime,
  })

  return useMemo(() => {
    if (!path || disabled) return []
    const go = GoTestPath.test(path)
    if (!go && !detection) return []
    const language = detection?.kind
    const managed =
      language && isManaged(language)
        ? (state: EditorState, from: number, to: number, tree?: ReturnType<typeof syntaxTree>) =>
            collectWorkbenchManagedTestBlocks(language, state, from, to, tree)
        : undefined

    const resultKey = (target: WorkbenchTestRunTarget): string =>
      workbenchTestRunResultKey(projectRoot, path, target.pattern ?? '')
    /**
     * 起一张卡跑（或调试）这个目标。跑的那张卡的结果记到标记上；调试的不记——在断点上停久了，运行器自己
     * 会报超时（Vitest 的 worker 调用 60 秒超时），测试明明过了退出码却是 1，半路结束调试也一样不算数，
     * 所以调试完标记还是上一次正常运行的结论。
     */
    const launch = (target: WorkbenchTestRunTarget, view: EditorView, debug: boolean): void => {
      const name = target.title || fileNameOf(path)
      const start = (command: WorkbenchRunCommand, options = command.launch): void => {
        void launchWorkbenchRunSession(
          command.command,
          debug ? t('workbench.debuggerRunCardTitle', { name }) : name,
          options
        ).then((sessionId) => {
          if (sessionId && !debug) trackWorkbenchTestRun(resultKey(target), sessionId)
        })
      }
      if (go) {
        const { state } = view
        const tree = syntaxTree(state)
        const names = target.pattern
          ? [target.pattern]
          : collectGoTests(
              state,
              0,
              state.doc.length,
              tree.length === state.doc.length
                ? tree
                : goLanguage.parser.parse(state.doc.toString())
            ).map(({ title }) => title)
        if (!names.length) return
        const pattern = '^(' + names.join('|') + ')$'
        const command = buildWorkbenchProcessRunCommand(
          {
            kind: 'project-tool',
            program: 'go',
            argv: ['test', '-v', '-fullpath', '-run', pattern, '.'],
          },
          { cwd: directoryOf(path) }
        )
        const options: WorkbenchRunSessionLaunchOptions = { ...command.launch }
        const debugTarget = debug && workbenchProjectDebugTarget(options.process)
        if (debugTarget) options.debug = { target: debugTarget }
        start(command, options)
        return
      }
      if (!detection) return
      if ('process' in detection && managed) {
        const { state } = view
        const tree = target.pattern ? null : ensureSyntaxTree(state, state.doc.length, 100)
        const cases = target.pattern
          ? [target.pattern]
          : tree
            ? managed(state, 0, state.doc.length, tree).map(({ pattern }) => pattern)
            : []
        const process = selectWorkbenchManagedTests(detection.process, cases)
        if (!process) return
        const command = buildWorkbenchProcessRunCommand(process, { cwd: detection.cwd })
        const targetToDebug = debug && workbenchProjectDebugTarget(process)
        if (debug && !targetToDebug) return
        start(
          command,
          targetToDebug ? { ...command.launch, debug: { target: targetToDebug } } : command.launch
        )
        return
      }
      if (detection.kind === 'rust') {
        const { state } = view
        const tree = target.pattern ? null : ensureSyntaxTree(state, state.doc.length, 100)
        const cases = target.pattern
          ? [target.pattern]
          : tree
            ? collectWorkbenchRustTestBlocks(state, 0, state.doc.length, tree).map(
                ({ pattern }) => pattern
              )
            : []
        if (!cases.length) return
        const command = buildWorkbenchProcessRunCommand(
          {
            kind: 'project-tool',
            program: 'cargo',
            argv: [...detection.argv, '--', '--exact', ...cases],
          },
          { cwd: detection.cwd }
        )
        const options: WorkbenchRunSessionLaunchOptions = { ...command.launch }
        const debugTarget = debug && workbenchProjectDebugTarget(options.process)
        if (debugTarget) options.debug = { target: debugTarget }
        start(command, options)
        return
      }
      const source = view.state.sliceDoc(0, 20_000)
      if (detection.kind === 'python') {
        const runner =
          !detection.prefersPytest && usesWorkbenchUnittest(view.state) ? 'unittest' : 'pytest'
        const command = buildWorkbenchPythonTestCommand(
          path,
          detection.cwd,
          runner,
          target.pattern,
          target.kind
        )
        const process = command.launch?.process
        const launch =
          debug && process?.kind === 'python-test'
            ? { ...command.launch, process: undefined, debug: { target: process } }
            : command.launch
        start(command, launch)
        return
      }
      if (detection.kind !== 'javascript') return
      // 两个运行器都有依据时，看这个文件自己引的是哪个。
      const runner = pickWorkbenchTestRunner(
        detection.evidence,
        readWorkbenchTestRunnerImport(source)
      )
      if (!runner) return

      const test = {
        project: { ...detection, runner },
        filePath: path,
        pattern: target.pattern,
        line: target.line,
      }
      const command = buildWorkbenchTestRunCommand(test)
      const options: WorkbenchRunSessionLaunchOptions = { ...command.launch }
      if (debug) {
        const target = buildWorkbenchTestDebugTarget(test)
        if (!target) return
        options.debug = { target }
      }
      start(command, options)
    }

    return createWorkbenchTestRunGutterExtension({
      labels: {
        runFile: t('workbench.editorTestRunFile'),
        runTest: (title) => t('workbench.editorTestRun', { title }),
        runSuite: (title) => t('workbench.editorTestRunSuite', { title }),
        debugFile: t('workbench.editorTestDebugFile'),
        debugTest: (title) => t('workbench.editorTestDebug', { title }),
        debugSuite: (title) => t('workbench.editorTestDebugSuite', { title }),
        status: {
          running: t('workbench.editorTestStatusRunning'),
          passed: t('workbench.editorTestStatusPassed'),
          failed: t('workbench.editorTestStatusFailed'),
        },
      },
      readStatus: (target) => readWorkbenchTestRunStatus(resultKey(target)),
      subscribeStatus: subscribeWorkbenchTestRunResults,
      onRun: (target, view) => launch(target, view, false),
      onDebug:
        detection?.kind === 'javascript' &&
        (detection.evidence.bun || detection.evidence.playwright)
          ? undefined
          : (target, view) => launch(target, view, true),
      collectBlocks: go
        ? collectGoTests
        : detection?.kind === 'rust'
          ? collectWorkbenchRustTestBlocks
          : detection?.kind === 'python'
            ? collectWorkbenchPythonTestBlocks
            : managed,
    })
  }, [detection, disabled, path, projectRoot, t])
}

/** 断点、停下时的那一行、悬停看值：JavaScript / TypeScript 文件才有。 */
function useWorkbenchDebugEditorExtension({
  projectRoot,
  path,
  disabled,
}: Pick<UseWorkbenchEditorRunDebugOptions, 'projectRoot' | 'path' | 'disabled'>): Extension {
  return useMemo(() => {
    if (!path || disabled || !isWorkbenchDebuggableFilePath(path)) return []

    const session = getWorkbenchDebugSession()
    const pausedLine = (): ReturnType<typeof readWorkbenchDebugPausedLine> =>
      readWorkbenchDebugPausedLine(session.getSnapshot(), projectRoot, path)
    return [
      createWorkbenchBreakpointGutterExtension({
        readLines: () => readWorkbenchBreakpointLines(projectRoot, path),
        writeLines: (lines) => setWorkbenchBreakpointLines(projectRoot, path, lines),
        subscribeLines: subscribeWorkbenchBreakpoints,
        readVerified: (line) => {
          const snapshot = session.getSnapshot()
          if (snapshot.session?.projectRoot !== projectRoot) return null
          return (
            snapshot.breakpointStatuses.get(workbenchBreakpointKey(path, line))?.verified ?? null
          )
        },
        subscribeVerified: session.subscribe,
      }),
      createWorkbenchDebugPausedLineExtension({
        readPausedLine: pausedLine,
        subscribe: session.subscribe,
      }),
      createWorkbenchDebugHoverExtension({
        // 只在选中的那一帧所在的文件里求值：别的文件里同名的变量不是一回事。
        isActive: () => pausedLine() !== null,
        evaluate: async (expression) => {
          const { value } = await session.evaluate(expression, { sideEffectFree: true })
          return value && value.text ? value.text : null
        },
      }),
    ]
  }, [disabled, path, projectRoot])
}

export function useWorkbenchEditorRunDebugExtension(
  options: UseWorkbenchEditorRunDebugOptions
): Extension {
  const testRun = useWorkbenchTestRunExtension(options)
  const debug = useWorkbenchDebugEditorExtension(options)
  const tracked = !!options.path && !options.disabled
  return useMemo(
    () => (tracked ? [focusedEditorTracker, testRun, debug] : []),
    [debug, testRun, tracked]
  )
}
