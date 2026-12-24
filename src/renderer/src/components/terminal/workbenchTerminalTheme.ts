import type { ITheme } from '@xterm/xterm'

import {
  terminalColorReader,
  terminalFontFamily,
  terminalPalette,
} from '@velaros-ai/ui/conversation/stream'

export function buildWorkbenchTerminalTheme(element: HTMLElement): ITheme {
  const variable = terminalColorReader(element)
  const background = variable('--workbench-surface', '#1f1f1f')
  const foreground = variable('--foreground', '#d8dee9')
  const black = variable('--workbench-terminal-ansi-black', '#202124')
  const red = variable('--workbench-terminal-ansi-red', '#bc3f3c')
  const green = variable('--workbench-terminal-ansi-green', '#067d17')
  const yellow = variable('--workbench-terminal-ansi-yellow', '#a04b00')
  const blue = variable('--workbench-terminal-ansi-blue', '#2456b3')
  const magenta = variable('--workbench-terminal-ansi-magenta', '#a31574')
  const cyan = variable('--workbench-terminal-ansi-cyan', '#007f73')
  const white = variable('--workbench-terminal-ansi-white', '#5c6b82')
  const brightBlack = variable('--workbench-terminal-ansi-bright-black', black)

  return terminalPalette(
    {
      background,
      foreground,
      red,
      green,
      yellow,
      blue,
      magenta,
      cyan,
      black,
      white,
      brightBlack,
    },
    0.4
  )
}

export function readWorkbenchTerminalFontFamily(element: HTMLElement): string {
  return terminalFontFamily(element, 'ui-monospace, "SF Mono", Menlo, Consolas, monospace')
}

/**
 * 查找匹配的底色，与编辑器同一对变量。xterm 的装饰只认不透明的 `#rrggbb`，半透明的颜色先叠到终端底色上。
 */
export function resolveWorkbenchTerminalFindColors(element: HTMLElement): {
  match: string
  activeMatch: string
} {
  const variable = terminalColorReader(element)
  const background = variable('--workbench-surface', '#1f1f1f')
  const color = (name: string, fallback: string): string =>
    flattenColor(variable(name, '#e5c07b', fallback), background)
  return {
    match: color('--workbench-editor-find-match', 'rgba(234, 179, 8, 0.26)'),
    activeMatch: color('--workbench-editor-find-match-active', 'rgba(249, 115, 22, 0.42)'),
  }
}

/** `#rrggbbaa` 按透明度叠到不透明的底色上，得到 `#rrggbb`。 */
function flattenColor(color: string, background: string): string {
  if (color.length !== 9) return color.slice(0, 7)
  const alpha = Number.parseInt(color.slice(7, 9), 16) / 255
  const channel = (hex: string, offset: number): number =>
    Number.parseInt(hex.slice(offset, offset + 2), 16)
  return `#${[1, 3, 5]
    .map((offset) =>
      Math.round(channel(color, offset) * alpha + channel(background, offset) * (1 - alpha))
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`
}
