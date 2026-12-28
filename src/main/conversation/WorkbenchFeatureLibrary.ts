import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { featuresOperations, VelarFeaturesModule } from '@velaros-ai/capabilities/features'
import type { FeatureDefinition, FeatureSummary } from '@velaros-ai/capabilities/features/contracts'
import {
  createNpmSkillInstaller,
  createSkillRegistry,
  createSkillSession,
  type SkillRegistryApi,
  type SkillSessionApi,
} from '@velaros-ai/capabilities/skills'
import type { SkillManifest, SkillRecord } from '@velaros-ai/capabilities/skills/contracts'
import { createCapabilityModule, type RuntimeNodeOptions } from '@velaros-ai/velaros'
import { AppError } from '@velaros-ai/velaros/core/error'
import { createExclusiveSqliteLock } from '@velaros-ai/velaros/core/utils/ExclusiveSqliteLock'
import type { ShellHostPort } from '@velaros-ai/velaros/execution'

import { discoverWorkbenchProjectSkills, loadWorkbenchProjectSkill } from './WorkbenchProjectSkills'

/** Workbench 的本地 Feature 安装库由应用数据目录持有。 */
export async function createWorkbenchFeatureLibrary(
  directory: string,
  executable: string,
  packageDirectory: string | undefined,
  host: ShellHostPort,
  packages: NonNullable<RuntimeNodeOptions['runtime']>['packages']
): Promise<SkillRegistryApi> {
  await mkdir(directory, { recursive: true })
  const version = await host.runCommand('node --version', {
    cwd: directory,
    timeoutMs: 5_000,
    nativeCommand: { file: executable, args: ['--version'] },
    waitForClose: true,
  })
  const nodeVersion = /^v(\d+\.\d+\.\d+)$/u.exec(version.stdout.trim())?.[1]
  if (version.exitCode !== 0 || !nodeVersion)
    throw new AppError('UNAVAILABLE', '无法确认 Workbench Feature 的 Node 版本')
  const npmCli = packageDirectory
    ? join(packageDirectory, 'node_modules/npm/bin/npm-cli.js')
    : join(dirname(createRequire(import.meta.url).resolve('npm/package.json')), 'bin/npm-cli.js')
  return createSkillRegistry({
    directory,
    nodeVersion,
    packages,
    lock: createExclusiveSqliteLock(() => new DatabaseSync(join(directory, 'lock.sqlite'))),
    installer: createNpmSkillInstaller({
      executable,
      npmCli,
      cacheDirectory: join(directory, 'npm-cache'),
      host,
    }),
  })
}

function describeFeature(manifest: SkillManifest, source: FeatureDefinition['source']) {
  return {
    schemaVersion: 1 as const,
    category: { category: 'skill' as const, ...manifest }.category,
    id: manifest.name,
    name: manifest.name,
    description: manifest.description,
    version: manifest.version,
    prompt: '',
    instructions: manifest.contribution.instructions,
    source,
    diagnostics: [],
    toolDependencies: [],
  }
}

function installedFeature(record: SkillRecord): FeatureSummary {
  return {
    ...describeFeature(record.manifest, 'native'),
    generation: record.generation,
    installed: true,
    builtin: Boolean(record.builtin),
    grants: [],
  }
}

