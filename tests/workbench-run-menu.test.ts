import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { describe, test } from 'bun:test'

import { findLastRunningWorkbenchRunSession } from '../src/renderer/src/hooks/useWorkbenchTopRunControl'
import {
  buildWorkbenchProcessRunCommand,
  readWorkbenchGeneratedRunLaunch,
  workbenchRunCommandKey,
} from '../src/renderer/src/models/commands/workbenchCommandLines'
import { buildPackageScriptCommandSuggestions } from '../src/renderer/src/models/commands/workbenchCommandSuggestions'
import { workbenchProjectDebugTarget } from '../src/renderer/src/models/commands/workbenchNamedRunConfigurations'
import {
  buildWorkbenchPackageScriptRunCommand,
  findWorkbenchNodePackageDirectory,
  inferWorkbenchPackageManagerForPackageJsonPath,
} from '../src/renderer/src/models/commands/workbenchPackageScriptCommand'
import {
  buildWorkbenchProjectToolSuggestions,
  workbenchProjectTasksForPath,
} from '../src/renderer/src/models/commands/workbenchProjectToolSuggestions'
import type { WorkbenchDirectoryEntry } from '../src/shared/contracts/workbench'
import {
  buildWorkbenchRunConfigurations,
  chooseWorkbenchAutomaticRun,
} from '../src/renderer/src/models/commands/workbenchRunConfigurations'
import { resolveWorkbenchRunToolchain } from '../src/renderer/src/models/commands/workbenchToolchainLaunch'
import { readWorkbenchToolchains } from '../src/shared/workbenchToolchains'

void test('scoped runtimes inherit independently and change package launchers without changing arguments', () => {
  const toolchains = readWorkbenchToolchains([
    { directory: '', node: '/opt/Node JS/bin/node', packageManager: 'npm' },
    { directory: 'apps/web', packageManager: 'pnpm' },
    { directory: 'apps/api', python: 'environment/bin/python' },
  ])
  const rootLaunch = buildWorkbenchPackageScriptRunCommand({
    packageJsonPath: 'apps/web/package.json',
    packageManager: 'yarn',
    scriptName: 'dev',
  })
  assert.deepEqual(resolveWorkbenchRunToolchain(rootLaunch, toolchains), {
    run: {
      command: 'cd apps/web && pnpm run dev',
      launch: {
        cwd: 'apps/web',
        process: { kind: 'package-manager', program: 'pnpm', argv: ['run', 'dev'] },
      },
    },
    runtime: { node: '/opt/Node JS/bin/node' },
  })
  const debugRun = resolveWorkbenchRunToolchain(
    {
      command: 'test',
      launch: {
        cwd: 'apps/web',
        debug: {
          target: {
            kind: 'inspect-process',
            process: {
              kind: 'package-manager',
              program: 'npx',
              argv: ['--no-install', 'vitest', 'run', 'a file.test.ts', '-t', '$literal'],
            },
          },
        },
      },
    },
    toolchains
  )
  assert.deepEqual(debugRun.run.launch?.debug?.target, {
    kind: 'inspect-process',
    process: {
      kind: 'package-manager',
      program: 'pnpm',
      argv: ['exec', 'vitest', 'run', 'a file.test.ts', '-t', '$literal'],
    },
  })

  const python = {
    command: 'python main.py',
    launch: {
      process: { kind: 'python-script' as const, script: 'apps/api/lib/main.py', argv: [] },
    },
  }
  assert.deepEqual(resolveWorkbenchRunToolchain(python, toolchains), {
    run: python,
    runtime: { python: 'apps/api/environment/bin/python' },
  })
  assert.equal(
    resolveWorkbenchRunToolchain(
      {
        ...python,
        launch: { process: { ...python.launch.process, script: 'apps/api-tools/main.py' } },
      },
      toolchains
    ).runtime,
    undefined
  )
})

