import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'bun:test'
import { Streamdown } from 'streamdown'

import {
  STREAMDOWN_MARKDOWN_LINK_SAFETY,
  STREAMDOWN_MARKDOWN_REHYPE_PLUGINS,
  transformMessageMarkdownUrl,
} from '@velaros-ai/ui/conversation/markdown/streamdownMarkdown.config'

import {
  rehypeWorkbenchChatFileLinks,
  WorkbenchChatFileLinkTag,
} from '../src/renderer/src/models/chat/workbenchChatMessageFileLinks'

function renderMarkdown(markdown: string): string {
  return renderToStaticMarkup(
    createElement(Streamdown, {
      children: markdown,
      mode: 'static',
      linkSafety: STREAMDOWN_MARKDOWN_LINK_SAFETY,
      rehypePlugins: [
        ...STREAMDOWN_MARKDOWN_REHYPE_PLUGINS.slice(0, -1),
        rehypeWorkbenchChatFileLinks,
        ...STREAMDOWN_MARKDOWN_REHYPE_PLUGINS.slice(-1),
      ],
      urlTransform: transformMessageMarkdownUrl,
      components: {
        [WorkbenchChatFileLinkTag]: (props: Record<string, unknown>) =>
          createElement('button', {
            'data-path': props['data-path'],
            'data-line': props['data-line'],
            'data-column': props['data-column'],
          }),
      },
    })
  )
}

describe('chat message file locations', () => {
  test('finds the project paths in the example and preserves punctuation', () => {
    const markup = renderMarkdown(
      '第一步可以直接从 Game/Survivalcraft/Content/Assets/CraftingRecipes.xml 和 ' +
        'Game/Survivalcraft/Managers/CraftingRecipesManager.cs:18 看起；资源覆盖则看 ' +
        'Game/Survivalcraft/Managers/ContentManager.cs:133。'
    )
    expect(markup).toContain('data-path="Game/Survivalcraft/Content/Assets/CraftingRecipes.xml"')
    expect(markup).toContain(
      'data-path="Game/Survivalcraft/Managers/CraftingRecipesManager.cs" data-line="18"'
    )
    expect(markup).toContain(
      'data-path="Game/Survivalcraft/Managers/ContentManager.cs" data-line="133"'
    )
    expect(markup).toContain('</button>。')
  })

  test('finds inline code and Markdown links, including Windows paths and columns', () => {
    const markup = renderMarkdown(
      '`src/styles.css`:12:4 和 [入口](src/main.ts#L36C2) 和 ' +
        '[资源](file:///D:/Project/My%20Files/Assets.xml:18) 和 ' +
        '[配置](<D:/Project/My Files/Config.xml:44:2>)'
    )
    expect(markup).toContain('data-path="src/styles.css" data-line="12" data-column="4"')
    expect(markup).toContain('data-path="src/main.ts" data-line="36" data-column="2"')
    expect(markup).toContain('data-path="D:/Project/My Files/Assets.xml" data-line="18"')
    expect(markup).toContain(
      'data-path="D:/Project/My Files/Config.xml" data-line="44" data-column="2"'
    )
  })

  test('keeps fenced code, ordinary expressions and web link labels as written', () => {
    const markup = renderMarkdown(
      '[src/web.ts:9](https://example.com/src/web.ts) and `Object.keys`.\n\n```text\nsrc/example.ts:12\n```'
    )
    expect(markup).not.toContain('data-path=')
    expect(markup).toContain('https://example.com/src/web.ts')
    expect(markup).toContain('Object.keys')
    expect(markup).toContain('src/example.ts:12')
  })
})
