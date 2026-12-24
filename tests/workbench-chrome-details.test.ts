import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, test } from 'bun:test'
import type { BrowserWindow } from 'electron'

import { observeWindowFullScreen } from '../src/renderer/src/hooks/useWorkbenchWindowFullScreen'
import createConfig from '../electron.vite.config'
import {
  installWorkbenchWindowState,
  readWorkbenchWindowState,
} from '../src/main/projects/WorkbenchWindowState'
import { WorkbenchWindowStateChannels } from '../src/shared/workbenchWindowState'

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), 'utf8').replaceAll('\r\n', '\n')
}

function listSourceFiles(relativeDirectory: string): string[] {
  const root = path.resolve(process.cwd(), relativeDirectory)
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((entry) => /\.(?:ts|tsx)$/u.test(entry))
    .map((entry) => path.join(relativeDirectory, entry))
}

/** 选择器恰好以 `selector {` 开头的那条顶层规则（含规则体）；找不到时为空串。 */
function ruleBody(styles: string, selector: string): string {
  const escaped = selector.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return styles.match(new RegExp(`\\n${escaped} \\{[^}]*\\}`, 'u'))?.[0] ?? ''
}

class FakeWorkbenchWindow extends EventEmitter {
  public fullScreen = false
  public destroyed = false
  public readonly sent: Array<{ channel: string; payload: unknown }> = []
  public readonly webContents = {
    send: (channel: string, payload: unknown): void => {
      this.sent.push({ channel, payload })
    },
  }

  public isFullScreen(): boolean {
    return this.fullScreen
  }

  public isDestroyed(): boolean {
    return this.destroyed
  }
}

