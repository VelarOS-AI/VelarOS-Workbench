import { AppError, Result } from '@velaros-ai/velaros/core'
import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'

import type { WorkbenchReadFileResult } from '@shared/contracts/workbench'

import type { WorkbenchProjectKernelPort } from '../../host/WorkbenchHost'
import {
  isWorkbenchAttachConfiguration,
  MaxWorkbenchRunConfigurationsPerScope,
  normalizeWorkbenchRunConfigurationCwd,
  normalizeWorkbenchRunConfigurationList,
  type WorkbenchNamedRunConfiguration,
} from './workbenchNamedRunConfigurations'

const SharedRunFolder = '.velar'
export const WorkbenchSharedRunConfigurationsPath = `${SharedRunFolder}/run-configurations.json`
const MaxSharedCharacters = 512_000

export interface WorkbenchSharedRunConfigurations {
  file: Pick<WorkbenchReadFileResult, 'modifiedAt' | 'size' | 'content'> | null
  configurations: WorkbenchNamedRunConfiguration[]
}

type SharedRunFileSystem = Pick<
  WorkbenchProjectKernelPort,
  'readWorkbenchFile' | 'saveWorkbenchFile' | 'restoreMissingWorkbenchFile' | 'createWorkbenchEntry'
>

export function serializeWorkbenchSharedRunConfigurations(
  configurations: readonly WorkbenchNamedRunConfiguration[]
): string {
  return `${JSON.stringify(
    {
      version: 1,
      configurations: configurations.map(
        ({ env: _local, storage: _storage, ...configuration }) => configuration
      ),
    },
    null,
    2
  )}\n`
}

export function parseWorkbenchSharedRunConfigurations(
  content: string
): WorkbenchNamedRunConfiguration[] | null {
  try {
    const data: unknown = JSON.parse(content)
    if (
      !isRecord(data) ||
      data.version !== 1 ||
      !Array.isArray(data.configurations) ||
      data.configurations.length > MaxWorkbenchRunConfigurationsPerScope ||
      data.configurations.some(
        (entry: unknown) =>
          !isRecord(entry) ||
          (entry.type !== 'node' &&
            entry.type !== 'python' &&
            entry.type !== 'command' &&
            !isWorkbenchAttachConfiguration(entry.type) &&
            entry.type !== 'detected') ||
          (entry.cwd !== undefined &&
            (typeof entry.cwd !== 'string' ||
              normalizeWorkbenchRunConfigurationCwd(entry.cwd) === null))
      )
    )
      return null
    const configurations = normalizeWorkbenchRunConfigurationList(data.configurations)
    if (configurations.length !== data.configurations.length) return null
    return configurations.map((configuration) => ({
      ...configuration,
      env: {},
      storage: 'project',
    }))
  } catch {
    return null
  }
}

export function mergeWorkbenchRunConfigurationScopes(
  local: readonly WorkbenchNamedRunConfiguration[],
  shared: readonly WorkbenchNamedRunConfiguration[],
  temporary: readonly WorkbenchNamedRunConfiguration[]
): WorkbenchNamedRunConfiguration[] {
  const localById = new Map(local.map((configuration) => [configuration.id, configuration]))
  const sharedIds = new Set(shared.map(({ id }) => id))
  return [
    ...local.filter(({ id, storage }) => storage !== 'project' && !sharedIds.has(id)),
    ...shared.map((configuration) => ({
      ...configuration,
      env: localById.get(configuration.id)?.env ?? {},
    })),
    ...temporary,
  ]
}

export async function readWorkbenchSharedRunConfigurations(
  fs: Pick<SharedRunFileSystem, 'readWorkbenchFile'>,
  projectRoot: string
): Promise<WorkbenchSharedRunConfigurations> {
  const result = await fs.readWorkbenchFile({
    projectRoot,
    path: WorkbenchSharedRunConfigurationsPath,
    maxChars: MaxSharedCharacters,
  })
  if (!result.ok && result.error.code === 'NOT_FOUND') return { file: null, configurations: [] }
  const file = Result.unwrap(result)
  const configurations = file.truncated ? null : parseWorkbenchSharedRunConfigurations(file.content)
  if (!configurations) throw new AppError('VALIDATION', WorkbenchSharedRunConfigurationsPath)
  return { file, configurations }
}

export async function writeWorkbenchSharedRunConfigurations(
  fs: SharedRunFileSystem,
  projectRoot: string,
  previous: WorkbenchSharedRunConfigurations,
  configurations: readonly WorkbenchNamedRunConfiguration[]
): Promise<WorkbenchSharedRunConfigurations> {
  const content = serializeWorkbenchSharedRunConfigurations(configurations)
  const request = { projectRoot, path: WorkbenchSharedRunConfigurationsPath, content }
  if (content.length > MaxSharedCharacters)
    throw new AppError('VALIDATION', WorkbenchSharedRunConfigurationsPath)
  if (previous.file) {
    const file = Result.unwrap(
      await fs.saveWorkbenchFile({
        ...request,
        expectedModifiedAt: previous.file.modifiedAt,
        expectedSize: previous.file.size,
      })
    )
    return { file, configurations: parseWorkbenchSharedRunConfigurations(content) ?? [] }
  }
  // Another instance may have created the directory. The exclusive file write below handles both
  // that case and a real directory error without overwriting a file that has appeared meanwhile.
  await fs.createWorkbenchEntry({ projectRoot, name: SharedRunFolder, type: 'directory' })
  const file = Result.unwrap(await fs.restoreMissingWorkbenchFile(request))
  return { file, configurations: parseWorkbenchSharedRunConfigurations(content) ?? [] }
}
