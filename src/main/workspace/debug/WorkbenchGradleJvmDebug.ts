import { join } from 'node:path'

import { prepareWorkbenchGradleRun } from '../WorkbenchGradleRunReport'
import {
  resolveWorkbenchJavaExecutable,
  type WorkbenchProcessContext,
} from '../WorkbenchProcessLaunch'

import type { WorkbenchDebugLaunchPlan } from './WorkbenchDebugLaunch'

export async function prepareWorkbenchGradleJvmDebug(
  argv: string[],
  port: number,
  context: WorkbenchProcessContext
): Promise<WorkbenchDebugLaunchPlan> {
  const java = await resolveWorkbenchJavaExecutable(context)
  const [task, ...filters] = argv
  if (!task) throw new Error('Missing Gradle debug task')
  const taskPath = task.startsWith(':') ? task : `:${task}`
  const process = await prepareWorkbenchGradleRun(
    [
      '--no-daemon',
      '--console=plain',
      taskPath,
      ...filters.filter((arg) => arg !== '--console=plain'),
    ],
    context,
    `
    def target = graph.allTasks.find { it.path == ${JSON.stringify(taskPath)} }
    if (target instanceof org.gradle.api.tasks.testing.Test) {
        target.maxParallelForks = 1
        target.forkEvery = 0
    } else if (!(target instanceof org.gradle.api.tasks.JavaExec)) {
        throw new GradleException("Expected a JVM application or test task")
    }
    target.debugOptions {
        enabled.set(true)
        server.set(true)
        suspend.set(true)
        host.set("127.0.0.1")
        port.set(${port})
    }
`
  )
  return {
    process,
    command: `gradle ${taskPath}`,
    skipInitialPause: false,
    jvm: { java, sourceRoot: join(context.cwd, ...taskPath.split(':').slice(1, -1)) },
  }
}
