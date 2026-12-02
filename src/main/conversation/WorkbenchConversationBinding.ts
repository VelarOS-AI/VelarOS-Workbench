import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'

import type { RuntimeSessionBinding, VelarosRuntime } from '@velaros-ai/velaros'
import type { ContextStorage } from '@velaros-ai/velaros/context/node'
import { isNonBlankString, isPlainObject } from '@velaros-ai/velaros/core'
import { AppError } from '@velaros-ai/velaros/core/error'
import { writeFileOnceSync } from '@velaros-ai/velaros/core/utils/FilePersistence'
import type { ModuleBinding } from '@velaros-ai/velaros/kernel'

export const WorkbenchConversationBindingFileName = 'execution-binding.json'
export const WorkbenchConversationContextFileName = 'context.sqlite'

// Workbench lets Platform mount these capabilities automatically, outside the durable binding.
const AutomaticRuntimeModules = new Set([
  'velaros:system-environment',
  'velaros:search',
  'velaros:evidence',
])

/**
 * The Platform fixes the mounted module set in durable session identity. Upgrade only the exact
 * predecessor of the current set, after the product execution receipt has verified ownership.
 * Keep the previous bytes in an audit record and let Platform validate the new binding normally.
 */
export async function migrateWorkbenchModuleBinding(
  storage: ContextStorage,
  runtime: Pick<VelarosRuntime, 'modules'>,
  sessionId: string,
  binding: RuntimeSessionBinding,
  additions: readonly string[],
  signal: AbortSignal
): Promise<void> {
  const title = 'runtime:binding'
  const snapshot = await storage.selectSnapshot(sessionId, [{ title }])
  if (snapshot?.records.length !== 1) return
  const prior = snapshot.records[0]!
  const body = await storage.get(sessionId, prior.objectId)
  if (!body) return
  const missing = new Set(additions.filter((id) => !body.includes(JSON.stringify(id))))
  if (missing.size === 0) return

  const modules: Array<Pick<ModuleBinding, 'moduleId' | 'instanceId' | 'generation'>> = []
  for (let offset: number | null = 0; offset !== null; ) {
    const page = runtime.modules({ offset })
    for (const {
      binding: { moduleId, instanceId, generation },
    } of page.items)
      if (!AutomaticRuntimeModules.has(moduleId)) modules.push({ moduleId, instanceId, generation })
    offset = page.nextOffset
  }
  modules.sort(
    (left, right) =>
      left.moduleId.localeCompare(right.moduleId) || left.instanceId.localeCompare(right.instanceId)
  )
  const predecessor = modules.filter((module) => !missing.has(module.moduleId))
  if (predecessor.length !== modules.length - missing.size) return
  const document = (set: typeof modules): string =>
    JSON.stringify({
      version: 1,
      executionIdentity: binding.executionIdentity,
      authorizationScope: binding.authorizationScope,
      modules: set,
    })
  if (body !== document(predecessor)) return
  const migrated = document(modules)
  const [objectId, auditId] = await Promise.all([
    storage.put(sessionId, migrated),
    storage.allocateReferenceId(sessionId),
  ])
  for (;;) {
    signal.throwIfAborted()
    const state = await storage.load(sessionId)
    const bindings = state?.records.filter((record) => record.title === title)
    if (!state || bindings?.length !== 1 || bindings[0]?.objectId !== prior.objectId) return
    const records = state.records.map((record) =>
      record.title === title ? { ...record, objectId, chars: migrated.length } : record
    )
    records.push({
      ref: { sessionId, id: auditId },
      sequence: (records.at(-1)?.sequence ?? 0) + 1,
      kind: 'audit',
      title: 'workbench:prior-agent-module-binding',
      objectId: prior.objectId,
      chars: body.length,
      sources: [],
      createdAt: new Date().toISOString(),
    })
    if (
      await storage.compareAndSwap(sessionId, state.version, {
        ...state,
        version: state.version + 1,
        records,
      })
    )
      return
  }
}

/** Workbench 核验过的执行归属；独立于 Platform 的私有会话记录。 */
export interface WorkbenchConversationExecutionReceipt {
  readonly version: 1
  readonly projectRoot: string
  readonly sessionId: string
  readonly sandbox: boolean
  readonly binding: RuntimeSessionBinding
}

