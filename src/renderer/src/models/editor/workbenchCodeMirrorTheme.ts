import { HighlightStyle, syntaxHighlighting, type TagStyle } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { tags } from '@lezer/highlight'

import { isWorkbenchDarkTheme, type WorkbenchThemeId } from '../workbenchPreferences'

import { createWorkbenchSyntaxPresentation } from './workbenchCodeMirrorSyntaxPresentation'

export interface WorkbenchCodeTokenPalette {
  comment: string
  decorator: string
  escape: string
  frameworkDefinition: string
  function: string
  heading: string
  invalid: string
  keyword: string
  link: string
  monospace: string
  number: string
  operator: string
  parameter: string
  property: string
  string: string
  type: string
  variable: string
}

export function getWorkbenchCodeTokenPalette(
  theme: WorkbenchThemeId,
  csharp = false
): WorkbenchCodeTokenPalette {
  const palette = getDefaultCodeTokenPalette(theme)
  if (!csharp) return palette
  if (isWorkbenchDarkTheme(theme))
    return {
      ...palette,
      comment: '#a0a8b3',
      decorator: '#d8c478',
      escape: '#e5a06b',
      function: '#ffd08a',
      keyword: '#e5a06b',
      number: '#86c8ef',
      operator: '#c5cdd8',
      parameter: '#b4c5de',
      property: '#c6a0df',
      string: '#a9c58c',
      type: '#80c3d8',
    }
  return {
    ...palette,
    comment: '#68625b',
    decorator: '#785920',
    function: '#815300',
    keyword: '#0033b3',
    number: '#1750c0',
    parameter: '#334b6b',
    property: '#871094',
    string: '#067d17',
    type: '#006d85',
  }
}

function getDefaultCodeTokenPalette(theme: WorkbenchThemeId): WorkbenchCodeTokenPalette {
  switch (theme) {
    case 'warm-paper':
      return {
        comment: '#998773',
        decorator: '#a16207',
        escape: '#2f7d4f',
        frameworkDefinition: '#2563eb',
        function: '#8b5e1a',
        heading: '#7c3aed',
        invalid: '#b91c1c',
        keyword: '#7c3aed',
        link: '#0369a1',
        monospace: '#8b5e1a',
        number: '#b45309',
        operator: '#5b4635',
        parameter: '#3d3025',
        property: '#9d174d',
        string: '#557a1f',
        type: '#0f766e',
        variable: '#3d3025',
      }
    case 'midnight-blue':
      return {
        comment: '#637777',
        decorator: '#ffcb6b',
        escape: '#c3e88d',
        frameworkDefinition: '#a6e22e',
        function: '#82aaff',
        heading: '#82aaff',
        invalid: '#ff5370',
        keyword: '#c792ea',
        link: '#80cbc4',
        monospace: '#f78c6c',
        number: '#f78c6c',
        operator: '#89ddff',
        parameter: '#d6deeb',
        property: '#f07178',
        string: '#addb67',
        type: '#89ddff',
        variable: '#d6deeb',
      }
    case 'dark-modern':
      return {
        comment: '#7a808b',
        decorator: '#c8a56c',
        escape: '#7dd38d',
        frameworkDefinition: '#ff8c42',
        function: '#ffd580',
        heading: '#8ab4f8',
        invalid: '#ff7373',
        keyword: '#569cd6',
        link: '#6aa8ff',
        monospace: '#ce9178',
        number: '#2aacb8',
        operator: '#bfc7d5',
        parameter: '#d8dee9',
        property: '#e394dc',
        string: '#6aab73',
        type: '#4ec9b0',
        variable: '#d8dee9',
      }
    default:
      return {
        comment: '#707070',
        decorator: '#808000',
        escape: '#055f12',
        frameworkDefinition: '#6f42c1',
        function: '#a04b00',
        heading: '#0033b3',
        invalid: '#bc3f3c',
        keyword: '#0033b3',
        link: '#2456b3',
        monospace: '#a04b00',
        number: '#1750eb',
        operator: '#000000',
        parameter: '#202124',
        property: '#a31574',
        string: '#067d17',
        type: '#007f73',
        variable: '#202124',
      }
  }
}

const highlightSpecsByTheme = new Map<string, readonly TagStyle[]>()

/**
 * 语法着色规则（标签 → 颜色、粗细、斜体、下划线）：编辑器按它生成 HighlightStyle，搜索结果里的代码片段也按它
 * 着色，两边颜色一致。
 */
export function getWorkbenchCodeHighlightSpecs(
  theme: WorkbenchThemeId,
  csharp = false
): readonly TagStyle[] {
  const key = `${theme}:${csharp}`
  const cached = highlightSpecsByTheme.get(key)
  if (cached) return cached
  const specs = createWorkbenchHighlightSpecs(theme, csharp)
  highlightSpecsByTheme.set(key, specs)
  return specs
}

function createWorkbenchHighlightStyle(theme: WorkbenchThemeId, csharp = false): HighlightStyle {
  return HighlightStyle.define([...getWorkbenchCodeHighlightSpecs(theme, csharp)])
}

