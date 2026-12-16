import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'

import {
  createProjectCapabilityModule,
  createProjectCodeModule,
  createProjectCodeQuery,
  createProjectContextSource,
  createProjectImagesModule,
  createProjectKernel,
  createProjectObservationProvider,
  projectCapabilityPorts,
  type ProjectKernel,
  type ProjectPlugin,
  type ProjectImagesModuleOptions,
  type ProjectSpacePort,
  typeScriptProjects,
} from '@velaros-ai/capabilities/project'
import { sandboxOperations } from '@velaros-ai/capabilities/sandbox'
import { VelarSandboxModule } from '@velaros-ai/capabilities/sandbox/contracts'
import { createLocalSandboxHost } from '@velaros-ai/capabilities/sandbox/local'
import { createCapabilityModule } from '@velaros-ai/velaros'
import type { RuntimeResource } from '@velaros-ai/velaros'
import { AppError } from '@velaros-ai/velaros/core/error'
import type { ApprovalPort } from '@velaros-ai/velaros/kernel'

import { workbenchMainText } from '../i18n/workbenchMainMessages'

type CaptureProjectHistory = (root: string, paths: readonly string[]) => Promise<void>

export function projectLocalHistoryPlugin(
  root: string,
  capture: CaptureProjectHistory
): ProjectPlugin {
  return {
    name: 'workbench-local-history',
    version: '1',
    setup(context) {
      for (const event of [
        'BeforeApplyEdit',
        'AfterApplyEdit',
        'BeforeRollback',
        'AfterRollback',
      ] as const) {
        context.registerHook({
          id: 'workbench-local-history-' + event,
          event,
          async run({ kernel, data }) {
            const { transactionId, changedFiles } = data as {
              transactionId?: string
              changedFiles?: string[]
            }
            const paths =
              changedFiles ??
              (transactionId
                ? (kernel as ProjectKernel).getTransaction(transactionId)?.changedFiles
                : undefined)
            if (paths?.length) await capture(root, paths).catch(() => undefined)
          },
        })
      }
    },
  }
}

/** 项目、语言查询与证据源由 Workbench 显式选择，Runtime 不推导 IDE 能力。 */
const codeProjects = new Map<string, number>()

function acquireCodeProject(root: string): RuntimeResource {
  codeProjects.set(root, (codeProjects.get(root) ?? 0) + 1)
  let released = false
  return {
    close: () => {
      if (released) return
      released = true
      const remaining = codeProjects.get(root)! - 1
      if (remaining > 0) codeProjects.set(root, remaining)
      else {
        codeProjects.delete(root)
        typeScriptProjects.release(root)
      }
    },
  }
}

async function openProject(
  root: string,
  transactionStatePath: string,
  captureHistory?: CaptureProjectHistory
) {
  // 同根并发会话共享语言池；最后一个执行 lease 释放后才关，不能逐轮无条件释放。
  const resource = acquireCodeProject(root)
  try {
    const kernel = await createProjectKernel({
      root,
      transactionStatePath,
      plugins: captureHistory ? [projectLocalHistoryPlugin(root, captureHistory)] : undefined,
    })
    const project: ProjectSpacePort = {
      getRootPath: () => root,
      kernel: async () => kernel,
      queryCode: createProjectCodeQuery({
        isAvailable: () => false,
        query: async () => {
          throw new AppError('UNAVAILABLE', 'Workbench has no project graph index')
        },
      }),
    }
    return { kernel, project, resource }
  } catch (error) {
    await resource.close()
    throw error
  }
}

export async function createWorkbenchConversationProject(
  root: string,
  dataDir: string,
  authorizeCrossProject: ((target: string, signal: AbortSignal) => Promise<void>) | undefined,
  images: Pick<ProjectImagesModuleOptions, 'readAttachment' | 'resizeImage'>,
  approval: ApprovalPort,
  captureHistory?: CaptureProjectHistory
) {
  const current = await openProject(
    root,
    join(dataDir, 'project-transactions.json'),
    captureHistory
  )
  const sandbox = createLocalSandboxHost({ baseDir: join(dataDir, 'rehearsals') })
  const otherProjects = new Map<string, ReturnType<typeof openProject>>()
  const options = {
    instanceId: createHash('sha256').update(root).digest('hex'),
    generation: 1,
    project: current.project,
    resolveProject: async (requestedRoot: string, { signal }: { signal: AbortSignal }) => {
      const target = await realpath(requestedRoot)
      if (relative(root, target) === '') return current.project
      if (!authorizeCrossProject)
        throw new AppError('PERMISSION', workbenchMainText('conversation.projectAccessScope'))
      let pending = otherProjects.get(target)
      if (!pending) {
        const git = await stat(join(target, '.git')).catch(() => undefined)
        if (!git?.isDirectory() && !git?.isFile()) {
          throw new AppError('INVALID_INPUT', 'projectRoot 必须指向本地 Git 仓库的根目录。')
        }
        await authorizeCrossProject(target, signal)
        pending = otherProjects.get(target)
      }
      if (!pending) {
        const key = createHash('sha256').update(target).digest('hex')
        pending = openProject(
          target,
          join(dataDir, `project-transactions-${key}.json`),
          captureHistory
        )
        otherProjects.set(target, pending)
      }
      try {
        return (await pending).project
      } catch (error) {
        if (otherProjects.get(target) === pending) otherProjects.delete(target)
        throw error
      }
    },
  }
  return {
    readCommitDiff: async (
      sessionId: string,
      transactionId: string,
      transactionRoot: string
    ): Promise<string | undefined> => {
      // 只读本轮已打开的项目；不同项目可具有相同事务号，不能跨根回退。
      // otherProjects 存的是打开过程的 Promise，必须等它落地才能取 kernel；失败的项目按未打开处理。
      const owner =
        relative(root, transactionRoot) === ''
          ? current
          : await (otherProjects.get(transactionRoot)?.catch(() => undefined) ?? undefined)
      const transaction = owner?.kernel.getTransaction(transactionId)
      return transaction?.metadata?.commitSession === sessionId ? transaction.diff : undefined
    },
    resource: {
      close: async () => {
        const others = await Promise.allSettled(otherProjects.values())
        await current.resource.close()
        for (const result of others) {
          if (result.status === 'fulfilled') await result.value.resource.close()
        }
      },
    },
    modules: [
      createProjectCapabilityModule(options),
      createProjectCodeModule(options),
      createProjectImagesModule({ ...options, ...images }),
      createCapabilityModule({
        surface: VelarSandboxModule,
        implementation: sandboxOperations,
        instanceId: options.instanceId,
        dispose: () => sandbox.dispose(),
        context: (call) => ({
          abortSignal: call.signal,
          approval,
          sandbox: projectCapabilityPorts.sandbox({ ...current.project, sandbox }, call.signal),
        }),
      }),
    ],
    // 项目内核限制真实根；同一运行时授权的 worker 复用源，不固定父会话 ID。
    source: createProjectContextSource({ id: 'project', kernel: current.kernel }),
    snapshot: createProjectObservationProvider(),
  }
}
