/**
 * 测试文件的 ▶ 栏：第一行的 ▶ 跑整个文件，每个 `describe` / `it` / `test` 旁边的 ▶ 只跑它自己，跑完标记换成
 * 上一次的结果（通过 / 没通过）。▶ 右边是「调试」：同一个测试，由调试器带着起。
 *
 * 标记只给可见区里的块算（见 `workbenchTestBlocks.ts`），文档、可见区或语法树变了才重算。算好的标记按需取：
 * 标记栏比这里的插件先更新，由标记栏来要的时候才算，拿到的总是当前这一版文档的。
 */
import { syntaxTree } from '@codemirror/language'
import {
  type EditorState,
  type Extension,
  RangeSet,
  StateEffect,
  type Text,
} from '@codemirror/state'
import { type EditorView, gutter, GutterMarker, ViewPlugin } from '@codemirror/view'

import { registerWorkbenchEditorActions } from './workbenchEditorActions'
import { collectWorkbenchTestBlocks } from './workbenchTestBlocks'
import type { WorkbenchTestRunStatus } from './workbenchTestRunResults'

/** 要跑的东西：一个测试、一组测试，或者整个文件。 */
export interface WorkbenchTestRunTarget {
  kind: 'file' | 'suite' | 'test'
  /** 运行器的用例选择器；整个文件为 null。 */
  pattern: Nullable<string>
  /** 源码里的标题；整个文件是空串。 */
  title: string
  /** 测试或套件声明所在的行。 */
  line?: number
}

export interface WorkbenchTestRunGutterLabels {
  runFile: string
  runTest: (title: string) => string
  runSuite: (title: string) => string
  debugFile: string
  debugTest: (title: string) => string
  debugSuite: (title: string) => string
  status: Record<WorkbenchTestRunStatus, string>
}

export interface WorkbenchTestRunGutterOptions {
  labels: WorkbenchTestRunGutterLabels
  /** 这个目标上一次运行的结果；没跑过（或被停掉了）是 null。 */
  readStatus: (target: WorkbenchTestRunTarget) => Nullable<WorkbenchTestRunStatus>
  /** 结果变了就通知：标记要换。 */
  subscribeStatus: (listener: () => void) => () => void
  /** `view` 是点的那个编辑器：选运行器要看这个文件自己引的是谁。 */
  onRun: (target: WorkbenchTestRunTarget, view: EditorView) => void
  /** 调试这个目标（同一个测试，由调试器带着起）。 */
  onDebug?: (target: WorkbenchTestRunTarget, view: EditorView) => void
  collectBlocks?: typeof collectWorkbenchTestBlocks
}

export interface WorkbenchTestRunGutterLine {
  /** 标记所在行的行首位置。 */
  position: number
  target: WorkbenchTestRunTarget
}

const FileTarget: WorkbenchTestRunTarget = { kind: 'file', pattern: null, title: '' }
/** 只为让标记栏重画一次（结果变了，文档没变）。 */
const refreshTestRunMarkers = StateEffect.define<null>()

/**
 * `[from, to]` 里该有 ▶ 的行。第一行总是「跑整个文件」；一行上有几个块时只标最外面那个。
 */
export function buildWorkbenchTestRunGutterLines(
  state: EditorState,
  from: number,
  to: number,
  collectBlocks = collectWorkbenchTestBlocks
): WorkbenchTestRunGutterLine[] {
  const lines: WorkbenchTestRunGutterLine[] =
    from === 0 ? [{ position: 0, target: FileTarget }] : []
  let lastPosition = lines.length > 0 ? 0 : -1
  for (const block of collectBlocks(state, from, to)) {
    const position = state.doc.lineAt(block.from).from
    // 外层 describe 的开头可能在范围之上：它的标记不归这一段管。
    if (position < from || position <= lastPosition) continue

    lastPosition = position
    lines.push({ position, target: testRunTarget(state, block) })
  }
  return lines
}

function testRunTarget(
  state: EditorState,
  { kind, pattern, title, from }: ReturnType<typeof collectWorkbenchTestBlocks>[number]
): WorkbenchTestRunTarget {
  return { kind, pattern, title, line: state.doc.lineAt(from).number }
}

class WorkbenchTestRunMarker extends GutterMarker {
  public constructor(
    private readonly target: WorkbenchTestRunTarget,
    private readonly status: Nullable<WorkbenchTestRunStatus>,
    private readonly options: WorkbenchTestRunGutterOptions
  ) {
    super()
  }

  public override eq(other: GutterMarker): boolean {
    return (
      other instanceof WorkbenchTestRunMarker &&
      other.target.kind === this.target.kind &&
      other.target.pattern === this.target.pattern &&
      other.target.title === this.target.title &&
      other.target.line === this.target.line &&
      other.status === this.status &&
      other.options === this.options
    )
  }

