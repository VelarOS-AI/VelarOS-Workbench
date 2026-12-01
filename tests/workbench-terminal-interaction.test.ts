import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { chromium } from '@playwright/test'
import { afterAll, test } from 'bun:test'
import { build, stop } from 'esbuild'

// Reap the shared compiler service before the isolated test process exits.
afterAll(() => stop())

test('terminal selection copies, output clicks do not interrupt, and input clicks do', async () => {
  const bundle = await build({
    stdin: {
      contents: `import { acquireWorkbenchTerminal, fitWorkbenchTerminal, mountWorkbenchTerminal } from './src/renderer/src/components/terminal/workbenchTerminalInstances';
        window.sent = [];
        const instance = acquireWorkbenchTerminal('test', { onData: data => window.sent.push(data), onOpenLink() {} }, {fontFamily:'monospace',cwd:'.'});
        mountWorkbenchTerminal('test', document.querySelector('#terminal'));
        window.term = instance.terminal;
        window.fitTerminal = () => fitWorkbenchTerminal(instance);`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    loader: { '.css': 'empty' },
    tsconfig: path.resolve('tsconfig.json'),
  })
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    await page.setContent(
      '<div id="terminal" class="terminalViewHost" style="width:800px;height:400px"></div>'
    )
    await page.addStyleTag({
      content: await readFile('node_modules/@xterm/xterm/css/xterm.css', 'utf8'),
    })
    const styles = await readFile('src/renderer/src/styles/12-actions-terminal.module.css', 'utf8')
    const scrollbarStyles = styles
      .slice(styles.indexOf('/* xterm 6'), styles.indexOf('/* xterm 自带'))
      .replace(/:global\(([^)]+)\)/gu, '$1')
    await page.addStyleTag({ content: scrollbarStyles })
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await page.evaluate(async () => {
      const w = window as any
      await new Promise<void>((resolve) => w.term.write('copy me\r\noutput\r\n> ', resolve))
      w.term.focus()
      w.term.select(0, 0, 7)
    })
    assert.deepEqual(
      await page.evaluate(() => {
        const w = window as any
        const terminal = w.term
        const container = document.querySelector<HTMLElement>('#terminal')!
        const render = terminal._core._renderService
        const clear = render.clear.bind(render)
        let blankFrames = 0
        render.clear = () => {
          blankFrames++
          clear()
        }
        const dimensions: number[] = []
        for (const height of [180, 360, 240, 400]) {
          container.style.height = `${height}px`
          w.fitTerminal()
          dimensions.push(terminal.rows)
        }
        return {
          blankFrames,
          resized: new Set(dimensions).size > 1,
          firstLine: terminal.buffer.active.getLine(0)?.translateToString(true),
        }
      }),
      { blankFrames: 0, resized: true, firstLine: 'copy me' }
    )
    await page.evaluate(() => {
      const terminal = (window as any).term
      terminal.focus()
      terminal.select(0, 0, 7)
    })
    await page.keyboard.press('Control+c')
    assert.deepEqual(await page.evaluate(() => (window as any).sent), [])
    // 浏览器 copy 事件必须仍由 xterm 写入文本，而不是发 ETX。
    assert.equal(
      await page.evaluate(() => {
        const clipboardData = new DataTransfer()
        document
          .querySelector('.xterm')!
          .dispatchEvent(
            new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true })
          )
        return clipboardData.getData('text/plain')
      }),
      'copy me'
    )
    await page.evaluate(() => (window as any).term.clearSelection())
    const rect = await page.locator('.xterm-screen').boundingBox()
    assert.ok(rect)
    const rows = await page.evaluate(() => (window as any).term.rows)
    await page.mouse.click(rect.x + 10, rect.y + rect.height / rows / 2)
    await page.keyboard.press('Control+c')
    assert.deepEqual(await page.evaluate(() => (window as any).sent), [])
    await page.mouse.click(rect.x + 150, rect.y + (rect.height / rows) * 3.5)
    await page.keyboard.press('Control+c')
    assert.deepEqual(await page.evaluate(() => (window as any).sent), ['\u0003'])
    await page.evaluate(async () => {
      const w = window as any
      await new Promise<void>((resolve) => w.term.write('\r\nline'.repeat(100), resolve))
      w.term.scrollToTop()
      w.sent = []
    })
    await page.keyboard.press('Control+c')
    assert.deepEqual(await page.evaluate(() => (window as any).sent), [])
    assert.equal(
      await page.locator('.scrollbar.vertical').evaluate((el) => el.getBoundingClientRect().width),
      6
    )
    assert.deepEqual(
      await page.locator('.scrollbar.vertical .slider').evaluate((el) => {
        const style = getComputedStyle(el)
        return [style.borderRadius, style.backgroundColor]
      }),
      ['999px', 'rgba(127, 127, 127, 0.16)']
    )
  } finally {
    await browser.close()
  }
}, 30_000)

