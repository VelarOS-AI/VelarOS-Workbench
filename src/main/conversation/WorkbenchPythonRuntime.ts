import { accessSync, constants, statSync } from 'node:fs'
import { join } from 'node:path'

/** The Agent uses the packaged interpreter when prepared. Development can use the host PATH. */
export function resolveWorkbenchPythonExecutable(resourcesRoot: string): string | undefined {
  const executable = join(
    resourcesRoot,
    'python-runtime',
    'python',
    ...(process.platform === 'win32' ? ['python.exe'] : ['bin', 'python3'])
  )
  try {
    accessSync(executable, constants.X_OK)
    return statSync(executable).isFile() ? executable : undefined
  } catch {
    return undefined
  }
}
