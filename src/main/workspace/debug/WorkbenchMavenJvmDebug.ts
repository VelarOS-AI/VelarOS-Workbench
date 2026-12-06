import { resolve } from 'node:path'

import { environmentValue } from '../ProcessEnvironment'
import { buildTerminalEnvironment } from '../terminal/TerminalSessions'
import {
  resolveWorkbenchJavaExecutable,
  resolveWorkbenchMavenDebugProcess,
  type WorkbenchProcessContext,
} from '../WorkbenchProcessLaunch'

import type { WorkbenchDebugLaunchPlan } from './WorkbenchDebugLaunch'

export async function prepareWorkbenchMavenJvmDebug(
  argv: string[],
  jdwpArgument: string,
  context: WorkbenchProcessContext
): Promise<WorkbenchDebugLaunchPlan> {
  const java = await resolveWorkbenchJavaExecutable(context)
  const springBoot = argv[0] === 'spring-boot:run'
  const tests = argv.includes('test')
  const reactorModule = argv[0] === '-pl' ? resolve(context.cwd, argv[1]!) : context.cwd
  context.pathResolver.assertAllowedProjectPath(context.projectRoot, reactorModule, argv[1] ?? '.')

  // exec:java already runs inside Maven. Surefire joins that JVM in debug mode so
  // several reactor modules can use the same debugger and loopback port.
  const env = springBoot
    ? context.env
    : buildTerminalEnvironment(context.env, process.platform, {
        MAVEN_OPTS: [environmentValue(context.env, 'MAVEN_OPTS'), jdwpArgument]
          .filter(Boolean)
          .join(' '),
      })
  const launch = await resolveWorkbenchMavenDebugProcess(
    tests ? ['-DforkCount=0', ...argv] : argv,
    { ...context, env },
    springBoot ? `-Dspring-boot.run.jvmArguments=${jdwpArgument}` : undefined
  )
  return {
    process: { ...launch, env: launch.env ?? env },
    command: ['mvn', ...argv].join(' '),
    skipInitialPause: false,
    jvm: { java, sourceRoot: reactorModule },
  }
}
