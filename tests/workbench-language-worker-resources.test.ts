import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

import { test } from 'bun:test'

import { WorkbenchLanguageServiceWorkerClient } from '../src/main/workspace/language/LanguageServiceWorkerClient'
import { ProjectToolWorkerHost } from '../src/main/workspace/language/ProjectToolWorkerHost'

test('a timed-out project tool still stops before project release completes', async () => {
  const workerSource =
    "import { parentPort } from 'node:worker_threads'; parentPort.on('message', () => {})"
  const host = new ProjectToolWorkerHost(
    new URL(`data:text/javascript,${encodeURIComponent(workerSource)}`)
  )
  const projectRoot = process.cwd()
  const request = host.createRequest({}, 1, projectRoot, Date.now() + 500)
  try {
    const lint = request.operations.lint({
      projectRoot,
      absolutePath: join(projectRoot, 'index.ts'),
      relativePath: 'index.ts',
      content: 'const value = 1',
    })
    assert.ok(request.thread, 'a real tool worker must be running')
    await assert.rejects(lint, /Project tool request timed out/u)
    await assert.rejects(request.close(), /Project tool request timed out/u)
    await host.closeProject(projectRoot, Date.now() + 2_000)
    assert.notEqual(
      request.thread.exitCode,
      undefined,
      'project release must wait for the worker to exit'
    )
  } finally {
    await request.thread?.worker.terminate()
  }
})

test('language workers use the standard library shipped outside the application archive', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'wb-language-resources-')))
  const projectRoot = join(directory, 'project')
  const resourcesPath = join(directory, 'resources')
  const libraries = join(resourcesPath, 'typescript', 'lib')
  const content = 'packagedConsole.\n'
  await mkdir(projectRoot)
  await mkdir(libraries, { recursive: true })
  await Promise.all([
    writeFile(join(projectRoot, 'main.ts'), content),
    writeFile(
      join(projectRoot, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ESNext', strict: true },
        include: ['*.ts'],
      })
    ),
    writeFile(
      join(libraries, 'lib.esnext.full.d.ts'),
      [
        'interface Array<T> { length: number }',
        'interface Boolean {}',
        'interface CallableFunction {}',
        'interface Function {}',
        'interface IArguments {}',
        'interface NewableFunction {}',
        'interface Number {}',
        'interface Object {}',
        'interface RegExp {}',
        'interface String {}',
        'declare const packagedConsole: { log(message: string): void }',
      ].join('\n')
    ),
  ])
  const client = new WorkbenchLanguageServiceWorkerClient(
    (options) =>
      new Worker(
        new URL('../src/main/workspace/language/LanguageServiceWorker.ts', import.meta.url),
        { workerData: { ...options, resourcesPath }, transferList: [options.processPort] }
      )
  )
  try {
    const request = { projectRoot, path: 'main.ts', language: 'typescript', content }
    const completions = await client.getCompletions({
      ...request,
      position: { line: 1, column: content.indexOf('.') + 2 },
    })
    assert.ok(completions.items.some((item) => item.label === 'log'))
    const hover = await client.getHover({ ...request, position: { line: 1, column: 4 } })
    assert.match(hover.hover?.displayText ?? '', /packagedConsole/)
    assert.match(hover.hover?.displayText ?? '', /log\(message: string\)/)
  } finally {
    await client.dispose()
    await rm(directory, { recursive: true, force: true })
  }
}, 15_000)
