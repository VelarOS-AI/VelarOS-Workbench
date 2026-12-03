import type { Element, ElementContent, Root, RootContent } from 'hast'

import { findWorkbenchTerminalFileLinks } from '../commands/workbenchTerminalFileLinks'
import { resolveWorkbenchFilePresentation } from '../files/workbenchFilePresentation'

interface ChatFileLocation {
  path: string
  line?: number
  column?: number
}

export const WorkbenchChatFileLinkTag = 'workbench-chat-file-link'

const LocationSuffix = /(?::(\d+)(?::(\d+))?|#L(\d+)(?:C(\d+))?(?:-L\d+)?)$/iu
const LeadingLocation = /^(?::\d+(?::\d+)?|#L\d+(?:C\d+)?(?:-L\d+)?)(?![\d:])/iu
const FilenamePattern = /\.[\p{L}][\p{L}\p{N}]*$/u
const ExtensionlessFiles = /^(?:Dockerfile|Makefile|README|LICENSE|Gemfile|Rakefile)$/u
const ExcludedElements = new Set(['pre', 'math', 'svg', 'script', 'style', 'button'])

export function rehypeWorkbenchChatFileLinks(): (tree: Root) => void {
  return (tree) => visit(tree)
}

function visit(parent: Root | Element): void {
  const children: RootContent[] = []
  for (let index = 0; index < parent.children.length; index += 1) {
    const node = parent.children[index]!
    if (node.type === 'text') {
      children.push(...linkifyText(node.value))
      continue
    }
    if (node.type !== 'element' || ExcludedElements.has(node.tagName)) {
      children.push(node)
      continue
    }
    if (node.tagName === 'a') {
      const { href } = node.properties
      const location = typeof href === 'string' ? parseReference(href, true) : null
      children.push(location ? fileLink(location, node.children) : node)
      continue
    }
    if (node.tagName === 'code') {
      const contents = node.children[0]
      const next = parent.children[index + 1]
      const suffix = next?.type === 'text' ? LeadingLocation.exec(next.value)?.[0] : undefined
      const location =
        node.children.length === 1 && contents?.type === 'text'
          ? parseReference(contents.value.trim() + (suffix ?? ''))
          : null
      if (location) {
        children.push(fileLink(location, [node, ...(suffix ? [text(suffix)] : [])]))
        if (suffix && next?.type === 'text') {
          children.push(...linkifyText(next.value.slice(suffix.length)))
          index += 1
        }
      } else {
        children.push(node)
      }
      continue
    }
    visit(node)
    children.push(node)
  }
  // The visitor preserves non-element nodes and inserts only text or elements.
  parent.children = children as ElementContent[]
}

function linkifyText(value: string): ElementContent[] {
  if (!/[./\\:]/u.test(value)) return [text(value)]
  const children: ElementContent[] = []
  let cursor = 0
  for (const candidate of findWorkbenchTerminalFileLinks(value)) {
    if (candidate.start < cursor) continue
    const suffix = !candidate.line
      ? LeadingLocation.exec(value.slice(candidate.end))?.[0]
      : undefined
    const end = candidate.end + (suffix?.length ?? 0)
    const source = value.slice(candidate.start, end)
    const location = suffix || /^file:\/\//iu.test(source) ? parseReference(source) : candidate
    if (!location || !isFilePath(location.path, location.line)) continue
    if (candidate.start > cursor) children.push(text(value.slice(cursor, candidate.start)))
    children.push(fileLink(location, [text(source)]))
    cursor = end
  }
  if (cursor < value.length || children.length === 0) children.push(text(value.slice(cursor)))
  return children
}

function parseReference(value: string, fromHref = false): Nullable<ChatFileLocation> {
  let suffix = LocationSuffix.exec(value)
  let path = suffix ? value.slice(0, suffix.index) : value
  if (fromHref && path.startsWith('//')) return null
  if (/^file:\/\//iu.test(path)) {
    if (!/^file:\/\/(?:localhost)?\/(?!\/)/iu.test(path)) return null
    path = path.replace(/^file:\/\/(?:localhost)?/iu, '').replace(/^\/(?=[A-Za-z]:\/)/u, '')
    fromHref = true
  }
  if (fromHref) {
    if (/%(?:2f|5c|00)/iu.test(path)) return null
    try {
      path = decodeURIComponent(path)
    } catch {
      // arch-guard:silent-catch-ok 无法解码的 Markdown 链接继续按原样渲染。
      return null
    }
    if (!suffix) {
      suffix = LocationSuffix.exec(path)
      if (suffix) path = path.slice(0, suffix.index)
    }
  }
  const line = Number(suffix?.[1] ?? suffix?.[3]) || undefined
  const column = Number(suffix?.[2] ?? suffix?.[4]) || undefined
  return isFilePath(path, line) && (!column || Number.isSafeInteger(column))
    ? { path, line, column }
    : null
}

function isFilePath(path: string, line?: number): boolean {
  if (!path || (line !== undefined && !Number.isSafeInteger(line))) return false
  if (/[<>:"|?*#\p{Cc}]/u.test(path.replace(/^[A-Za-z]:[\\/]/u, ''))) return false
  const name = path.split(/[\\/]/u).at(-1) ?? ''
  if (!name || name === '.' || name === '..') return false
  if (ExtensionlessFiles.test(name)) return true
  if (line && /[\\/]/u.test(path)) return true
  if (!FilenamePattern.test(name)) return false
  return (
    !!line ||
    /[\\/]/u.test(path) ||
    resolveWorkbenchFilePresentation({ fileName: name }).variant !== 'generic'
  )
}

function fileLink({ path, line, column }: ChatFileLocation, children: ElementContent[]): Element {
  return {
    type: 'element',
    tagName: WorkbenchChatFileLinkTag,
    properties: { dataPath: path, dataLine: line, dataColumn: column },
    children,
  }
}

function text(value: string): ElementContent {
  return { type: 'text', value }
}
