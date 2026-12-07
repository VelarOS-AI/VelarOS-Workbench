import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { test } from 'bun:test'

import { readWorkbenchMavenTestSummary } from '../src/main/workspace/WorkbenchMavenTestSummary'
import { readWorkbenchPytestSummary } from '../src/main/workspace/WorkbenchPytestResults'
import { readWorkbenchProjectToolTestSummary } from '../src/main/workspace/WorkbenchProjectTestResults'
import { createWorkbenchDartTestResults } from '../src/main/workspace/WorkbenchDartTestResults'
import {
  readWorkbenchJavaScriptTestSummary,
  readWorkbenchVelarTestSummary,
} from '../src/main/workspace/WorkbenchJavaScriptTestResults'
import type { WorkbenchTerminalSessionView } from '../src/renderer/src/models/commands/workbenchCommandLines'
import { readWorkbenchRunTestSummary } from '../src/renderer/src/models/commands/workbenchRunTestSummary'
import {
  buildWorkbenchProblemLocations,
  formatWorkbenchProblemDisplayMessage,
} from '../src/renderer/src/models/editor/workbenchCodeInsightModel'
import {
  readWorkbenchGoTestSummary,
  readWorkbenchPythonTestSummary,
} from '../src/shared/workbenchTestOutput'

test('language diagnostics retain their native problem codes', () => {
  const diagnostic = {
    severity: 'error' as const,
    message: 'Unresolved name',
    range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
  }
  const problems = buildWorkbenchProblemLocations({
    openTabs: [],
    selectedFilePath: 'Example.cs',
    diagnosticsByPath: new Map([
      ['Example.cs', [{ ...diagnostic, path: 'Example.cs', code: 'CS0117', source: 'lsp' }]],
      ['example.ts', [{ ...diagnostic, path: 'example.ts', code: 2552, source: 'typescript' }]],
    ]),
  })
  assert.deepEqual(problems.map(formatWorkbenchProblemDisplayMessage), [
    'CS0117: Unresolved name',
    'TS2552: Unresolved name',
  ])
})

function finishedRun(
  output: string,
  exitCode: number,
  interrupted = false
): WorkbenchTerminalSessionView {
  return {
    id: 'test-session',
    title: 'Test',
    cwd: 'C:/Sample Project/api',
    shell: 'python',
    isRunning: false,
    exit: {
      sessionId: 'test-session',
      exitCode,
      interrupted,
      runResult: {
        projectRoot: 'C:/Sample Project',
        cwd: 'C:/Sample Project/api',
        output,
        truncated: false,
        startedAt: 1,
        finishedAt: 2,
      },
    },
  }
}

function attachProjectToolSummary(run: WorkbenchTerminalSessionView): void {
  const process = run.launch?.process
  if (process?.kind === 'project-tool' && run.exit?.runResult)
    run.exit.runResult.testSummary = readWorkbenchProjectToolTestSummary(
      process,
      run.exit.runResult.output
    )
}

void test('reports Dart debug test results and preserves assertion paths containing spaces', () => {
  const root = join(tmpdir(), 'Workbench Workspace')
  const cwd = join(root, 'nested cli')
  const path = join(cwd, 'test', 'smoke example_test.dart')
  const report = createWorkbenchDartTestResults(root, cwd)
  report.accept({ type: 'suite', suite: { id: 0, path } })
  for (const id of [1, 2, 3, 4, 5]) report.accept({ type: 'testStart', test: { id, suiteID: 0 } })
  report.accept({ type: 'testDone', testID: 1, result: 'success', hidden: true })
  report.accept({ type: 'testDone', testID: 2, result: 'success', skipped: true })
  report.accept({ type: 'error', testID: 3, error: 'A retry later passed' })
  report.accept({ type: 'testDone', testID: 3, result: 'success', retried: true })
  report.accept({
    type: 'error',
    testID: 4,
    error: 'Expected: <41>\n  Actual: <42>',
    stackTrace: 'package:matcher  expect\ntest\\smoke       example_test.dart 6:5  main.<fn>\n',
  })
  report.accept({ type: 'testDone', testID: 4, result: 'failure' })
  report.accept({ type: 'testDone', testID: 5, result: 'success', hidden: true })
  report.accept({ type: 'error', testID: 5, error: 'Async error after completion' })
  report.accept({ type: 'done', success: null })
  assert.equal(report.summary(), undefined)
  assert.equal(report.normalizeExitCode(0), 0)
  report.accept({ type: 'done', success: false })
  assert.equal(report.normalizeExitCode(0), 1)
  assert.equal(report.normalizeExitCode(2), 2)
  assert.deepEqual(report.summary(), {
    passed: 1,
    failed: 2,
    skipped: 1,
    failures: [
      { path, line: 6, message: 'Expected: <41>\n  Actual: <42>' },
      { path, line: 1, message: 'Async error after completion' },
    ],
  })
})

