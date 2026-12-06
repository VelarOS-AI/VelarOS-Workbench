import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'
import { parse } from 'smol-toml'

import { getRelativePathInsideRoot } from '../PathContainmentHelper'
import {
  findNativeProgram,
  queryCli,
  type WorkbenchProcessContext,
} from '../WorkbenchProcessLaunch'

export type WorkbenchNativeFormatter = 'gofmt' | 'rustfmt' | 'shfmt' | 'clang-format'

async function readCargoManifest(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const metadata = await stat(path)
    if (metadata.isFile() && metadata.size <= 100_000)
      return parse(await readFile(path, 'utf8'), { unsafeKeyBehaviour: 'drop' })
  } catch {
    // Missing or incomplete manifests leave rustfmt's default edition in effect.
  }
}

export async function readRustEdition(
  projectRoot: string,
  cwd: string,
  signal: AbortSignal
): Promise<string | undefined> {
  let inheritsEdition = false
  for (let directory = cwd; ; directory = dirname(directory)) {
    signal.throwIfAborted()
    const scope = getRelativePathInsideRoot(projectRoot, directory)
    if (scope === null) return
    const manifest = await readCargoManifest(join(directory, 'Cargo.toml'))
    if (manifest) {
      const packageInfo = isRecord(manifest.package) ? manifest.package : undefined
      const workspace = isRecord(manifest.workspace) ? manifest.workspace : undefined
      if (!inheritsEdition && packageInfo) {
        const edition = packageInfo.edition
        if (typeof edition === 'string' && /^(?:2015|2018|2021|2024)$/u.test(edition))
          return edition
        inheritsEdition = isRecord(edition) && edition.workspace === true
        if (!inheritsEdition) return
      }
      const shared = isRecord(workspace?.package) ? workspace.package.edition : undefined
      if (typeof shared === 'string' && /^(?:2015|2018|2021|2024)$/u.test(shared)) return shared
    }
    if (scope === '.') return
  }
}

export async function formatWorkbenchNativeDocument(
  name: WorkbenchNativeFormatter,
  absolutePath: string,
  content: string,
  context: WorkbenchProcessContext,
  deadlineAt: number
): Promise<string | null> {
  try {
    const file = await findNativeProgram([name], context)
    const argv: string[] = []
    if (name === 'shfmt') argv.push('-filename', absolutePath)
    if (name === 'clang-format') argv.push('--assume-filename=' + absolutePath)
    if (name === 'rustfmt') {
      argv.push('--emit', 'stdout', '--config', 'skip_children=true')
      const edition = await readRustEdition(context.projectRoot, context.cwd, context.signal)
      if (edition) argv.push('--edition', edition)
    }
    const timeout = Math.min(4_000, deadlineAt - Date.now())
    if (timeout <= 1_000) return null
    const output = await queryCli(
      file,
      argv,
      name,
      context,
      timeout,
      Math.max(128 * 1024, Buffer.byteLength(content) * 3),
      { stdin: content }
    )
    return output || content
  } catch {
    context.signal.throwIfAborted()
    return null
  }
}
