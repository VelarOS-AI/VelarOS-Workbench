import { URI } from 'vscode-uri'
import {
  type WorkbenchLanguageServiceCodeActionsResult,
  type WorkbenchLanguageServiceDiagnostic,
  type WorkbenchLanguageServiceDocumentHighlightsResult,
  type WorkbenchLanguageServiceDocumentSymbol,
  type WorkbenchLanguageServiceFileEdit,
  type WorkbenchLanguageServiceInlayHintsResult,
  type WorkbenchLanguageServiceLocation,
  type WorkbenchLanguageServiceRange,
  type WorkbenchLanguageServiceSemanticTokensResult,
  type WorkbenchLanguageServiceSignatureHelpResult,
} from '@shared/contracts/workbench'
import {
  type ExternalLspCodeAction,
  type ExternalLspDiagnostic,
  type ExternalLspDocumentHighlight,
  type ExternalLspDocumentSymbol,
  type ExternalLspInlayHint,
  type ExternalLspLocation,
  type ExternalLspSemanticTokens,
  type ExternalLspSignatureHelp,
  type ExternalLspSymbolInformation,
  type ExternalLspWorkspaceEdit,
} from './ExternalLspClient'
import {
  hoverBlockPlainText,
  parseLanguageServiceHoverMarkdown,
} from './LanguageServiceHoverMarkdown'

export function textFromLspContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textFromLspContent).filter(Boolean).join('\n\n')
  if (typeof value !== 'object' || value === null) return ''
  const content = value as Record<string, unknown>
  if (typeof content['language'] === 'string' && typeof content['value'] === 'string')
    return `\`\`\`${content['language']}\n${content['value']}\n\`\`\``
  if (typeof content['value'] === 'string') return content['value']
  return ''
}

/** `{ kind: 'plaintext' }` 的内容按原文显示，不当 Markdown 解析。 */
export function isPlainTextLspContent(value: unknown): value is { value: string } {
  const content =
    typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
  return content?.['kind'] === 'plaintext' && typeof content['value'] === 'string'
}

/** 补全、签名说明只能显示一段文字：Markdown 标记去掉，代码块与段落之间空一行。 */
export function plainTextFromLspContent(value: unknown): string | undefined {
  if (isPlainTextLspContent(value)) return value.value.trim() || undefined
  const text = parseLanguageServiceHoverMarkdown(textFromLspContent(value))
    .map(hoverBlockPlainText)
    .join('\n\n')
  return text || undefined
}

export function mapExternalDocumentSymbolKind(
  kind: number
): WorkbenchLanguageServiceDocumentSymbol['kind'] {
  switch (kind) {
    case 2:
    case 3:
    case 4:
      return 'module'
    case 5:
    case 23:
      return 'class'
    case 6:
      return 'method'
    case 7:
    case 8:
      return 'property'
    case 9:
      return 'constructor'
    case 10:
      return 'enum'
    case 11:
      return 'interface'
    case 12:
      return 'function'
    case 13:
      return 'variable'
    case 14:
      return 'constant'
    case 22:
      return 'enum-member'
    case 26:
      return 'type'
    default:
      return 'symbol'
  }
}

/** 统一将外部协议坐标和 URI 投影为项目内数据，所有编辑与跳转共用相同的路径判断。 */
export class ExternalLanguageResults {
  constructor(
    private readonly pathResolver: {
      isAllowedProjectPath(root: string, path: string): boolean
      toProjectRelativePath(root: string, path: string): string
    }
  ) {}
  public mapExternalDiagnostic(
    path: string,
    diagnostic: ExternalLspDiagnostic
  ): WorkbenchLanguageServiceDiagnostic {
    return {
      path,
      severity:
        diagnostic.severity === 1 ? 'error' : diagnostic.severity === 2 ? 'warning' : 'info',
      message: diagnostic.message,
      source: diagnostic.source,
      code: diagnostic.code,
      range: this.rangeFromLanguageServiceRange(diagnostic.range),
    }
  }

  /** 外部服务还会返回虚拟文档。仅允许本地文件 URI 参与项目跳转或写入。 */
  private projectPathForUri(projectRoot: string, value: string): Nullable<string> {
    let uri: URI
    try {
      uri = URI.parse(value, true)
    } catch {
      return null
    }
    if (uri.scheme !== 'file') return null
    return this.relativePathFor(projectRoot, uri.fsPath)
  }

