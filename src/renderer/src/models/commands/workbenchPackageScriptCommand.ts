import { buildWorkbenchProcessRunCommand, type WorkbenchRunCommand } from './workbenchCommandLines'

export type PackageManagerCommand = 'bun' | 'npm' | 'pnpm' | 'yarn'

interface WorkbenchPackageFileLike {
  path: string
  name?: string
}

export const WorkbenchPackageManagerLockFiles: ReadonlyArray<
  readonly [fileName: string, packageManager: PackageManagerCommand]
> = [
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
]

export function resolveWorkbenchPackageManager(
  fileNames: readonly string[],
  declared?: unknown
): PackageManagerCommand | null {
  const name = typeof declared === 'string' ? declared.split('@')[0] : null
  if (name === 'bun' || name === 'npm' || name === 'pnpm' || name === 'yarn') return name
  return (
    WorkbenchPackageManagerLockFiles.find(([fileName]) => fileNames.includes(fileName))?.[1] ?? null
  )
}

function normalizeWorkbenchPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\/+/, '')
}

export function getWorkbenchPackageJsonDirectory(path: string): string {
  const normalized = normalizeWorkbenchPath(path)
  const slashIndex = normalized.lastIndexOf('/')
  return slashIndex >= 0 ? normalized.slice(0, slashIndex) : '.'
}

export function findWorkbenchNodePackageDirectory(
  filePath: string,
  files: readonly WorkbenchPackageFileLike[]
): string | undefined {
  const manifests = new Set(
    files
      .map(({ path }) => normalizeWorkbenchPath(path))
      .filter((path) => path === 'package.json' || path.endsWith('/package.json'))
      .map(getWorkbenchPackageJsonDirectory)
  )
  for (let directory = getWorkbenchPackageJsonDirectory(filePath); directory !== '.'; ) {
    if (manifests.has(directory)) return directory
    directory = getWorkbenchPackageJsonDirectory(directory)
  }
  return undefined
}

export function buildWorkbenchPackageScriptRunCommand({
  packageJsonPath,
  packageManager,
  scriptName,
}: {
  packageJsonPath: string
  packageManager: PackageManagerCommand
  scriptName: string
}): WorkbenchRunCommand {
  const directory = getWorkbenchPackageJsonDirectory(packageJsonPath)
  return buildWorkbenchProcessRunCommand(
    { kind: 'package-manager', program: packageManager, argv: ['run', scriptName] },
    directory === '.' ? {} : { cwd: directory }
  )
}

export function inferWorkbenchPackageManagerForPackageJsonPath(
  packageJsonPath: string,
  files: readonly WorkbenchPackageFileLike[],
  fallback: PackageManagerCommand,
  manifestContents?: ReadonlyMap<string, string>
): PackageManagerCommand {
  const knownFiles = new Set(files.map((file) => normalizeWorkbenchPath(file.path)))
  let directory = getWorkbenchPackageJsonDirectory(packageJsonPath)
  for (;;) {
    const prefix = directory === '.' ? '' : `${directory}/`
    const manifestContent = manifestContents?.get(`${prefix}package.json`)
    let declared: unknown
    if (manifestContent) {
      try {
        declared = (JSON.parse(manifestContent) as { packageManager?: unknown } | null)
          ?.packageManager
      } catch {
        // A partially edited manifest can still inherit the lock file or its parent.
      }
    }
    const lockFiles = WorkbenchPackageManagerLockFiles.map(([fileName]) => fileName).filter(
      (fileName) => knownFiles.has(`${prefix}${fileName}`)
    )
    const packageManager = resolveWorkbenchPackageManager(lockFiles, declared)
    if (packageManager) return packageManager
    if (directory === '.') return fallback
    directory = getWorkbenchPackageJsonDirectory(directory)
  }
}
