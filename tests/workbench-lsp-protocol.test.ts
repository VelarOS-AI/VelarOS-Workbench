import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { describe, test } from 'bun:test'

import { optionalWhen } from '@velaros-ai/velaros/core'

import { findCSharpSourceDefinition } from '../src/main/workspace/language/CSharpSourceDefinition'
import {
  ExternalLspClient,
  ExternalLspManager,
  externalLspRuntimeFingerprint,
  resolveExternalLspRuntimeRoot,
} from '../src/main/workspace/language/ExternalLspClient'
import { ExternalLspProcessHost } from '../src/main/workspace/language/ExternalLspProcessHost'
import {
  shouldDetachExternalLspProcess,
  terminateExternalLspProcessTree,
} from '../src/main/workspace/language/ExternalLspProcessLifecycle'
import {
  registerWorkbenchLanguageService,
  resolveBuiltinWorkbenchLanguageService,
} from '../src/shared/workbenchLanguageServices'

import { createLanguageProject } from './helpers/languageProject'

const fixture = fileURLToPath(new URL('./fixtures/protocol-lsp.cjs', import.meta.url))

function protocolClient(
  lspProcesses: ExternalLspProcessHost,
  projectRoot: string,
  mode: string,
  onAwaitResponse?: (phase?: 'startup') => void
): ExternalLspClient {
  return new ExternalLspClient(
    lspProcesses,
    projectRoot,
    {
      id: `protocol-fixture-${mode}`,
      label: 'Protocol Fixture Language',
      installKind: 'builtin',
      runtime: 'lsp-server',
      extensions: ['protocol'],
      languages: ['protocol-fixture'],
      command: process.execPath,
      args: [fixture, mode],
      documentLanguageId: 'protocol-fixture',
    },
    undefined,
    undefined,
    onAwaitResponse
  )
}

function extensionClient(
  lspProcesses: ExternalLspProcessHost,
  projectRoot: string,
  declared = true
): ExternalLspClient {
  return new ExternalLspClient(lspProcesses, projectRoot, {
    id: 'protocol-fixture-extension',
    label: 'Protocol Fixture Language',
    installKind: 'builtin',
    runtime: 'lsp-server',
    extensions: ['protocol'],
    languages: ['protocol-fixture'],
    command: process.execPath,
    args: [fixture, 'extension'],
    documentLanguageId: 'protocol-fixture',
    extensionRequests: optionalWhen(declared, [
      {
        id: 'ownership-graph',
        method: 'velar/ownershipGraph',
        capabilityPath: ['experimental', 'velar', 'ownershipGraph'],
      },
    ]),
  })
}

