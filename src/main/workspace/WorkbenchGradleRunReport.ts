import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'

import type { WorkbenchTestRunSummary } from '@shared/contracts/workbench'

import { getRelativePathInsideRoot } from './PathContainmentHelper'
import {
  type WorkbenchProcessContext,
  type WorkbenchResolvedProcess,
  resolveWorkbenchPreparedGradleProcess,
} from './WorkbenchProcessLaunch'

const MaxReportBytes = 64 * 1024

function readSummary(path: string, projectRoot: string): WorkbenchTestRunSummary | undefined {
  try {
    const stats = lstatSync(path)
    if (!stats.isFile() || stats.size > MaxReportBytes) return undefined
    const result: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!isRecord(result)) return undefined
    const { passed, failed, skipped } = result
    if (![passed, failed, skipped].every(isTestCount)) return undefined
    const totals = { passed: Number(passed), failed: Number(failed), skipped: Number(skipped) }
    const failures = Array.isArray(result.failures)
      ? result.failures.slice(0, 40).flatMap((failure: unknown) => {
          if (!isRecord(failure)) return []
          const { path, line, message } = failure
          if (
            typeof path !== 'string' ||
            !isTestCount(line) ||
            line === 0 ||
            typeof message !== 'string' ||
            !/\.(?:java|kt)$/iu.test(path)
          )
            return []
          try {
            const canonical = realpathSync(path)
            return getRelativePathInsideRoot(projectRoot, canonical)
              ? [{ path: canonical, line, message: message.slice(0, 260) }]
              : []
          } catch {
            // arch-guard:silent-catch-ok The source may have been removed during the test run.
            return []
          }
        })
      : []
    return failures.length ? { ...totals, failures } : totals
  } catch {
    // arch-guard:silent-catch-ok A cancelled or failed build may finish before executing any tests.
  }
  return undefined
}

function isTestCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export async function prepareWorkbenchGradleRun(
  argv: string[],
  context: WorkbenchProcessContext,
  configureDebugTask?: string
): Promise<WorkbenchResolvedProcess> {
  const directory = await mkdtemp(join(tmpdir(), 'workbench-gradle-run-'))
  const script = join(directory, 'workbench.gradle')
  const summary = join(directory, 'summary.json')
  const cleanup = async () => {
    await Promise.all([script, summary].map((path) => unlink(path).catch(() => undefined)))
    await rmdir(directory).catch(() => undefined)
  }
  const reportTests = argv.some((argument) => argument === 'test' || argument.endsWith(':test'))
  try {
    await writeFile(
      script,
      buildInitScript(reportTests ? summary : undefined, configureDebugTask),
      'utf8'
    )
    const process = await resolveWorkbenchPreparedGradleProcess(argv, script, context)
    return {
      ...process,
      cleanup,
      readTestSummary: reportTests ? () => readSummary(summary, context.projectRoot) : undefined,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

function buildInitScript(
  summary: string | undefined,
  configureDebugTask: string | undefined
): string {
  const reporting = summary
    ? `
    def totals = [passed: 0L, failed: 0L, skipped: 0L, failures: []]
    def report = new File(new URI('${pathToFileURL(summary).href.replaceAll("'", '%27')}'))
    graph.allTasks.findAll { it instanceof org.gradle.api.tasks.testing.Test }.each { task ->
        task.outputs.upToDateWhen { false }
        task.outputs.cacheIf { false }
        task.afterTest { test, result ->
            def type = test.className
            def failure = result.exceptions.find { exception ->
                type && exception.stackTrace.any { it.className == type && it.fileName && it.lineNumber > 0 }
            }
            if (failure != null) {
                def frame = failure.stackTrace.find { it.className == type && it.fileName && it.lineNumber > 0 }
                def split = type.lastIndexOf('.')
                def relative = (split < 0 ? '' : type.substring(0, split).replace('.', '/') + '/') + frame.fileName
                def sourceSets = task.project.extensions.findByName('sourceSets')
                def sources = (sourceSets?.findByName(task.name)?.allSource?.srcDirs ?: []) +
                    [task.project.file('src/test/java'), task.project.file('src/test/kotlin')]
                def source = sources.collect { new File(it, relative) }.find { it.isFile() }
                if (source != null) {
                    synchronized (totals) {
                        if (totals.failures.size() < 40)
                            totals.failures.add([
                                path: source.absolutePath, line: frame.lineNumber,
                                message: (failure.message ?: failure.class.name).take(260)
                            ])
                    }
                }
            }
        }
        task.afterSuite { suite, result ->
            if (suite.parent == null) {
                synchronized (totals) {
                    totals.passed += result.successfulTestCount
                    totals.failed += result.failedTestCount
                    totals.skipped += result.skippedTestCount
                    report.setText(groovy.json.JsonOutput.toJson(totals), "UTF-8")
                }
            }
        }
    }
`
    : ''
  return `gradle.taskGraph.whenReady { graph ->${reporting}${configureDebugTask ?? ''}}
`
}