void test('reads only Surefire totals across reactor modules, including failures and skips', () => {
  const summary = readWorkbenchMavenTestSummary(
    [
      '[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 1 -- in a.First',
      '[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 1',
      '[ERROR] Tests run: 3, Failures: 1, Errors: 1, Skipped: 0 -- in b.Second',
      '[ERROR] Tests run: 3, Failures: 1, Errors: 1, Skipped: 0',
    ].join('\r\n')
  )
  assert.deepEqual(summary, { passed: 2, failed: 2, skipped: 1 })
})

void test('links a Surefire failure to the reported module and test stack frame', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'workbench-surefire-')))
  try {
    const module = join(root, 'sample module')
    const source = join(module, 'src/test/java/example/FixtureTest.java')
    mkdirSync(dirname(source), { recursive: true })
    writeFileSync(source, 'class FixtureTest {}')
    const report = join(module, 'target/surefire-reports')
    const output = [
      '[ERROR] example.FixtureTest.expected -- Time elapsed: 0.01 s <<< FAILURE!',
      'java.lang.AssertionError: expected:<41> but was:<42>',
      '    at org.junit.Assert.fail(Assert.java:89)',
      '    at example.FixtureTest.expected(FixtureTest.java:6)',
      '[ERROR] Tests run: 1, Failures: 1, Errors: 0, Skipped: 0',
      '[ERROR] See ' + report + ' for the individual test results.',
    ].join('\r\n')
    assert.deepEqual(readWorkbenchMavenTestSummary(output, root), {
      passed: 0,
      failed: 1,
      skipped: 0,
      failures: [
        { path: source, line: 6, message: 'java.lang.AssertionError: expected:<41> but was:<42>' },
      ],
    })
    assert.deepEqual(readWorkbenchMavenTestSummary(output, join(root, 'other module')), {
      passed: 0,
      failed: 1,
      skipped: 0,
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

void test('reads the localized .NET terminal logger summary for a filtered run', () => {
  const summary = readWorkbenchProjectToolTestSummary(
    {
      kind: 'project-tool',
      program: 'dotnet',
      argv: ['test', './tests.csproj', '--filter', 'FullyQualifiedName=Example.Selected'],
    },
    '测试摘要: 总计: 1, 失败: 1, 成功: 0, 已跳过: 0, 持续时间: 2.6 秒\n'
  )
  assert.deepEqual(summary, { passed: 0, failed: 1, skipped: 0 })
})

void test('reads a Gradle test summary directly from the finished session', () => {
  const run = finishedRun('BUILD FAILED', 1)
  const summary = { passed: 2, failed: 1, skipped: 3 }
  run.exit!.runResult!.testSummary = summary
  assert.deepEqual(readWorkbenchRunTestSummary(run), summary)
  run.exit!.interrupted = true
  assert.equal(readWorkbenchRunTestSummary(run), null)
})

void test('locates a reported Gradle test failure in its source module', () => {
  const run = finishedRun('BUILD SUCCESSFUL', 0)
  run.exit!.runResult!.testSummary = {
    passed: 1,
    failed: 1,
    skipped: 1,
    failures: [
      {
        path: 'C:/Sample Project/module/src/test/kotlin/ExampleTest.kt',
        line: 8,
        message: 'Expected 41 but was 42',
      },
    ],
  }
  const problems = buildWorkbenchProblemLocations({
    commandResult: null,
    runSessions: [run],
    openTabs: [],
    selectedFilePath: null,
  })
  assert.equal(problems[0]?.path, 'module/src/test/kotlin/ExampleTest.kt')
  assert.equal(problems[0]?.line, 8)
  assert.equal(problems[0]?.severity, 'error')
})

void test('run problems use the task directory and stay in the project', () => {
  const run = finishedRun(
    [
      'src/main.ts(2,4): error TS9999: invalid value',
      'c:\\sample project\\api\\src\\main.ts(2,4): error TS9999: invalid value',
      'C:\\unrelated\\example.ts(1,1): error TS9999: invalid value',
      '../../outside.ts:1:1: error: invalid value',
      'Traceback (most recent call last):',
      '  File "tests/test_greeting.py", line 6, in test_greeting',
      '  File "C:\\Python\\Lib\\unittest\\case.py", line 1, in assertEqual',
      'AssertionError: expected greeting',
      'error[E0308]: mismatched types',
      '  --> src/lib.rs:12:5',
    ].join('\r\n'),
    1
  )
  const problems = buildWorkbenchProblemLocations({
    openTabs: [],
    selectedFilePath: 'api/src/main.ts',
    runSessions: [run],
  })
  assert.deepEqual(
    problems.map(({ path, line, column, severity, excerpt }) => [
      path,
      line,
      column,
      severity,
      excerpt,
    ]),
    [
      ['api/src/main.ts', 2, 4, 'error', 'error TS9999: invalid value'],
      ['api/src/lib.rs', 12, 5, 'error', 'error[E0308]: mismatched types'],
      ['api/tests/test_greeting.py', 6, 1, 'error', 'AssertionError: expected greeting'],
    ]
  )
})

void test('reports explicit warnings from success and ignores interrupted runs', () => {
  const result = buildWorkbenchProblemLocations({
    openTabs: [],
    selectedFilePath: null,
    runSessions: [
      finishedRun('app.ts:3:4: Listening\napp.ts:4:2: warning: unused variable', 0),
      finishedRun('other.ts:3:4: error: interrupted', 1, true),
    ],
  })
  assert.deepEqual(
    result.map(({ path, line, severity }) => [path, line, severity]),
    [['api/app.ts', 4, 'warning']]
  )
})

void test('reports test counts from native runner summaries', () => {
  const unittest = finishedRun(
    'OK\nRan 7 tests in 0.010s\r\n\r\nFAILED (failures=1, errors=1, skipped=1, expected failures=1)\r\n',
    1
  )
  unittest.launch = { process: { kind: 'python-test', runner: 'unittest', argv: [] } }
  unittest.exit!.runResult!.testSummary = readWorkbenchPythonTestSummary(
    'unittest',
    unittest.exit!.runResult!.output
  )
  assert.deepEqual(readWorkbenchRunTestSummary(unittest), { passed: 3, failed: 2, skipped: 2 })

  const pytest = finishedRun('===== 1 failed, 2 passed, 1 xfailed, 2 warnings in 0.75s =====\n', 1)
  pytest.launch = { process: { kind: 'python-test', runner: 'pytest', argv: [] } }
  pytest.exit!.runResult!.testSummary = readWorkbenchPythonTestSummary(
    'pytest',
    pytest.exit!.runResult!.output
  )
  assert.deepEqual(readWorkbenchRunTestSummary(pytest), { passed: 2, failed: 1, skipped: 1 })

  const vitest = finishedRun('     Tests  1 failed | 2 passed | 3 skipped (6)\n', 1)
  vitest.launch = {
    process: { kind: 'package-manager', program: 'npx', argv: ['--no-install', 'vitest', 'run'] },
  }
  vitest.exit!.runResult!.testSummary = readWorkbenchJavaScriptTestSummary(
    vitest.exit!.runResult!.output,
    vitest.exit!.runResult!.projectRoot,
    vitest.cwd
  )
  assert.deepEqual(readWorkbenchRunTestSummary(vitest), { passed: 2, failed: 1, skipped: 3 })

  const jest = finishedRun('Tests:       1 failed, 1 skipped, 2 passed, 4 total\n', 1)
  jest.launch = {
    process: { kind: 'package-manager', program: 'yarn', argv: ['run', 'jest'] },
  }
  jest.exit!.runResult!.testSummary = readWorkbenchJavaScriptTestSummary(
    jest.exit!.runResult!.output,
    jest.exit!.runResult!.projectRoot,
    jest.cwd
  )
  assert.deepEqual(readWorkbenchRunTestSummary(jest), { passed: 2, failed: 1, skipped: 1 })

  const dotnet = finishedRun(
    'Failed! Failed: 1, Passed: 2, Skipped: 1, Total: 4\nTest summary: total: 4, failed: 1, succeeded: 2, skipped: 1, duration: 1.2s\n',
    1
  )
  dotnet.launch = { process: { kind: 'project-tool', program: 'dotnet', argv: ['test'] } }
  attachProjectToolSummary(dotnet)
  assert.deepEqual(readWorkbenchRunTestSummary(dotnet), { passed: 2, failed: 1, skipped: 1 })
  const localizedDotnet = finishedRun('已通过! - 失败: 0，通过: 1，已跳过: 0，总计: 1', 0)
  localizedDotnet.launch = dotnet.launch
  attachProjectToolSummary(localizedDotnet)
  assert.deepEqual(readWorkbenchRunTestSummary(localizedDotnet), {
    passed: 1,
    failed: 0,
    skipped: 0,
  })
})

void test('builds literal pytest selectors only from a complete scoped failure report', () => {
  const root = join(tmpdir(), 'Workbench Python workspace')
  const cwd = join(root, 'nested project')
  const header = '================== short test summary info =================='
  const failure = 'FAILED test cases.py::TestSample::test_api[one - two] - AssertionError'
  const counts = '=================== 1 failed, 2 passed in 0.20s ==================='
  const output = [header, failure, counts].join('\n')
  assert.deepEqual(readWorkbenchPytestSummary(output, root, cwd, [])?.retryProcess, {
    kind: 'python-test',
    runner: 'pytest',
    argv: ['--', join(cwd, 'test cases.py') + '::TestSample::test_api[one - two]'],
  })
  assert.equal(
    readWorkbenchPytestSummary(output, root, cwd, ['-k', 'sample'])?.retryProcess,
    undefined
  )
  assert.equal(
    readWorkbenchPytestSummary(
      output.replace('test cases.py', '../../test cases.py'),
      root,
      cwd,
      []
    )?.retryProcess,
    undefined
  )
  assert.equal(
    readWorkbenchPytestSummary(output.replace('1 failed', '2 failed'), root, cwd, [])?.retryProcess,
    undefined
  )
  assert.ok(
    readWorkbenchPytestSummary(output.replace(counts, '1 failed, 2 passed in 0.20s'), root, cwd, [])
      ?.retryProcess
  )
})

void test('links Vitest and Jest assertion frames inside a nested workspace', () => {
  const root = join(tmpdir(), 'JavaScript workspace')
  const cwd = join(root, 'nested packages', 'tests')
  const vitest = readWorkbenchJavaScriptTestSummary(
    ' FAIL  sample test.test.ts > fixture assertion\r\nAssertionError: expected 42 to be 41\r\n ❯ sample test.test.ts:4:18\r\n      Tests  1 failed (1)\r\n',
    root,
    cwd
  )
  const jest = readWorkbenchJavaScriptTestSummary(
    '  ● fixture assertion\n    Expected: 41\n      at match (node:internal/process:2:3)\n      at match (sample test.test.js:3:18)\nTests:       1 failed, 1 total\n',
    root,
    cwd
  )
  assert.deepEqual(vitest?.failures, [
    {
      path: join(cwd, 'sample test.test.ts'),
      line: 4,
      message: 'AssertionError: expected 42 to be 41',
    },
  ])
  assert.deepEqual(jest?.failures, [
    { path: join(cwd, 'sample test.test.js'), line: 3, message: 'Expected: 41' },
  ])
  assert.equal(readWorkbenchJavaScriptTestSummary('Tests: 1 passed\n', root, cwd, true), undefined)
  assert.deepEqual(
    readWorkbenchJavaScriptTestSummary(
      'Test Suites: 1 passed, 1 total\nTests: 1 passed, 1 total\n',
      root,
      cwd,
      true
    ),
    { passed: 1, failed: 0, skipped: 0 }
  )
  assert.deepEqual(
    readWorkbenchJavaScriptTestSummary(
      ' Test Files  1 passed (1)\n      Tests  2 passed (2)\n',
      root,
      cwd,
      true
    ),
    { passed: 2, failed: 0, skipped: 0 }
  )
})

void test('reads Node spec and TAP, Bun, and Playwright reports from package scripts', () => {
  const root = join(tmpdir(), 'JavaScript workspace')
  const cwd = join(root, 'nested package')
  const file = join(cwd, 'sample (case).mjs')
  const fileUrl = pathToFileURL(file).href
  const nodeFooter = [
    'tests 3',
    'suites 0',
    'pass 1',
    'fail 1',
    'cancelled 0',
    'skipped 1',
    'todo 0',
    'duration_ms 80.5',
  ]
  const reports = [
    {
      lines: [
        '✔ passes (0.2ms)',
        ...nodeFooter.map((line) => 'ℹ ' + line),
        '✖ failing tests:',
        'test at sample (case).mjs:3:1',
        '  AssertionError [ERR_ASSERTION]: fixture assertion',
        '    at TestContext.<anonymous> (' + fileUrl + ':4:10)',
      ],
      message: 'AssertionError [ERR_ASSERTION]: fixture assertion',
    },
    {
      lines: [
        'TAP version 13',
        'not ok 2 - fixture assertion',
        '  error: |-',
        '    Expected values to be strictly equal:',
        '  stack: |-',
        '    TestContext.<anonymous> (' + fileUrl + ':4:10)',
        ...nodeFooter.map((line) => '# ' + line),
      ],
      message: 'Expected values to be strictly equal:',
    },
    {
      lines: [
        'bun test v1.4.3 (c6da4a4d3)',
        'error: expect(received).toBe(expected)',
        'Expected: 41',
        '  at <anonymous> (' + file + ':4:10)',
        '(fail) fixture assertion [2.5ms]',
        ' 1 pass',
        ' 1 skip',
        ' 2 filtered out',
        ' 1 fail',
        ' 1 expect() call',
        'Ran 3 tests across 1 file. [9.5ms]',
      ],
      message: 'Expected: 41',
    },
    {
      lines: [
        'Running 3 tests using 1 worker',
        '  1) [chromium] › sample (case).mjs:3:1 › fixture assertion ──',
        '    Error: fixture assertion',
        '      at ' + file + ':4:10)',
        '  1 failed',
        '    [chromium] › sample (case).mjs:3:1 › fixture assertion ──',
        '  1 skipped',
        '  1 passed (532ms)',
      ],
      message: 'Error: fixture assertion',
    },
  ]
  for (const { lines, message } of reports) {
    const expected = {
      passed: 1,
      failed: 1,
      skipped: 1,
      failures: [{ path: file, line: 4, column: 10, message }],
    }
    assert.deepEqual(
      readWorkbenchJavaScriptTestSummary(lines.join('\r\n'), root, cwd, true),
      expected
    )
    assert.deepEqual(
      readWorkbenchJavaScriptTestSummary(
        lines.slice(1).join('\r\n'),
        root,
        cwd,
        true,
        lines[0] + '\r\n'
      ),
      expected
    )
  }
  const bunNodeAssertion = reports[2]!.lines
    .filter((line) => !line.startsWith('Expected:'))
    .map((line) =>
      line.startsWith('error:') ? 'AssertionError: Expected values to be strictly equal:' : line
    )
  assert.deepEqual(
    readWorkbenchJavaScriptTestSummary(bunNodeAssertion.join('\n'), root, cwd, true)?.failures,
    [
      {
        path: file,
        line: 4,
        column: 10,
        message: 'AssertionError: Expected values to be strictly equal:',
      },
    ]
  )
  assert.equal(
    readWorkbenchJavaScriptTestSummary('  1 passed (30ms)\n', root, cwd, true),
    undefined
  )
})

void test('builds Node failure selectors from the complete native spec runner suite path', () => {
  const root = join(tmpdir(), 'Node test workspace')
  const launcher = {
    kind: 'node-script' as const,
    script: 'native.test.mjs',
    testPattern: '',
    argv: [],
  }
  const output = [
    '▶ group (1)',
    '  ✖ test once? (1ms)',
    '  ✔ another case (1ms)',
    '✖ group (1) (2ms)',
    'ℹ tests 2',
    'ℹ suites 1',
    'ℹ pass 1',
    'ℹ fail 1',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    'ℹ duration_ms 3',
  ].join('\n')
  assert.deepEqual(
    readWorkbenchJavaScriptTestSummary(output, root, root, false, '', launcher)?.retryProcess,
    { ...launcher, testPattern: '^(?:group \\(1\\) test once\\?)$' }
  )
  assert.equal(
    readWorkbenchJavaScriptTestSummary(
      output.replace('another case', 'test once?'),
      root,
      root,
      false,
      '',
      launcher
    )?.retryProcess,
    undefined
  )
})

void test('keeps Bun retry filters on the original file and escapes test titles', () => {
  const root = join(tmpdir(), 'Bun workspace')
  const launcher = {
    kind: 'package-manager' as const,
    program: 'bun' as const,
    argv: ['test', './case (sample).test.ts'],
  }
  const output = [
    'bun test v1.4.3 (c6da4a4d3)',
    '(fail) fixture [first] > fails once? [2.5ms]',
    ' 2 pass',
    ' 1 fail',
    'Ran 3 tests across 1 file. [10.0ms]',
  ].join('\n')
  const retry = readWorkbenchJavaScriptTestSummary(
    output,
    root,
    root,
    false,
    '',
    launcher
  )?.retryProcess
  assert.deepEqual(retry, {
    ...launcher,
    argv: [
      'test',
      '--test-name-pattern=^(?:fixture \\[first\\] (?:> )?fails once\\?)$',
      './case (sample).test.ts',
    ],
  })
})

void test('retries Playwright by declaration and project when the failure set is exact', () => {
  const root = join(tmpdir(), 'Playwright workspace')
  const cwd = join(root, 'web app')
  const launcher = {
    kind: 'package-manager' as const,
    program: 'npx' as const,
    argv: ['--no-install', 'playwright', 'test', '--reporter=list', 'file'],
  }
  const output = [
    'Running 2 tests using 1 worker',
    '  1) [chromium] › test (case).spec.ts:3:1 › fixture assertion ───',
    '    Error: fixture assertion',
    '      at ' + join(cwd, 'test (case).spec.ts') + ':4:10',
    '  1 failed',
    '  1 passed (1s)',
  ].join('\n')
  const retry = readWorkbenchJavaScriptTestSummary(
    output,
    root,
    cwd,
    false,
    '',
    launcher
  )?.retryProcess
  assert.equal(retry?.kind, 'package-manager')
  assert.equal(retry.argv[4], '--project=chromium')
  assert.ok(retry.argv[5]?.endsWith('test \\(case\\)\\.spec\\.ts$:3'))
  const mixed = output.replace(
    '  1 failed',
    '  2) [webkit] › second.spec.ts:3:1 › fixture assertion ───\n  2 failed'
  )
  assert.equal(
    readWorkbenchJavaScriptTestSummary(mixed, root, cwd, false, '', launcher)?.retryProcess,
    undefined
  )
})

void test('collects CTest outcomes and locates CMake and shell syntax failures', () => {
  const ctest = finishedRun(
    '1/4 Test #1: good .......   Passed    0.02 sec\n2/4 Test #2: bad ........***Failed    0.02 sec\n3/4 Test #3: off ........***Not Run (Disabled)   0.00 sec\n4/4 Test #4: slow .......***Timeout   0.50 sec',
    8
  )
  ctest.launch = {
    process: { kind: 'project-tool', program: 'ctest', argv: ['--test-dir', 'build'] },
  }
  attachProjectToolSummary(ctest)
  assert.deepEqual(readWorkbenchRunTestSummary(ctest), { passed: 1, failed: 2, skipped: 1 })
  const cmake = finishedRun(
    'CMake Error at CMakeLists.txt:7 (message):\n  configure fixture failed',
    1
  )
  cmake.launch = { process: { kind: 'project-tool', program: 'cmake', argv: ['-S', '.'] } }
  const shell = finishedRun(
    'C:/Sample Project/api/setup & check.sh: line 3: syntax error near unexpected token',
    2
  )
  shell.launch = {
    process: {
      kind: 'shell-script',
      interpreter: 'bash',
      script: 'api/setup & check.sh',
      action: 'check',
    },
  }
  assert.deepEqual(
    buildWorkbenchProblemLocations({
      openTabs: [],
      selectedFilePath: null,
      runSessions: [cmake, shell],
    }).map(({ path, line, severity }) => [path, line, severity]),
    [
      ['api/CMakeLists.txt', 7, 'error'],
      ['api/setup & check.sh', 3, 'error'],
    ]
  )
})

void test('reports test counts and source positions from the installed Velar CLI formats', () => {
  const testRun = finishedRun(
    [
      '✓ "src/main.test.vel" :: "passing"',
      '✗ "src/main.test.vel" :: "failing"',
      'Error: Expected 1 to be 2',
      '    at <test> (C:/Sample Project/api/src/main.test.vel:7:12)',
      '',
      '1 passed, 1 failed',
    ].join('\n'),
    1
  )
  testRun.launch = {
    process: {
      kind: 'node-package-bin',
      packageName: '@velarscript/cli',
      binName: 'velar',
      argv: ['test'],
    },
  }
  const check = finishedRun(
    "C:/Sample Project/api/src/main.vel:2:11 error VEL3001: Unknown name 'missing'",
    1
  )
  check.launch = {
    process: {
      kind: 'node-package-bin',
      packageName: '@velarscript/cli',
      binName: 'velar',
      argv: ['check'],
    },
  }
  testRun.exit!.runResult!.testSummary = readWorkbenchVelarTestSummary(
    testRun.exit!.runResult!.output
  )
  assert.deepEqual(readWorkbenchRunTestSummary(testRun), { passed: 1, failed: 1, skipped: 0 })
  assert.deepEqual(
    buildWorkbenchProblemLocations({
      openTabs: [],
      selectedFilePath: null,
      runSessions: [testRun, check],
    }).map(({ path, line, column, severity }) => [path, line, column, severity]),
    [
      ['api/src/main.test.vel', 7, 12, 'error'],
      ['api/src/main.vel', 2, 11, 'error'],
    ]
  )
})

void test('summarizes Dart and Swift runs and links Dart diagnostics', () => {
  const dart = finishedRun(
    [
      'error - lib/app.dart:7:4 - Undefined name - undefined_identifier',
      'ERROR|COMPILE_TIME_ERROR|INVALID_ASSIGNMENT|C:\\\\Sample Project\\\\api\\\\lib\\\\bad.dart|3|7|2|Invalid assignment',
      '00:00 +1: good',
      '00:01 +2 ~1 -1: test\\result_test.dart: bad [E]',
      '  package:matcher      expect',
      '  test\\result_test.dart 4:21  main.<fn>',
      '00:01 +2 ~1 -1: Some tests failed.',
    ].join('\n'),
    1
  )
  dart.launch = { process: { kind: 'project-tool', program: 'dart', argv: ['test'] } }
  const swift = finishedRun(
    'Executed 1 test, with 0 failures (0 unexpected) in 0.0 seconds\n✔ Test good() passed after 0.001 seconds.\n✘ Test bad() failed after 0.001 seconds with 1 issue.',
    1
  )
  swift.launch = { process: { kind: 'project-tool', program: 'swift', argv: ['test'] } }
  attachProjectToolSummary(dart)
  attachProjectToolSummary(swift)
  assert.deepEqual(readWorkbenchRunTestSummary(dart), { passed: 2, failed: 1, skipped: 1 })
  assert.deepEqual(readWorkbenchRunTestSummary(swift), { passed: 2, failed: 1, skipped: 0 })
  assert.deepEqual(
    buildWorkbenchProblemLocations({
      openTabs: [],
      selectedFilePath: null,
      runSessions: [dart],
    }).map(({ path, line, column, severity }) => [path, line, column, severity]),
    [
      ['api/lib/app.dart', 7, 4, 'error'],
      ['api/lib/bad.dart', 3, 7, 'error'],
      ['api/test/result_test.dart', 4, 21, 'error'],
    ]
  )
})

void test('locates failing Go assertions and Cargo panics and reports native test totals', () => {
  const go = finishedRun(
    '=== RUN   TestBad\n    C:\\Sample Project\\api\\main_test.go:7: wrong value\n--- FAIL: TestBad (0.00s)\n--- PASS: TestGood (0.00s)\n',
    1
  )
  go.launch = { process: { kind: 'project-tool', program: 'go', argv: ['test', '-v', '.'] } }
  const cargo = finishedRun(
    "thread 'broken' (17) panicked at src/lib.rs:12:5:\nassertion failed: should_be_true\ntest result: FAILED. 2 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out;",
    101
  )
  cargo.launch = { process: { kind: 'project-tool', program: 'cargo', argv: ['test'] } }
  attachProjectToolSummary(cargo)
  go.exit!.runResult!.testSummary = readWorkbenchGoTestSummary(go.exit!.runResult!.output)
  const goDebug: WorkbenchTerminalSessionView = {
    ...go,
    launch: { debug: { target: { kind: 'go-package', mode: 'test', args: ['-test.v'] } } },
  }
  assert.deepEqual(readWorkbenchRunTestSummary(goDebug), { passed: 1, failed: 1, skipped: 0 })
  assert.deepEqual(readWorkbenchRunTestSummary(cargo), { passed: 2, failed: 1, skipped: 1 })
  assert.deepEqual(
    buildWorkbenchProblemLocations({
      openTabs: [],
      selectedFilePath: null,
      runSessions: [goDebug, cargo],
    }).map(({ path, line, severity }) => [path, line, severity]),
    [
      ['api/main_test.go', 7, 'error'],
      ['api/src/lib.rs', 12, 'error'],
    ]
  )
})

void test('locates a Kotlin diagnostic with an encoded Windows source path', () => {
  const run = finishedRun(
    'e: file:///C:/Sample%20Project/api/src/main/kotlin/Main.kt:7:13 Unresolved reference: missing\n',
    1
  )
  const problems = buildWorkbenchProblemLocations({
    openTabs: [],
    selectedFilePath: null,
    runSessions: [run],
  })
  assert.deepEqual(
    problems.map(({ path, line, column, severity }) => [path, line, column, severity]),
    [['api/src/main/kotlin/Main.kt', 7, 13, 'error']]
  )
})

void test('resolves Cargo output against the Rust workspace when running a member package', () => {
  const result = finishedRun(
    "error[E0308]: mismatched types\n  --> api/src/lib.rs:2:3\nthread 'check' panicked at api\\tests\\check.rs:5:8:\nassertion failed",
    101
  )
  result.exit!.runResult!.diagnosticCwd = 'C:/Sample Project'
  result.launch = { process: { kind: 'project-tool', program: 'cargo', argv: ['test'] } }
  assert.deepEqual(
    buildWorkbenchProblemLocations({
      openTabs: [],
      selectedFilePath: null,
      runSessions: [result],
    }).map(({ path, line, column }) => [path, line, column]),
    [
      ['api/src/lib.rs', 2, 3],
      ['api/tests/check.rs', 5, 8],
    ]
  )
})
