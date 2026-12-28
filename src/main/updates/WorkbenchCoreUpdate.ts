import { z } from 'zod'

import type { WorkbenchReleaseArtifact } from './WorkbenchReleaseSource'

import {
  readCoreUpdateReuse,
  type CoreUpdateReuseEntry,
} from '@velaros-ai/host-runtime/CoreUpdateReuse'

const CorePackage = z.strictObject({
  url: z.string(),
  sha512: z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]==$/u),
  size: z.number().int().positive(),
})

const UpdateMetadata = z
  .object({
    version: z.string(),
    files: z.array(CorePackage.passthrough()).min(1).max(16),
    velarosCore: CorePackage.optional(),
    velarosCoreReuse: z.unknown().optional(),
    velarosFrameworkReplacement: z.unknown().optional(),
  })
  .passthrough()

export function selectWorkbenchCoreUpdate(
  value: unknown,
  artifacts: readonly WorkbenchReleaseArtifact[]
): { bytes: Buffer; fileName: string; entries: readonly CoreUpdateReuseEntry[] } | undefined {
  const result = UpdateMetadata.safeParse(value)
  if (!result.success || !result.data.velarosCore) return
  const { files, version, velarosCore, velarosCoreReuse, velarosFrameworkReplacement, ...native } =
    result.data
  const { url, sha512, size } = velarosCore
  const artifact = artifacts.find(
    (item) =>
      item.fileName === url &&
      item.version === version &&
      item.sizeBytes === size &&
      item.attestationVerified &&
      item.isCurrent
  )
  if (!artifact) return
  const zip = artifact.platform === 'darwin' || artifact.platform === 'win32'
  const originalName = zip
    ? url.replace(/-core\.zip$/u, '.zip')
    : url.replace(/-lite\.AppImage$/u, '.AppImage')
  const original = files.find((file) => file.url === originalName)
  if (
    originalName === url ||
    !original ||
    !artifacts.some(
      (item) =>
        item.fileName === originalName &&
        item.sizeBytes === original.size &&
        item.version === version &&
        item.platform === artifact.platform &&
        item.arch === artifact.arch &&
        item.channel === artifact.channel &&
        item.format === artifact.format &&
        item.artifactRole === artifact.artifactRole &&
        item.attestationVerified &&
        item.isCurrent
    ) ||
    (zip
      ? artifact.format !== 'zip' || artifact.artifactRole !== 'update-package'
      : artifact.platform !== 'linux' ||
        artifact.format !== 'appimage' ||
        artifact.artifactRole !== 'installer')
  )
    return
  const extendedReuse =
    artifact.platform === 'darwin'
      ? readCoreUpdateReuse(
          { reuse: velarosCoreReuse, frameworkReplacement: velarosFrameworkReplacement },
          size
        )
      : []
  return {
    bytes: Buffer.from(
      JSON.stringify({
        ...native,
        version,
        files: [{ url, sha512, size }],
        path: url,
        sha512,
        size,
      })
    ),
    fileName: url,
    entries:
      artifact.platform === 'darwin' && extendedReuse.length === 0
        ? readCoreUpdateReuse(velarosCoreReuse, size)
        : extendedReuse,
  }
}