void describe('Workbench window and chat chrome details', () => {
  void test('shares page classes while keeping component modules isolated in the styles directory', async () => {
    assert.equal(typeof createConfig, 'function')
    assert(typeof createConfig === 'function')
    const config = await createConfig({ command: 'build', mode: 'production' })
    const modules = config.renderer?.css?.modules
    assert(modules && typeof modules.generateScopedName === 'function')
    const generateScopedName = modules.generateScopedName
    const scopedName = (file: string): string => generateScopedName('root', path.resolve(file), '')

    assert.equal(scopedName('src/renderer/src/styles/01-shell.module.css'), 'wb_root')
    assert.equal(scopedName('src/renderer/src/styles/15-overrides.module.css'), 'wb_root')
    assert.equal(
      scopedName('src/renderer/src/styles/standaloneWorkbenchChat.module.css'),
      'wb_root'
    )
    const debug = scopedName('src/renderer/src/styles/WorkbenchDebugPanel.module.css')
    assert.notEqual(debug, 'wb_root')
    const gauge = path.resolve(
      'node_modules/@velaros-ai/ui/dist/conversation/status/ChatContextUsageGauge.module.css'
    )
    for (const name of ['iconRing', 'iconOnly']) {
      const actual = generateScopedName(name, gauge, '')
      assert.ok(actual.endsWith('_' + name))
      assert.notEqual(actual, generateScopedName(name, path.resolve('other.module.css'), ''))
    }
    assert.notEqual(
      debug,
      scopedName('src/renderer/src/styles/WorkbenchRunConfigurationsDialog.module.css')
    )
    assert.notEqual(debug, scopedName('node_modules/@velaros-ai/ui/WorkbenchDebugPanel.module.css'))
    assert.equal(debug, scopedName('src/renderer/src/styles/WorkbenchDebugPanel.module.css?direct'))
  })

  void test('tells each window whether it is full screen so the title row drops the traffic-light inset', () => {
    const window = new FakeWorkbenchWindow()
    installWorkbenchWindowState(window as unknown as BrowserWindow)

    window.fullScreen = true
    window.emit('enter-full-screen')
    window.fullScreen = false
    window.emit('leave-full-screen')
    window.destroyed = true
    window.emit('enter-full-screen')

    assert.deepEqual(window.sent, [
      { channel: WorkbenchWindowStateChannels.changed, payload: { fullScreen: true } },
      { channel: WorkbenchWindowStateChannels.changed, payload: { fullScreen: false } },
    ])
    assert.deepEqual(readWorkbenchWindowState(null), { fullScreen: false })
    assert.deepEqual(
      readWorkbenchWindowState({ isDestroyed: () => false, isFullScreen: () => true }),
      { fullScreen: true }
    )

    const main = readSource('src/main/index.ts')
    const ipc = readSource('src/main/projects/WorkbenchWindowStateIpc.ts')
    const preload = readSource('src/preload/index.ts')
    const presentation = readSource('src/renderer/src/app/StandaloneWorkbenchPagePresentation.tsx')
    const shellStyles = readSource('src/renderer/src/styles/01-shell.module.css')

    assert.match(
      main,
      /installWorkbenchEditorZoom\(window\)\n\s*installWorkbenchWindowState\(window\)/u
    )
    assert.match(main, /registerWorkbenchWindowStateIpc\(\s*nativeAppearance,/u)
    assert.match(
      ipc,
      /ipcMain\.handle\(WorkbenchWindowStateChannels\.getState[\s\S]*BrowserWindow\.fromWebContents\(event\.sender\)/u
    )
    assert.match(preload, /exposeInMainWorld\('velarosWorkbenchWindowState', windowStateBridge\)/u)
    assert.match(presentation, /const windowFullScreen = useWorkbenchWindowFullScreen\(\)/u)
    assert.match(presentation, /data-mac-title-inset=\{macTitleInset && !windowFullScreen\}/u)
    assert.match(
      shellStyles,
      /\[data-mac-title-inset=["']true["']\]\s+\.workbenchSettingsHeader\s*\{\s*padding-left: 76px;/u
    )
    assert.match(
      shellStyles,
      /\[data-mac-title-inset=["']true["']\]:not\(\[data-workbench-titlebar\]\)\s+\.leftToolRailColumn\s*\{\s*padding-top: 36px;/u
    )
    assert.match(
      shellStyles,
      /\[data-workbench-titlebar="workspace"\]\[data-mac-title-inset="true"\]\s+\.workspaceProjectToolbar\s*\{\s*padding-left: 76px;/u
    )
  })

  for (const scenario of ['initial', 'pushed', 'unmounted'])
    void test('window state delivery: ' + scenario, async () => {
      const changes: boolean[] = []
      let subscriber: ((state: { fullScreen: boolean }) => void) | undefined
      let complete!: (state: { fullScreen: boolean }) => void
      let unsubscribed = false
      const stop = observeWindowFullScreen(
        {
          onChanged(listener) {
            subscriber = listener
            return () => {
              unsubscribed = true
            }
          },
          getState() {
            assert.ok(subscriber)
            return new Promise((resolve) => {
              complete = resolve
            })
          },
        },
        (value) => changes.push(value)
      )
      if (scenario === 'pushed') subscriber!({ fullScreen: true })
      if (scenario === 'unmounted') stop()
      complete({ fullScreen: false })
      await Promise.resolve()
      if (scenario !== 'unmounted') stop()
      subscriber!({ fullScreen: false })
      assert.equal(unsubscribed, true)
      assert.deepEqual(
        changes,
        scenario === 'initial' ? [false] : scenario === 'pushed' ? [true] : []
      )
    })

  void test('pushes full-screen changes to the window that changed, one window at a time', () => {
    const first = new FakeWorkbenchWindow()
    const second = new FakeWorkbenchWindow()
    installWorkbenchWindowState(first as unknown as BrowserWindow)
    installWorkbenchWindowState(second as unknown as BrowserWindow)

    second.fullScreen = true
    second.emit('enter-full-screen')

    assert.deepEqual(first.sent, [])
    assert.deepEqual(second.sent, [
      { channel: WorkbenchWindowStateChannels.changed, payload: { fullScreen: true } },
    ])

    // 项目窗口装配全屏推送；设置使用系统原生标题栏的独立窗口。
    // 网上查资料与 Agent 浏览器的后台页从不显示，不需要全屏推送。
    const windowFactories = listSourceFiles('src/main').filter((file) =>
      /new BrowserWindow\(/u.test(readSource(file))
    )
    const hiddenPages = [path.join('src/main', 'browser', 'WorkbenchBrowserBackgroundPages.ts')]
    assert.deepEqual(
      windowFactories.sort(),
      [...hiddenPages, path.join('src/main', 'index.ts')].sort()
    )
    for (const file of hiddenPages) assert.match(readSource(file), /show: false,/u, file)
    assert.equal(readSource('src/main/index.ts').match(/new BrowserWindow\(/gu)?.length, 2)
    assert.match(
      readSource('src/main/index.ts'),
      /\.\.\.nativeAppearance!\.frameOptions\(process\.platform, kind === 'standard'\)/u
    )
    assert.match(readSource('src/main/index.ts'), /installWorkbenchWindowState\(settings\)/u)
  })

  void test('uses native settings and history windows', () => {
    const presentation = readSource('src/renderer/src/app/StandaloneWorkbenchPagePresentation.tsx')
    const settingsDialog = readSource(
      'src/renderer/src/components/settings/WorkbenchSettingsDialog.tsx'
    )
    const settingsStyles = readSource('src/renderer/src/styles/14-settings.module.css')
    const editorPanel = readSource('src/renderer/src/components/editor/EditorPanel.tsx')
    const historyView = readSource('src/renderer/src/components/editor/FileHistoryView.tsx')
    const historyStyles = readSource('src/renderer/src/styles/10-history.module.css')

    assert.doesNotMatch(presentation, /LazyWorkbenchSettingsDialog/u)
    assert.doesNotMatch(settingsDialog, /workbenchSettingsHeader|workbenchSettingsCloseButton/u)
    assert.doesNotMatch(settingsDialog, /createPortal/u)
    assert.match(
      readSource('src/main/index.ts'),
      /\.\.\.nativeAppearance!\.frameOptions\(process\.platform, kind === 'standard'\)/u
    )
    assert.match(readSource('src/main/index.ts'), /registerCaptionWindow\(settings\)/u)
    assert.match(
      readSource('src/renderer/src/app/StandaloneWorkbenchSettingsWindow.tsx'),
      /WorkbenchSettingsDialog/u
    )
    assert.doesNotMatch(settingsStyles, /-webkit-app-region: drag/u)

    // 文件历史使用独立原生窗口；内容头部不重复实现窗口关闭与拖拽区。
    assert.doesNotMatch(editorPanel, /<FileHistoryView|fileHistoryMode/u)
    assert.match(editorPanel, /onOpenFileHistory\(selectedFile\.path, mode\)/u)
    assert.match(
      readSource('src/renderer/src/hooks/useWorkbenchEditorController.ts'),
      /velarosWorkbenchHistoryWindow\s*\.open/u
    )
    assert.match(
      readSource('src/renderer/src/app/StandaloneWorkbenchHistoryWindow.tsx'),
      /<FileHistoryView/u
    )
    assert.match(historyView, /<header className=\{styles\.fileHistoryHeader\}>/u)
    assert.doesNotMatch(historyStyles, /78px|-webkit-app-region/u)
  })

  void test('shares the Light tab row with macOS title controls when windowed', () => {
    const main = readSource('src/main/index.ts')
    const light = readSource('src/renderer/src/app/StandaloneWorkbenchLightWindow.tsx')
    const styles = readSource('src/renderer/src/styles/01-shell.module.css')
    assert.match(main, /createLightWindow:[\s\S]+?createAuxiliaryWindow\([\s\S]+?,\s+'light'\s*\)/u)
    assert.match(light, /data-mac-title-inset=\{mac && !fullScreen\}/u)
    assert.match(
      styles,
      /\[data-workbench-titlebar="light"\]\[data-mac-title-inset="true"\] > \.editorTabBar \{\s+padding-left: 76px;/u
    )
  })

  void test('loads the shared UI stylesheets before every app module', () => {
    const entry = readSource('src/renderer/src/main.tsx')
    const globalStyles = readSource('src/renderer/src/styles/globalStyles.ts')

    // 产物里样式按模块求值顺序拼接：全局样式表必须是入口的第一个导入，产品样式才排在共享原语之后。
    const firstImport = entry.split('\n').find((line) => line.startsWith('import '))
    assert.equal(firstImport, "import './styles/globalStyles'")
    assert.deepEqual(
      [...globalStyles.matchAll(/^import '([^']+)'$/gmu)].map((match) => match[1]),
      [
        '@velaros-ai/ui/styles/tokens/design-tokens.css',
        '@velaros-ai/ui/styles/components/index.css',
        '@velaros-ai/ui/styles/components/product.css',
        './index.css',
      ]
    )
    // 顺序只有一个主人：别处再引一次共享全局样式，就可能把它们重新排到应用模块后面。
    const otherOwners = listSourceFiles('src/renderer').filter(
      (file) =>
        !file.endsWith('globalStyles.ts') && /['"]@velaros-ai\/ui\/styles\//u.test(readSource(file))
    )
    assert.deepEqual(otherOwners, [])
  })

  void test('keeps the shared focus ring and the conversation rhythm the Workbench has always shown', () => {
    const settingsStyles = readSource('src/renderer/src/styles/14-settings.module.css')
    const overrides = readSource('src/renderer/src/styles/15-overrides.module.css')
    const chatStyles = readSource('src/renderer/src/styles/04-insight-chat.module.css')
    const bubble = readSource(
      'node_modules/@velaros-ai/ui/dist/conversation/blocks/MessageBubble.module.css'
    )
    const pane = readSource(
      'node_modules/@velaros-ai/ui/dist/conversation/shell/ChatConversationPane.module.css'
    )

    // 按钮去阴影仍是两个类的分量（发送按钮有内容时的投影照旧压住），只给原语同分量的聚焦环与分段控件选中项的
    // 悬停投影让路；标签 / 面板里两个类的那组也不压阴影，带子选择器或元素名、特异性更高的那组一直连聚焦环一起
    // 压掉，保持原样。
    assert.match(
      settingsStyles,
      /\.root\s+\[data-slot=["']button["']\]\s*\{\s*transform: none;\s*\}/u
    )
    assert.match(
      settingsStyles,
      /\.root\s+:global\(\s*\[data-slot=["']button["']\]:where\(:not\(:focus-visible,\s*\.velar-segmented-control-active:hover\)\)\s*\)\s*\{\s*box-shadow: none;\s*\}/u
    )
    const primitives = 'node_modules/@velaros-ai/ui/dist/styles/components/primitives'
    assert.match(
      readSource(`${primitives}/button.css`),
      /\n\.velar-button:focus-visible \{\n\s*box-shadow:/u
    )
    assert.match(
      readSource(`${primitives}/segmented-control.css`),
      /\.velar-segmented-control-active:hover \{[^}]*box-shadow:/u
    )
    assert.doesNotMatch(
      ruleBody(overrides, '.workbenchShell .workbenchContextMenuItem'),
      /box-shadow/u
    )
    assert.match(
      ruleBody(overrides, '.workbenchShell .editorTabContextMenu button'),
      /box-shadow: none;/u
    )
    // 共享包这两条规则还在，Workbench 的钉住才有意义；共享包改了取值就该回来重新定夺。
    assert.match(
      bubble,
      /\n\.textContent \{[^}]*line-height: calc\(var\(--spacing, 0\.25rem\) \* 6\);/u
    )
    assert.match(
      pane,
      /\n\.messageListInnerSide \{[^}]*gap: (?:calc\(var\(--spacing, 0\.25rem\) \* 3\)|var\(--chat-message-gap, var\(--ui-space-3\)\));/u
    )
    assert.match(
      chatStyles,
      /\.workbenchChatBody\s+:global\(\.velar-paragraph\)\[class\*=["']_textContent["']\]\s*\{\s*line-height: var\(--ui-line-default\);/u
    )
    assert.match(
      chatStyles,
      /\.workbenchChatBody\s+:global\(\.velar-stack-gap-lg\)\[class\*=["']_messageListInnerSide["']\]\s*\{\s*gap: var\(--ui-space-4\);/u
    )
  })

  void test('places settings above chat and run in the right tool rail without a separate top bar', () => {
    const topStyles = readSource('src/renderer/src/styles/02-chrome-top.module.css')
    const layoutStyles = readSource('src/renderer/src/styles/03-layout.module.css')
    const presentation = readSource('src/renderer/src/app/StandaloneWorkbenchPagePresentation.tsx')

    assert.doesNotMatch(presentation, /ideUnifiedTopBar/u)
    assert.doesNotMatch(topStyles, /ideUnifiedTopBar/u)
    assert.match(
      presentation,
      /className=\{styles\.rightToolWindowGroup\}>\s*<WorkbenchSettingsAction[\s\S]*?<WorkbenchAgentRail[\s\S]*?<WorkbenchTopTrailing \{\.\.\.editorChrome\} \/>/u
    )
    // 按钮共用工具条中线和 icon-sm 尺寸；设置不显示悬停气泡。
    const toolbar = readSource('src/renderer/src/components/chrome/TopToolbar.tsx')
    assert.match(
      toolbar,
      /function WorkbenchRunAction[\s\S]*<IconButton\n\s*variant="ghost"\n\s*size="icon-sm"/u
    )
    assert.doesNotMatch(toolbar, /BugIcon|debugConfiguration\(/u)
    assert.match(toolbar, /aria-label=\{settingsLabel\}[\s\S]*<WorkbenchRunAction/u)
    assert.match(toolbar, /className=\{styles\.topRunButton\}\n\s*tooltipSide="left"/u)
    assert.doesNotMatch(topStyles, /\.topToolbarIconButton/u)
    // 运行按钮只染色（绿、悬停淡绿底、禁用灰），边长与圆角照旧归 icon-sm。
    assert.deepEqual(
      [...topStyles.matchAll(/\n(\.topRunButton[^{]*) \{/gu)].map((match) => match[1]),
      ['.topRunButton', '.topRunButton:hover:not(:disabled)', '.topRunButton:disabled']
    )
    assert.match(topStyles, /\n\.topRunButton \{\n\s*color: var\(--status-green\);\n\}/u)
    assert.match(layoutStyles, /\.rightToolStrip \{\n\s*@apply [^;]*\bitems-center\b/u)
    assert.match(
      layoutStyles,
      /\.rightToolRail \{[^}]*width: var\(--workbench-right-rail-width\);/u
    )
  })

  void test('keeps only the progress ring on the composer context gauge', () => {
    const indicator = readSource(
      'src/renderer/src/runtime/conversation/WorkbenchContextUsageIndicator.tsx'
    )
    const styles = readSource('src/renderer/src/styles/WorkbenchContextUsageIndicator.module.css')
    const sharedGauge = readSource(
      'node_modules/@velaros-ai/ui/dist/conversation/status/ChatContextUsageGauge.module.css'
    )

    assert.match(indicator, /<span className=\{styles\.gauge\}>\s*<ChatContextUsageGauge/u)
    assert.match(styles, /\.gauge \{\n\s*display: contents;/u)
    assert.match(styles, /\.gauge\s+\[class\*=["']_iconRing["']\]\s*\{\s*box-shadow: none;/u)
    assert.match(
      styles,
      /\.gauge\s+\[class\*=["']_iconOnly["']\]\s*\{\s*border-color: transparent;/u
    )
    // 覆写要命中的那圈描边确实还画在共享包的 `.iconRing` 上，类名保留本地名后缀。
    // 规则体里嵌着 @supports 块：只在顶层右花括号（行首的 `}`）之前找。
    assert.match(sharedGauge, /\n\.iconRing \{(?:(?!\n\}).)*?box-shadow: inset 0 0 0 1px/su)
  })

  void test('colors the run totals like the file rows and keeps the changed-file rows compact', () => {
    const styles = readSource('src/renderer/src/styles/WorkbenchRunChangesCard.module.css')
    const card = readSource('src/renderer/src/runtime/conversation/WorkbenchRunChangesCard.tsx')
    const sharedList = readSource(
      'node_modules/@velaros-ai/ui/dist/conversation/cards/FileChangeSummaryList.module.css'
    )

    // 合计是共享 Text 原语，默认色阶自带正文色；全局样式表先加载，单类就压得住，颜色与文件行统计同一对令牌。
    assert.match(card, /<Text className=\{styles\.added\}>/u)
    assert.match(styles, /\n\.added \{\n\s*color: var\(--status-green\);/u)
    assert.match(styles, /\n\.removed \{\n\s*color: var\(--status-red\);/u)
    assert.doesNotMatch(styles, /\.(added|removed|reviewButton)\.\1/u)
    assert.match(sharedList, /\n\.added \{\n\s*color: var\(--status-green\);/u)
    assert.match(sharedList, /\n\.removed \{\n\s*color: var\(--status-red\);/u)
    // 行收到 30px：上下 4px + 22px 的箭头按钮；箭头按钮的 22px 由共享列表自己的 `.fileExpandButton` 给出，
    // 与它那条 22px 网格列同宽，卡片不再另外钉尺寸。
    assert.match(
      styles,
      /\.root\s+\[class\*=["']_fileButton["']\]\s*\{\s*min-height: 30px;\s*padding-block: 4px;/u
    )
    assert.doesNotMatch(styles, /_fileExpandButton/u)
    assert.match(
      sharedList,
      /\.fileButton \{[^}]*grid-template-columns: minmax\(0, 1fr\) auto auto 22px;/u
    )
    assert.match(sharedList, /\n\.fileExpandButton \{[^}]*width: 22px;\n\s*height: 22px;/u)
  })
})
