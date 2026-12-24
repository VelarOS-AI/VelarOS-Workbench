#!/usr/bin/env node

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { discoverTestFiles, runWithConcurrency, runTestFile } from '@velaros-ai/engineering/tests'
import { unclosedTerminationCommands } from '@velaros-ai/engineering/processLifecycle'

// Windows 同时启动多组 Git/PTY 集成测试会争抢磁盘。
const nativeConcurrency = process.platform === 'win32' ? 1 : Number.POSITIVE_INFINITY
async function main() {
  const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
  const testsRoot = path.join(repositoryRoot, 'tests')
  const testFiles = await discoverTestFiles(testsRoot)
  if (testFiles.length === 0) throw new Error(`No test files found under ${testsRoot}.`)

  const activeChildren = new Map()
  let interruptedSignal

  const stopChildren = (signal) => {
    interruptedSignal ??= signal
    for (const owner of activeChildren.values()) void owner.stop(signal).catch(console.error)
  }
  const onSigint = () => stopChildren('SIGINT')
  const onSigterm = () => stopChildren('SIGTERM')
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)

  const startedAt = performance.now()
  let results
  try {
    results = await runWithConcurrency(testFiles, nativeConcurrency, async (file, index) => {
      if (interruptedSignal) return interruptedResult(file, interruptedSignal)
      console.info(`START ${path.relative(repositoryRoot, file)}`)
      const result = await runTestFile({ activeChildren, file, repositoryRoot })
      printResult(result, index + 1, testFiles.length, repositoryRoot)
      return result
    })
  } finally {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    const cleanup = await Promise.allSettled(
      [...activeChildren.values()].map((owner) => owner.stop('SIGKILL'))
    )
    for (const result of cleanup) if (result.status === 'rejected') console.error(result.reason)
    if (activeChildren.size || unclosedTerminationCommands.size) process.exitCode = 1
  }

  let failureCount = 0
  let testCount = 0
  for (const result of results) {
    if (!result.ok) failureCount += 1
    testCount += result.testCount
  }

  const elapsedSeconds = ((performance.now() - startedAt) / 1_000).toFixed(2)
  const summary =
    failureCount === 0
      ? `${testCount} tests across ${results.length} files passed in ${elapsedSeconds}s.`
      : `${failureCount}/${results.length} test files failed after ${testCount} tests in ${elapsedSeconds}s.`
  console.info(`\n${summary}`)

  if (interruptedSignal) process.exitCode = interruptedSignal === 'SIGINT' ? 130 : 143
  else if (failureCount > 0 || activeChildren.size || unclosedTerminationCommands.size)
    process.exitCode = 1
}

function interruptedResult(file, signal) {
  return {
    code: null,
    durationMilliseconds: 0,
    file,
    ok: false,
    signal,
    stderr: '',
    stdout: '',
    testCount: 0,
  }
}

function printResult(result, index, total, repositoryRoot) {
  const label = result.ok ? 'PASS' : 'FAIL'
  const duration = (result.durationMilliseconds / 1_000).toFixed(2)
  const relativeFile = path.relative(repositoryRoot, result.file)
  console.info(`\n[${index}/${total}] ${label} ${relativeFile} (${duration}s)`)
  writeCapturedOutput(result.stdout)
  writeCapturedOutput(result.stderr)
  if (result.spawnError) console.error(result.spawnError.stack ?? String(result.spawnError))
  else if (!result.ok) {
    const reason = result.signal ? `signal ${result.signal}` : `exit code ${result.code}`
    console.error(`${relativeFile} ended with ${reason}.`)
  }
}

function writeCapturedOutput(output) {
  if (!output) return
  process.stdout.write(output)
  if (!output.endsWith('\n')) process.stdout.write('\n')
}

main().catch((error) => {
  console.error(error?.stack ?? String(error))
  process.exitCode = 1
})