/** 将单个 Markdown 文件适配为注册处认识的 SKILL.md 目录。 */
async function withFeatureSource<T>(
  path: string,
  signal: AbortSignal,
  run: (directory: string, source: FeatureDefinition['source']) => Promise<T>
): Promise<T> {
  signal.throwIfAborted()
  const source = await stat(path)
  if (source.isDirectory()) return run(path, 'native')
  if (!source.isFile() || extname(path).toLowerCase() !== '.md')
    throw new AppError('VALIDATION', 'Feature 来源需要本地目录或 Markdown 文件')
  const directory = await mkdtemp(join(tmpdir(), 'workbench-feature-'))
  try {
    await copyFile(path, join(directory, 'SKILL.md'))
    signal.throwIfAborted()
    return await run(directory, 'markdown')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const ADEControlFeature: FeatureSummary & { readonly category: 'tool' } = {
  category: 'tool',
  schemaVersion: 1,
  id: 'builtin:ade-control',
  name: 'ADE Debugging and Control',
  description: 'Operate the ADE editor, panels, and debug sessions in the current project.',
  defaultLocale: 'en-US',
  translations: {
    'zh-CN': {
      name: 'ADE 调试与控制',
      description: '操作当前项目的编辑器、面板和调试会话。',
    },
  },
  version: '1.0.0',
  source: 'native',
  prompt: '',
  diagnostics: [],
  toolDependencies: [],
  generation: null,
  installed: true,
  builtin: true,
  grants: [],
}

const ADEControlInstructions = [
  'Use the velaros:workbench module to operate ADE in the current project.',
  'Call discover to inspect available actions and their arguments. Use invoke for one action and run for related actions.',
  'For debugging, inspect debug.status first. Use debug.start, debug.control, debug.variables, debug.evaluate, or debug.stop as appropriate.',
  'If ADE requests approval or pauses, wait for the user to respond in chat.',
].join('\n')

/** 主任务和每个协作者各持有一份按需加载环境。 */
export function createWorkbenchFeatureModule(options: {
  readonly root: string
  readonly controlSessionId?: string
  readonly node: RuntimeNodeOptions
  readonly library: () => Promise<SkillRegistryApi>
  readonly confirm: (message: string, signal: AbortSignal) => Promise<void>
}) {
  const sessions = new Map<string, SkillSessionApi>()
  let projectSkills: ReturnType<typeof discoverWorkbenchProjectSkills> | undefined
  const projectSkillsForRun = (signal: AbortSignal) => {
    projectSkills ??= discoverWorkbenchProjectSkills(options.root, signal).catch((error) => {
      projectSkills = undefined
      throw error
    })
    return projectSkills
  }
  return {
    async prepare(
      sessionId: string,
      parentSessionId: Nullable<string>
    ): Promise<RuntimeNodeOptions> {
      const skills = await createSkillSession({ registry: await options.library() })
      sessions.set(sessionId, skills)
      const { node } = options
      return {
        ...node,
        ...(parentSessionId && node.scriptWorkspace
          ? {
              scriptWorkspace: join(
                node.scriptWorkspace,
                'children',
                createHash('sha256').update(sessionId).digest('hex')
              ),
            }
          : {}),
        observationSupport: node.observationSupport?.bind(node),
        authorize: node.authorize?.bind(node),
        execute: node.execute.bind(node),
        acquireRuntime: async (signal) => {
          const lease = await skills.acquireRuntime(signal)
          return {
            ...lease,
            environment: {
              ...lease.environment,
              skills: lease.environment.skills.map((skill) => ({ ...skill, capabilities: [] })),
            },
          }
        },
      }
    },
    module: createCapabilityModule({
      surface: VelarFeaturesModule,
      implementation: featuresOperations,
      instanceId: 'workbench-features',
      dispose: async () => {
        const results = await Promise.allSettled(
          [...sessions].map(async ([id, skills]) => {
            await skills.release()
            sessions.delete(id)
          })
        )
        const failed = results.find((result) => result.status === 'rejected')
        if (failed?.status === 'rejected') throw failed.reason
      },
      context: async (call) => {
        const skills = sessions.get(call.invocation.sessionId)
        if (!skills) throw new AppError('UNAVAILABLE', 'Feature 会话尚未装配')
        const library = await options.library()
        const controlAvailable = call.invocation.sessionId === options.controlSessionId
        return {
          abortSignal: call.signal,
          recordEffect: call.recordEffect,
          authorize: (operation, input, signal) =>
            options.confirm(`Feature ${operation}\n${JSON.stringify(input)}`, signal),
          features: {
            list: async () => [
              ...(controlAvailable ? [ADEControlFeature] : []),
              ...(await library.list()).map(installedFeature),
              ...[...(await projectSkillsForRun(call.signal)).values()].map(
                ({ feature }) => feature
              ),
            ],
            discover: async (signal) => [
              ...(controlAvailable
                ? [
                    {
                      id: ADEControlFeature.id,
                      summary: `${ADEControlFeature.name} ${ADEControlFeature.description} ADE 调试与控制`,
                      scope: 'global' as const,
                    },
                  ]
                : []),
              ...[...(await projectSkillsForRun(signal)).values()].map(({ feature }) => ({
                id: feature.id,
                summary: `${feature.name} ${feature.description}`,
                scope: 'project' as const,
              })),
              ...(await library.list()).map(({ manifest }) => ({
                id: manifest.name,
                summary: `${manifest.name} ${manifest.description}`,
                scope: 'global' as const,
              })),
            ],
            load: async ({ id }, signal) => {
              if (id === ADEControlFeature.id) {
                signal.throwIfAborted()
                if (!controlAvailable)
                  throw new AppError('NOT_FOUND', 'ADE control is unavailable in this session.')
                return {
                  feature: ADEControlFeature,
                  directory: options.root,
                  instructions: ADEControlInstructions,
                }
              }
              if (id.startsWith('project-skill:')) {
                const skill = (await projectSkillsForRun(signal)).get(id)
                if (!skill) throw new AppError('NOT_FOUND', '此项目没有这个技能。')
                return loadWorkbenchProjectSkill(skill, signal)
              }
              const record = await skills.activate(id, signal)
              const instructions = record.manifest.contribution.instructions
              return {
                feature: installedFeature(record),
                directory: record.directory,
                instructions: instructions
                  ? await readFile(join(record.directory, instructions), {
                      encoding: 'utf8',
                      signal,
                    })
                  : null,
              }
            },
            validate: ({ path }, signal) =>
              withFeatureSource(resolve(options.root, path), signal, async (directory, source) =>
                describeFeature(await library.validate(directory, signal), source)
              ),
            install: ({ path, allowDependencyScripts }, signal) =>
              withFeatureSource(resolve(options.root, path), signal, async (directory) =>
                installedFeature(
                  await library.install({ directory, allowDependencyScripts }, signal)
                )
              ),
            remove: async ({ id }, signal) => {
              signal.throwIfAborted()
              if (id === ADEControlFeature.id)
                throw new AppError('VALIDATION', 'ADE Debugging and Control is a built-in Feature.')
              await library.remove(id)
            },
          },
        }
      },
    }),
  }
}