void describe('external LSP protocol boundaries', () => {
  void test('resolves a C# type across projects only when its namespace identifies one declaration', async () => {
    const path = 'Game/Container.cs'
    const source = 'using Engine.Graphics;\nnamespace Game;\nclass Container { Texture2D Texture; }'
    const project = await createLanguageProject({
      [path]: source,
      'Engine/Texture2D.cs': 'namespace Engine.Graphics;\npublic class Texture2D { }',
      'Ui/Texture2D.cs': 'namespace Ui { public class Texture2D {} }',
    })
    try {
      const definition = (content: string) =>
        findCSharpSourceDefinition(
          project.projectRoot,
          path,
          content,
          content.indexOf('Texture2D'),
          (candidate) => readFileSync(join(project.projectRoot, candidate), 'utf8')
        )
      assert.deepEqual(await definition(source), {
        location: { path: 'Engine/Texture2D.cs', line: 2, column: 14 },
        declaration: 'public class Texture2D',
      })
      assert.equal(await definition(`using Ui;\n${source}`), null)
    } finally {
      await project.dispose()
    }
  })

  void test('selects an unambiguous CMake preset database for the nested clangd workspace', async () => {
    const project = await createLanguageProject({
      'native app/CMakePresets.json': '{}',
      'native app/src/main.cpp': 'int main() {}',
      'native app/out/build/demo/compile_commands.json': '[]',
    })
    try {
      const workspace = await realpath(project.projectRoot)
      const native = join(workspace, 'native app')
      const descriptor = resolveBuiltinWorkbenchLanguageService('cpp')
      assert.ok(descriptor)
      assert.equal(
        resolveExternalLspRuntimeRoot(workspace, join(native, 'src', 'main.cpp'), descriptor),
        native
      )
      const launch = () => JSON.parse(externalLspRuntimeFingerprint(native, descriptor, workspace))
      assert.deepEqual(launch().args, [
        ...(descriptor.args ?? []),
        `--compile-commands-dir=${join(native, 'out', 'build', 'demo')}`,
      ])

      const second = join(native, 'out', 'build', 'release')
      await mkdir(second)
      await writeFile(join(second, 'compile_commands.json'), '[]')
      assert.deepEqual(launch().args, descriptor.args)
      await rm(join(second, 'compile_commands.json'))

      await writeFile(join(native, '.clangd'), 'CompileFlags: {}')
      assert.deepEqual(launch().args, descriptor.args)
    } finally {
      await project.dispose()
    }
  })

  void test('workspace symbols combine subprojects and retain the declared file position', async () => {
    const unregister = registerWorkbenchLanguageService({
      id: 'workspace-symbol-fixture',
      label: 'Workspace Symbol Fixture',
      runtime: 'lsp-server',
      installKind: 'builtin',
      extensions: ['protocol'],
      languages: [],
      command: process.execPath,
      args: [fixture, 'workspace-symbols'],
    })
    try {
      const project = await createLanguageProject({
        'first/tsconfig.json': '{}',
        'first/main.ts': '\nexport function sharedAnchor() {}',
        'second/tsconfig.json': '{}',
        'second/main.ts': '\n\nexport const oldName = 0',
        'main.protocol': 'source',
        'definition.protocol': '// empty\n    sharedAnchor',
      })
      try {
        const symbols = await project.services.getWorkspaceSymbols({
          projectRoot: project.projectRoot,
          query: 'sharedAnchor',
          anchorPaths: ['first/main.ts', 'second/main.ts', 'main.protocol'],
          openFiles: [{ path: 'second/main.ts', content: '\n\nexport const sharedAnchor = 1' }],
        })
        assert.deepEqual(
          symbols.map((symbol) => [symbol.name, symbol.path, symbol.line]),
          [
            ['sharedAnchor', 'first/main.ts', 2],
            ['sharedAnchor', 'second/main.ts', 3],
            ['sharedAnchor', 'definition.protocol', 2],
          ]
        )
        assert.equal(symbols[2]?.column, 5)
        assert.equal(symbols[2]?.container, 'Example · definition.protocol')
      } finally {
        await project.dispose()
      }
    } finally {
      unregister()
    }
  })

  void test('Pyright reports cold workspace symbols from separate Python roots', async () => {
    const project = await createLanguageProject({
      'py one/pyrightconfig.json': '{}',
      'py one/main.py': '\n\ndef sharedPythonEntry():\n    return 1\n',
      'py two/pyrightconfig.json': '{}',
      'py two/main.py': '\n\n\ndef sharedPythonEntry():\n    return 2\n',
    })
    try {
      const symbols = await project.services.getWorkspaceSymbols({
        projectRoot: project.projectRoot,
        query: 'sharedPythonEntry',
        anchorPaths: ['py one/main.py', 'py two/main.py'],
      })
      assert.deepEqual(
        symbols.map(({ path, line, column }) => [path, line, column]),
        [
          ['py one/main.py', 3, 5],
          ['py two/main.py', 4, 5],
        ]
      )
    } finally {
      await project.dispose()
    }
  })

  void test('waits for a cold Rust workspace to finish scanning before retrying symbols', async () => {
    const project = await createLanguageProject({ 'main.rs': 'fn main() {}' })
    const host = new ExternalLspProcessHost()
    const client = new ExternalLspClient(host, project.projectRoot, {
      id: 'rust',
      label: 'Rust Fixture',
      runtime: 'lsp-server',
      installKind: 'builtin',
      extensions: ['rs'],
      languages: ['rust'],
      command: process.execPath,
      args: [fixture, 'rust-workspace-symbols'],
    })
    try {
      const symbols = await client.workspaceSymbols(
        'sharedAnchor',
        join(project.projectRoot, 'main.rs'),
        'fn main() {}'
      )
      assert.equal(symbols[0]?.name, 'sharedAnchor')
      assert.equal(symbols[0]?.location.range.start.line, 1)
    } finally {
      await client.dispose()
      await project.dispose()
      await host.close()
    }
  })

  void test('document formatting uses the current editor indentation', async () => {
    const unregister = registerWorkbenchLanguageService({
      id: 'formatting-fixture',
      label: 'Formatting Fixture',
      runtime: 'lsp-server',
      installKind: 'builtin',
      extensions: ['protocol'],
      languages: [],
      command: process.execPath,
      args: [fixture, 'formatting'],
    })
    try {
      const project = await createLanguageProject({ 'main.protocol': 'source' })
      try {
        const { changes } = await project.services.getFormat({
          projectRoot: project.projectRoot,
          path: 'main.protocol',
          format: { tabSize: 8, indentSize: 8, insertSpaces: false },
        })
        assert.deepEqual(JSON.parse(changes[0]!.edits[0]!.newText), {
          tabSize: 8,
          insertSpaces: false,
          insertFinalNewline: true,
        })
      } finally {
        await project.dispose()
      }
    } finally {
      unregister()
    }
  })

  void test('a folder operation discovers its language server and maps edits before the move', async () => {
    const unregister = registerWorkbenchLanguageService({
      id: 'file-operation-fixture',
      label: 'File Operation Fixture',
      runtime: 'lsp-server',
      installKind: 'builtin',
      extensions: ['protocol'],
      languages: [],
      command: process.execPath,
      args: [fixture, 'file-operations'],
    })
    try {
      const project = await createLanguageProject({
        'modules/part.protocol': 'part',
        'main.protocol': 'saved source',
      })
      try {
        const { changes } = await project.services.getFileRenameEdits({
          projectRoot: project.projectRoot,
          before: true,
          renames: [{ previousPath: 'modules', path: 'lib' }],
          openFiles: [{ path: 'main.protocol', content: 'unsaved source' }],
        })
        assert.equal(changes.length, 1)
        assert.equal(changes[0]?.path, 'main.protocol')
        assert.equal(changes[0]?.expectedContent, 'unsaved source')
        assert.deepEqual(JSON.parse(changes[0]!.edits[0]!.newText), {
          files: [
            {
              oldUri: pathToFileURL(join(project.projectRoot, 'modules')).toString(),
              newUri: pathToFileURL(join(project.projectRoot, 'lib')).toString(),
            },
          ],
          text: 'unsaved source',
        })
        assert.equal(await project.read('modules/part.protocol'), 'part')
      } finally {
        await project.dispose()
      }
    } finally {
      unregister()
    }
  })

  void test('matches file and folder operations against static and dynamic LSP registrations', async () => {
    const processes = new ExternalLspProcessHost()
    const projectRoot = await mkdtemp(join(tmpdir(), 'workbench-lsp-file-operations-'))
    const client = protocolClient(processes, projectRoot, 'file-operations')
    const path = (name: string) => join(projectRoot, name)
    const uri = (name: string) => pathToFileURL(path(name)).toString()
    try {
      const edits = await client.willChangeFiles(
        [
          { path: path('old.PROTOCOL'), newPath: path('new.PROTOCOL'), directory: false },
          { path: path('modules'), newPath: path('lib'), directory: true },
          { path: path('folder.protocol'), newPath: path('other'), directory: true },
          { path: path('readme.md'), newPath: path('notes.md'), directory: false },
          { path: path('deleted.protocol'), directory: false },
        ],
        new Map([[path('main.protocol'), 'unsaved source']])
      )
      assert.deepEqual(
        edits.map((edit) =>
          JSON.parse(edit.changes?.[uri('main.protocol')]?.[0]?.newText ?? 'null')
        ),
        [
          {
            files: [
              { oldUri: uri('old.PROTOCOL'), newUri: uri('new.PROTOCOL') },
              { oldUri: uri('modules'), newUri: uri('lib') },
            ],
            text: 'unsaved source',
          },
          { files: [{ uri: uri('deleted.protocol') }], text: 'unsaved source' },
        ]
      )
    } finally {
      await client.dispose()
      await processes.close()
      await rm(projectRoot, { recursive: true, force: true })
    }
  })

  void test('releases the worker queue after synchronizing a document awaiting diagnostics', async () => {
    const lspProcesses = new ExternalLspProcessHost()
    const projectRoot = await mkdtemp(join(tmpdir(), 'workbench-lsp-diagnostic-gate-'))
    const ready = Promise.withResolvers<void>()
    let nextWait = ready
    const client = protocolClient(lspProcesses, projectRoot, 'diagnostic-gate', (phase) => {
      if (!phase) nextWait.resolve()
    })
    try {
      const path = join(projectRoot, 'probe.protocol')
      const diagnostics = client.getDiagnostics(path, 'comp')
      await ready.promise
      const { items } = await client.completion(path, 'comp', { line: 0, character: 4 })
      assert.equal(items.length, 1)
      assert.deepEqual(
        (await diagnostics).map((diagnostic) => diagnostic.message),
        ['fixture diagnostic']
      )
      await client.filesChanged([join(projectRoot, 'removed.protocol')])
      nextWait = Promise.withResolvers<void>()
      const refreshed = client.getDiagnostics(path, 'comp')
      await Promise.race([
        nextWait.promise,
        refreshed.then(() => {
          throw new Error('reused stale push diagnostics')
        }),
      ])
      await client.completion(path, 'comp', { line: 0, character: 4 })
      assert.deepEqual(
        (await refreshed).map((diagnostic) => diagnostic.message),
        ['fixture diagnostic']
      )
    } finally {
      await client.dispose()
      await lspProcesses.close()
      await rm(projectRoot, { recursive: true, force: true })
    }
  })

  void test('answers server-initiated requests instead of treating them as responses', async () => {
    const lspProcesses = new ExternalLspProcessHost()
    try {
      const projectRoot = await mkdtemp(join(tmpdir(), 'workbench-lsp-protocol-'))
      const client = protocolClient(lspProcesses, projectRoot, 'server-request')
      try {
        const { items: completions } = await client.completion(
          join(projectRoot, 'probe.protocol'),
          'comp',
          { line: 0, character: 4 }
        )
        const observed = JSON.parse(completions[0]?.label ?? '{}') as Record<string, string>

        // initialize 的返回值没有被同 id 的服务端请求顶掉——否则 capabilities 为空，补全直接消失。
        assert.equal(completions.length, 1)
        // 服务端请求都拿到了回复，没有一条被静默丢弃。
        assert.equal(observed['registerCapability'], 'null')
        assert.equal(observed['unknownMethod'], 'error:-32601')
        assert.equal(observed['configuration'], '[null,null,null]')
        const folders = JSON.parse(observed['workspaceFolders'] ?? 'null') as Array<{ uri: string }>
        assert.equal(folders.length, 1)
        assert.equal(folders[0]?.uri.startsWith('file://'), true)
      } finally {
        const disposal = client.dispose()
        assert.equal(client.dispose(), disposal)
        await disposal
        await rm(projectRoot, { recursive: true, force: true })
      }
    } finally {
      await lspProcesses.close()
    }
  })

  void test('isolates Python environments by directory and refreshes a changed interpreter', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'workbench-python-toolchains-')))
    const manager = new ExternalLspManager(new ExternalLspProcessHost())
    const descriptor = {
      id: 'python-environment-fixture',
      label: 'Python',
      runtime: 'python-language-server',
      installKind: 'builtin',
      languages: ['python'],
      extensions: ['py'],
      command: process.execPath,
      args: [fixture, 'server-request'],
    } as const
    const service = {
      ...descriptor,
      languages: [...descriptor.languages],
      extensions: [...descriptor.extensions],
      args: [...descriptor.args],
    }
    const api = join(root, 'api', 'main.py')
    const worker = join(root, 'worker', 'main.py')
    const packages =
      process.platform === 'win32'
        ? join(root, 'worker', '.venv', 'Lib', 'site-packages')
        : join(root, 'worker', '.venv', 'lib', 'python3.12', 'site-packages')
    const loadConfiguration = async (client: ExternalLspClient, path: string) => {
      const completion = await client.completion(path, 'comp', { line: 0, character: 4 })
      return JSON.parse(JSON.parse(completion.items[0]?.label ?? '{}').configuration)
    }

    try {
      await mkdir(join(root, 'api'))
      await mkdir(packages, { recursive: true })
      await writeFile(join(root, 'worker', '.venv', 'pyvenv.cfg'), 'version = 3.12.0')
      const first = join(root, 'api', 'python-first')
      const second = join(root, 'api', 'python-second')
      await Promise.all([writeFile(first, ''), writeFile(second, '')])
      const apiClient = await manager.client(root, service, api, [
        { directory: 'api', python: 'python-first' },
      ])
      const workerClient = await manager.client(root, service, worker)
      assert.notEqual(apiClient, workerClient)
      assert.deepEqual(await loadConfiguration(apiClient, api), [{ pythonPath: first }, null, null])
      assert.deepEqual(await loadConfiguration(workerClient, worker), [
        { analysis: { extraPaths: [packages], autoSearchPaths: true } },
        null,
        null,
      ])

      const updated = await manager.client(root, service, api, [
        { directory: 'api', python: 'python-second' },
      ])
      assert.notEqual(updated, apiClient)
      assert.deepEqual(await loadConfiguration(updated, api), [{ pythonPath: second }, null, null])
      assert.equal(await manager.client(root, service, worker), workerClient)
    } finally {
      await manager.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  void test('reassembles a large response split across chunk and header boundaries', async () => {
    const lspProcesses = new ExternalLspProcessHost()
    try {
      const projectRoot = await mkdtemp(join(tmpdir(), 'workbench-lsp-chunked-'))
      const client = protocolClient(lspProcesses, projectRoot, 'chunked')
      try {
        const { items: completions } = await client.completion(
          join(projectRoot, 'probe.protocol'),
          'comp',
          { line: 0, character: 4 }
        )
        const label = completions[0]?.label ?? ''

        assert.equal(label.length, 512 * 1024)
        assert.equal(label.startsWith('组件组件'), true)
        assert.equal(label.endsWith('组件组件'), true)
        assert.equal(label.replaceAll('组件', ''), '')
      } finally {
        await client.dispose()
        await rm(projectRoot, { recursive: true, force: true })
      }
    } finally {
      await lspProcesses.close()
    }
  })

  void test('transports only declared, capability-gated extension requests', async () => {
    const lspProcesses = new ExternalLspProcessHost()
    try {
      const projectRoot = await mkdtemp(join(tmpdir(), 'workbench-lsp-extension-'))
      const client = extensionClient(lspProcesses, projectRoot)
      try {
        const path = join(projectRoot, 'main.protocol')
        const first = (await client.requestExtension(path, 'first', 'ownership-graph', {
          maximumNodes: 120,
          textDocument: { uri: 'file:///spoofed' },
          version: 999,
        })) as {
          params: { maximumNodes: number; textDocument: { uri: string }; version: number }
        }
        assert.equal(first.params.maximumNodes, 120)
        assert.equal(first.params.textDocument.uri.startsWith('file://'), true)
        assert.equal(first.params.textDocument.uri.includes('spoofed'), false)
        assert.equal(first.params.version, 1)

        const oldPath = join(projectRoot, 'old.protocol')
        const movedPath = join(projectRoot, 'moved.protocol')
        await writeFile(oldPath, 'moved content')
        await rename(oldPath, movedPath)
        await client.filesChanged([oldPath, movedPath])
        const second = (await client.requestExtension(path, 'second', 'ownership-graph')) as {
          params: { version: number }
          fileChanges: Array<{ uri: string; type: number }>
        }
        assert.equal(second.params.version, 2)
        assert.deepEqual(second.fileChanges, [
          { uri: pathToFileURL(oldPath).toString(), type: 3 },
          { uri: pathToFileURL(movedPath).toString(), type: 2 },
        ])

        const preserved = (await client.requestExtension(
          path,
          'stale disk content',
          'ownership-graph',
          {},
          true
        )) as { params: { version: number } }
        assert.equal(preserved.params.version, 2)
      } finally {
        await client.dispose()
        await rm(projectRoot, { recursive: true, force: true })
      }
    } finally {
      await lspProcesses.close()
    }
  })

  void test('rejects an undeclared extension request before starting the language server', async () => {
    const lspProcesses = new ExternalLspProcessHost()
    try {
      const projectRoot = await mkdtemp(join(tmpdir(), 'workbench-lsp-extension-deny-'))
      const client = extensionClient(lspProcesses, projectRoot, false)
      try {
        await assert.rejects(
          client.requestExtension(join(projectRoot, 'main.protocol'), '', 'ownership-graph'),
          /没有声明语言扩展请求/u
        )
      } finally {
        await client.dispose()
        await rm(projectRoot, { recursive: true, force: true })
      }
    } finally {
      await lspProcesses.close()
    }
  })
})

