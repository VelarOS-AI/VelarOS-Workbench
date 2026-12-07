import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export async function moveWorkbenchEntryToWindowsRecycleBin(
  executable: string,
  path: string
): Promise<void> {
  try {
    await run(executable, [path], { windowsHide: true })
  } catch (error) {
    const details = (error as { stderr?: string }).stderr?.trim()
    if (details) throw new Error(details, { cause: error })
    throw error
  }
}
