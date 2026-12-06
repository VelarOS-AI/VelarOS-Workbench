import type { WorkbenchEditorConfigProperties } from './workbenchEditorConfig'

interface WorkbenchSaveWhitespaceChange {
  from: number
  to: number
  insert?: string
}

/**
 * 按 `.editorconfig` 在保存时收拾空白：`trim_trailing_whitespace` 去掉行尾空白，`insert_final_newline` 让文件以
 * 换行结尾（false 时去掉结尾的换行）。正文已统一为 LF。
 */
export function buildWorkbenchSaveWhitespaceChanges(
  content: string,
  editorConfig: Nullable<WorkbenchEditorConfigProperties>
): WorkbenchSaveWhitespaceChange[] {
  if (!editorConfig) return []

  const changes: WorkbenchSaveWhitespaceChange[] = []
  let end = content.length
  if (editorConfig.insertFinalNewline === false) {
    while (end > 0) {
      const character = content[end - 1]
      const horizontal = character === ' ' || character === '\t'
      if (character !== '\n' && !(editorConfig.trimTrailingWhitespace && horizontal)) break
      end -= 1
    }
  }

  let trimmedEnd = end
  if (editorConfig.trimTrailingWhitespace) {
    for (const match of content.slice(0, end).matchAll(/[ \t]+/gu)) {
      const to = match.index + match[0].length
      if (to === end) trimmedEnd = match.index
      if (to === end || content[to] === '\n') changes.push({ from: match.index, to })
    }
  }
  if (end < content.length) changes.push({ from: end, to: content.length })
  if (editorConfig.insertFinalNewline && trimmedEnd > 0 && content[trimmedEnd - 1] !== '\n')
    changes.push({ from: end, to: end, insert: '\n' })
  return changes
}

export function applyWorkbenchSaveWhitespace(
  content: string,
  editorConfig: Nullable<WorkbenchEditorConfigProperties>
): string {
  const changes = buildWorkbenchSaveWhitespaceChanges(content, editorConfig)
  if (!changes.length) return content

  let offset = 0
  const parts: string[] = []
  for (const change of changes) {
    parts.push(content.slice(offset, change.from), change.insert ?? '')
    offset = change.to
  }
  parts.push(content.slice(offset))
  return parts.join('')
}