void describe('external LSP process termination', () => {
  void test('reports a missing process instead of signalling a recycled pid', async () => {
    assert.equal(await terminateExternalLspProcessTree(undefined), false)

    const finished = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    await once(finished, 'exit')
    assert.equal(await terminateExternalLspProcessTree(finished.pid), false)
  })

  void test('escalates to SIGKILL when the process tree ignores SIGTERM', async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.stdout.write("ready")',
      ],
      { detached: shouldDetachExternalLspProcess(), stdio: ['ignore', 'pipe', 'ignore'] }
    )
    const exit = once(child, 'exit')
    const close = once(child, 'close')
    try {
      // 等到 SIGTERM 处理器真的装上，否则终止信号可能落在 Bun 启动期间。
      await waitForOutput(child.stdout)
      assert.equal(await terminateExternalLspProcessTree(child.pid), true)
      const [code, signal] = (await exit) as [number | null, NodeJS.Signals | null]
      if (process.platform === 'win32') {
        assert.equal(signal, null)
        assert.notEqual(code, null)
      } else {
        assert.equal(signal, 'SIGKILL')
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform !== 'win32' && child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL')
          } catch {
            child.kill('SIGKILL')
          }
        } else {
          child.kill('SIGKILL')
        }
      }
      await close
    }
  })
})

async function waitForOutput(stream: NodeJS.ReadableStream): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      once(stream, 'data').then(() => undefined),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Timed out waiting for the fixture process.')),
          1_000
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
