import { z } from 'zod'

import type { WorkbenchReleaseArtifact } from './WorkbenchReleaseSource'

const MaximumFileBytes = 320 * 1024 * 1024
const ReusablePath =
  /^(?:Contents\/Frameworks\/|Contents\/Resources\/app\.asar\.unpacked\/)[^\\:\u0000]+$/u

const Entry = z.strictObject({
  path: z
    .string()
    .max(512)
    .regex(ReusablePath)
    .refine((path) =>
      path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
    ),
  start: z.number().int().nonnegative(),
  size: z.number().int().positive().max(MaximumFileBytes),
  sourceSize: z.number().int().positive().max(MaximumFileBytes),
  method: z.union([z.literal(0), z.literal(8)]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
})

const Recipe = z.strictObject({
  version: z.literal(1),
  entries: z.array(Entry).min(1).max(128),
})

export type CoreUpdateReuseEntry = z.infer<typeof Entry>

/** 位置都属于已准入的目标 ZIP，且不能覆盖其他条目的内容。 */
export function readCoreUpdateReuse(
  value: unknown,
  packageSize: number
): readonly CoreUpdateReuseEntry[] {
  const result = Recipe.safeParse(value)
  if (!result.success) return []
  const entries = result.data.entries.sort((left, right) => left.start - right.start)
  let end = 0
  for (const entry of entries) {
    if (entry.start < end || entry.start > packageSize - entry.size) return []
    if (entry.method === 0 && entry.size !== entry.sourceSize) return []
    end = entry.start + entry.size
  }
  return entries
}

const CorePackage = z.strictObject({
  url: z.string(),
  sha512: z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]==$/u),
  size: z.number().int().positive(),
})

const UpdateMetadata = z
  .object({
    version: z.string(),
    files: z.array(z.object({ url: z.string() })).max(16),
    velarosCore: CorePackage.optional(),
    velarosCoreReuse: z.unknown().optional(),
  })
  .passthrough()

export function selectWorkbenchCoreUpdate(
  value: unknown,
  artifacts: readonly WorkbenchReleaseArtifact[]
): { bytes: Buffer; fileName: string; entries: readonly CoreUpdateReuseEntry[] } | undefined {
  const result = UpdateMetadata.safeParse(value)
  if (!result.success || !result.data.velarosCore) return
  const { files, version, velarosCore, velarosCoreReuse, ...native } = result.data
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
  const originalName = url.replace(/-core\.zip$/u, '.zip').replace(/-lite\.AppImage$/u, '.AppImage')
  const zip = artifact.platform === 'darwin' || artifact.platform === 'win32'
  if (
    originalName === url ||
    !files.some((file) => file.url === originalName) ||
    (zip
      ? artifact.format !== 'zip' || artifact.artifactRole !== 'update-package'
      : artifact.platform !== 'linux' ||
        artifact.format !== 'appimage' ||
        artifact.artifactRole !== 'installer')
  )
    return
  return {
    bytes: Buffer.from(
      JSON.stringify({ ...native, version, files: [{ url, sha512, size }], path: url, sha512 })
    ),
    fileName: url,
    entries: artifact.platform === 'darwin' ? readCoreUpdateReuse(velarosCoreReuse, size) : [],
  }
}
