import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'

import { test } from 'bun:test'
import ts from 'typescript'

const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const declaration = ast.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === 'getWorkbenchWindowTitle'
)
assert.ok(declaration, 'title function must exist')
const executable = ts.transpile(declaration.getText(ast), {
  target: ts.ScriptTarget.ES2022,
})

for (const platform of ['win32', 'darwin', 'linux']) {
  test(`window title uses the project name on ${platform} and falls back when absent`, () => {
    for (const fallback of ['VelarOS ADE', 'VelarOS ADE Dev']) {
      const context = vm.createContext({
        process: { platform },
        WorkbenchApplicationName: fallback,
      })
      vm.runInContext(executable, context)
      for (const name of [null, undefined, '', 'project-a', '项目 B']) {
        context.projectName = name
        assert.equal(
          vm.runInContext('getWorkbenchWindowTitle(projectName)', context),
          name || fallback
        )
      }
    }
  })
}

test('initial title, project updates and renderer title protection retain one main-process authority', () => {
  assert.match(
    source,
    /title: getWorkbenchWindowTitle\(hub\.getCurrentProject\(\)\?\.name \?\? null\)/u
  )
  assert.match(
    source,
    /window\.setTitle\(getWorkbenchWindowTitle\(state\.currentProject\?\.name \?\? null\)\)/u
  )
  assert.match(
    source,
    /window\.on\('page-title-updated', \(event\) => \{\s*event\.preventDefault\(\)/u
  )
  assert.match(source, /if \(window\.isDestroyed\(\)\) return/u)
  assert.match(source, /window\.on\('closed', unsubscribeTitleSync\)/u)
})

test('ADE keeps existing profiles while respecting custom data paths', () => {
  const start = source.indexOf('app.setName(WorkbenchApplicationName)')
  const end = source.indexOf('let windowManager:', start)
  assert.ok(start > 0 && end > start)
  const init = ts.transpile(source.slice(start, end), { target: ts.ScriptTarget.ES2022 })
  const product = 'VelarOS ADE'
  const path = join('data', product)
  const legacy = join('data', 'VelarOS Workbench')
  for (const [initial, override, expected] of [
    [path, false, legacy],
    [path, true, path],
    [legacy, false, legacy],
    ['custom', false, 'custom'],
  ] as const) {
    const paths: Record<string, string> = {
      appData: 'data',
      userData: initial,
      sessionData: initial,
    }
    vm.runInNewContext(init, {
      join,
      process: { platform: 'darwin' },
      WorkbenchIsDevelopmentRuntime: false,
      WorkbenchProductName: product,
      WorkbenchApplicationName: product,
      app: {
        setName: (value: string) => assert.equal(value, product),
        commandLine: { hasSwitch: (key: string) => key === 'user-data-dir' && override },
        getPath: (key: string) => paths[key],
        setPath: (key: string, value: string) => {
          paths[key] = value
        },
      },
    })
    assert.equal(paths.userData, expected)
    assert.equal(paths.sessionData, expected)
  }
})
