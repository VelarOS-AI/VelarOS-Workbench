import { csharpLanguage } from '@codincod/codemirror-lang-csharp'
import type { SyntaxNode } from '@lezer/common'

import type { WorkbenchLanguageServiceLocation } from '@shared/contracts/workbench'
import { compileWorkbenchSearchPathFilter } from '@shared/workbenchSearchGlob'
import { listWorkbenchContentSearchFiles } from '../ProjectFileListing'

const typeDeclarations = new Set([
  'ClassDeclaration',
  'StructDeclaration',
  'InterfaceDeclaration',
  'RecordDeclaration',
  'EnumDeclaration',
  'DelegateDeclaration',
])
const qualifiedName = /^[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*$/u

function namespaceName(node: SyntaxNode, content: string): string {
  const name = node.getChild('ScopedTypeName') ?? node.getChild('TypeName')
  return name ? content.slice(name.from, name.to).replace(/\s+/gu, '') : ''
}

function sourceType(
  content: string,
  offset: number
): Nullable<{ name: string; namespaces: string[][] }> {
  const source = csharpLanguage.parser.parse(content).topNode
  const token = source.resolveInner(offset, 1)
  if (token.name !== 'TypeName') return null
  const name = content.slice(token.from, token.to)
  if (!qualifiedName.test(name)) return null

  let scoped = token
  if (scoped.parent?.name === 'GenericType' && scoped.parent.firstChild?.from === token.from)
    scoped = scoped.parent
  if (scoped.parent?.name === 'ScopedTypeName' && scoped.parent.lastChild?.from === scoped.from)
    scoped = scoped.parent
  if (scoped.parent?.name === 'ScopedTypeName') return null
  if (scoped.name === 'ScopedTypeName') {
    const qualifier = content
      .slice(scoped.from, token.from)
      .replace(/\s+/gu, '')
      .replace(/\.$/u, '')
    return qualifiedName.test(qualifier) ? { name, namespaces: [[qualifier]] } : null
  }

  const scopes = [source]
  const localNamespaces: string[] = []
  for (let node = token.parent; node; node = node.parent) {
    if (node.name === 'UsingDirective' || node.name === 'NamespaceDeclaration') return null
    if (node.name === 'NamespaceBody' && node.parent?.name === 'NamespaceDeclaration') {
      localNamespaces.unshift(namespaceName(node.parent, content))
      scopes.push(node)
      node = node.parent
    }
  }
  const fileNamespace = source.getChild('NamespaceDeclaration')
  if (fileNamespace && !fileNamespace.getChild('NamespaceBody') && fileNamespace.from < token.from)
    localNamespaces.unshift(namespaceName(fileNamespace, content))

  const imports = new Set<string>()
  for (const scope of scopes) {
    for (const directive of scope.getChildren('UsingDirective')) {
      const alias = directive.getChild('Definition')
      if (alias && content.slice(alias.from, alias.to) === name) return null
      if (alias || directive.getChild('static')) continue
      const namespace = namespaceName(directive, content).replace(/^global::/u, '')
      if (qualifiedName.test(namespace)) imports.add(namespace)
    }
  }
  const local = localNamespaces.filter(Boolean).join('.').split('.').filter(Boolean)
  const namespaces = local.map((_, index) => [local.slice(0, local.length - index).join('.')])
  namespaces.push([...imports], [''])
  return { name, namespaces }
}

function topLevelTypes(scope: SyntaxNode, content: string, namespace = '') {
  const types: { namespace: string; name: SyntaxNode; declaration: SyntaxNode }[] = []
  for (let node = scope.firstChild; node; node = node.nextSibling) {
    if (node.name === 'NamespaceDeclaration') {
      const current = [namespace, namespaceName(node, content)].filter(Boolean).join('.')
      const body = node.getChild('NamespaceBody')
      if (body) types.push(...topLevelTypes(body, content, current))
      else namespace = current
    } else if (typeDeclarations.has(node.name)) {
      const name = node.getChild('Definition')
      if (name) types.push({ namespace, name, declaration: node })
    }
  }
  return types
}

/** A cross-project fallback for source types the C# server could not bind. */
export async function findCSharpSourceDefinition(
  projectRoot: string,
  sourcePath: string,
  content: string,
  offset: number,
  read: (path: string) => Nullable<string>,
  signal?: AbortSignal
): Promise<Nullable<{ location: WorkbenchLanguageServiceLocation; declaration: string }>> {
  signal?.throwIfAborted()
  const type = sourceType(content, offset)
  if (!type) return null
  const paths = await listWorkbenchContentSearchFiles(projectRoot, {
    filter: compileWorkbenchSearchPathFilter(`**/${type.name}.cs`, ''),
    signal,
  })
  signal?.throwIfAborted()
  const candidates = new Map<
    number,
    { location: WorkbenchLanguageServiceLocation; declaration: string }[]
  >()
  for (const path of paths) {
    const target = path === sourcePath ? content : read(path)
    if (!target) continue
    const tree = csharpLanguage.parser.parse(target)
    for (const { namespace, name, declaration } of topLevelTypes(tree.topNode, target)) {
      if (target.slice(name.from, name.to) !== type.name) continue
      const priority = type.namespaces.findIndex((group) => group.includes(namespace))
      if (priority < 0) continue
      const prefix = target.slice(0, name.from)
      const line = prefix.split('\n').length
      const column = name.from - prefix.lastIndexOf('\n')
      const body = declaration.getChild('MemberBlock') ?? declaration.getChild('EnumBody')
      const signature = target.slice(declaration.from, body?.from ?? declaration.to).trim()
      const group = candidates.get(priority) ?? []
      group.push({ location: { path, line, column }, declaration: signature })
      candidates.set(priority, group)
    }
  }
  const best = candidates.get(Math.min(...candidates.keys()))
  return best?.length === 1 ? best[0]! : null
}