  public mapExternalLocation(
    projectRoot: string,
    location: ExternalLspLocation
  ): Nullable<WorkbenchLanguageServiceLocation> {
    const path = this.projectPathForUri(projectRoot, location.uri)
    if (!path) return null
    const range = this.rangeFromLanguageServiceRange(location.range)
    return { path, line: range.startLine, column: range.startColumn, range }
  }

  public mapExternalWorkspaceEdit(
    projectRoot: string,
    workspaceEdit: ExternalLspWorkspaceEdit
  ): WorkbenchLanguageServiceFileEdit[] {
    const editsByPath = new Map<string, WorkbenchLanguageServiceFileEdit>()
    const append = (
      uri: string,
      edits: ReadonlyArray<{
        range: {
          start: { line: number; character: number }
          end: { line: number; character: number }
        }
        newText: string
      }>
    ): void => {
      const path = this.projectPathForUri(projectRoot, uri)
      if (!path) return
      const file = editsByPath.get(path) ?? { path, edits: [] }
      file.edits.push(
        ...edits.map((edit) => ({
          range: this.rangeFromLanguageServiceRange(edit.range),
          newText: edit.newText,
        }))
      )
      editsByPath.set(path, file)
    }
    for (const [uri, edits] of Object.entries(workspaceEdit.changes ?? {})) append(uri, edits)
    for (const change of workspaceEdit.documentChanges ?? []) {
      const uri = change.textDocument?.uri
      if (uri && change.edits) append(uri, change.edits)
    }
    return [...editsByPath.values()]
  }

  public mapExternalSignatureHelp(
    value: ExternalLspSignatureHelp
  ): WorkbenchLanguageServiceSignatureHelpResult {
    return {
      activeSignature: value.activeSignature ?? 0,
      activeParameter: value.activeParameter ?? 0,
      signatures: value.signatures.map((signature) => ({
        label: signature.label,
        documentation: plainTextFromLspContent(signature.documentation),
        parameters: (signature.parameters ?? []).map((parameter) => ({
          label: Array.isArray(parameter.label)
            ? signature.label.slice(parameter.label[0], parameter.label[1])
            : parameter.label,
          documentation: plainTextFromLspContent(parameter.documentation),
        })),
      })),
    }
  }

  public mapExternalDocumentSymbols(
    projectRoot: string,
    requestAbsolutePath: string,
    values: ReadonlyArray<ExternalLspDocumentSymbol | ExternalLspSymbolInformation>
  ): WorkbenchLanguageServiceDocumentSymbol[] {
    const output: WorkbenchLanguageServiceDocumentSymbol[] = []
    const append = (
      value: ExternalLspDocumentSymbol | ExternalLspSymbolInformation,
      depth: number
    ): void => {
      const hierarchical = 'range' in value
      const location: ExternalLspLocation = hierarchical
        ? {
            uri: URI.file(requestAbsolutePath).toString(),
            range: value.selectionRange ?? value.range,
          }
        : value.location
      const mapped = this.mapExternalLocation(projectRoot, location)
      const range = hierarchical ? this.rangeFromLanguageServiceRange(value.range) : mapped?.range
      if (mapped && range) {
        output.push({
          name: value.name,
          kind: mapExternalDocumentSymbolKind(value.kind),
          depth,
          line: mapped.line,
          column: mapped.column,
          range,
        })
      }
      if (hierarchical) for (const child of value.children ?? []) append(child, depth + 1)
    }
    for (const value of values) append(value, 0)
    return output
  }

  public mapExternalInlayHints(
    content: string,
    values: readonly ExternalLspInlayHint[]
  ): WorkbenchLanguageServiceInlayHintsResult['hints'] {
    // 编辑器按文档偏移放提示；只给行列的提示会被整个丢掉（此前外部语言服务器的提示一个都显示不出来）。
    const lineStarts = [0]
    for (let index = content.indexOf('\n'); index !== -1; index = content.indexOf('\n', index + 1))
      lineStarts.push(index + 1)
    return values.slice(0, 10_000).flatMap((value) => {
      if (value.kind !== undefined && value.kind !== 1) return []
      const text =
        typeof value.label === 'string'
          ? value.label
          : Array.isArray(value.label)
            ? value.label.map((part) => part?.value ?? '').join('')
            : ''
      if (
        !text ||
        text.length > 1024 ||
        !Number.isSafeInteger(value.position?.line) ||
        !Number.isSafeInteger(value.position?.character) ||
        value.position.line < 0 ||
        value.position.character < 0 ||
        value.position.line >= lineStarts.length
      )
        return []
      const lineStart = lineStarts[value.position.line]!
      const lineEnd = (lineStarts[value.position.line + 1] ?? content.length + 1) - 1
      return [
        {
          position: {
            line: value.position.line + 1,
            column: value.position.character + 1,
            offset: Math.min(lineStart + value.position.character, lineEnd),
          },
          text,
          kind: 'type' as const,
          whitespaceBefore: value.paddingLeft,
          whitespaceAfter: value.paddingRight,
        },
      ]
    })
  }

