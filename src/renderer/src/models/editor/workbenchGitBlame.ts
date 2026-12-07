/**
 * 编辑器里的 Git 追溯（blame）：行号左边多一栏，标出每一行最后是谁、什么时候改的，悬停看提交说明。
 *
 * 每一行的归属挂在行首的一个点上，随文档的改动移动；改过的行不再属于原来的提交，先空着，等下一次重新追溯
 * （保存、Git 状态变化之后）再补上。
 */
import {
  type EditorState,
  type Extension,
  MapMode,
  RangeSet,
  RangeValue,
  StateEffect,
  StateField,
  type Text,
} from '@codemirror/state'
import { EditorView, gutter, GutterMarker } from '@codemirror/view'

import type { WorkbenchGitBlame, WorkbenchGitBlameCommit } from '@shared/workbenchGitBlame'

/** 换上一份追溯结果；null 是收起。 */
export const setWorkbenchGitBlame = StateEffect.define<Nullable<WorkbenchGitBlame>>()

export interface WorkbenchBlameRevision {
  sha: string
  path: string
  line?: number
}

export interface WorkbenchBlameAnnotation {
  commit: WorkbenchGitBlameCommit
  source?: WorkbenchBlameRevision
  previous?: WorkbenchBlameRevision
}

export interface WorkbenchBlameDisplay {
  author: boolean
  date: boolean
  revision: boolean
  colors: 'age' | 'author' | 'none'
}

export const DefaultWorkbenchBlameDisplay: WorkbenchBlameDisplay = {
  author: true,
  date: true,
  revision: false,
  colors: 'age',
}

export interface WorkbenchBlameInteraction {
  x: number
  y: number
  annotation: Nullable<WorkbenchBlameAnnotation>
}

export interface WorkbenchBlameHandlers {
  onContextMenu: (interaction: WorkbenchBlameInteraction) => void
  onHover: (interaction: Nullable<WorkbenchBlameInteraction>) => void
  onSelect: (annotation: WorkbenchBlameAnnotation) => void
}

class BlameLine extends RangeValue {
  // 跟着行首后面的那个字符走：在行首前插入整行时标记随这一行下移，这一行被删掉时标记也没了。
  // 点标记的两侧要一样，否则映射时会被当成反了的区间丢掉。
  override startSide = 1
  override endSide = 1
  override mapMode = MapMode.TrackAfter

  constructor(
    readonly commit: number,
    readonly source?: Omit<WorkbenchBlameRevision, 'sha'>,
    readonly previous?: WorkbenchBlameRevision
  ) {
    super()
  }

  public override eq(other: RangeValue): boolean {
    return other instanceof BlameLine && other.commit === this.commit
  }
}

interface WorkbenchGitBlameState {
  commits: readonly WorkbenchGitBlameCommit[]
  ages: ReadonlyMap<string, number>
  lines: RangeSet<BlameLine>
}

function buildBlameLines(doc: Text, { lines, origins }: WorkbenchGitBlame): RangeSet<BlameLine> {
  const ranges = []
  const blocks = origins?.toSorted((left, right) => left.line - right.line) ?? []
  let blockIndex = 0
  for (let number = 1; number <= Math.min(doc.lines, lines.length); number += 1) {
    const index = lines[number - 1]
    if (index === undefined || index < 0) continue
    while (blocks[blockIndex] && number >= blocks[blockIndex]!.line + blocks[blockIndex]!.count)
      blockIndex += 1
    const block = blocks[blockIndex]
    const origin = block && number >= block.line ? block : undefined
    ranges.push(
      new BlameLine(
        index,
        origin ? { path: origin.path, line: origin.sourceLine + number - origin.line } : undefined,
        origin?.previous
      ).range(doc.line(number).from)
    )
  }
  return RangeSet.of(ranges)
}

export const workbenchGitBlameField = StateField.define<Nullable<WorkbenchGitBlameState>>({
  create: () => null,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (!effect.is(setWorkbenchGitBlame)) continue
      if (!effect.value) return null
      const { commits } = effect.value
      const ranked = commits.toSorted((left, right) => right.authorTime - left.authorTime)
      return {
        commits,
        ages: new Map(
          ranked.map((commit, index) => [commit.sha, Math.floor((index * 6) / ranked.length)])
        ),
        lines: buildBlameLines(transaction.state.doc, effect.value),
      }
    }
    if (!value || !transaction.docChanged) return value

    let lines = value.lines.map(transaction.changes)
    const before = transaction.startState.doc
    const doc = transaction.state.doc
    transaction.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
      // 整行整行地插入、删除：只有新插入的那几行不属于任何提交，前后的行原样。
      const wholeLines =
        before.lineAt(fromA).from === fromA &&
        before.lineAt(toA).from === toA &&
        (inserted.length === 0 || inserted.line(inserted.lines).length === 0)
      if (wholeLines && fromB === toB) return
      // 其余改动：碰到的行都不再算原提交的。
      const from = wholeLines ? fromB : doc.lineAt(fromB).from
      const to = wholeLines ? toB - 1 : doc.lineAt(toB).to
      lines = lines.update({ filterFrom: from, filterTo: to, filter: () => false })
    })
    return { ...value, lines }
  },
})

