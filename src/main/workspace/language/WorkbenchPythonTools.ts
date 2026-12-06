import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { AppError } from '@velaros-ai/velaros/core/error'
import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'
import type { WorkbenchLanguageServiceDiagnostic } from '@shared/contracts/workbench'

import { getRelativePathInsideRoot } from '../PathContainmentHelper'
import {
  findNativeProgram,
  queryCli,
  resolvePythonExecutable,
  type WorkbenchProcessContext,
  type WorkbenchResolvedProcess,
} from '../WorkbenchProcessLaunch'
import { readWorkbenchLintPosition } from './WorkbenchLintCoordinates'

type PythonTool = 'ruff' | 'black'

async function findConfiguredTool(
  context: WorkbenchProcessContext,
  lint: boolean
): Promise<PythonTool | null> {
  for (let directory = context.cwd; ; directory = dirname(directory)) {
    context.signal.throwIfAborted()
    const scope = getRelativePathInsideRoot(context.projectRoot, directory)
    if (scope === null) break
    const pyproject = join(directory, 'pyproject.toml')
    const files = [pyproject, join(directory, 'ruff.toml'), join(directory, '.ruff.toml')]
    const [config, ...ruff] = await Promise.all(files.map((file) => stat(file).catch(() => null)))
    const text =
      config?.isFile() && config.size <= 100_000
        ? await readFile(pyproject, 'utf8').catch(() => '')
        : ''
    if (/^[ \t]*\[tool\.ruff\.format\][ \t]*(?:#.*)?$/mu.test(text)) return 'ruff'
    if (!lint && /^[ \t]*\[tool\.black\][ \t]*(?:#.*)?$/mu.test(text)) return 'black'
    if (ruff.some((entry) => entry?.isFile()) || /^[ \t]*\[tool\.ruff(?:\.[\w.-]+)?\]/mu.test(text))
      return 'ruff'
    if (scope === '.') break
  }
  return null
}

function pythonForProject(context: WorkbenchProcessContext) {
  return resolvePythonExecutable(context.cwd, context).catch((error: unknown) => {
    if (error instanceof AppError && error.code === 'NOT_FOUND') return null
    throw error
  })
}

async function runPythonTool(
  tool: PythonTool,
  args: string[],
  content: string,
  context: WorkbenchProcessContext,
  deadlineAt: number,
  python: WorkbenchResolvedProcess | null
): Promise<string | null> {
  const run = async (file: string, argv: string[]): Promise<string | null> => {
    const timeout = Math.min(4_000, deadlineAt - Date.now())
    if (timeout <= 1_000) return null
    try {
      return await queryCli(
        file,
        argv,
        tool,
        context,
        timeout,
        Math.max(128 * 1024, Buffer.byteLength(content) * 3),
        { stdin: content }
      )
    } catch {
      context.signal.throwIfAborted()
      return null
    }
  }
  if (python) {
    const output = await run(python.file, [...python.argv, '-I', '-X', 'utf8', '-m', tool, ...args])
    if (output !== null) return output
  }
  if (tool === 'ruff') {
    const file = await findNativeProgram([tool], context).catch((error: unknown) => {
      if (error instanceof AppError && error.code === 'NOT_FOUND') return null
      throw error
    })
    if (file) return run(file, args)
  }
  return null
}

export async function formatWorkbenchPythonDocument(
  absolutePath: string,
  content: string,
  context: WorkbenchProcessContext,
  deadlineAt: number
): Promise<string | null> {
  const first = (await findConfiguredTool(context, false)) ?? 'ruff'
  const python = await pythonForProject(context)
  const tools: PythonTool[] = [first, first === 'ruff' ? 'black' : 'ruff']
  for (const tool of tools) {
    const args = tool === 'ruff' ? ['format', '--force-exclude'] : ['--quiet']
    const output = await runPythonTool(
      tool,
      [...args, '--stdin-filename', absolutePath, '-'],
      content,
      context,
      deadlineAt,
      python
    )
    if (output !== null) return output || content
  }
  return null
}

export async function lintWorkbenchPythonDocument(
  absolutePath: string,
  path: string,
  content: string,
  context: WorkbenchProcessContext,
  deadlineAt: number
): Promise<WorkbenchLanguageServiceDiagnostic[]> {
  if (!(await findConfiguredTool(context, true))) return []
  const output = await runPythonTool(
    'ruff',
    [
      'check',
      '--exit-zero',
      '--output-format=json',
      '--force-exclude',
      '--stdin-filename',
      absolutePath,
      '-',
    ],
    content,
    context,
    deadlineAt,
    await pythonForProject(context)
  )
  return output ? readWorkbenchRuffDiagnostics(output, path, content) : []
}

export function readWorkbenchRuffDiagnostics(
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
  if (!Array.isArray(value)) return []
  const lines = content.split(/\r?\n/u)
  const point = (input: unknown): { row: number; column: number } | null => {
    if (!isRecord(input)) return null
    return readWorkbenchLintPosition(lines, input.row, input.column)
  }
  const diagnostics: WorkbenchLanguageServiceDiagnostic[] = []
  for (const item of value.slice(0, 256) as unknown[]) {
    if (!isRecord(item) || typeof item.message !== 'string') continue
    const start = point(item.location)
    if (!start) continue
    const end = point(item.end_location) ?? start
    diagnostics.push({
      path,
      source: 'ruff',
      severity: item.severity === 'error' ? 'error' : 'warning',
      message: item.message,
      ...(typeof item.code === 'string' && { code: item.code }),
      range: {
        startLine: start.row,
        startColumn: start.column,
        endLine: end.row,
        endColumn: end.column,
      },
    })
  }
  return diagnostics
}
