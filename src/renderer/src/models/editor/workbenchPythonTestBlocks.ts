import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { SyntaxNode } from '@lezer/common'

import type { WorkbenchTestBlock } from './workbenchTestBlocks'

export function usesWorkbenchUnittest(state: EditorState): boolean {
  const end = Math.min(state.doc.length, 20_000)
  const tree = ensureSyntaxTree(state, end, 40) ?? syntaxTree(state)
  let found = false
  tree.iterate({
    from: 0,
    to: end,
    enter({ name, node }) {
      if (found) return false
      if (name !== 'ImportStatement') return
      let moduleStart = node.firstChild?.name === 'from' || node.firstChild?.name === 'import'
      for (let child = node.firstChild?.nextSibling; child; child = child.nextSibling) {
        if (
          moduleStart &&
          child.name === 'VariableName' &&
          state.sliceDoc(child.from, child.to) === 'unittest'
        ) {
          found = true
          break
        }
        if (node.firstChild?.name === 'from') break
        moduleStart = child.name === ','
      }
      return false
    },
  })
  return found
}

function readTestClass(state: EditorState, node: SyntaxNode): string | null {
  const name = node.getChild('VariableName')
  if (!name) return null
  const title = state.sliceDoc(name.from, name.to)
  const bases = node.getChild('ArgList')
  const testCase =
    bases && /\b(?:TestCase|IsolatedAsyncioTestCase)\b/u.test(state.sliceDoc(bases.from, bases.to))
  return title.startsWith('Test') || testCase ? title : null
}

export function collectWorkbenchPythonTestBlocks(
  state: EditorState,
  from: number,
  to: number
): WorkbenchTestBlock[] {
  const blocks: WorkbenchTestBlock[] = []
  syntaxTree(state).iterate({
    from,
    to,
    enter({ name, node }) {
      if (name !== 'ClassDefinition' && name !== 'FunctionDefinition') return
      let parent = node.parent
      if (parent?.name === 'DecoratedStatement') parent = parent.parent
      const start = node.getChild(name === 'ClassDefinition' ? 'class' : 'def')?.from ?? node.from
      if (name === 'ClassDefinition') {
        if (parent?.name !== 'Script') return false
        const title = readTestClass(state, node)
        if (title) blocks.push({ kind: 'suite', title, pattern: title, from: start, to: node.to })
        return !!title
      }

      const identifier = node.getChild('VariableName')
      if (!identifier) return false
      const title = state.sliceDoc(identifier.from, identifier.to)
      if (!title.startsWith('test')) return false
      if (parent?.name === 'Script') {
        blocks.push({ kind: 'test', title, pattern: title, from: start, to: node.to })
      } else if (parent?.name === 'Body' && parent.parent?.name === 'ClassDefinition') {
        const owner = readTestClass(state, parent.parent)
        if (owner)
          blocks.push({
            kind: 'test',
            title,
            pattern: `${owner}::${title}`,
            from: start,
            to: node.to,
          })
      }
      return false
    },
  })
  return blocks
}
