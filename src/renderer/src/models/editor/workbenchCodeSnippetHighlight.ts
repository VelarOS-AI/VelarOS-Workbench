import type { Language } from '@codemirror/language'
import { highlightTree, type Highlighter, tagHighlighter } from '@lezer/highlight'

import type { WorkbenchThemeId } from '../workbenchPreferences'

import {
  findWorkbenchCodeMirrorLanguage,
  resolveWorkbenchCodeMirrorLanguage,
  resolveWorkbenchCodeMirrorLanguageToken,
} from './workbenchCodeMirrorLanguage'
import { getWorkbenchCodeHighlightSpecs } from './workbenchCodeMirrorTheme'

/** 一段着色后的代码：颜色与字形取自编辑器的着色规则；`match` 表示这段落在查询词里。 */
export interface WorkbenchCodeSnippetToken {
  text: string
  style?: WorkbenchCodeTokenStyle
  match?: boolean
}

export interface WorkbenchCodeTokenStyle {
  color?: string
  fontWeight?: string
  fontStyle?: string
  textDecoration?: string
}

/** 片段着色结果缓存条数：搜索结果一屏几十条，打字时同一行会反复出现。 */
const MaxCachedSnippets = 400
/** 搜索摘要被截断时两头的省略号（见内容搜索的摘要压缩）。 */
const Ellipsis = '...'

const snippetCache = new Map<string, WorkbenchCodeSnippetToken[]>()
const languageCache = new Map<string, Nullable<Language>>()
const highlighterCache = new WeakMap<
  ReturnType<typeof getWorkbenchCodeHighlightSpecs>,
  Highlighter
>()

/**
 * 给搜索结果里的一行代码着色：按文件名认语言、用编辑器同一套着色规则，再把匹配标出来——给了 `match`
 * 就标它指的那一段（项目搜索知道匹配的确切位置，正则、全字匹配都对得上），否则标出查询词（不分大小写）。
 * 认不出语言的按纯文本返回。只看这一行，跨行的字符串、注释中间截出来的片段着色可能不准，但不影响阅读。
 */
export function highlightWorkbenchCodeSnippet(options: {
  path: string
  text: string
  theme: WorkbenchThemeId
  query?: string
  /** 匹配在 text 里的位置 [start, end)。 */
  match?: { start: number; end: number }
}): WorkbenchCodeSnippetToken[] {
  const query = options.query?.trim() ?? ''
  const range = options.match ? `${options.match.start}-${options.match.end}` : ''
  const languageToken = resolveWorkbenchCodeMirrorLanguageToken(options.path, '')
  const key = `${options.theme}\0${languageToken}\0${query}\0${range}\0${options.text}`
  const cached = snippetCache.get(key)
  if (cached) {
    // 最近用过的挪到最后，淘汰时先丢最久没用的。
    snippetCache.delete(key)
    snippetCache.set(key, cached)
    return cached
  }
  const highlighted = highlight(options.path, options.text, options.theme)
  const tokens = options.match
    ? markRanges(highlighted, highlighted.map((token) => token.text).join(''), [
        [options.match.start, options.match.end],
      ])
    : markQuery(highlighted, query)
  snippetCache.set(key, tokens)
  if (snippetCache.size > MaxCachedSnippets) {
    const oldest = snippetCache.keys().next().value
    if (oldest !== undefined) snippetCache.delete(oldest)
  }
  return tokens
}

function highlight(
  path: string,
  text: string,
  theme: WorkbenchThemeId
): WorkbenchCodeSnippetToken[] {
  const head = text.startsWith(Ellipsis) ? Ellipsis : ''
  const tail = text.length > head.length && text.endsWith(Ellipsis) ? Ellipsis : ''
  const code = text.slice(head.length, text.length - tail.length)
  const tokens: WorkbenchCodeSnippetToken[] = head ? [{ text: head }] : []
  tokens.push(
    ...highlightSource(code, languageFor(path), theme).map((token) => ({
      ...token,
      text: token.text.replace(/\n/gu, ' '),
    }))
  )
  if (tail) tokens.push({ text: tail })
  return tokens.filter((token) => token.text)
}

/** Highlights a hover or signature-help code fragment with the editor's parser and palette. */
export function highlightWorkbenchTooltipCode(
  text: string,
  language: string,
  theme: WorkbenchThemeId,
  signature = false
): WorkbenchCodeSnippetToken[] {
  const token = resolveWorkbenchCodeMirrorLanguageToken(null, language)
  const support = languageFor(null, token)
  const csharp = signature && support?.name === 'csharp'
  // Qualified C# method names are valid member declarations inside a type.
  const prefix = csharp ? 'class Hover {\n' : ''
  const suffix = csharp ? ';\n}' : ''
  return highlightSource(text, support, theme, prefix, suffix)
}