function createWorkbenchHighlightSpecs(theme: WorkbenchThemeId, csharp: boolean): TagStyle[] {
  const palette = getWorkbenchCodeTokenPalette(theme, csharp)
  return [
    {
      tag: [
        tags.keyword,
        tags.modifier,
        tags.controlKeyword,
        tags.definitionKeyword,
        tags.moduleKeyword,
        tags.operatorKeyword,
        tags.self,
      ],
      color: palette.keyword,
    },
    {
      tag: [tags.operator, tags.derefOperator, tags.arithmeticOperator],
      color: palette.operator,
    },
    {
      tag: [tags.string, tags.docString, tags.character, tags.attributeValue],
      color: palette.string,
    },
    {
      tag: [tags.escape, tags.regexp],
      color: palette.escape,
    },
    {
      tag: [tags.number, tags.integer, tags.float, tags.bool, tags.null, tags.atom],
      color: palette.number,
    },
    {
      tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
      color: palette.comment,
      fontStyle: 'italic',
    },
    {
      tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
      color: palette.function,
    },
    {
      tag: tags.special(tags.definition(tags.variableName)),
      color: palette.frameworkDefinition,
    },
    {
      tag: [
        tags.className,
        tags.typeName,
        tags.tagName,
        tags.namespace,
        tags.definition(tags.typeName),
      ],
      color: palette.type,
    },
    {
      tag: [tags.propertyName, tags.attributeName],
      color: palette.property,
    },
    {
      tag: tags.monospace,
      color: palette.monospace,
    },
    {
      tag: [tags.variableName, tags.name],
      color: palette.variable,
    },
    ...(csharp
      ? [
          {
            tag: [tags.special(tags.variableName), tags.labelName],
            color: palette.parameter,
          },
          { tag: tags.standard(tags.typeName), color: palette.keyword },
          { tag: tags.function(tags.className), color: palette.function },
        ]
      : []),
    {
      tag: [tags.meta, tags.annotation, tags.processingInstruction, tags.macroName],
      color: palette.decorator,
    },
    {
      tag: [tags.heading, tags.strong],
      color: palette.heading,
      fontWeight: '600',
    },
    {
      tag: [tags.link, tags.url],
      color: palette.link,
      textDecoration: 'underline',
    },
    {
      tag: tags.invalid,
      color: palette.invalid,
      textDecoration: `underline wavy ${palette.invalid}`,
    },
  ]
}

export const workbenchCodeMirrorRiderTheme: Extension = syntaxHighlighting(
  createWorkbenchHighlightStyle('light-modern')
)

const workbenchCodeMirrorWarmPaperTheme: Extension = syntaxHighlighting(
  createWorkbenchHighlightStyle('warm-paper')
)

const workbenchCodeMirrorDarculaTheme: Extension = syntaxHighlighting(
  createWorkbenchHighlightStyle('dark-modern')
)

const workbenchCodeMirrorMidnightBlueTheme: Extension = syntaxHighlighting(
  createWorkbenchHighlightStyle('midnight-blue')
)

const deferredSyntaxThemes: Record<WorkbenchThemeId, Extension> = {
  'light-modern': createWorkbenchSyntaxPresentation(createWorkbenchHighlightStyle('light-modern')),
  'warm-paper': createWorkbenchSyntaxPresentation(createWorkbenchHighlightStyle('warm-paper')),
  'dark-modern': createWorkbenchSyntaxPresentation(createWorkbenchHighlightStyle('dark-modern')),
  'midnight-blue': createWorkbenchSyntaxPresentation(
    createWorkbenchHighlightStyle('midnight-blue')
  ),
}

/** 只把编辑器当前主题的色值传给样式表。 */
export function getWorkbenchCodeTokenCssVariables(
  theme: WorkbenchThemeId,
  csharp = false
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(getWorkbenchCodeTokenPalette(theme, csharp)).map(([role, color]) => [
      `--workbench-code-token-${role}`,
      color,
    ])
  )
}

export function getWorkbenchCodeMirrorLintTheme(theme: WorkbenchThemeId): Extension {
  const dark = isWorkbenchDarkTheme(theme)
  return [
    EditorView.editorAttributes.of({
      class: dark ? 'cm-workbench-lint cm-workbench-lint-dark' : 'cm-workbench-lint',
    }),
    EditorView.darkTheme.of(dark),
  ]
}

const csharpSyntaxThemes = new Map<WorkbenchThemeId, Extension>()

export function getWorkbenchCodeMirrorTheme(
  theme: WorkbenchThemeId,
  deferTyping = false,
  csharp = false
): Extension {
  if (csharp) {
    const cached = csharpSyntaxThemes.get(theme)
    if (cached) return cached
    const extension = syntaxHighlighting(createWorkbenchHighlightStyle(theme, true))
    csharpSyntaxThemes.set(theme, extension)
    return extension
  }
  if (deferTyping) return deferredSyntaxThemes[theme]
  switch (theme) {
    case 'warm-paper':
      return workbenchCodeMirrorWarmPaperTheme
    case 'midnight-blue':
      return workbenchCodeMirrorMidnightBlueTheme
    case 'dark-modern':
      return workbenchCodeMirrorDarculaTheme
    default:
      return workbenchCodeMirrorRiderTheme
  }
}