  public mapExternalDocumentHighlights(
    values: readonly ExternalLspDocumentHighlight[]
  ): WorkbenchLanguageServiceDocumentHighlightsResult['highlights'] {
    return values.slice(0, 10_000).flatMap((value) => {
      const range = value?.range
      if (
        !range ||
        !Number.isSafeInteger(range.start?.line) ||
        !Number.isSafeInteger(range.start?.character) ||
        !Number.isSafeInteger(range.end?.line) ||
        !Number.isSafeInteger(range.end?.character) ||
        range.start.line < 0 ||
        range.start.character < 0 ||
        range.end.line < 0 ||
        range.end.character < 0
      )
        return []
      return [
        {
          range: this.rangeFromLanguageServiceRange(range),
          kind: value.kind === 3 ? ('write' as const) : ('read' as const),
        },
      ]
    })
  }

  public mapExternalSemanticTokens(
    content: string,
    value: ExternalLspSemanticTokens
  ): WorkbenchLanguageServiceSemanticTokensResult['tokens'] {
    if (value.data.length % 5 !== 0) return []
    const lines = content.split('\n')
    const output: WorkbenchLanguageServiceSemanticTokensResult['tokens'] = []
    let line = 0
    let character = 0
    for (let index = 0; index < value.data.length && output.length < 10_000; index += 5) {
      const deltaLine = value.data[index]!
      const deltaCharacter = value.data[index + 1]!
      const length = value.data[index + 2]!
      const typeIndex = value.data[index + 3]!
      const modifierBits = value.data[index + 4]!
      line += deltaLine
      character = deltaLine === 0 ? character + deltaCharacter : deltaCharacter
      const type = value.tokenTypes[typeIndex]
      const text = lines[line]
      if (!type || !text || length <= 0 || character < 0 || character + length > text.length)
        continue
      const tokenText = text.slice(character, character + length)
      const afterToken = text.slice(character + length)
      const correctedType =
        type === 'variable' && /^\s*\(/u.test(afterToken)
          ? 'function'
          : type === 'property' && /^\s*\(/u.test(afterToken)
            ? 'method'
            : type === 'variable' && /^[A-Z]/u.test(tokenText)
              ? 'type'
              : type
      output.push({
        range: {
          startLine: line + 1,
          startColumn: character + 1,
          endLine: line + 1,
          endColumn: character + length + 1,
        },
        type: correctedType,
        modifiers: value.tokenModifiers.filter(
          (_modifier, modifierIndex) => (modifierBits & (1 << modifierIndex)) !== 0
        ),
      })
    }
    return output
  }

  public mapExternalCodeActions(
    projectRoot: string,
    values: readonly ExternalLspCodeAction[]
  ): WorkbenchLanguageServiceCodeActionsResult['actions'] {
    return values.slice(0, 1_000).flatMap((value) => {
      if (!value || typeof value.title !== 'string' || !value.title || !value.edit) return []
      const changes = this.mapExternalWorkspaceEdit(projectRoot, value.edit)
      if (changes.length === 0) return []
      return [{ title: value.title, kind: value.kind, preferred: value.isPreferred, changes }]
    })
  }

  public rangeFromLanguageServiceRange(range: {
    start: { line: number; character: number }
    end: { line: number; character: number }
  }): WorkbenchLanguageServiceRange {
    return {
      startLine: range.start.line + 1,
      startColumn: range.start.character + 1,
      endLine: range.end.line + 1,
      endColumn: range.end.character + 1,
    }
  }

  public relativePathFor(projectRoot: string, absolutePath: string): Nullable<string> {
    if (!this.pathResolver.isAllowedProjectPath(projectRoot, absolutePath)) return null

    return this.pathResolver.toProjectRelativePath(projectRoot, absolutePath)
  }
}
