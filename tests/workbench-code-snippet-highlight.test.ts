import { describe, expect, test } from 'bun:test'

import { getWorkbenchCodeTokenPalette } from '../src/renderer/src/models/editor/workbenchCodeMirrorTheme'
import {
  highlightWorkbenchCodeSnippet,
  highlightWorkbenchTooltipCode,
} from '../src/renderer/src/models/editor/workbenchCodeSnippetHighlight'

describe('search result code snippets', () => {
  test('are coloured with the editor palette for the file language', () => {
    const palette = getWorkbenchCodeTokenPalette('light-modern')
    const tokens = highlightWorkbenchCodeSnippet({
      path: 'src/index.ts',
      text: "const name = 'calc'",
      theme: 'light-modern',
    })
    expect(tokens.map((token) => token.text).join('')).toBe("const name = 'calc'")
    expect(tokens.find((token) => token.text === 'const')?.style?.color).toBe(palette.keyword)
    expect(tokens.find((token) => token.text === "'calc'")?.style?.color).toBe(palette.string)
  })

  test('mark every case-insensitive occurrence of the query without changing colours', () => {
    const tokens = highlightWorkbenchCodeSnippet({
      path: 'src/index.ts',
      text: 'const calc = new Calculator()',
      theme: 'light-modern',
      query: 'calc',
    })
    expect(tokens.filter((token) => token.match).map((token) => token.text)).toEqual([
      'calc',
      'Calc',
    ])
    const rest = tokens.find((token) => token.text === 'ulator')
    const marked = tokens.find((token) => token.text === 'Calc')
    expect(rest?.style?.color).toBe(marked?.style?.color)
  })

  test('keep the truncation dots plain and fall back to plain text for unknown languages', () => {
    const truncated = highlightWorkbenchCodeSnippet({
      path: 'src/index.ts',
      text: '...return total...',
      theme: 'dark-modern',
    })
    expect(truncated[0]).toEqual({ text: '...' })
    expect(truncated.at(-1)).toEqual({ text: '...' })
    expect(
      highlightWorkbenchCodeSnippet({
        path: 'notes.unknown',
        text: 'plain words',
        theme: 'light-modern',
      })
    ).toEqual([{ text: 'plain words' }])
  })

  test('keep special filenames separate from ordinary suffixes in both cache orders', () => {
    const first = 'name = "first"'
    const second = 'name = "second"'
    const render = (path: string, text: string) =>
      highlightWorkbenchCodeSnippet({ path, text, theme: 'light-modern' })

    const tomlFirst = render('control.toml', first)
    const tomlSecond = render('control.toml', second)
    expect(tomlFirst.some((token) => !!token.style)).toBe(true)
    expect(render('ordinary.lock', first)).toEqual([{ text: first }])
    // 相同正文经过 snippet 缓存，不同正文经过 parser 缓存。
    expect(render('Cargo.lock', first)).toEqual(tomlFirst)
    expect(render('Cargo.lock', second)).toEqual(tomlSecond)

    const propertiesFirst = render('.env', first)
    expect(propertiesFirst.some((token) => !!token.style)).toBe(true)
    expect(render('.env.local', first)).toEqual(propertiesFirst)
    expect(render('ordinary.local', first)).toEqual([{ text: first }])
    expect(render('ordinary.local', second)).toEqual([{ text: second }])
  })
})

test('uses the editor palette for types and uppercase parameter names in C# hover signatures', () => {
  const theme = 'light-modern'
  const text =
    'Texture2D Container.Load<T>(int Width,\n    ref Texture2D texture, string Name = "x")'
  const palette = getWorkbenchCodeTokenPalette(theme, true)
  const tokens = highlightWorkbenchTooltipCode(text, 'csharp', theme, true)
  const color = (word: string) => tokens.find((token) => token.text === word)?.style?.color
  expect(tokens.map((token) => token.text).join('')).toBe(text)
  expect(color('Texture2D')).toBe(palette.type)
  expect(color('ref')).toBe(palette.keyword)
  expect(color('Width')).toBe(palette.parameter)
  expect(color('Name')).toBe(palette.parameter)
  expect(color('"x"')).toBe(palette.string)
})

test.each([
  ['light-modern', '#0f54d6', '#00855f', '#6b2fba', '#8c6c41'],
  ['warm-paper', '#1b51bd', '#08734f', '#6735a5', '#805d36'],
  ['dark-modern', '#6c95eb', '#39cc9b', '#c191ff', '#c9a26d'],
  ['midnight-blue', '#87a7f2', '#51d1a5', '#cba4ff', '#d7ad79'],
] as const)(
  'applies the C# palette in %s to code previews and signatures',
  (theme, keyword, method, type, string) => {
    const snippets = highlightWorkbenchCodeSnippet({
      path: 'Example.cs',
      text: 'class Example {}',
      theme,
    })
    expect(snippets.find((token) => token.text === 'class')?.style?.color).toBe(keyword)
    expect(snippets.find((token) => token.text === 'Example')?.style?.color).toBe(type)

    const signature = highlightWorkbenchTooltipCode(
      'string Lookup(bool required = true, string name = "x")',
      'csharp',
      theme,
      true
    )
    expect(signature.find((token) => token.text === 'Lookup')?.style?.color).toBe(method)
    expect(signature.find((token) => token.text === 'true')?.style?.color).toBe(keyword)
    expect(signature.find((token) => token.text === '"x"')?.style?.color).toBe(string)
  }
)