interface WorkbenchConversationExecutionLocation {
  readonly dataDir: string
  readonly projectRoot: string
  readonly sessionId: string
}

interface WorkbenchConversationExecutionOptions extends WorkbenchConversationExecutionLocation {
  readonly sandbox: boolean
  readonly binding: RuntimeSessionBinding
}

/** 首次绑定只发布一次；重开必须沿用完全相同的产品执行边界。 */
export async function bindWorkbenchConversationExecution(
  options: WorkbenchConversationExecutionOptions
): Promise<WorkbenchConversationExecutionReceipt> {
  const receipt = parseReceipt({
    version: 1,
    projectRoot: await realpath(options.projectRoot),
    sessionId: options.sessionId,
    sandbox: options.sandbox,
    binding: options.binding,
  })
  try {
    return requireSameReceipt(await readReceipt(options.dataDir, receipt), receipt)
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'NOT_FOUND') throw error
  }

  await mkdir(options.dataDir, { recursive: true, mode: 0o700 })
  const published = writeFileOnceSync(
    join(options.dataDir, WorkbenchConversationBindingFileName),
    `${JSON.stringify(receipt, null, 2)}\n`,
    { mode: 0o600 }
  )
  return published
    ? receipt
    : requireSameReceipt(await readReceipt(options.dataDir, receipt), receipt)
}

/** 空闲控制只读产品凭据；不存在与未知存储明确区分，不补写任何记录。 */
export async function readWorkbenchConversationExecution(
  options: WorkbenchConversationExecutionLocation
): Promise<WorkbenchConversationExecutionReceipt> {
  return readReceipt(options.dataDir, {
    projectRoot: await realpath(options.projectRoot),
    sessionId: options.sessionId,
  })
}

async function readReceipt(
  dataDir: string,
  owner: Pick<WorkbenchConversationExecutionReceipt, 'projectRoot' | 'sessionId'>
): Promise<WorkbenchConversationExecutionReceipt> {
  const path = join(dataDir, WorkbenchConversationBindingFileName)
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    if (
      (await entryExists(path)) ||
      (await entryExists(join(dataDir, WorkbenchConversationContextFileName)))
    )
      throw new AppError('CONFLICT', '会话存储已存在，但缺少可读取的 Workbench 执行凭据。')
    throw new AppError('NOT_FOUND', '尚未绑定此 Workbench 会话的执行边界。', error)
  }

  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new AppError('CONFLICT', 'Workbench 会话执行凭据已损坏。', error)
  }
  const receipt = parseReceipt(value)
  if (receipt.projectRoot !== owner.projectRoot || receipt.sessionId !== owner.sessionId)
    throw new AppError('CONFLICT', 'Workbench 会话执行凭据不属于当前项目或会话。')
  return receipt
}

function parseReceipt(value: unknown): WorkbenchConversationExecutionReceipt {
  if (
    !isPlainObject(value) ||
    Object.keys(value).length !== 5 ||
    value.version !== 1 ||
    !isNonBlankString(value.projectRoot) ||
    !isNonBlankString(value.sessionId) ||
    typeof value.sandbox !== 'boolean' ||
    !isPlainObject(value.binding) ||
    Object.keys(value.binding).length !== 2 ||
    !isNonBlankString(value.binding.executionIdentity) ||
    !isNonBlankString(value.binding.authorizationScope)
  )
    throw new AppError('CONFLICT', 'Workbench 会话执行凭据格式无效。')
  return Object.freeze({
    version: 1,
    projectRoot: value.projectRoot,
    sessionId: value.sessionId,
    sandbox: value.sandbox,
    binding: Object.freeze({
      executionIdentity: value.binding.executionIdentity,
      authorizationScope: value.binding.authorizationScope,
    }),
  })
}

function requireSameReceipt(
  current: WorkbenchConversationExecutionReceipt,
  expected: WorkbenchConversationExecutionReceipt
): WorkbenchConversationExecutionReceipt {
  if (
    current.projectRoot !== expected.projectRoot ||
    current.sessionId !== expected.sessionId ||
    current.sandbox !== expected.sandbox ||
    current.binding.executionIdentity !== expected.binding.executionIdentity ||
    current.binding.authorizationScope !== expected.binding.authorizationScope
  )
    throw new AppError('CONFLICT', 'Workbench 会话的执行身份或授权范围已改变，请新建会话。')
  return current
}

async function entryExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}
