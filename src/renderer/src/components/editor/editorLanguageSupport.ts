import { type CompletionContext, type CompletionSource } from '@codemirror/autocomplete'
import { linter } from '@codemirror/lint'
import { EditorSelection, EditorState, StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { type WorkbenchHostRuntime } from '@renderer/host/WorkbenchHost'
import {
  isWorkbenchJavaScriptMemberCompletion,
  mergeWorkbenchJavaScriptFallbacks,
} from '@renderer/models/editor/workbenchCodeMirrorCompletionPresentation'
import {
  buildWorkbenchCodeMirrorCompletionResult,
  resolveWorkbenchOfflineCodeCompletion,
} from '@renderer/models/editor/workbenchCodeMirrorCompletions'
import {
  buildWorkbenchLanguageServiceRequestBase,
  usesWorkbenchBuiltinLanguageService,
  usesWorkbenchTypeScriptLanguageService,
} from '@renderer/models/editor/workbenchCodeMirrorLanguageService'
import {
  requestWorkbenchLanguageServiceCompletions,
  shouldRequestWorkbenchLanguageServiceCompletions,
} from '@renderer/models/editor/workbenchCodeMirrorLanguageServiceCompletions'
import { createWorkbenchCodeMirrorLintSource } from '@renderer/models/editor/workbenchCodeMirrorLintSource'
import {
  getWorkbenchLanguageServiceCompletions,
  getWorkbenchLanguageServiceDiagnostics,
  resolveWorkbenchLanguageServiceCompletion,
} from '@renderer/models/editor/workbenchLanguageServiceIpc'
import type { WorkbenchProjectContextIndex } from '@renderer/models/project/workbenchProjectContextIndex'
import type { WorkbenchOpenEditorTab } from '@renderer/types/workbenchTypes'
import { type WorkbenchLanguageServiceEditFormat } from '@shared/contracts/workbench'

import type { WorkbenchEditorCursorSnapshot } from '@renderer/models/editor/workbenchEditorCursorStore'

type GetWorkbenchOpenTabs = () => readonly WorkbenchOpenEditorTab[]
type GetWorkbenchProjectContextIndex = () => WorkbenchProjectContextIndex

/** 别的文件在磁盘上变了：linter 据此重跑，不必等当前文档改动。 */
export const externalWorkspaceChange = StateEffect.define<number>()
const IDENTIFIER_PATTERN = /[A-Za-z_$][\w$]*/g
export interface WorkbenchIdentifierRange {
  text: string
  from: number
  to: number
}

export function clampPosition(position: number, docLength: number): number {
  return Math.min(Math.max(0, position), docLength)
}

export function positionLineColumnFromState(
  state: EditorState,
  pos: number
): { line: number; column: number; offset: number } {
  const offset = clampPosition(pos, state.doc.length)
  const line = state.doc.lineAt(offset)
  return { line: line.number, column: offset - line.from + 1, offset }
}

function positionLineColumn(view: EditorView, pos: number): { line: number; column: number } {
  return positionLineColumnFromState(view.state, pos)
}

function offsetFromLineColumnState(state: EditorState, lineNumber: number, column: number): number {
  const line = state.doc.line(Math.min(Math.max(1, lineNumber), state.doc.lines))
  return clampPosition(line.from + Math.max(0, column - 1), line.to)
}

export function languageServiceEditToCodeMirrorChange(
  state: EditorState,
  edit: {
    range: {
      startLine: number
      startColumn: number
      endLine: number
      endColumn: number
    }
    newText: string
  }
): { from: number; to: number; insert: string } {
  return {
    from: offsetFromLineColumnState(state, edit.range.startLine, edit.range.startColumn),
    to: offsetFromLineColumnState(state, edit.range.endLine, edit.range.endColumn),
    insert: edit.newText,
  }
}

export function getIdentifierAt(
  state: EditorState,
  position: number
): Nullable<WorkbenchIdentifierRange> {
  const target = clampPosition(position, state.doc.length)
  const line = state.doc.lineAt(target)

  for (const match of line.text.matchAll(IDENTIFIER_PATTERN)) {
    const from = line.from + (match.index ?? 0)
    const to = from + match[0].length
    if (target >= from && target <= to) return { text: match[0], from, to }
  }

  return null
}

export function buildIdentifierRenameChanges(
  content: string,
  currentName: string,
  nextName: string
): Array<{ from: number; to: number; insert: string }> {
  const changes: Array<{ from: number; to: number; insert: string }> = []

  for (const match of content.matchAll(IDENTIFIER_PATTERN)) {
    if (match[0] !== currentName) {
      continue
    }

    const from = match.index ?? 0
    changes.push({
      from,
      to: from + currentName.length,
      insert: nextName,
    })
  }

  return changes
}

export function buildIdentifierSelectionRanges(
  content: string,
  identifier: string
): Array<ReturnType<typeof EditorSelection.range>> {
  const ranges: Array<ReturnType<typeof EditorSelection.range>> = []

  for (const match of content.matchAll(IDENTIFIER_PATTERN)) {
    if (match[0] !== identifier) {
      continue
    }

    const from = match.index ?? 0
    ranges.push(EditorSelection.range(from, from + identifier.length))
  }

  return ranges
}

export function emitCursorPosition(
  view: EditorView,
  callback: ((position: WorkbenchEditorCursorSnapshot) => void) | undefined
): void {
  const sel = view.state.selection.main
  const headInfo = positionLineColumn(view, sel.head)
  let selection: LooseOptional<{
    startLine: number
    endLine: number
    startColumn: number
    endColumn: number
  }>
  if (!sel.empty) {
    const startPos = Math.min(sel.anchor, sel.head)
    const endPos = Math.max(sel.anchor, sel.head)
    const start = positionLineColumn(view, startPos)
    const end = positionLineColumn(view, endPos)
    selection = {
      startLine: start.line,
      endLine: end.line,
      startColumn: start.column,
      endColumn: end.column,
    }
  }

  callback?.({ line: headInfo.line, column: headInfo.column, selection: selection || undefined })
}

export function createWorkbenchCompletionSource({
  projectRoot,
  path,
  language,
  getOpenTabs,
  getProjectContextIndex,
  getEditFormat,
  hostRuntime,
}: {
  projectRoot: string
  path: Nullable<string>
  language: string
  getOpenTabs: GetWorkbenchOpenTabs
  getProjectContextIndex: GetWorkbenchProjectContextIndex
  /** 这个文件的缩进：补全里带的整段代码（类成员、对象方法）按它排。 */
  getEditFormat: () => WorkbenchLanguageServiceEditFormat
  hostRuntime: WorkbenchHostRuntime
}): CompletionSource {
  const offlineCompletion = resolveWorkbenchOfflineCodeCompletion(path)
  return async (context: CompletionContext) => {
    // Once the buffer changes, a fresh typing pause must precede another popup.
    context.addEventListener('abort', () => undefined, { onDocChange: true })
    const selection = context.state.selection.main
    const content = context.state.doc.toString()
    const useTypeScriptService = usesWorkbenchTypeScriptLanguageService(path)
    const useMemberService = useTypeScriptService && isWorkbenchJavaScriptMemberCompletion(context)
    const fallback = useMemberService
      ? null
      : offlineCompletion
        ? await offlineCompletion(context)
        : buildWorkbenchCodeMirrorCompletionResult({
            path,
            language,
            content,
            selectionStart: selection.from,
            selectionEnd: selection.to,
            explicit: context.explicit,
            projectContextIndex: getProjectContextIndex(),
          })
    const localResult =
      useTypeScriptService && !useMemberService
        ? await mergeWorkbenchJavaScriptFallbacks(context, fallback)
        : fallback

    if (!path || !usesWorkbenchBuiltinLanguageService(path)) return localResult || null
    if (!shouldRequestWorkbenchLanguageServiceCompletions(context, path)) return localResult || null

    const requestBase = buildWorkbenchLanguageServiceRequestBase({
      projectRoot,
      path,
      language,
      content,
      openTabs: getOpenTabs(),
      format: getEditFormat(),
    })
    const position = positionLineColumnFromState(context.state, context.pos)
    return requestWorkbenchLanguageServiceCompletions({
      state: context.state,
      position: context.pos,
      path,
      localResult,
      request: () =>
        getWorkbenchLanguageServiceCompletions({ ...requestBase, position }, hostRuntime),
      resolve: (item) =>
        resolveWorkbenchLanguageServiceCompletion({ ...requestBase, position, item }, hostRuntime),
    })
  }
}

export function createWorkbenchLanguageServiceLinter({
  projectRoot,
  path,
  language,
  getOpenTabs,
  getActivePath,
  hostRuntime,
}: {
  projectRoot: string
  path: Nullable<string>
  language: string
  getOpenTabs: GetWorkbenchOpenTabs
  getActivePath: () => Nullable<string>
  hostRuntime: WorkbenchHostRuntime
}) {
  return linter(
    createWorkbenchCodeMirrorLintSource({
      projectRoot,
      path,
      language,
      getOpenTabs,
      getActivePath,
      requestDiagnostics: (request) => getWorkbenchLanguageServiceDiagnostics(request, hostRuntime),
    }),
    {
      delay: 700,
      tooltipFilter: () => [],
      // Dependencies changed on disk; refresh even when this document did not change.
      needsRefresh: (update) =>
        update.transactions.some((transaction) =>
          transaction.effects.some((effect) => effect.is(externalWorkspaceChange))
        ),
    }
  )
}