void describe('Workbench run button menu', () => {
  void test('offers standalone Java entry points and keeps managed Java files on their build tool', async () => {
    const files = {
      'samples with spaces/Main.java': 'class Main { public static void main(String[] args) {} }',
      'samples with spaces/Helper.java': 'class Helper {}',
      'app/build.gradle': "plugins { id 'java' }",
      'app/src/main/java/Main.java': 'class Main { public static void main(String[] args) {} }',
    }
    const entries = Object.keys(files).map((path) => ({
      type: 'file',
      name: path.split('/').at(-1),
      path,
    })) as WorkbenchDirectoryEntry[]
    const suggestions = await buildWorkbenchProjectToolSuggestions(
      entries,
      async (path) => files[path as keyof typeof files] ?? null,
      (_kind, name) => name
    )
    const runs = buildWorkbenchRunConfigurations({ suggestions, history: [] })
    const standalone = workbenchProjectTasksForPath(runs, 'samples with spaces/Main.java')
    assert.equal(standalone.length, 1)
    const launch = standalone[0]!.launch!
    assert.equal(launch.cwd, 'samples with spaces')
    assert.deepEqual(workbenchProjectDebugTarget(launch.process), {
      kind: 'jvm-source',
      script: 'samples with spaces/Main.java',
      args: [],
    })
    assert.ok(readWorkbenchGeneratedRunLaunch(launch))
    assert.equal(workbenchProjectTasksForPath(runs, 'samples with spaces/Helper.java').length, 0)
    const managed = workbenchProjectTasksForPath(runs, 'app/src/main/java/Main.java')
    assert.ok(managed.length > 0)
    assert.ok(managed.every(({ source }) => source === 'app/build.gradle'))
  })

  void test('offers JVM debugging for concrete Gradle application and test tasks', () => {
    const target = (argv: string[]) =>
      workbenchProjectDebugTarget({ kind: 'project-tool', program: 'gradle', argv })
    assert.deepEqual(target([':services:api:bootRun']), {
      kind: 'jvm-project',
      program: 'gradle',
      argv: [':services:api:bootRun'],
    })
    assert.deepEqual(target([':services:api:test', '--console=plain']), {
      kind: 'jvm-project',
      program: 'gradle',
      argv: [':services:api:test', '--console=plain'],
    })
    assert.equal(target(['build']), undefined)
    assert.equal(target([':services::run']), undefined)
    assert.equal(target(['run', '--debug-jvm']), undefined)
  })

  void test('offers JVM debugging for discovered Maven applications and reactor tests', () => {
    const target = (argv: string[]) =>
      workbenchProjectDebugTarget({ kind: 'project-tool', program: 'mvn', argv })
    for (const argv of [
      ['spring-boot:run'],
      ['compile', 'exec:java', '-Dexec.mainClass=example.Main'],
      ['-pl', './child module', '-am', 'test'],
    ]) {
      assert.deepEqual(target(argv), { kind: 'jvm-project', program: 'mvn', argv })
    }
    assert.equal(target(['test', 'deploy']), undefined)
    assert.equal(target(['package']), undefined)
  })

  void test('uses the nearest VelarScript project entry and keeps library and browser tasks distinct', async () => {
    const contents = new Map([
      ['velar.json', '{"formatVersion":2,"entry":"src/main.vel","extensions":[]}'],
      ['src/main.vel', '@main:\n    print("core")'],
      [
        'apps/web & demo/velar.json',
        '{"formatVersion":2,"name":"Web Demo","entry":"src/main.vel","extensions":["@velarscript/web"]}',
      ],
      ['apps/web & demo/src/main.vel', '@main:\n    mount(<main />,"#app")'],
      ['apps/web & demo/src/app.browser.test.vel', 'test "web":'],
      [
        'packages/core/velar.json',
        '{"formatVersion":2,"kind":"library","entry":"index.vel","extensions":[]}',
      ],
      ['packages/core/index.vel', 'export const count = 1'],
      ['broken/velar.json', '{'],
    ])
    const suggestions = await buildWorkbenchProjectToolSuggestions(
      ['velar.json', 'src/main.vel', 'apps/web & demo/src/app.browser.test.vel'].map(
        (path): WorkbenchDirectoryEntry => ({
          path,
          name: path.split('/').at(-1)!,
          type: 'file',
          size: null,
          modifiedAt: null,
          hasChildren: false,
        })
      ),
      async (path) => contents.get(path) ?? null,
      (kind, name) => `${kind} ${name}`,
      undefined,
      undefined,
      async () =>
        ['apps/web & demo/velar.json', 'packages/core/velar.json', 'broken/velar.json'].map(
          (path) => ({
            path,
            name: 'velar.json',
            type: 'file',
            size: null,
            modifiedAt: null,
            hasChildren: false,
          })
        )
    )
    const configurations = buildWorkbenchRunConfigurations({ suggestions, history: [] })
    const root = configurations.find(
      ({ source, kind }) => source === 'velar.json' && kind === 'dev'
    )
    assert.equal(root?.command, 'node velar run')
    const filePath = 'apps/web & demo/src/app.browser.test.vel'
    const scoped = workbenchProjectTasksForPath(configurations, filePath)
    assert.ok(scoped.length > 1)
    assert.ok(scoped.every(({ launch }) => launch?.cwd === 'apps/web & demo'))
    assert.deepEqual(scoped.find(({ source }) => source === filePath)?.launch?.process, {
      kind: 'node-package-bin',
      packageName: '@velarscript/cli',
      binName: 'velar',
      argv: ['test', './src/app.browser.test.vel', '--browser'],
    })
    const automatic = chooseWorkbenchAutomaticRun(configurations, root ?? null, {
      filePath,
      projectSources: new Set(scoped.map(({ source }) => source)),
    })
    assert.deepEqual(automatic?.launch?.process, {
      kind: 'node-package-bin',
      packageName: '@velarscript/cli',
      binName: 'velar',
      argv: ['dev'],
    })
    const library = workbenchProjectTasksForPath(configurations, 'packages/core/index.vel')
    assert.ok(library.some(({ command }) => command.endsWith('velar build-library')))
    assert.ok(!library.some(({ kind }) => kind === 'dev'))
    assert.deepEqual(
      workbenchProjectTasksForPath(configurations, 'broken/velar.json').map(({ kind }) => kind),
      ['check']
    )
  })

  void test('separates nested Dart, Flutter and Swift tasks without adding PHP or Ruby tasks', async () => {
    const contents = new Map([
      [
        'api/composer.json',
        '{"scripts":{"dev":"@php server.php","test":"phpunit"},"require-dev":{"phpunit/phpunit":"^12"}}',
      ],
      ['api/tests/Feature Test.php', '<?php'],
      ['api/public/index.php', '<?php'],
      ['ruby app/Gemfile', "gem 'rspec'"],
      ['ruby app/spec/app_spec.rb', 'describe "App" do end'],
      ['tools/pubspec.yaml', 'name: cli\ndev_dependencies: {test: any}\n'],
      ['tools/bin/cli.dart', 'void main() {}'],
      [
        'tools/example/pubspec.yaml',
        'name: app\ndependencies:\n  flutter: {sdk: flutter}\ndev_dependencies:\n  flutter_test: {sdk: flutter}\n',
      ],
      ['tools/example/lib/main.dart', 'Future<void> main() async {}'],
      ['tools/example/test/app_test.dart', 'void main() {}'],
      [
        'Swift Tools/Package.swift',
        'import PackageDescription\nlet package = Package(name:"Tool", targets:[.executableTarget(name:"Tool"), .testTarget(name:"ToolTests")])',
      ],
      ['Swift Tools/Sources/Tool/main.swift', 'print("hello")'],
    ])
    const suggestions = await buildWorkbenchProjectToolSuggestions(
      Array.from(
        contents.keys(),
        (path): WorkbenchDirectoryEntry => ({
          path,
          name: path.split('/').at(-1)!,
          type: 'file',
          size: null,
          modifiedAt: null,
          hasChildren: false,
        })
      ),
      async (path) => contents.get(path) ?? null,
      (kind, name) => `${kind} ${name}`
    )
    const configurations = buildWorkbenchRunConfigurations({ suggestions, history: [] })
    const byPath = (path: string) => workbenchProjectTasksForPath(configurations, path)
    assert.deepEqual(byPath('api/tests/Feature Test.php'), [])
    assert.deepEqual(byPath('ruby app/spec/app_spec.rb'), [])
    assert.ok(
      !configurations.some(
        ({ source }) => source === 'api/composer.json' || source === 'ruby app/Gemfile'
      )
    )
    assert.ok(
      byPath('tools/bin/cli.dart').some(({ command }) =>
        command.endsWith('dart run ./bin/cli.dart')
      )
    )
    const flutter = byPath('tools/example/test/app_test.dart')
    assert.ok(flutter.every(({ launch }) => launch?.cwd === 'tools/example'))
    assert.ok(flutter.some(({ command }) => command.endsWith('flutter run ./lib/main.dart')))
    assert.ok(
      flutter.some(({ command }) =>
        command.endsWith('flutter test --reporter expanded ./test/app_test.dart')
      )
    )
    const swift = byPath('Swift Tools/Sources/Tool/main.swift')
    assert.deepEqual(swift.map(({ kind }) => kind).sort(), ['build', 'dev', 'test'])
    assert.equal(swift.find(({ kind }) => kind === 'dev')?.launch?.cwd, 'Swift Tools')
    assert.equal(swift.find(({ kind }) => kind === 'dev')?.command.endsWith('swift run Tool'), true)
  })

  void test('discovers scoped CMake and Make tasks and only starts a shell script in its own scope', async () => {
    const contents = new Map([
      ['native/CMakeLists.txt', 'enable_testing()\nadd_executable(sample main.cpp)'],
      ['native/src/main.cpp', 'int main() {}'],
      ['from database/compile_commands.json', '[]'],
      ['from database/src/file.cc', 'int constant = 42;'],
      [
        'native/preset/CMakeLists.txt',
        'project(sample)\nadd_executable(alpha alpha.cpp)\nadd_executable(beta beta.cpp)',
      ],
      [
        'native/preset/CMakePresets.json',
        '{"version":4,"include":["extra.json"],"configurePresets":[{"name":"base","hidden":true},{"name":"local","inherits":"base"}],"buildPresets":[{"name":"local","configurePreset":"local","inherits":"build-base"}]}',
      ],
      [
        'native/preset/extra.json',
        '{"version":4,"buildPresets":[{"name":"build-base","hidden":true,"targets":["alpha","beta"]}],"testPresets":[{"name":"unit","configurePreset":"local"}]}',
      ],
      [
        'tools/Makefile',
        '.PHONY: run test clean\nrun: all\nall: sample.o\n%.o: %.c\nVALUE := data\n\techo note: Recipe',
      ],
      ['tools/setup & check.sh', '#!/usr/bin/env bash\necho example'],
      ['tools/install.ps1', 'Write-Output example'],
    ])
    const entries = Array.from(contents.keys())
      .filter((path) => !path.endsWith('extra.json'))
      .map(
        (path): WorkbenchDirectoryEntry => ({
          path,
          name: path.split('/').at(-1)!,
          type: 'file',
          hasChildren: false,
          size: null,
          modifiedAt: null,
        })
      )
    const suggestions = await buildWorkbenchProjectToolSuggestions(
      entries,
      async (path) => contents.get(path) ?? null,
      (kind, name) => `${kind} ${name}`
    )
    const configurations = buildWorkbenchRunConfigurations({ suggestions, history: [] })
    const native = workbenchProjectTasksForPath(configurations, 'native/src/main.cpp')
    assert.ok(native.some(({ kind }) => kind === 'configure'))
    assert.deepEqual(native.find(({ kind }) => kind === 'check')?.launch, {
      process: { kind: 'project-tool', program: 'clang-check', argv: ['native/src/main.cpp'] },
    })
    assert.deepEqual(
      workbenchProjectTasksForPath(configurations, 'native/include/view.ipp'),
      native.filter(({ kind }) => kind !== 'check')
    )
    assert.deepEqual(
      workbenchProjectTasksForPath(configurations, 'native/src/view.c++m'),
      native.filter(({ kind }) => kind !== 'check')
    )
    assert.deepEqual(
      workbenchProjectTasksForPath(configurations, 'from database/src/file.cc').map(
        ({ kind }) => kind
      ),
      ['check']
    )
    assert.ok(native.some(({ command }) => command.endsWith('--target sample')))
    const nativeRun = native.find(({ kind }) => kind === 'dev')!
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, null, {
        filePath: 'native/src/main.cpp',
        projectSources: new Set(native.map(({ source }) => source)),
      }),
      nativeRun
    )
    assert.deepEqual(readWorkbenchGeneratedRunLaunch(nativeRun.launch), nativeRun.launch)
    assert.ok(
      native.some(
        ({ launch }) =>
          launch?.process?.kind === 'project-tool' && launch.process.program === 'ctest'
      )
    )
    const presets = workbenchProjectTasksForPath(configurations, 'native/preset/CMakeLists.txt')
    assert.ok(presets.every(({ launch }) => launch?.cwd === 'native/preset'))
    assert.deepEqual(presets.map(({ kind }) => kind).sort(), [
      'build',
      'build',
      'build',
      'configure',
      'dev',
      'dev',
      'test',
    ])
    assert.equal(
      chooseWorkbenchAutomaticRun(presets, null, {
        filePath: 'native/preset/CMakeLists.txt',
        projectSources: new Set(presets.map(({ source }) => source)),
      }),
      null
    )
    assert.ok(presets.some(({ command }) => command.endsWith('--preset local --target alpha')))
    assert.ok(presets.some(({ command }) => command.endsWith('--preset local --target beta')))
    assert.ok(!configurations.some(({ command }) => command.includes('--preset base')))
    const make = workbenchProjectTasksForPath(configurations, 'tools/Makefile')
    assert.ok(make.some(({ kind, command }) => kind === 'dev' && command.endsWith('-- run')))
    assert.ok(make.some(({ kind, command }) => kind === 'task' && command.endsWith('-- clean')))
    assert.ok(!make.some(({ command }) => /-- (?:VALUE|echo)\b/u.test(command)))
    const script = 'tools/setup & check.sh'
    const actions = workbenchProjectTasksForPath(configurations, script)
    assert.deepEqual(actions.find(({ kind }) => kind === 'check')?.launch, {
      cwd: 'tools',
      process: { kind: 'shell-script', interpreter: 'bash', script, action: 'check' },
    })
    assert.equal(chooseWorkbenchAutomaticRun(actions, null), null)
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, null, {
        filePath: script,
        projectSources: new Set([script]),
      }),
      actions.find(({ kind }) => kind === 'dev')
    )
    assert.equal(workbenchProjectTasksForPath(configurations, 'tools/install.ps1').length, 2)
  })

  void test('discovers Go workspace modules and Cargo workspace binaries with scoped task arguments', async () => {
    const contents = new Map([
      ['go.work', 'go 1.24\nuse (\n "./service api" // service\n ./tools\n)\n'],
      ['service api/go.mod', 'module example.com/service'],
      ['service api/cmd/server/main.go', 'package main\nfunc main() {}'],
      ['service api/cmd/server/main_test.go', 'package main'],
      ['tools/go.mod', 'module example.com/tools'],
      ['tools/main.go', 'package main\nfunc main() {}'],
      ['tools/cmd/helpers/helpers.go', 'package main\nfunc helper() {}'],
      ['Cargo.toml', '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/unused"]'],
      [
        'crates/client/Cargo.toml',
        [
          '[package]',
          'name = "client"',
          'autobins = false',
          '[[bin]]',
          'name = "sample"',
          'path = "entry.rs"',
          'required-features = ["cli", "lib?/parse"]',
          '[[example]]',
          'name = "nested"',
          'required-features = ["示例"]',
        ].join('\n'),
      ],
      ['crates/client/src/lib.rs', 'pub fn ready() {}'],
      ['crates/client/tests/nested/main.rs', '#[test] fn works() {}'],
      ['crates/client/examples/nested/main.rs', 'fn main() {}'],
      ['crates/unused/Cargo.toml', '[package]\nname = "unused"'],
    ])
    const item = (path: string, type: 'file' | 'directory'): WorkbenchDirectoryEntry => ({
      path,
      name: path.split('/').at(-1)!,
      type,
      size: null,
      modifiedAt: null,
      hasChildren: type === 'directory',
    })
    const manifestReads: string[] = []
    const suggestions = await buildWorkbenchProjectToolSuggestions(
      [],
      async (path) => {
        manifestReads.push(path)
        return contents.get(path) ?? null
      },
      (kind, label) => `${kind} ${label}`,
      undefined,
      async (directory) =>
        new Map<string, WorkbenchDirectoryEntry[]>([
          ['service api/cmd', [item('service api/cmd/server', 'directory')]],
          [
            'service api/cmd/server',
            ['main.go', 'main_test.go'].map((name) =>
              item(`service api/cmd/server/${name}`, 'file')
            ),
          ],
          ['tools', [item('tools/main.go', 'file')]],
          ['tools/cmd', [item('tools/cmd/helpers', 'directory')]],
          ['tools/cmd/helpers', [item('tools/cmd/helpers/helpers.go', 'file')]],
          ['crates', ['client', 'unused'].map((name) => item(`crates/${name}`, 'directory'))],
          [
            'crates/client/tests',
            [
              item('crates/client/tests/integration.rs', 'file'),
              item('crates/client/tests/nested', 'directory'),
              item('crates/client/tests/helpers', 'directory'),
            ],
          ],
          [
            'crates/client/examples',
            [
              item('crates/client/examples/hello.rs', 'file'),
              item('crates/client/examples/nested', 'directory'),
            ],
          ],
        ]).get(directory) ?? [],
      async () => ['go.work', 'Cargo.toml'].map((path) => item(path, 'file'))
    )
    const configurations = buildWorkbenchRunConfigurations({ suggestions, history: [] })
    const go = workbenchProjectTasksForPath(configurations, 'service api/cmd/server/main_test.go')
    assert.deepEqual(
      new Set(go.map(({ kind }) => kind)),
      new Set(['build', 'dev', 'test', 'check'])
    )
    assert.ok(go.every(({ launch }) => launch?.cwd === 'service api/cmd/server'))
    assert.deepEqual(
      suggestions.find(({ source, kind }) => source === 'tools/go.mod' && kind === 'dev')?.launch,
      {
        cwd: 'tools',
        process: { kind: 'project-tool', program: 'go', argv: ['run', '.'] },
      }
    )
    assert.ok(!suggestions.some(({ source, kind }) => source.includes('helpers') && kind === 'dev'))
    assert.deepEqual(
      suggestions.find(({ source, kind }) => source === 'go.work' && kind === 'build')?.launch
        ?.process,
      {
        kind: 'project-tool',
        program: 'go',
        argv: ['build', './service api/...', './tools/...'],
      }
    )
    assert.deepEqual(
      suggestions.find(({ source, kind }) => source === 'go.work' && kind === 'check')?.launch
        ?.process,
      {
        kind: 'project-tool',
        program: 'go',
        argv: ['vet', './service api/...', './tools/...'],
      }
    )
    const rust = workbenchProjectTasksForPath(configurations, 'crates/client/entry.rs')
    for (const { name, path, features } of [
      { name: 'hello', path: 'crates/client/examples/hello.rs' },
      { name: 'nested', path: 'crates/client/examples/nested/main.rs', features: '示例' },
    ]) {
      const example = workbenchProjectTasksForPath(configurations, path).find(
        ({ kind }) => kind === 'dev'
      )
      assert.deepEqual(example?.launch?.process, {
        kind: 'project-tool',
        program: 'cargo',
        argv: ['run', '--example', name, ...(features ? ['--features', features] : [])],
      })
      assert.deepEqual(workbenchProjectDebugTarget(example?.launch?.process), {
        kind: 'cargo-binary',
        example: name,
        args: [],
        ...(features && { features }),
      })
    }
    assert.deepEqual(
      rust
        .filter(({ kind }) => kind === 'check' || kind === 'lint')
        .map(({ kind, launch }) => [kind, launch?.process]),
      [
        ['check', { kind: 'project-tool', program: 'cargo', argv: ['check'] }],
        ['lint', { kind: 'project-tool', program: 'cargo', argv: ['clippy'] }],
      ]
    )
    assert.ok(
      rust.some(
        ({ launch }) =>
          launch?.process?.kind === 'project-tool' &&
          launch.process.argv.join(' ') === 'run --bin sample --features cli,lib?/parse'
      )
    )
    const cargoTests = suggestions.flatMap(({ source, launch }) => {
      const target = workbenchProjectDebugTarget(launch?.process)
      return target?.kind === 'cargo-test' ? [[source, target.select, target.name]] : []
    })
    assert.deepEqual(cargoTests, [
      ['crates/client/src/lib.rs', '--lib', undefined],
      ['crates/client/tests/integration.rs', '--test', 'integration'],
      ['crates/client/tests/nested/main.rs', '--test', 'nested'],
      ['crates/client/entry.rs', '--bin', 'sample'],
    ])
    const rustDefault = configurations.find(
      ({ source, kind }) => source === 'crates/client/Cargo.toml' && kind === 'dev'
    )!
    assert.deepEqual(workbenchProjectDebugTarget(rustDefault.launch?.process), {
      kind: 'cargo-binary',
      features: 'cli,lib?/parse',
      args: [],
    })
    assert.deepEqual(
      workbenchProjectDebugTarget({
        kind: 'project-tool',
        program: 'cargo',
        argv: ['test', '--profile', 'dev-test', '--test', 'integration', '--', '--exact', 'works'],
      }),
      {
        kind: 'cargo-test',
        select: '--test',
        name: 'integration',
        profile: 'dev-test',
        args: ['--exact', 'works'],
      }
    )
    const integrationPath = 'crates/client/tests/integration.rs'
    const integration = workbenchProjectTasksForPath(configurations, integrationPath)
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, rustDefault, {
        filePath: integrationPath,
        projectSources: new Set(integration.map(({ source }) => source)),
      }),
      integration.find(({ source, kind }) => source === integrationPath && kind === 'test')
    )
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, rustDefault, {
        filePath: 'crates\\client\\entry.rs',
        projectSources: new Set(rust.map(({ source }) => source)),
      }),
      rust.find(({ source, kind }) => source === 'crates/client/entry.rs' && kind === 'dev')
    )
    assert.ok(!manifestReads.includes('crates/unused/Cargo.toml'))
  })
  void test('finds installed-toolchain type checks without replacing the package startup task', async () => {
    const contents = new Map([
      ['tsconfig.json', '{ "files": [], "references": [{ "path": "./packages/view" }] }'],
      ['package.json', '{ "devDependencies": { "typescript": "5" } }'],
      ['packages/view/package.json', '{ "dependencies": { "vue": "3", "vue-tsc": "2" } }'],
      ['packages/view/tsconfig.app.json', '{ // comment\n "include": ["src"], }'],
      ['packages/api/tsconfig.json', '{ "include": ["src"] }'],
    ])
    const suggestions = await buildWorkbenchProjectToolSuggestions(
      [],
      async (path) => contents.get(path) ?? null,
      (kind, label) => `${kind} ${label}`,
      undefined,
      undefined,
      async () =>
        [...contents.keys()].map((path) => ({
          path,
          name: path.split('/').at(-1)!,
          type: 'file',
          size: null,
          modifiedAt: null,
          hasChildren: false,
        }))
    )
    const startup = {
      ...buildWorkbenchProcessRunCommand(
        { kind: 'package-manager', program: 'npm', argv: ['run', 'dev'] },
        { cwd: 'packages/view' }
      ),
      label: 'dev',
      source: 'packages/view/package.json',
    }
    const configurations = buildWorkbenchRunConfigurations({
      suggestions: [...suggestions, startup],
      history: [],
    })
    const view = 'packages/view/src/App.vue'
    const checks = workbenchProjectTasksForPath(configurations, view)
    assert.deepEqual(
      checks.map(({ kind, launch }) => [kind, launch]),
      [
        [
          'check',
          {
            cwd: 'packages/view',
            process: {
              kind: 'node-package-bin',
              packageName: 'vue-tsc',
              binName: 'vue-tsc',
              argv: ['--noEmit', '--pretty', 'false', '--project', 'tsconfig.app.json'],
            },
          },
        ],
      ]
    )
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, null, {
        filePath: view,
        packageDirectory: 'packages/view',
        projectSources: new Set(checks.map(({ source }) => source)),
      })?.command,
      startup.command
    )
    const server = workbenchProjectTasksForPath(configurations, 'packages/api/src/server.ts')
    assert.deepEqual(
      server.map(({ source, launch }) => [source, launch?.process]),
      [
        [
          'packages/api/tsconfig.json',
          {
            kind: 'node-package-bin',
            packageName: 'typescript',
            binName: 'tsc',
            argv: ['--noEmit', '--pretty', 'false', '--project', 'tsconfig.json'],
          },
        ],
      ]
    )
    assert.ok(!suggestions.some(({ source }) => source === 'tsconfig.json'))
  })

  void test('discovers pytest and unittest for their own Python projects', async () => {
    const files = new Map([
      ['api/requirements.txt', 'pytest>=8'],
      ['api/pyproject.toml', '[tool.pytest.ini_options]\n'],
      ['api/test_api.py', 'def test_api(): pass'],
      ['api/nested/setup.cfg', '[metadata]\nname=dep'],
      ['api/nested/tests/test_app.py', 'import unittest'],
      ['release/.pytest.toml', '[pytest]\n'],
    ])
    const nestedTest = 'api/nested/tests/test_app.py'
    const entry = (path: string): WorkbenchDirectoryEntry => ({
      path,
      name: path.split('/').at(-1)!,
      type: 'file',
      size: null,
      hasChildren: false,
      modifiedAt: null,
    })
    const suggestions = await buildWorkbenchProjectToolSuggestions(
      [...files.keys()].filter((path) => path !== nestedTest).map(entry),
      async (path) => files.get(path) ?? null,
      (kind, name) => kind + ' ' + name,
      undefined,
      async (path) => (path === 'api/nested/tests' ? [entry(nestedTest)] : [])
    )
    const configurations = buildWorkbenchRunConfigurations({ suggestions, history: [] })
    const api = workbenchProjectTasksForPath(configurations, 'api', true)
    const nested = workbenchProjectTasksForPath(configurations, 'api/nested/tests/test_app.py')
    assert.deepEqual(
      api.map((task) => task.source),
      ['api/pyproject.toml']
    )
    assert.deepEqual(api[0]?.launch?.process, { kind: 'python-test', runner: 'pytest', argv: [] })
    assert.deepEqual(
      nested.map((task) => task.launch),
      [
        {
          cwd: 'api/nested',
          process: { kind: 'python-test', runner: 'unittest', argv: ['discover', '-s', 'tests'] },
        },
      ]
    )
    assert.deepEqual(workbenchProjectTasksForPath(configurations, 'api/nested/service.ts'), [])
    assert.equal(workbenchProjectTasksForPath(configurations, 'release', true).length, 1)
  })

  void test('selects the current package startup instead of a test or a sibling package', () => {
    const suggestions = [
      ...buildPackageScriptCommandSuggestions('{"scripts":{"dev":"vite"}}', 'npm'),
      ...buildPackageScriptCommandSuggestions(
        '{"scripts":{"start":"node app.js","test":"vitest run","build":"tsc"}}',
        'pnpm',
        undefined,
        'packages/check-tools/package.json'
      ),
    ]
    const configurations = buildWorkbenchRunConfigurations({ suggestions, history: [] })
    const root = configurations.find(({ label }) => label === 'dev')!
    const test = configurations.find(({ label }) => label === 'test')!
    const startup = configurations.find(({ label }) => label === 'start')!
    assert.equal(startup.kind, 'dev')
    const scope = { packageDirectory: 'packages/check-tools' }
    assert.equal(chooseWorkbenchAutomaticRun(configurations, test, scope), startup)
    assert.equal(chooseWorkbenchAutomaticRun(configurations, root, scope), startup)
    assert.equal(chooseWorkbenchAutomaticRun(configurations, startup), root)
    assert.equal(chooseWorkbenchAutomaticRun([test], test, scope), null)
  })

  void test('opens the run menu when the active scope only has builds, tests or obsolete commands', () => {
    const configurations = buildWorkbenchRunConfigurations({
      suggestions: [
        ...buildPackageScriptCommandSuggestions('{"scripts":{"dev":"vite"}}', 'npm'),
        ...buildPackageScriptCommandSuggestions(
          '{"scripts":{"build":"tsc","test":"vitest"}}',
          'npm',
          undefined,
          'packages/library/package.json'
        ),
      ],
      history: [],
    })
    const recent = buildWorkbenchPackageScriptRunCommand({
      packageJsonPath: 'packages/library/package.json',
      packageManager: 'npm',
      scriptName: 'dev',
    })
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, recent, { packageDirectory: 'packages/library' }),
      null
    )
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, null, { filePath: 'packages/api/main.py' }),
      null
    )
    for (const filePath of [
      'native/view.cppm',
      'native/view.ipp',
      'native/view.h++',
      'api/schema.pyi',
    ]) {
      assert.equal(
        chooseWorkbenchAutomaticRun(configurations, null, { filePath, packageDirectory: '' }),
        null
      )
    }
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, null, {
        filePath: 'src/lib.rs',
        projectSources: new Set(['Cargo.toml']),
      }),
      null
    )
    const script = {
      command: 'python3 apps/tool.py',
      launch: {
        process: { kind: 'python-script' as const, script: 'apps/tool.py', argv: [] },
      },
    }
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, script, { filePath: 'apps/tool.py' }),
      script
    )
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, script, { filePath: 'apps/other.py' }),
      null
    )
  })

  void test('prioritizes the primary package script over auxiliary scripts with startup words', () => {
    const configurations = buildWorkbenchRunConfigurations({
      suggestions: buildPackageScriptCommandSuggestions(
        '{"scripts":{"dev:assets":"css-watch","start":"vite"}}',
        'npm'
      ),
      history: [],
    })
    assert.equal(
      chooseWorkbenchAutomaticRun(configurations, null, { packageDirectory: '' })?.command,
      'npm run start'
    )
  })

  void test('uses the nearest package settings and keeps sibling script launches distinct', () => {
    const paths = [
      'package.json',
      'packages/pnpm-lock.yaml',
      'packages/web/package.json',
      'packages/tools/package.json',
      'packages/tools/yarn.lock',
    ]
    const files = paths.map((path) => ({ path }))
    const manifests = new Map([
      ['package.json', '{"packageManager":"npm@11","scripts":{"dev":"node app.js"}}'],
      ['packages/web/package.json', '{"scripts":{"dev":"vite"}}'],
      [
        'packages/tools/package.json',
        '{"packageManager":"bun@1.3","scripts":{"dev":"bun app.ts"}}',
      ],
    ])
    const manager = (path: string) =>
      inferWorkbenchPackageManagerForPackageJsonPath(path, files, 'npm', manifests)
    assert.equal(
      findWorkbenchNodePackageDirectory('packages/web/src/App.vue', files),
      'packages/web'
    )
    assert.equal(manager('packages/web/src/App.vue'), 'pnpm')
    assert.equal(manager('packages/tools/app.ts'), 'bun')
    assert.equal(manager('README.md'), 'npm')

    const suggestions = [...manifests].flatMap(([path, content]) =>
      buildPackageScriptCommandSuggestions(content, manager(path), undefined, path)
    )
    const configurations = buildWorkbenchRunConfigurations({ suggestions, history: [] })
    assert.deepEqual(
      configurations.map(({ source, launch }) => [source, launch?.cwd]),
      [
        ['package.json', undefined],
        ['packages/web/package.json', 'packages/web'],
        ['packages/tools/package.json', 'packages/tools'],
      ]
    )
  })

  void test('shows the solution build before reading its projects and reads project manifests together', async () => {
    const solution = Promise.withResolvers<string>()
    const projects = Promise.withResolvers<null>()
    const initial: string[][] = []
    const reads: string[] = []
    const result = buildWorkbenchProjectToolSuggestions(
      [
        {
          name: 'Repo.sln',
          path: 'Repo.sln',
          type: 'file',
          size: null,
          modifiedAt: null,
          hasChildren: false,
        },
      ],
      (path) => {
        reads.push(path)
        return path === 'Repo.sln' ? solution.promise : projects.promise
      },
      (kind, name) => `${kind} ${name}`,
      (suggestions) => initial.push(suggestions.map((suggestion) => suggestion.command))
    )
    assert.deepEqual(initial, [['dotnet build ./Repo.sln']])
    assert.deepEqual(reads, ['Repo.sln'])
    solution.resolve(
      'Project("{1}") = "App", "App/App.csproj"\nProject("{2}") = "Tools", "Tools/Tools.csproj"'
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(reads, ['Repo.sln', 'App/App.csproj', 'Tools/Tools.csproj'])
    projects.resolve(null)
    assert.deepEqual(
      (await result).map((suggestion) => suggestion.command),
      initial[0]
    )
  })

  void test('restores generated project tool arguments without evaluating display text', () => {
    const dotnet = {
      kind: 'project-tool',
      program: 'dotnet',
      argv: ['run', '--project', './App & Tools/App.csproj'],
    }
    const maven = {
      kind: 'project-tool',
      program: 'mvn',
      argv: ['compile', 'exec:java', '-Dexec.mainClass=example.Main'],
    }
    for (const process of [dotnet, maven]) {
      assert.deepEqual(readWorkbenchGeneratedRunLaunch({ process }), { process })
    }
    assert.equal(
      readWorkbenchGeneratedRunLaunch({
        process: { ...maven, argv: ['compile & echo unexpected'] },
      }),
      null
    )
  })

  void test('keeps every runnable root package.json script', () => {
    const scripts = Object.fromEntries(
      Array.from({ length: 14 }, (_, index) => [`task:${index + 1}`, `echo ${index + 1}`])
    )
    const suggestions = buildPackageScriptCommandSuggestions(JSON.stringify({ scripts }), 'bun')
    const configurations = buildWorkbenchRunConfigurations({ suggestions, history: [] })

    assert.equal(suggestions.length, 14)
    assert.equal(configurations.length, 14)
    assert.ok(configurations.some((configuration) => configuration.command === 'bun run task:14'))
  })

  void test('retains an explicit limit for consumers that request one', () => {
    const suggestions = buildPackageScriptCommandSuggestions(
      JSON.stringify({ scripts: { dev: 'vite', test: 'bun test', lint: 'eslint .' } }),
      'bun',
      2
    )

    assert.equal(suggestions.length, 2)
    assert.equal(buildWorkbenchRunConfigurations({ suggestions, history: [], limit: 1 }).length, 1)
  })

  void test('retains literal generated targets through menus and distinguishes shell text', () => {
    const name = 'task "quoted" 100% $(echo marker) `literal`'
    const suggestions = buildPackageScriptCommandSuggestions(
      JSON.stringify({ scripts: { [name]: 'echo ok' } }),
      'npm'
    )
    const generated = suggestions[0]!
    const configurations = buildWorkbenchRunConfigurations({
      suggestions,
      history: [
        { command: generated.command, lastRunAt: 1, lastSuccess: true, durationMs: 0, exitCode: 0 },
      ],
    })
    assert.equal(configurations.length, 2)
    assert.deepEqual(
      configurations.find((configuration) => configuration.source === 'package.json')?.launch
        ?.process,
      { kind: 'package-manager', program: 'npm', argv: ['run', name] }
    )
    assert.notEqual(
      workbenchRunCommandKey(generated.command, generated.launch),
      workbenchRunCommandKey(generated.command)
    )
    const nested = buildWorkbenchPackageScriptRunCommand({
      packageJsonPath: 'packages/a $quoted/package.json',
      packageManager: 'pnpm',
      scriptName: name,
    })
    assert.deepEqual(nested.launch, {
      cwd: 'packages/a $quoted',
      process: { kind: 'package-manager', program: 'pnpm', argv: ['run', name] },
    })
    const sessions = [
      { id: 'generated', command: generated.command, launch: generated.launch, isRunning: true },
      { id: 'shell', command: generated.command, isRunning: true },
    ]
    assert.equal(findLastRunningWorkbenchRunSession(generated.command, sessions)?.id, 'shell')
    assert.equal(
      findLastRunningWorkbenchRunSession(
        generated.command,
        sessions,
        undefined,
        false,
        generated.launch
      )?.id,
      'generated'
    )
    assert.equal(
      findLastRunningWorkbenchRunSession(generated.command, sessions, undefined, false, {
        ...generated.launch,
        cwd: 'another-package',
      }),
      undefined
    )
  })

  void test('detects the latest still-running session for the selected command only', () => {
    const match = findLastRunningWorkbenchRunSession('bun run dev', [
      { id: 'old-dev', command: 'bun run dev', isRunning: false },
      { id: 'test', command: 'bun test', isRunning: true },
      { id: 'new-dev', command: 'bun run dev', isRunning: true },
    ])

    assert.equal(match?.id, 'new-dev')
    assert.equal(
      findLastRunningWorkbenchRunSession('bun run build', [
        { id: 'dev', command: 'bun run dev', isRunning: true },
      ]),
      undefined
    )
  })

  void test('exposes right-click configuration guidance on the rail run button', async () => {
    const [toolbar, topRun, presentation, pageModel] = await Promise.all([
      readFile('src/renderer/src/components/chrome/TopToolbar.tsx', 'utf8'),
      readFile('src/renderer/src/hooks/useWorkbenchTopRunControl.ts', 'utf8'),
      readFile('src/renderer/src/app/StandaloneWorkbenchPagePresentation.tsx', 'utf8'),
      readFile('src/renderer/src/hooks/useStandaloneWorkbenchPageModel.tsx', 'utf8'),
    ])

    assert.match(toolbar, /onContextMenu=\{handleRunContextMenu\}/u)
    assert.match(toolbar, /runRightClickToConfigure/u)
    assert.match(toolbar, /runDuplicateDescription/u)
    assert.match(toolbar, /runStartNew/u)
    assert.match(toolbar, /common\.cancel/u)
    assert.doesNotMatch(topRun, /runConfigurations\.slice\(/u)
    assert.doesNotMatch(topRun, /onOpenRunTool/u)
    assert.match(topRun, /isActiveCommandRunning/u)
    assert.match(presentation, /workbench\.runSessions\.length\s*>\s*0/u)
    assert.match(pageModel, /createdRunSession[\s\S]*surface\.openBottomTool\('run'\)/u)
    assert.match(pageModel, /closedLastRunSession[\s\S]*surface\.collapseCommandPanel\(\)/u)
  })

  void test('renders the enabled run stop action in red', async () => {
    const [terminalChrome, styles] = await Promise.all([
      readFile('src/renderer/src/components/terminal/WorkbenchTerminalToolChrome.tsx', 'utf8'),
      readFile('src/renderer/src/styles/12-actions-terminal.module.css', 'utf8'),
    ])

    assert.match(terminalChrome, /styles\.runStopButton/u)
    assert.match(styles, /\.runStopButton:not\(:disabled\)[\s\S]*color: var\(--status-red\)/u)
    assert.match(
      styles,
      /\.runStopButton:hover:not\(:disabled\)[\s\S]*background: var\(--status-red-soft\)/u
    )
  })

  void test('shows a green rail indicator while any run session is still executing', async () => {
    const [presentation, styles] = await Promise.all([
      readFile('src/renderer/src/app/StandaloneWorkbenchPagePresentation.tsx', 'utf8'),
      readFile('src/renderer/src/styles/03-layout.module.css', 'utf8'),
    ])

    assert.match(
      presentation,
      /const hasRunningRunSession = workbench\.runSessions\.some\(\(session\) => session\.isRunning\)/u
    )
    assert.match(presentation, /isRunning: hasRunningRunSession/u)
    assert.match(presentation, /data-running=\{item\.isRunning\}/u)
    assert.match(presentation, /item\.isRunning[\s\S]*workbench\.commandRunning/u)
    assert.match(
      styles,
      /\.leftToolButton\[data-running=["']true["']\]::after[\s\S]*top: 3px[\s\S]*right: 3px[\s\S]*width: 6px[\s\S]*height: 6px[\s\S]*background: var\(--status-green\)/u
    )
  })
})
