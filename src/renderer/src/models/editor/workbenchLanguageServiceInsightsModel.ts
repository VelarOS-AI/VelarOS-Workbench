import { type WorkbenchLanguageServiceDiagnostic } from '@shared/contracts/workbench'

export interface WorkbenchFileDiagnosticView {
  diagnostics: readonly WorkbenchLanguageServiceDiagnostic[]
  isPending: boolean
}

function sameDiagnostic(
  left: WorkbenchLanguageServiceDiagnostic,
  right: WorkbenchLanguageServiceDiagnostic
): boolean {
  return (
    left.message === right.message &&
    left.severity === right.severity &&
    left.source === right.source &&
    left.code === right.code &&
    left.range.startLine === right.range.startLine &&
    left.range.startColumn === right.range.startColumn &&
    left.range.endLine === right.range.endLine &&
    left.range.endColumn === right.range.endColumn
  )
}

function fileDiagnosticsChanged(
  previous: readonly WorkbenchLanguageServiceDiagnostic[],
  diagnostics: readonly WorkbenchLanguageServiceDiagnostic[]
): boolean {
  return (
    previous.length !== diagnostics.length ||
    !previous.every((diagnostic, index) => sameDiagnostic(diagnostic, diagnostics[index]!))
  )
}

export function updateWorkbenchFileDiagnostics(
  current: ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>,
  path: string,
  diagnostics: readonly WorkbenchLanguageServiceDiagnostic[]
): ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]> {
  if (!fileDiagnosticsChanged(current.get(path) ?? [], diagnostics)) return current
  const next = new Map(current)
  if (diagnostics.length > 0) next.set(path, diagnostics)
  else next.delete(path)
  return next
}

export function omitWorkbenchPendingDiagnostics(
  diagnosticsByPath: ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>,
  diagnosticsPendingPaths: ReadonlySet<string>
): ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]> {
  let nextDiagnostics: Map<string, readonly WorkbenchLanguageServiceDiagnostic[]> | undefined
  for (const path of diagnosticsPendingPaths) {
    if (!diagnosticsByPath.has(path)) continue
    nextDiagnostics ??= new Map(diagnosticsByPath)
    nextDiagnostics.delete(path)
  }

  return nextDiagnostics ?? diagnosticsByPath
}

/** 整项目检查的一批结果并进已有的：这一批查过的文件以新结果为准（没有问题的清掉），其余不动。 */
export function applyWorkbenchProjectDiagnosticsBatch(
  current: ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>,
  batch: {
    checkedPaths: readonly string[]
    diagnostics: readonly WorkbenchLanguageServiceDiagnostic[]
  }
): ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]> {
  const byPath = new Map<string, WorkbenchLanguageServiceDiagnostic[]>()
  for (const path of batch.checkedPaths) byPath.set(path, [])
  for (const diagnostic of batch.diagnostics) {
    byPath.get(diagnostic.path)?.push(diagnostic)
  }
  let next: Map<string, readonly WorkbenchLanguageServiceDiagnostic[]> | undefined
  for (const [path, diagnostics] of byPath) {
    if (!fileDiagnosticsChanged(current.get(path) ?? [], diagnostics)) continue
    next ??= new Map(current)
    if (diagnostics.length > 0) next.set(path, diagnostics)
    else next.delete(path)
  }
  return next ?? current
}

/** 整项目检查查完一轮：这一轮没查到的文件（删掉了、不在项目里了）不再挂着旧问题。 */
export function retainWorkbenchProjectDiagnostics(
  current: ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>,
  checkedPaths: ReadonlySet<string>
): ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]> {
  if ([...current.keys()].every((path) => checkedPaths.has(path))) return current
  return new Map([...current].filter(([path]) => checkedPaths.has(path)))
}

/**
 * 问题面板用的诊断：打开着、有语言服务的文件用它自己的实时诊断（跟着编辑缓冲走，含建议与 ESLint），其余文件用
 * 整项目检查的结果。
 */
export function mergeWorkbenchDiagnosticsByPath({
  openDiagnosticsByPath,
  projectDiagnosticsByPath,
  openPaths,
}: {
  openDiagnosticsByPath: ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>
  projectDiagnosticsByPath: ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>
  openPaths: ReadonlySet<string>
}): ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]> {
  if (projectDiagnosticsByPath.size === 0) return openDiagnosticsByPath

  const merged = new Map<string, readonly WorkbenchLanguageServiceDiagnostic[]>()
  for (const [path, diagnostics] of projectDiagnosticsByPath)
    if (!openPaths.has(path) && diagnostics.length > 0) merged.set(path, diagnostics)
  for (const [path, diagnostics] of openDiagnosticsByPath) merged.set(path, diagnostics)
  return merged
}

export function getWorkbenchFileDiagnosticView({
  path,
  diagnosticsByPath,
  diagnosticsPendingPaths,
}: {
  path: Nullable<string>
  diagnosticsByPath: ReadonlyMap<string, readonly WorkbenchLanguageServiceDiagnostic[]>
  diagnosticsPendingPaths: ReadonlySet<string>
}): WorkbenchFileDiagnosticView {
  if (!path)
    return {
      diagnostics: [],
      isPending: false,
    }

  const isPending = diagnosticsPendingPaths.has(path)

  return {
    diagnostics: isPending ? [] : (diagnosticsByPath.get(path) ?? []),
    isPending,
  }
}
