import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'
import type { WorkbenchLanguageServiceDiagnostic } from '@shared/contracts/workbench'

import {
  findNativeProgram,
  queryCli,
  type WorkbenchProcessContext,
} from '../WorkbenchProcessLaunch'
import { readWorkbenchLintPosition } from './WorkbenchLintCoordinates'

export async function lintWorkbenchShellDocument(
  path: string,
  content: string,
  context: WorkbenchProcessContext,
  deadlineAt: number
): Promise<WorkbenchLanguageServiceDiagnostic[]> {
  try {
    const file = await findNativeProgram(['shellcheck'], context)
    const argv = ['--format=json1', '--severity=info']
    if (!content.startsWith('#!') && !/^[ \t]*#\s*shellcheck\b[^\r\n]*\bshell=/mu.test(content)) {
      argv.push(path.toLowerCase().endsWith('.bash') ? '--shell=bash' : '--shell=sh')
    }
    const timeout = Math.min(4_000, deadlineAt - Date.now())
    if (timeout <= 1_000) return []
    const output = await queryCli(
      file,
      [...argv, '-'],
      'shellcheck',
      context,
      timeout,
      Math.max(128 * 1024, Buffer.byteLength(content) * 3),
      { stdin: content, acceptedExitCodes: [0, 1] }
    )
    return readWorkbenchShellCheckDiagnostics(output, path, content)
  } catch {
    context.signal.throwIfAborted()
    return []
  }
}

export function readWorkbenchShellCheckDiagnostics(
  output: string,
  path: string,
  content: string
): WorkbenchLanguageServiceDiagnostic[] {
  let value: unknown
  try {
    value = JSON.parse(output)
  } catch {
    return []
  }
  if (!isRecord(value) || !Array.isArray(value.comments)) return []
  const lines = content.split(/\r?\n/u)
  const result: WorkbenchLanguageServiceDiagnostic[] = []
  for (const item of value.comments.slice(0, 256) as unknown[]) {
    if (!isRecord(item) || item.file !== '-' || typeof item.message !== 'string') continue
    const start = readWorkbenchLintPosition(lines, item.line, item.column)
    if (!start) continue
    const end = readWorkbenchLintPosition(lines, item.endLine, item.endColumn) ?? start
    const severity = item.level === 'error' || item.level === 'warning' ? item.level : 'info'
    result.push({
      path,
      source: 'shellcheck',
      severity,
      message: item.message,
      ...(typeof item.code === 'number' && { code: 'SC' + item.code }),
      range: {
        startLine: start.row,
        startColumn: start.column,
        endLine: end.row,
        endColumn: end.column,
      },
    })
  }
  return result
}