function highlightSource(
  text: string,
  language: Nullable<Language>,
  theme: WorkbenchThemeId,
  prefix = '',
  suffix = ''
): WorkbenchCodeSnippetToken[] {
  if (!language || !text) return [{ text }]
  const tokens: WorkbenchCodeSnippetToken[] = []
  const start = prefix.length
  const end = start + text.length
  const specs = getWorkbenchCodeHighlightSpecs(theme, language.name === 'csharp')
  let cursor = 0
  highlightTree(
    language.parser.parse(prefix + text + suffix),
    highlighterFor(specs),
    (from, to, classes) => {
      const relativeFrom = from - start
      const relativeTo = to - start
      if (relativeFrom > cursor) tokens.push({ text: text.slice(cursor, relativeFrom) })
      tokens.push({ text: text.slice(relativeFrom, relativeTo), style: styleOf(classes, specs) })
      cursor = relativeTo
    },
    start,
    end
  )
  if (cursor < text.length) tokens.push({ text: text.slice(cursor) })
  return tokens
}

/** 每条规则一个类名（规则的下标），着色时再按下标取回它的样式。 */
function highlighterFor(specs: ReturnType<typeof getWorkbenchCodeHighlightSpecs>): Highlighter {
  const cached = highlighterCache.get(specs)
  if (cached) return cached
  const highlighter = tagHighlighter(
    specs.map((spec, index) => ({
      tag: spec.tag,
      class: `s${index}`,
    }))
  )
  highlighterCache.set(specs, highlighter)
  return highlighter
}

function styleOf(
  classes: string,
  specs: ReturnType<typeof getWorkbenchCodeHighlightSpecs>
): WorkbenchCodeTokenStyle | undefined {
  const style: WorkbenchCodeTokenStyle = {}
  for (const name of classes.split(' ')) {
    const spec = specs[Number(name.slice(1))]
    if (!spec) continue
    if (typeof spec.color === 'string') style.color = spec.color
    if (typeof spec.fontWeight === 'string') style.fontWeight = spec.fontWeight
    if (typeof spec.fontStyle === 'string') style.fontStyle = spec.fontStyle
    if (typeof spec.textDecoration === 'string') style.textDecoration = spec.textDecoration
  }
  return Object.keys(style).length > 0 ? style : undefined
}

/** 把查询词（不分大小写）所在的部分切出来标上 `match`，着色不变。 */
function markQuery(
  tokens: WorkbenchCodeSnippetToken[],
  query: string
): WorkbenchCodeSnippetToken[] {
  if (!query) return tokens
  const text = tokens.map((token) => token.text).join('')
  const haystack = text.toLowerCase()
  const needle = query.toLowerCase()
  const ranges: Array<[number, number]> = []
  for (
    let from = haystack.indexOf(needle);
    from >= 0;
    from = haystack.indexOf(needle, from + needle.length)
  )
    ranges.push([from, from + needle.length])
  return markRanges(tokens, text, ranges)
}

/** 把 ranges（在整行文字里的位置，从前到后）切出来标上 `match`，着色不变。 */
function markRanges(
  tokens: WorkbenchCodeSnippetToken[],
  text: string,
  ranges: ReadonlyArray<readonly [number, number]>
): WorkbenchCodeSnippetToken[] {
  if (ranges.length === 0) return tokens
  const marked: WorkbenchCodeSnippetToken[] = []
  let offset = 0
  for (const token of tokens) {
    const start = offset
    const end = offset + token.text.length
    offset = end
    let cursor = start
    for (const [from, to] of ranges) {
      if (to <= cursor || from >= end) continue
      if (from > cursor) marked.push({ ...token, text: text.slice(cursor, from) })
      const stop = Math.min(to, end)
      marked.push({ ...token, text: text.slice(Math.max(from, cursor), stop), match: true })
      cursor = stop
    }
    if (cursor < end) marked.push({ ...token, text: text.slice(cursor, end) })
  }
  return marked
}

/** 同一种语言共用一个解析器，身份与编辑器实际的语言选择一致。 */
function languageFor(path: Nullable<string>, token = ''): Nullable<Language> {
  const key = resolveWorkbenchCodeMirrorLanguageToken(path, token)
  if (languageCache.has(key)) return languageCache.get(key) ?? null
  const support = resolveWorkbenchCodeMirrorLanguage(path, token)
  const language =
    support.mode === 'builtin' ? findWorkbenchCodeMirrorLanguage(support.extension) : null
  languageCache.set(key, language)
  return language
}
