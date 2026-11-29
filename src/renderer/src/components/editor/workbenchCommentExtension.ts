import type { Extension, Range, Transaction } from '@codemirror/state'
import { StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view'

import { isEmpty } from '@velaros-ai/velaros/core'

import { clearWorkbenchEditorHover } from '../../models/editor/workbenchCodeMirrorDefinitionHover'
import { type WorkbenchComment } from '../../models/workbenchCommentStore'

import { mapWorkbenchLineAnchor, resolveWorkbenchAnchorEndLine } from './workbenchLineAnchors'

/**
 * 工作台行内评论装饰扩展。
 *
 * - 每条评论 = 一段背景高亮和块末尾的评论图标。点击图标开关气泡。
 * - 锚点随文档编辑实时 `map`：块被整体删空 / 删除范围覆盖整块 → 锚点塌陷（`to<=from`）被丢弃，
 *   并通过 `onAnchorsRemoved` 通知上层把评论从存储里移除；块被改但仍有内容 → 锚点保留。
 * - 位置由本扩展权威维护；存储只保 which/正文/行号，靠 effect 双向对齐。
 */

export interface WorkbenchCommentAnchor {
  id: string
  from: number
  to: number
  explanation?: boolean
}

/** 整体替换当前编辑器的评论锚点（打开文件按行号再锚定时用）。 */
export const setWorkbenchCommentAnchorsEffect = StateEffect.define<WorkbenchCommentAnchor[]>()
/** 新增单条锚点（编辑器内「@评论」创建时用，携带精确选区偏移）。 */
export const addWorkbenchCommentAnchorEffect = StateEffect.define<WorkbenchCommentAnchor>()
/** 同步存储侧的增删，同时保留编辑器内已有的精确位置。 */
export const syncWorkbenchCommentAnchorsEffect = StateEffect.define<WorkbenchCommentAnchor[]>()

export interface WorkbenchCommentExtensionOptions {
  /** 当前 composition root 的评论读取器。 */
  getComment: (id: string) => Nullable<WorkbenchComment>
  /** 锚点因文档编辑塌陷被自动丢弃时回调（把评论从存储移除）。 */
  onAnchorsRemoved: (ids: string[]) => void
  /** 锚点起止行随编辑变化时回调（回写存储行号，供展示与再锚定）。 */
  onAnchorLinesChanged: (updates: Array<{ id: string; startLine: number; endLine: number }>) => void
  /** 气泡内删除按钮点击回调。 */
  onDeleteComment: (id: string) => void
  /** 气泡内保存正文时回调。 */
  onUpdateComment: (id: string, body: string) => void
  /** 编辑按钮文案解析器。 */
  resolveEditLabel: () => string
  /** 保存按钮文案解析器。 */
  resolveSaveLabel: () => string
  /** 取消按钮文案解析器。 */
  resolveCancelLabel: () => string
  /** 删除按钮文案解析器（i18n 由上层注入，widget 在 React 之外，惰性读取避免 stale）。 */
  resolveDeleteLabel: () => string
  resolveExplanationLabel: () => string
  resolveCloseLabel: () => string
  onExplanationToggle: (id: string, open: boolean) => void
  /**
   * 判断某个事务是不是编辑器之外来的改动（磁盘改动重新载入、放弃改动）。锚点照样跟着改动挪，但被这类改动
   * 整块删掉的锚点不算「用户删了评论」——评论留在存储里，下次按行号重新锚定。
   */
  isExternalChange: (tr: Transaction) => boolean
}

interface WorkbenchCommentFieldValue {
  anchors: WorkbenchCommentAnchor[]
  deco: DecorationSet
}

const COMMENT_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">' +
  '<path fill="currentColor" d="M3 2.5h10A1.5 1.5 0 0 1 14.5 4v6A1.5 1.5 0 0 1 13 11.5H7.2l-3 2.4A.6.6 0 0 1 3.2 13.4V11.5H3A1.5 1.5 0 0 1 1.5 10V4A1.5 1.5 0 0 1 3 2.5Z"/>' +
  '</svg>'

class WorkbenchCommentMarkerWidget extends WidgetType {
  constructor(
    private readonly id: string,
    private readonly options: WorkbenchCommentExtensionOptions
  ) {
    super()
  }

  public eq(other: WidgetType): boolean {
    return other instanceof WorkbenchCommentMarkerWidget && other.id === this.id
  }

  public toDOM(view: EditorView): HTMLElement {
    const comment = this.options.getComment(this.id)
    const root = document.createElement('details')
    root.className = 'cm-workbenchCommentMarker'
    root.setAttribute('data-comment-id', this.id)

    const icon = document.createElement('span')
    icon.className = 'cm-workbenchCommentMarkerIcon'
    icon.innerHTML = COMMENT_ICON_SVG
    const summary = document.createElement('summary')
    summary.setAttribute(
      'aria-label',
      comment?.explanation?.title || comment?.body || this.options.resolveExplanationLabel()
    )
    summary.append(icon)
    root.append(summary)
    root.addEventListener('mouseenter', () => clearWorkbenchEditorHover(view))

    const bubble = document.createElement('span')
    bubble.className = 'cm-workbenchCommentMarkerBubble'
    // 气泡是独立交互面，事件到此为止，避免 CodeMirror 在下层重新定位光标或选区。
    for (const eventName of [
      'pointerdown',
      'mousedown',
      'click',
      'dblclick',
      'contextmenu',
    ] as const) {
      bubble.addEventListener(eventName, (event) => event.stopPropagation())
    }

    const body = document.createElement('span')
    body.className = 'cm-workbenchCommentMarkerBody'
    body.textContent = comment?.body ?? ''
    if (comment?.explanation) {
      root.classList.add('cm-workbenchAgentExplanation')
      const heading = document.createElement('strong')
      heading.textContent = comment.explanation.title || this.options.resolveExplanationLabel()
      const controls = document.createElement('span')
      controls.className = 'cm-workbenchCommentMarkerActions'
      const close = document.createElement('button')
      close.type = 'button'
      close.className = 'cm-workbenchCommentMarkerAction'
      close.textContent = this.options.resolveCloseLabel()
      close.onclick = () => {
        root.open = false
        summary.focus({ preventScroll: true })
      }
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'cm-workbenchCommentMarkerAction cm-workbenchCommentMarkerDelete'
      remove.textContent = this.options.resolveDeleteLabel()
      remove.onclick = () => {
        this.options.onDeleteComment(this.id)
        view.focus()
      }
      controls.append(close, remove)
      bubble.append(heading, body, controls)
      root.append(bubble)
      root.open = comment.explanation.open
      root.addEventListener('toggle', () => {
        if (!root.isConnected) return
        this.options.onExplanationToggle(this.id, root.open)
        if (!root.open) return
        const viewport = view.scrollDOM.getBoundingClientRect()
        const marker = root.getBoundingClientRect()
        bubble.style.maxWidth = `${Math.max(0, viewport.width - 16)}px`
        const left = Math.min(marker.left, viewport.right - bubble.offsetWidth - 8)
        bubble.style.left = `${Math.max(viewport.left + 8, left) - marker.left}px`
        bubble.classList.toggle('is-below', marker.top - viewport.top < bubble.offsetHeight + 12)
      })
      return root
    }
    bubble.appendChild(body)

    const editor = document.createElement('textarea')
    editor.className = 'cm-workbenchCommentMarkerEditor'
    editor.value = comment?.body ?? ''
    editor.rows = 3
    editor.spellcheck = false
    bubble.appendChild(editor)

    const actions = document.createElement('span')
    actions.className = 'cm-workbenchCommentMarkerActions'

    const edit = document.createElement('button')
    edit.type = 'button'
    edit.className = 'cm-workbenchCommentMarkerAction cm-workbenchCommentMarkerEdit'
    edit.textContent = this.options.resolveEditLabel()

    const save = document.createElement('button')
    save.type = 'button'
    save.className = 'cm-workbenchCommentMarkerAction cm-workbenchCommentMarkerSave'
    save.textContent = this.options.resolveSaveLabel()

    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'cm-workbenchCommentMarkerAction cm-workbenchCommentMarkerCancel'
    cancel.textContent = this.options.resolveCancelLabel()

    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'cm-workbenchCommentMarkerAction cm-workbenchCommentMarkerDelete'
    remove.textContent = this.options.resolveDeleteLabel()

    const enterEditMode = (): void => {
      editor.value = body.textContent ?? ''
      save.disabled = !editor.value.trim()
      bubble.classList.add('is-editing')
      queueMicrotask(() => {
        editor.focus()
        editor.setSelectionRange(editor.value.length, editor.value.length)
      })
    }
    const exitEditMode = (): void => {
      bubble.classList.remove('is-editing')
      editor.value = body.textContent ?? ''
    }
    const saveBody = (): void => {
      const nextBody = editor.value.trim()
      if (!nextBody) return
      this.options.onUpdateComment(this.id, nextBody)
      body.textContent = nextBody
      exitEditMode()
    }
    const handleButtonMouseDown = (event: MouseEvent, action: () => void): void => {
      event.preventDefault()
      event.stopPropagation()
      action()
    }

    edit.addEventListener('mousedown', (event) => handleButtonMouseDown(event, enterEditMode))
    save.addEventListener('mousedown', (event) => handleButtonMouseDown(event, saveBody))
    cancel.addEventListener('mousedown', (event) => handleButtonMouseDown(event, exitEditMode))
    remove.addEventListener('mousedown', (event) => {
      event.preventDefault()
      event.stopPropagation()
      this.options.onDeleteComment(this.id)
    })
    editor.addEventListener('input', () => {
      save.disabled = !editor.value.trim()
    })
    editor.addEventListener('mousedown', (event) => event.stopPropagation())
    editor.addEventListener('keydown', (event) => {
      event.stopPropagation()
      if (event.key === 'Escape') {
        event.preventDefault()
        exitEditMode()
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        saveBody()
      }
    })

    actions.append(edit, cancel, save, remove)
    bubble.appendChild(actions)

    root.appendChild(bubble)
    return root
  }

  public ignoreEvent(): boolean {
    // Widget 内部自行处理交互，不再交给 CodeMirror 的编辑器事件管线。
    return true
  }
}

function dedupeAnchorsById(anchors: WorkbenchCommentAnchor[]): WorkbenchCommentAnchor[] {
  const byId = new Map<string, WorkbenchCommentAnchor>()
  for (const anchor of anchors) {
    if (anchor.explanation || anchor.to > anchor.from) byId.set(anchor.id, anchor)
  }
  return [...byId.values()]
}

function buildCommentDecorations(
  anchors: WorkbenchCommentAnchor[],
  options: WorkbenchCommentExtensionOptions
): DecorationSet {
  const ordered = [...anchors].sort((left, right) => left.from - right.from || left.to - right.to)
  const ranges: Array<Range<Decoration>> = []

  for (const anchor of ordered) {
    if (!anchor.explanation && anchor.to > anchor.from)
      ranges.push(
        Decoration.mark({
          class: 'cm-workbenchCommentBlock',
          attributes: { 'data-comment-id': anchor.id },
        }).range(anchor.from, anchor.to)
      )
    ranges.push(
      Decoration.widget({
        widget: new WorkbenchCommentMarkerWidget(anchor.id, options),
        side: 1,
      }).range(anchor.to)
    )
  }

  return Decoration.set(ranges, true)
}

export function createWorkbenchCommentExtension(
  options: WorkbenchCommentExtensionOptions
): Extension {
  const commentField = StateField.define<WorkbenchCommentFieldValue>({
    create: () => ({ anchors: [], deco: Decoration.none }),
    update(value, tr) {
      let anchors = value.anchors

      if (tr.docChanged) {
        anchors = anchors.flatMap((anchor) => {
          if (anchor.explanation) {
            const mapped = mapWorkbenchLineAnchor(anchor, tr.changes, tr.newDoc)
            return mapped &&
              tr.startState.doc.sliceString(anchor.from, anchor.to) ===
                tr.newDoc.sliceString(mapped.from, mapped.to)
              ? [mapped]
              : []
          }
          const from = tr.changes.mapPos(anchor.from, 1)
          const to = tr.changes.mapPos(anchor.to, -1)
          return to > from ? [{ id: anchor.id, from, to }] : []
        })
      }

      for (const effect of tr.effects) {
        if (effect.is(setWorkbenchCommentAnchorsEffect)) {
          anchors = dedupeAnchorsById(effect.value)
        } else if (effect.is(addWorkbenchCommentAnchorEffect)) {
          if (effect.value.to > effect.value.from) {
            anchors = [...anchors.filter((anchor) => anchor.id !== effect.value.id), effect.value]
          }
        } else if (effect.is(syncWorkbenchCommentAnchorsEffect)) {
          const byId = new Map(anchors.map((anchor) => [anchor.id, anchor]))
          const next = effect.value.map((anchor) => byId.get(anchor.id) ?? anchor)
          if (
            next.length !== anchors.length ||
            next.some((anchor, index) => anchor !== anchors[index])
          )
            anchors = next
        }
      }

      if (anchors === value.anchors) return value

      return { anchors, deco: buildCommentDecorations(anchors, options) }
    },
    provide: (field) => EditorView.decorations.from(field, (value) => value.deco),
  })

  const syncWatcher = EditorView.updateListener.of((update) => {
    const before = update.startState.field(commentField, false)
    const after = update.state.field(commentField, false)
    if (!before || !after || before.anchors === after.anchors) return

    // 外部改动删掉的、按行号重新锚定时落不下的锚点都不是「删除评论」：不通知移除，只回写还在的锚点的行号。
    const userRemoval = !update.transactions.some(
      (tr) =>
        options.isExternalChange(tr) ||
        tr.effects.some((effect) => effect.is(setWorkbenchCommentAnchorsEffect))
    )
    if (userRemoval || update.docChanged) {
      const afterIds = new Set(after.anchors.map((anchor) => anchor.id))
      const removed = before.anchors
        .filter((anchor) => (userRemoval || anchor.explanation) && !afterIds.has(anchor.id))
        .map((anchor) => anchor.id)
      if (!isEmpty(removed)) options.onAnchorsRemoved(removed)
    }

    if (update.docChanged) {
      const lineUpdates = after.anchors.map((anchor) => ({
        id: anchor.id,
        startLine: update.state.doc.lineAt(anchor.from).number,
        endLine: resolveWorkbenchAnchorEndLine(update.state.doc, anchor),
      }))
      if (!isEmpty(lineUpdates)) options.onAnchorLinesChanged(lineUpdates)
    }
  })

  const commentTheme = EditorView.editorAttributes.of({ class: 'cm-workbench-editor-comments' })

  return [commentField, syncWatcher, commentTheme]
}

/** 把 1 基起止行换算成当前文档里的块偏移；越界返回 `null`。 */
export function anchorFromLineRange(
  doc: { lines: number; line: (n: number) => { from: number; to: number } },
  id: string,
  startLine: number,
  endLine: number,
  explanation = false
): Nullable<WorkbenchCommentAnchor> {
  if (startLine < 1 || startLine > doc.lines) return null
  const clampedEnd = Math.min(Math.max(startLine, endLine), doc.lines)
  const from = doc.line(startLine).from
  const to = doc.line(clampedEnd).to
  if (!explanation && to <= from) return null
  return { id, from, to, explanation }
}
