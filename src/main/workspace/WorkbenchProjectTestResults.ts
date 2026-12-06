import type {
  WorkbenchProjectToolTarget,
  WorkbenchTestRunSummary,
} from '@shared/contracts/workbench'

export function readWorkbenchProjectToolTestSummary(
  process: WorkbenchProjectToolTarget,
  rawOutput: string
): WorkbenchTestRunSummary | undefined {
  const output = rawOutput.replaceAll('\r', '')
  if ((process.program === 'dart' || process.program === 'flutter') && process.argv[0] === 'test') {
    const result = Array.from(
      output.matchAll(/^(?:\d+:)?\d+:\d+\s+\+(\d+)(?:\s+~(\d+))?(?:\s+-(\d+))?:\s+.+$/gmu)
    ).at(-1)
    return result
      ? {
          passed: Number(result[1]),
          skipped: Number(result[2] ?? 0),
          failed: Number(result[3] ?? 0),
        }
      : undefined
  }
  if (process.program === 'swift' && process.argv[0] === 'test') {
    const xctest = Array.from(
      output.matchAll(
        /Executed (\d+) tests?, with (?:(\d+) tests? skipped and )?(\d+) failures? \(/gu
      )
    ).at(-1)
    const result = {
      passed: xctest ? Number(xctest[1]) - Number(xctest[2] ?? 0) - Number(xctest[3]) : 0,
      failed: Number(xctest?.[3] ?? 0),
      skipped: Number(xctest?.[2] ?? 0),
    }
    let reported = !!xctest
    for (const [, status] of output.matchAll(
      /^[✔✘↷]\s+Test .+? (passed|failed|skipped)(?: after |\.|:|$)/gmu
    )) {
      result[status as keyof typeof result] += 1
      reported = true
    }
    return reported ? result : undefined
  }
  if (process.program === 'ctest') {
    const result = { passed: 0, failed: 0, skipped: 0 }
    for (const [, status] of output.matchAll(
      /^\s*\d+\/\d+\s+Test\s+#\d+:\s+.*?\.{2,}\s*\**(Passed|Failed|Skipped|Disabled|Not Run \(Disabled\)|Not Run|Timeout|Exception|SEGFAULT|Subprocess aborted|Bus error|Illegal|Numerical|Other)(?:\s|$)/gmu
    )) {
      if (status === 'Passed') result.passed += 1
      else if (status === 'Skipped' || status?.includes('Disabled')) result.skipped += 1
      else result.failed += 1
    }
    return result.passed + result.failed + result.skipped ? result : undefined
  }
  if (!process.argv.some((argument) => argument === 'test' || argument.endsWith(':test')))
    return undefined
  const result = { passed: 0, failed: 0, skipped: 0 }
  let reported = false
  if (process.program === 'dotnet') {
    // The terminal logger prints a single run-wide summary instead of VSTest's per-assembly totals.
    const summary =
      /^\s*(?:Test summary|测试摘要):\s*(?:total|总计):\s*\d+,\s*(?:failed|失败):\s*(\d+),\s*(?:succeeded|成功):\s*(\d+),\s*(?:skipped|已跳过):\s*(\d+)\b/imu.exec(
        output
      )
    if (summary)
      return { failed: Number(summary[1]), passed: Number(summary[2]), skipped: Number(summary[3]) }
    for (const match of output.matchAll(
      /(?:\bFailed|失败):\s*(\d+)[,，]\s*(?:Passed|通过):\s*(\d+)[,，]\s*(?:Skipped|已跳过):\s*(\d+)[,，]\s*(?:Total|总计):/giu
    )) {
      result.failed += Number(match[1])
      result.passed += Number(match[2])
      result.skipped += Number(match[3])
      reported = true
    }
  } else if (process.program === 'cargo') {
    for (const match of output.matchAll(
      /^test result: (?:ok|FAILED)\.\s+(\d+) passed;\s+(\d+) failed;\s+(\d+) ignored;/gmu
    )) {
      result.passed += Number(match[1])
      result.failed += Number(match[2])
      result.skipped += Number(match[3])
      reported = true
    }
  }
  return reported ? result : undefined
}
