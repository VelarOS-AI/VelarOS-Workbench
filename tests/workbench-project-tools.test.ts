import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { test } from 'bun:test'

import { PathResolver } from '../src/main/workspace/PathResolver'
import { queryCli, type WorkbenchCliQuery } from '../src/main/workspace/WorkbenchProcessLaunch'
import { readRustEdition } from '../src/main/workspace/language/WorkbenchNativeFormatter'
import { readWorkbenchRuffDiagnostics } from '../src/main/workspace/language/WorkbenchPythonTools'
import { readWorkbenchShellCheckDiagnostics } from '../src/main/workspace/language/WorkbenchShellCheck'

void test('uses UTF-16 columns for Ruff diagnostics on Python buffers', () => {
  const path = 'scripts/python app.py'
  const content = 's = "😀"; print(unknown_py_name)\n'
  assert.deepEqual(
    readWorkbenchRuffDiagnostics(
      JSON.stringify([
        {
          code: 'F821',
          message: 'Undefined name unknown_py_name',
          severity: 'error',
          location: { row: 1, column: 16 },
          end_location: { row: 1, column: 31 },
        },
        { code: 'F401', message: 'Invalid range', location: { row: 99, column: 1 } },
      ]),
      path,
      content
    ),
    [
      {
        path,
        severity: 'error',
        message: 'Undefined name unknown_py_name',
        code: 'F821',
        source: 'ruff',
        range: { startLine: 1, startColumn: 17, endLine: 1, endColumn: 32 },
      },
    ]
  )
})

void test('CLI input is sent intact and its owner observes closure', async () => {
  const root = process.cwd()
  const content = 'message = "空格と 😀"\n'
  const registered: WorkbenchCliQuery[] = []
  const output = await queryCli(
    process.execPath,
    ['-e', 'process.stdin.pipe(process.stdout)'],
    'stdin formatter fixture',
    {
      projectRoot: root,
      cwd: root,
      env: process.env,
      signal: new AbortController().signal,
      pathResolver: new PathResolver(),
      registerCliQuery: (query) => registered.push(query),
    },
    5_000,
    8_192,
    { stdin: content }
  )
  assert.equal(output, content)
  assert.equal(registered.length, 1)
  await registered[0]!.closed
  assert.equal(registered[0]!.diagnostics().closed, true)
})

void test('shellcheck preserves the editor position after a tab and a supplementary character', () => {
  const path = 'example script.sh'
  const content = '\techo 😀 $1\n'
  const report = JSON.stringify({
    comments: [
      {
        file: '-',
        line: 1,
        endLine: 1,
        column: 9,
        endColumn: 11,
        level: 'info',
        code: 2086,
        message: 'Double quote to prevent globbing and word splitting.',
      },
    ],
  })
  assert.deepEqual(readWorkbenchShellCheckDiagnostics(report, path, content), [
    {
      path,
      source: 'shellcheck',
      severity: 'info',
      code: 'SC2086',
      message: 'Double quote to prevent globbing and word splitting.',
      range: { startLine: 1, startColumn: 10, endLine: 1, endColumn: 12 },
    },
  ])
})

void test('rustfmt uses the Cargo edition inherited by a nested workspace crate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'workbench rustfmt workspace '))
  const crate = join(root, 'member package')
  try {
    await mkdir(join(crate, 'src'), { recursive: true })
    await writeFile(
      join(root, 'Cargo.toml'),
      '[workspace]\nmembers = ["member package"]\n[workspace.package]\nedition = "2024"\n'
    )
    await writeFile(
      join(crate, 'Cargo.toml'),
      '[package]\nname = "member"\nedition.workspace = true\n'
    )
    const signal = new AbortController().signal
    assert.equal(await readRustEdition(root, join(crate, 'src'), signal), '2024')
    await writeFile(join(crate, 'Cargo.toml'), '[package]\nname = "member"\nedition = "2018"\n')
    assert.equal(await readRustEdition(root, join(crate, 'src'), signal), '2018')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
