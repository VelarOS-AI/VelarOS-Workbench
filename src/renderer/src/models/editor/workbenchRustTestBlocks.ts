import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { SyntaxNode } from '@lezer/common'

import type { WorkbenchTestBlock } from './workbenchTestBlocks'

/** Mark free functions annotated by libtest or one of the common async test macros. */
export function collectWorkbenchRustTestBlocks(
  state: EditorState,
  from: number,
  to: number,
  tree = syntaxTree(state)
): WorkbenchTestBlock[] {
  const tests: WorkbenchTestBlock[] = []
  const nameOf = (node: SyntaxNode): string =>
    state.sliceDoc(node.from, node.to).replace(/^r#/u, '')
  tree.iterate({
    from,
    to,
    enter(ref) {
      if (ref.name === 'Block') return false
      if (ref.name !== 'FunctionItem') return
      const node = ref.node
      const name = node.getChild('BoundIdentifier')
      if (!name || node.parent?.name !== 'AttributeItem') return false
      const test = node.parent.getChildren('Attribute').some((attribute) => {
        const item = attribute.getChild('MetaItem')?.firstChild
        return (
          item && /^(?:test|(?:tokio|async_std)::test)$/u.test(nameOf(item).replace(/\s/gu, ''))
        )
      })
      if (!test) return false
      const title = nameOf(name)
      const names = [title]
      for (let parent: SyntaxNode | null = node.parent; parent; parent = parent.parent) {
        if (parent.name === 'ModItem') {
          const identifier = parent.getChild('BoundIdentifier')
          if (identifier) names.unshift(nameOf(identifier))
        } else if (
          parent.name !== 'DeclarationList' &&
          parent.name !== 'AttributeItem' &&
          parent.name !== 'SourceFile'
        )
          return false
      }
      tests.push({ kind: 'test', title, pattern: names.join('::'), from: node.from, to: node.to })
      return false
    },
  })
  return tests
}