/** 某一行的归属；没有追溯结果、或这一行还没提交（刚改过）时是 null。 */
export function workbenchGitBlameAtLine(
  state: EditorState,
  lineNumber: number
): Nullable<WorkbenchGitBlameCommit> {
  const blame = state.field(workbenchGitBlameField, false)
  if (!blame || lineNumber < 1 || lineNumber > state.doc.lines) return null
  return annotationAt(blame, state.doc.line(lineNumber).from)?.commit ?? null
}

function blameLineAt(blame: WorkbenchGitBlameState, lineStart: number): Nullable<BlameLine> {
  let found: Nullable<BlameLine> = null
  blame.lines.between(lineStart, lineStart, (_from, _to, value) => {
    found = value
    return false
  })
  return found
}

function annotationAt(
  blame: Nullable<WorkbenchGitBlameState> | undefined,
  lineStart: number
): Nullable<WorkbenchBlameAnnotation> {
  const line = blame ? blameLineAt(blame, lineStart) : null
  const commit = line ? blame?.commits[line.commit] : null
  if (!line || !commit) return null
  return {
    commit,
    source: line.source ? { ...line.source, sha: commit.sha } : undefined,
    previous: line.previous,
  }
}

class BlameMarker extends GutterMarker {
  constructor(
    private readonly date: string,
    private readonly author: string,
    private readonly revision: string,
    private readonly tone: string
  ) {
    super()
  }

  public override eq(other: GutterMarker): boolean {
    return (
      other instanceof BlameMarker &&
      other.date === this.date &&
      other.author === this.author &&
      other.revision === this.revision &&
      other.tone === this.tone
    )
  }

  public override toDOM(view: EditorView): HTMLElement {
    const element = view.dom.ownerDocument.createElement('div')
    element.className = 'cm-workbenchBlameLine'
    element.dataset.tone = this.tone
    for (const [kind, text] of [
      ['date', this.date],
      ['author', this.author],
      ['revision', this.revision],
    ]) {
      if (!text) continue
      const label = view.dom.ownerDocument.createElement('span')
      label.dataset.blameField = kind
      label.textContent = text
      element.append(label)
    }
    return element
  }
}

/**
 * 相邻的同一提交合用一段颜色，首行显示元数据。交互从当前行读取，编辑后仍指向历史中的原始位置。
 */
export function workbenchGitBlameGutter(
  locale: string,
  display: WorkbenchBlameDisplay,
  handlers: WorkbenchBlameHandlers
): Extension {
  const dateFormat = new Intl.DateTimeFormat(locale, {
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
  })
  const describe = (commit: WorkbenchGitBlameCommit, age: number, first: boolean): BlameMarker => {
    const authorColor =
      display.colors === 'author'
        ? [...commit.author].reduce((color, char) => (color * 31 + char.charCodeAt(0)) % 6, 0)
        : age
    return new BlameMarker(
      first && display.date ? dateFormat.format(commit.authorTime * 1000) : '',
      first && display.author ? commit.author : '',
      first && display.revision ? commit.sha.slice(0, 8) : '',
      display.colors === 'none' ? 'none' : String(authorColor)
    )
  }
  let hoveredFrom: Nullable<number> = null
  const width =
    12 + (display.date ? 56 : 0) + (display.author ? 64 : 0) + (display.revision ? 62 : 0)

  return [
    workbenchGitBlameField,
    gutter({
      class: 'cm-workbenchBlameGutter',
      initialSpacer() {
        return new (class extends GutterMarker {
          override toDOM(view: EditorView) {
            const spacer = view.dom.ownerDocument.createElement('div')
            spacer.style.width = `${width}px`
            return spacer
          }
        })()
      },
      lineMarker(view, line) {
        const blame = view.state.field(workbenchGitBlameField, false)
        if (!blame) return null
        const annotation = annotationAt(blame, line.from)
        if (!annotation) return null
        const previous =
          line.from > 0 ? annotationAt(blame, view.state.doc.lineAt(line.from - 1).from) : null
        const { commit } = annotation
        return describe(
          commit,
          blame.ages.get(commit.sha) ?? 0,
          previous?.commit.sha !== commit.sha
        )
      },
      lineMarkerChange: (update) =>
        update.startState.field(workbenchGitBlameField, false) !==
        update.state.field(workbenchGitBlameField, false),
      domEventHandlers: {
        mousemove(view, line, event) {
          if (hoveredFrom === line.from || !(event instanceof MouseEvent)) return false
          hoveredFrom = line.from
          const annotation = annotationAt(
            view.state.field(workbenchGitBlameField, false),
            line.from
          )
          handlers.onHover(
            annotation ? { annotation, x: event.clientX + 12, y: event.clientY + 16 } : null
          )
          return false
        },
        mouseout(_view, _line, event) {
          if (
            event instanceof MouseEvent &&
            event.relatedTarget instanceof Element &&
            event.relatedTarget.closest('.cm-workbenchBlameGutter')
          )
            return false
          hoveredFrom = null
          handlers.onHover(null)
          return false
        },
        click(view, line) {
          const annotation = annotationAt(
            view.state.field(workbenchGitBlameField, false),
            line.from
          )
          if (annotation) handlers.onSelect(annotation)
          return !!annotation
        },
        contextmenu(view, line, event) {
          if (!(event instanceof MouseEvent)) return false
          handlers.onContextMenu({
            x: event.clientX,
            y: event.clientY,
            annotation: annotationAt(view.state.field(workbenchGitBlameField, false), line.from),
          })
          return true
        },
      },
    }),
  ]
}
