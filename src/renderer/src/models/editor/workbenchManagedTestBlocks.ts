import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { SyntaxNode } from '@lezer/common'

import type { WorkbenchTestBlock } from './workbenchTestBlocks'

const JvmAnnotations =
  /^(?:(?:org\.junit(?:\.jupiter\.(?:api|params))?|org\.testng\.annotations|kotlin\.test)\.)?(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)$/u
const DotnetAttributes =
  /^(?:(?:Xunit|NUnit\.Framework|Microsoft\.VisualStudio\.TestTools\.UnitTesting)\.)?(?:Fact|Theory|Test|TestCase|TestCaseSource|TestMethod|DataTestMethod)(?:Attribute)?$/u

export function collectWorkbenchManagedTestBlocks(
  language: 'java' | 'kotlin' | 'dotnet',
  state: EditorState,
  from: number,
  to: number,
  tree = syntaxTree(state)
): WorkbenchTestBlock[] {
  if (language === 'kotlin') return collectKotlinTests(state, from, to)
  const java = language === 'java'
  const tests: WorkbenchTestBlock[] = []
  const text = (node: SyntaxNode): string =>
    state.sliceDoc(node.from, node.to).replace(/^@|\s/gu, '')
  function namespaceOf(node: SyntaxNode | null): string {
    if (!node) return ''
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === 'namespace' || child.name === 'package')
        return child.nextSibling ? text(child.nextSibling) : ''
    }
    return ''
  }
  const declaringNamespace = tree.topNode.getChild(
    java ? 'PackageDeclaration' : 'NamespaceDeclaration'
  )
  const fileNamespace =
    java || declaringNamespace?.lastChild?.name === ';' ? namespaceOf(declaringNamespace) : ''

  tree.iterate({
    from,
    to,
    enter(ref) {
      if (ref.name === 'Block') return false
      if (ref.name !== 'MethodDeclaration') return
      const method = ref.node
      const definition = method.getChild('Definition')
      const modifiers = method.getChild('Modifiers')
      if (!definition || !modifiers) return false
      const annotations = java
        ? [...modifiers.getChildren('Annotation'), ...modifiers.getChildren('MarkerAnnotation')]
        : modifiers.getChildren('AttributeList').flatMap((list) => list.getChildren('Attribute'))
      const match = java ? JvmAnnotations : DotnetAttributes
      if (
        !annotations.some(
          (annotation) => annotation.firstChild && match.test(text(annotation.firstChild))
        )
      )
        return false

      const types: string[] = []
      const namespaces: string[] = []
      for (let node = method.parent; node; node = node.parent) {
        if (/^(?:Class|Record|Struct)Declaration$/u.test(node.name)) {
          const name = node.getChild('Definition')
          if (name) types.unshift(text(name))
        } else if (node.name === 'NamespaceDeclaration') namespaces.unshift(namespaceOf(node))
      }
      if (!types.length) return false
      const title = text(definition)
      const className = [fileNamespace, ...namespaces, types.join(java ? '$' : '+')]
        .filter(Boolean)
        .join('.')
      tests.push({
        kind: 'test',
        title,
        pattern: className + (java ? '#' : '.') + title,
        from: method.from,
        to: method.to,
      })
      return false
    },
  })
  return tests
}

// Kotlin uses a stream parser. Remove comments and literals without shifting document offsets.
function collectKotlinTests(state: EditorState, from: number, to: number): WorkbenchTestBlock[] {
  const raw = state.sliceDoc(0, Math.min(state.doc.length, 200_000))
  const source = raw.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"""[\s\S]*?"""|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'/gu,
    (token) => token.replace(/[^\r\n]/gu, ' ')
  )
  const namespace = /^\s*package\s+([\w.]+)/mu.exec(source)?.[1]
  const classes = [...source.matchAll(/\b(?:class|object)\s+([\p{L}_][\p{L}\p{N}_]*)[^{}]*\{/gu)]
  const tests: WorkbenchTestBlock[] = []
  for (const test of source.matchAll(
    /^[\t ]*@([\w.]+)(?:\([^\r\n]*\))?(?:\s+@[\w.]+(?:\([^\r\n]*\))?)*\s+(?:(?:public|internal|private|protected|suspend)\s+)*fun\s+(`[^`\r\n]+`|[\p{L}_][\p{L}\p{N}_]*)\s*\(/gmu
  )) {
    if (test.index < from || test.index >= to || !JvmAnnotations.test(test[1]!)) continue
    const type = classes.findLast((candidate) => candidate.index < test.index)
    if (!type) continue
    const title = test[2]!.replace(/^`|`$/gu, '')
    const className = [namespace, type[1]].filter(Boolean).join('.')
    const start = test.index + test[0].lastIndexOf('fun ')
    tests.push({
      kind: 'test',
      title,
      pattern: className + '#' + title,
      from: start,
      to: test.index + test[0].length,
    })
  }
  return tests
}
