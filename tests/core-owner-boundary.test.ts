import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'

import { test } from 'bun:test'
import ts from 'typescript'

const repositoryRoot = resolve(import.meta.dirname, '..')
const sourceExtensions = new Set(['.ts', '.tsx'])

/** 外来合同数据类型的唯一属主。 */
const contractOwners: Readonly<Record<string, readonly string[]>> = {
  AppLocale: ['@velaros-ai/ui/conversation/contracts'],
  ChatMessage: ['@velaros-ai/ui/conversation/contracts'],
  ContentBlock: ['@velaros-ai/ui/conversation/contracts'],
  ToolCallBlock: ['@velaros-ai/ui/conversation/contracts'],
  BrowserElementSelection: ['@velaros-ai/capabilities/browser/contracts'],
  AgentProviderRuntimeConfig: ['@velaros-ai/velaros/model', '@velaros-ai/velaros/model/contracts'],
  ModelSelection: ['@velaros-ai/velaros/model', '@velaros-ai/velaros/model/contracts'],
  ListProviderModelsRequest: ['@velaros-ai/velaros/model', '@velaros-ai/velaros/model/contracts'],
  ProviderModelCatalog: ['@velaros-ai/velaros/model', '@velaros-ai/velaros/model/contracts'],
}

const concreteOwnerNames = new Set([
  'AgentProviderRuntimeConfig',
  'BrowserElementSelection',
  'ListProviderModelsRequest',
  'ProviderModelCatalog',
  'WorkspaceSpaceKind',
])

function isConcreteOwnerName(name: string): boolean {
  return (
    name.startsWith('Workbench') ||
    name.startsWith('System') ||
    name.startsWith('WorkspaceGit') ||
    name.startsWith('AuxiliaryModel') ||
    concreteOwnerNames.has(name)
  )
}

async function collectSourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...(await collectSourceFiles(path)))
    else if (entry.isFile() && sourceExtensions.has(extname(entry.name))) files.push(path)
  }
  return files
}

function repositoryPath(path: string): string {
  return relative(repositoryRoot, path).replaceAll('\\', '/')
}

void test('外来合同来自其公开入口，Git 类型只在 Workbench 的共享合同中定义', async () => {
  const observed = new Set<string>()
  const owners = new Map<string, string[]>()
  let importsPlatform = false
  for (const path of await collectSourceFiles(resolve(repositoryRoot, 'src'))) {
    const label = repositoryPath(path)
    assert.doesNotMatch(basename(path), /PlatformCompatibility/u)
    const source = ts.createSourceFile(
      path,
      await readFile(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    )
    for (const statement of source.statements) {
      if (
        (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) &&
        /^WorkspaceGit\w+/u.test(statement.name.text)
      ) {
        const name = statement.name.text
        owners.set(name, [...(owners.get(name) ?? []), label])
      }
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
      if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue
      const specifier = statement.moduleSpecifier.text
      if (specifier === '@velaros-ai/velaros/core/platform') importsPlatform = true
      const clause = ts.isImportDeclaration(statement)
        ? statement.importClause?.namedBindings
        : statement.exportClause
      if (!clause || (!ts.isNamedImports(clause) && !ts.isNamedExports(clause))) continue
      for (const item of clause.elements) {
        const name = (item.propertyName ?? item.name).text
        const owner = Object.hasOwn(contractOwners, name) ? contractOwners[name] : undefined
        if (owner && ts.isImportDeclaration(statement)) {
          assert.ok(owner.includes(specifier), `${label}: ${name} from ${specifier}`)
          observed.add(name)
        }
        if (
          specifier !== '@velaros-ai/velaros/core' &&
          specifier !== '@velaros-ai/velaros/core/types'
        )
          continue
        if (
          label === 'src/main/model/WorkbenchSystemHttpTransport.ts' &&
          ['SystemProxyTransport', 'SystemProxyTransportApi'].includes(name)
        )
          continue
        assert.ok(!isConcreteOwnerName(name), `${label} imports concrete ${name} from Core`)
      }
    }
  }
  assert.ok(importsPlatform)
  for (const name of ['ChatMessage', 'BrowserElementSelection', 'ModelSelection'])
    assert.ok(observed.has(name), name)
  assert.ok(owners.has('WorkspaceGitStatusResult'))
  for (const [name, files] of owners)
    assert.deepEqual(files, ['src/shared/contracts/workspaceGit.ts'], name)
})