test('a terminal has a steady cursor and a run console hides it until the run exits', async () => {
  const bundle = await build({
    stdin: {
      contents: `import { createElement } from 'react';
        import { createRoot } from 'react-dom/client';
        import { WorkbenchTerminalView } from './src/renderer/src/components/terminal/WorkbenchTerminalView';
        import { findWorkbenchTerminal } from './src/renderer/src/components/terminal/workbenchTerminalInstances';
        import { WorkbenchLocalizationProvider } from './src/renderer/src/i18n/WorkbenchLocalizationProvider';
        const localization = {locale:'en-US', t:key=>key, setLocale() {}};
        const root = createRoot(document.querySelector('#host'));
        window.renderTerminal = (isRunConsole, isRunning) => root.render(createElement(WorkbenchLocalizationProvider, {value:localization},
          createElement(WorkbenchTerminalView, {key:String(isRunConsole),sessionId:isRunConsole?'run':'initial-focus',cwd:'.',isRunConsole,isRunning,workbenchTheme:'light-modern',onData() {},onResize() {}})));
        window.renderTerminal(false, true);
        window.runTerminal = () => findWorkbenchTerminal('run')?.terminal;
        window.readCursor = () => {
          const terminal = findWorkbenchTerminal('initial-focus')?.terminal;
          const blink = terminal?._core._renderService._renderer.value._cursorBlinkStateManager?.value;
          return {
            focused:!!terminal && document.activeElement===terminal.textarea,
            blinkEnabled:terminal?.options.cursorBlink,
            hasBlinkTimer:!!blink,
            hasBlinkAnimation:!!terminal?.element?.querySelector('.xterm-cursor-blink'),
          };
        };`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    loader: { '.css': 'empty', '.module.css': 'empty' },
    tsconfig: path.resolve('tsconfig.json'),
  })
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    await page.setContent('<div id="host" style="display:flex;width:800px;height:400px"></div>')
    await page.addStyleTag({
      content:
        '#host>div{display:flex;flex:1;flex-direction:column} #host>div>div{flex:1;min-height:0}',
    })
    await page.addStyleTag({
      content: await readFile('node_modules/@xterm/xterm/css/xterm.css', 'utf8'),
    })
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    await page.waitForFunction(() => (window as any).readCursor?.().focused)
    const samples = await page.evaluate(async () => {
      const observed = []
      for (let index = 0; index < 7; index += 1) {
        observed.push((window as any).readCursor())
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      return observed
    })
    for (const sample of samples) {
      assert.deepEqual(sample, {
        focused: true,
        blinkEnabled: false,
        hasBlinkTimer: false,
        hasBlinkAnimation: false,
      })
    }
    await page.evaluate(() => (window as any).renderTerminal(true, true))
    await page.waitForFunction(
      () => (window as any).runTerminal()?._core.coreService.isCursorHidden
    )
    const cursorAtRender = await page.evaluate(async () => {
      const terminal = (window as any).runTerminal()
      const frames: boolean[] = []
      const render = terminal.onRender(() => frames.push(terminal._core.coreService.isCursorHidden))
      for (let index = 0; index < 3; index += 1) {
        // A PTY can explicitly show its cursor again as part of a redraw.
        await new Promise<void>((done) => terminal.write(`\x1b[?25hupdate ${index}\r\n`, done))
        await new Promise((done) => requestAnimationFrame(done))
      }
      render.dispose()
      return frames
    })
    assert.ok(cursorAtRender.length > 0)
    assert.ok(cursorAtRender.every(Boolean))
    await page.evaluate(() => (window as any).renderTerminal(true, false))
    await page.waitForFunction(
      () => !(window as any).runTerminal()?._core.coreService.isCursorHidden
    )
  } finally {
    await browser.close()
  }
}, 30_000)
