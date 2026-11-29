import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import type { SyntaxNode, Tree } from '@lezer/common'

import {
  resolveWorkbenchMarkdownLink,
  type WorkbenchMarkdownLink,
} from './workbenchMarkdownPreview'

export interface WorkbenchMarkdownEditorLink {
  from: number
  to: number
  destinationPosition: number
  target: Exclude<WorkbenchMarkdownLink, { kind: 'blocked' }>
}

const referencesByTree = new WeakMap<Tree, Map<string, SyntaxNode>>()

function referenceKey(label: string): string {
  return label.trim().replace(/\s+/gu, ' ').toUpperCase().toLowerCase()
}

function findReferenceUrl(state: EditorState, tree: Tree, label: string): SyntaxNode | undefined {
  let references = referencesByTree.get(tree)
  if (!references) {
    const discovered = new Map<string, SyntaxNode>()
    tree.iterate({
      enter(node) {
        if (node.name !== 'LinkReference') return
        const labelNode = node.node.getChild('LinkLabel')
        const url = node.node.getChild('URL')
        if (!labelNode || !url) return

        const key = referenceKey(state.sliceDoc(labelNode.from + 1, labelNode.to - 1))
        if (!discovered.has(key)) discovered.set(key, url)
      },
    })
    references = discovered
    referencesByTree.set(tree, references)
  }
  return references.get(referenceKey(label))
}

export function getWorkbenchMarkdownEditorLinkAt(
  state: EditorState,
  path: string,
  position: number
): WorkbenchMarkdownEditorLink | null {
  const tree = syntaxTree(state)
  for (let node: SyntaxNode | null = tree.resolve(position, 1); node; node = node.parent) {
    if (node.name !== 'Link' && node.name !== 'Autolink' && node.name !== 'LinkReference') continue

    let url = node.getChild('URL')
    let range: { from: number; to: number } | null =
      url && position >= url.from && position <= url.to ? url : null
    if (node.name === 'Link') {
      const marks = node.getChildren('LinkMark')
      const [openMark, closeMark] = marks
      if (!openMark || !closeMark) continue

      const label = { from: openMark.to, to: closeMark.from }
      const reference = node.getChild('LinkLabel')
      if (position >= label.from && position <= label.to) {
        range = label
      } else if (reference && position >= reference.from && position <= reference.to) {
        range = reference
      }
      if (!range) continue

      if (!url && marks.length === 2) {
        const key = reference ? state.sliceDoc(reference.from + 1, reference.to - 1) : ''
        url = findReferenceUrl(state, tree, key || state.sliceDoc(label.from, label.to)) ?? null
      }
    }
    if (!url || !range || range.from === range.to) continue

    const raw = state.sliceDoc(url.from, url.to)
    const wrapped = raw.startsWith('<') && raw.endsWith('>')
    const href = (wrapped ? raw.slice(1, -1) : raw).replace(/\\([!-/:-@[-`{-~])/gu, '$1')
    const target = resolveWorkbenchMarkdownLink(
      path,
      node.name === 'Autolink' && !href.includes(':') ? `mailto:${href}` : href
    )
    if (target.kind === 'blocked') return null

    return {
      from: range.from,
      to: range.to,
      destinationPosition: url.from + Number(wrapped),
      target,
    }
  }
  return null
}