  public override toDOM(view: EditorView): Node {
    const { labels } = this.options
    const action =
      this.target.kind === 'file'
        ? labels.runFile
        : this.target.kind === 'suite'
          ? labels.runSuite(this.target.title)
          : labels.runTest(this.target.title)
    const label = this.status ? `${action} · ${labels.status[this.status]}` : action

    const button = this.createButton('cm-workbenchRunButton cm-workbenchTestRunButton', label, () =>
      this.options.onRun(this.target, view)
    )
    if (this.status) button.dataset.testStatus = this.status

    const icon = document.createElement('span')
    icon.setAttribute('aria-hidden', 'true')
    // 跑过的显示结果（✓ / ✕），没跑过、正在跑的都是 ▶（正在跑的由样式做成闪动）。点它总是再跑一次。
    if (this.status === 'passed' || this.status === 'failed') {
      icon.className = 'cm-workbenchTestResultIcon'
      icon.textContent = this.status === 'passed' ? '✓' : '✕'
    } else {
      icon.className = 'cm-workbenchRunIcon'
    }
    button.append(icon)

    const cell = document.createElement('span')
    cell.className = 'cm-workbenchTestRunCell'
    cell.append(button)

    const onDebug = this.options.onDebug
    if (!onDebug) return cell
    const debugLabel =
      this.target.kind === 'file'
        ? labels.debugFile
        : this.target.kind === 'suite'
          ? labels.debugSuite(this.target.title)
          : labels.debugTest(this.target.title)
    const debugButton = this.createButton(
      'cm-workbenchRunButton cm-workbenchTestDebugButton',
      debugLabel,
      () => onDebug(this.target, view)
    )
    cell.append(debugButton)
    return cell
  }

  private createButton(className: string, label: string, onClick: () => void): HTMLButtonElement {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = className
    button.title = label
    button.setAttribute('aria-label', label)
    // 不让点击把光标挪到这一行、把焦点从编辑器里抢走。
    button.addEventListener('mousedown', (event) => {
      event.preventDefault()
      event.stopPropagation()
    })
    button.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      onClick()
    })
    return button
  }
}

export function createWorkbenchTestRunGutterExtension(
  options: WorkbenchTestRunGutterOptions
): Extension {
  const collectBlocks = options.collectBlocks ?? collectWorkbenchTestBlocks
  const onDebug = options.onDebug
  const markers = ViewPlugin.fromClass(
    class {
      private cached: Nullable<{
        doc: Text
        tree: ReturnType<typeof syntaxTree>
        from: number
        to: number
        version: number
        markers: RangeSet<GutterMarker>
      }> = null
      private version = 0
      private readonly unsubscribeStatus: () => void
      private readonly unregisterActions: () => void

      public constructor(view: EditorView) {
        this.unsubscribeStatus = options.subscribeStatus(() => {
          this.version += 1
          view.dispatch({ effects: refreshTestRunMarkers.of(null) })
        })
        // 命令面板里的「运行当前文件的测试」「运行 / 调试光标处的测试」：这个编辑器在，就由它来做。
        const targetAtCursor = (): WorkbenchTestRunTarget => {
          const position = view.state.selection.main.head
          const block = collectBlocks(view.state, position, position).findLast(
            (candidate) => candidate.from <= position && position <= candidate.to
          )
          return block ? testRunTarget(view.state, block) : FileTarget
        }
        this.unregisterActions = registerWorkbenchEditorActions(view, {
          'run-test-file': () => options.onRun(FileTarget, view),
          'run-test-at-cursor': () => options.onRun(targetAtCursor(), view),
          ...(onDebug ? { 'debug-test-at-cursor': () => onDebug(targetAtCursor(), view) } : {}),
        })
      }

      public read(view: EditorView): RangeSet<GutterMarker> {
        const { state, viewport } = view
        const tree = syntaxTree(state)
        const cached = this.cached
        if (
          cached &&
          cached.doc === state.doc &&
          cached.tree === tree &&
          cached.from === viewport.from &&
          cached.to === viewport.to &&
          cached.version === this.version
        )
          return cached.markers

        const next = RangeSet.of(
          buildWorkbenchTestRunGutterLines(state, viewport.from, viewport.to, collectBlocks).map(
            (line) =>
              new WorkbenchTestRunMarker(
                line.target,
                options.readStatus(line.target),
                options
              ).range(line.position)
          )
        )
        this.cached = {
          doc: state.doc,
          tree,
          from: viewport.from,
          to: viewport.to,
          version: this.version,
          markers: next,
        }
        return next
      }

      public destroy(): void {
        this.unsubscribeStatus()
        this.unregisterActions()
      }
    }
  )

  return [
    markers,
    gutter({
      class: 'cm-workbenchRunGutter',
      markers: (view) => view.plugin(markers)?.read(view) ?? RangeSet.empty,
    }),
  ]
}
