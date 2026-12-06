import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'

export const WorkbenchPackageManagers = ['npm', 'pnpm', 'yarn', 'bun'] as const
export const WorkbenchToolchainLimit = 50
export type WorkbenchPackageManager = (typeof WorkbenchPackageManagers)[number]

export interface WorkbenchRuntimeSelection {
  node?: string
  python?: string
}

export interface WorkbenchToolchain extends WorkbenchRuntimeSelection {
  directory: string
  packageManager?: WorkbenchPackageManager
}

export interface WorkbenchPythonToolchain {
  directory: string
  python: string
}

export function readWorkbenchPythonToolchains(input: unknown): WorkbenchPythonToolchain[] {
  return readWorkbenchToolchains(input).flatMap(({ directory, python }) =>
    python ? [{ directory, python }] : []
  )
}

function isExecutablePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= 4_096 &&
    !/^[A-Za-z]:(?![\\/])/u.test(value.trim()) &&
    !/[\0\r\n]/u.test(value)
  )
}

export function readWorkbenchRuntimeSelection(input: unknown): WorkbenchRuntimeSelection | null {
  if (input === undefined) return {}
  if (!isRecord(input) || Object.keys(input).some((key) => key !== 'node' && key !== 'python'))
    return null
  const { node, python } = input
  if (node !== undefined && !isExecutablePath(node)) return null
  if (python !== undefined && !isExecutablePath(python)) return null
  return { ...(node && { node: node.trim() }), ...(python && { python: python.trim() }) }
}

export function normalizeWorkbenchToolchainDirectory(input: string): string | null {
  const path = input.trim().replaceAll('\\', '/')
  if (path.startsWith('/') || /^[A-Za-z]:/u.test(path) || /[\0\r\n]/u.test(path)) return null
  const segments = path.split('/').filter((segment) => segment && segment !== '.')
  return segments.includes('..') ? null : segments.join('/')
}

export function readWorkbenchToolchains(input: unknown): WorkbenchToolchain[] {
  if (!Array.isArray(input)) return []
  const byDirectory = new Map<string, WorkbenchToolchain>()
  for (const value of input as unknown[]) {
    if (!isRecord(value) || typeof value.directory !== 'string') continue
    const directory = normalizeWorkbenchToolchainDirectory(value.directory)
    const runtime = readWorkbenchRuntimeSelection({ node: value.node, python: value.python })
    if (directory === null || !runtime) continue
    const manager = WorkbenchPackageManagers.find((candidate) => candidate === value.packageManager)
    if (runtime.node || runtime.python || manager) {
      byDirectory.set(directory, {
        directory,
        ...runtime,
        ...(manager && { packageManager: manager }),
      })
    }
    if (byDirectory.size === WorkbenchToolchainLimit) break
  }
  return [...byDirectory.values()]
}

export function resolveWorkbenchToolchain(
  toolchains: readonly WorkbenchToolchain[],
  directory: string
): Omit<WorkbenchToolchain, 'directory'> {
  const scope = normalizeWorkbenchToolchainDirectory(directory)
  if (scope === null) return {}
  const selected: Omit<WorkbenchToolchain, 'directory'> = {}
  const resolvePath = (folder: string, path: string): string =>
    !folder || /^(?:[A-Za-z]:[\\/]|[\\/])/u.test(path) ? path : `${folder}/${path}`
  for (const entry of [...toolchains].sort(
    (left, right) => right.directory.length - left.directory.length
  )) {
    if (entry.directory && scope !== entry.directory && !scope.startsWith(`${entry.directory}/`))
      continue
    if (entry.node && !selected.node) selected.node = resolvePath(entry.directory, entry.node)
    if (entry.python && !selected.python)
      selected.python = resolvePath(entry.directory, entry.python)
    if (entry.packageManager && !selected.packageManager)
      selected.packageManager = entry.packageManager
  }
  return selected
}
