import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, opendir, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, join, relative } from 'node:path'

import type { FeatureSummary } from '@velaros-ai/capabilities/features/contracts'
import { isPlainObject, readErrnoCode } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'

const SkillDirectories = ['skills', '.agents/skills', '.claude/skills']
const MaxEntriesPerDirectory = 64
const MaxSkillBytes = 64 * 1024
const MetadataBytes = 8 * 1024
const { load, JSON_SCHEMA } = createRequire(import.meta.url)('js-yaml') as {
  load(text: string, options: { schema: unknown }): unknown
  JSON_SCHEMA: unknown
}

interface ProjectSkill {
  readonly feature: FeatureSummary & { readonly category: 'skill' }
  readonly directory: string
}

function inaccessible(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(readErrnoCode(error) ?? '')
}

async function readSkill(
  directory: string,
  signal: AbortSignal,
  metadataOnly: boolean
): Promise<string | undefined> {
  signal.throwIfAborted()
  const path = join(directory, 'SKILL.md')
  try {
    if ((await realpath(path)) !== path) return undefined
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > MaxSkillBytes || (await realpath(path)) !== path)
        return undefined
      const buffer = Buffer.alloc(metadataOnly ? MetadataBytes : MaxSkillBytes + 1)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      signal.throwIfAborted()
      return bytesRead > 0 && bytesRead <= MaxSkillBytes
        ? buffer.toString('utf8', 0, bytesRead)
        : undefined
    } finally {
      await file.close()
    }
  } catch (error) {
    if (!inaccessible(error)) throw error
    return undefined
  }
}

async function skillDirectories(directory: string, signal: AbortSignal): Promise<string[]> {
  try {
    if ((await realpath(directory)) !== directory) return []
    const entries = await opendir(directory)
    const children: string[] = []
    let count = 0
    for await (const entry of entries) {
      signal.throwIfAborted()
      if (++count > MaxEntriesPerDirectory) break
      if (entry.isDirectory()) children.push(join(directory, entry.name))
    }
    return [directory, ...children.sort()]
  } catch (error) {
    if (!inaccessible(error)) throw error
    return []
  }
}

function metadata(text: string): { name?: string; description?: string } {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)?.[1]
  if (!header) return {}
  try {
    const value = load(header, { schema: JSON_SCHEMA })
    if (isPlainObject(value)) {
      return {
        name: typeof value.name === 'string' ? value.name.trim().slice(0, 100) : undefined,
        description:
          typeof value.description === 'string'
            ? value.description.trim().slice(0, 320)
            : undefined,
      }
    }
  } catch {
    // A malformed metadata block still leaves a readable Markdown document.
  }
  return {}
}

/** Discover text instructions within this project. A project Skill never enters the installed registry. */
export async function discoverWorkbenchProjectSkills(
  project: string,
  signal: AbortSignal
): Promise<ReadonlyMap<string, ProjectSkill>> {
  const root = await realpath(project)
  const folders = [root]
  for (const path of SkillDirectories) {
    folders.push(...(await skillDirectories(join(root, path), signal)))
  }
  const skills = new Map<string, ProjectSkill>()
  for (const directory of folders) {
    const text = await readSkill(directory, signal, true)
    if (!text) continue
    const { name = '', description = '' } = metadata(text)
    const digest = createHash('sha256')
      .update(relative(root, directory).replaceAll('\\', '/'))
      .digest('hex')
    const id = `project-skill:${digest.slice(0, 20)}`
    skills.set(id, {
      directory,
      feature: {
        schemaVersion: 1,
        category: 'skill',
        id,
        name: name || basename(directory),
        description,
        version: '0.0.0',
        prompt: '',
        instructions: 'SKILL.md',
        source: 'codex',
        diagnostics: [],
        toolDependencies: [],
        generation: null,
        installed: false,
        builtin: false,
        grants: [],
      },
    })
  }
  return skills
}

export async function loadWorkbenchProjectSkill(skill: ProjectSkill, signal: AbortSignal) {
  const instructions = await readSkill(skill.directory, signal, false)
  if (!instructions)
    throw new AppError('NOT_FOUND', '项目技能说明已删除、超出大小限制或不在项目目录内。')
  return { ...skill, instructions }
}
