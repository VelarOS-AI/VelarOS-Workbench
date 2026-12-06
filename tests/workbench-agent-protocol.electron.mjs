// Real production build, isolated Electron profile, and the public MCP stdio entry point.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { _electron, expect } from '@playwright/test'

import { manualElectronTestArgs } from './helpers/manualElectronTest.mjs'

const [entry = 'build/electron/main/index.js'] = manualElectronTestArgs()
const require = createRequire(import.meta.url)
const scratch = await mkdtemp(join(tmpdir(), 'workbench-agent-electron-'))
const project = join(scratch, 'project')
const file = join(project, 'sample.txt')
const greeting = 'hello world\n'
await mkdir(project)
await writeFile(file, greeting)
await writeFile(join(project, 'hover.ts'), 'const count: number = "wrong"\nconsole.log(count)\n')
const pythonTestPath = 'python module/test_behavior.py'
const pythonDraft =
  'import unittest\n\nclass BehaviorTest(unittest.TestCase):\n    def test_value(self):\n        self.assertEqual(2 + 2, 5)\n'
await mkdir(join(project, 'python module'))
await writeFile(
  join(project, 'python module', 'pyproject.toml'),
  '[project]\nname = "fixture"\nversion = "0.0.0"\n'
)
await writeFile(join(project, pythonTestPath), pythonDraft)
const guide = Array.from({ length: 350 }, (_, index) => `Guide line ${index + 1}`).join('\n')
await writeFile(join(project, 'guide.txt'), guide)
const mentionPaths = [
  'src/index.txt',
  'test/index.txt',
  ...Array.from({ length: 10 }, (_, index) => `src/notes-${index}.txt`),
]
await mkdir(join(project, 'src'))
await mkdir(join(project, 'test'))
await Promise.all(mentionPaths.map((path) => writeFile(join(project, path), path)))
await writeFile(join(scratch, 'package.json'), JSON.stringify({ main: 'main.mjs' }))
await writeFile(
  join(scratch, 'main.mjs'),
  `
import { dialog } from 'electron'
const show = dialog.showMessageBox.bind(dialog)
dialog.showMessageBox = (window, options) => options.title === 'Connect a Workbench Agent'
  ? Promise.resolve({ response: 1, checkboxChecked: false })
  : show(window, options)
await import(${JSON.stringify(pathToFileURL(resolve(entry)).href)})
`
)
const appEnv = {
  ...process.env,
  VELAROS_ANALYTICS_DISABLED: '1',
  VELAROS_SHARED_DATA_ROOT: join(scratch, 'shared'),
}
delete appEnv.ELECTRON_RUN_AS_NODE
delete appEnv.ELECTRON_RENDERER_URL
let app
let adapter
const pending = new Map()
let sequence = 0

function rpc(method, params = {}) {
  return new Promise((fulfill, reject) => {
    const id = ++sequence
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`No MCP response to ${method}`))
    }, 40_000)
    pending.set(id, { fulfill, reject, timer })
    adapter.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
}

const call = async (name, args) =>
  (await rpc('tools/call', { name: `workbench_${name}`, arguments: args })).structuredContent
function unwrap(reply) {
  assert.ok(reply?.ok, JSON.stringify(reply?.error))
  return reply.value
}

try {
  app = await _electron.launch({
    executablePath: require('electron'),
    args: [scratch, project],
    cwd: scratch,
    env: appEnv,
    timeout: 45_000,
  })
  let page
  await expect
    .poll(
      async () => {
        for (const candidate of app.windows()) {
          const root = await candidate
            .evaluate(
              async () =>
                (await window.velarosWorkbenchProjectHub?.getState())?.currentProject?.path
            )
            .catch(() => undefined)
          if (root && resolve(root) === resolve(project)) {
            page = candidate
            return true
          }
        }
        return false
      },
      { timeout: 25_000 }
    )
    .toBe(true)
  page.on('pageerror', (error) => console.error('Workbench page error', error.message))
  await expect(page.getByRole('navigation').first()).toBeVisible({ timeout: 25_000 })
  await page.getByRole('button', { name: 'Workbench Agent', exact: true }).click()
  const addMenu = page.getByRole('button', { name: /添加文件和能力|Add files and capabilities/u })
  const indicator = page.locator('[data-slot="switch"]')
  const toggle = page
    .getByRole('button', { name: /^IDE (控制|Control)/u })
    .filter({ has: indicator })
  const toggleLabel = toggle.getByText(/^IDE (控制|Control)$/u)
  await addMenu.click()
  await expect(toggle.locator(indicator)).toHaveAttribute('data-state', 'unchecked')
  await toggleLabel.click()
  if ((await addMenu.getAttribute('aria-expanded')) !== 'true') await addMenu.click()
  await expect(toggle.locator(indicator)).toHaveAttribute('data-state', 'checked')
  await toggleLabel.click()
  if ((await addMenu.getAttribute('aria-expanded')) !== 'true') await addMenu.click()
  await expect(toggle.locator(indicator)).toHaveAttribute('data-state', 'unchecked')
  await expect(
    page.getByRole('button', { name: /^(跨仓修改|Cross-repository edits)/u })
  ).toHaveCount(0)
  await addMenu.click()
  const userData = await app.evaluate(({ app }) => app.getPath('userData'))
  const endpoint = join(userData, 'workbench-agent.json')
  await expect
    .poll(async () => readFile(endpoint, 'utf8').catch(() => ''), { timeout: 5000 })
    .toContain('endpoint')
  adapter = spawn(
    process.execPath,
    [resolve('scripts/workbench-agent-mcp.mjs'), '--endpoint', endpoint, '--project', project],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] }
  )
  createInterface({ input: adapter.stdout }).on('line', (line) => {
    const { id, result, error } = JSON.parse(line)
    const waiting = pending.get(id)
    if (!waiting) return
    pending.delete(id)
    clearTimeout(waiting.timer)
    if (error) waiting.reject(new Error(error.message))
    else waiting.fulfill(result)
  })
  const handshake = await rpc('initialize', { protocolVersion: '2025-11-25' })
  assert.equal(handshake.serverInfo.name, 'velaros-workbench')
  assert.ok((await rpc('tools/list')).tools.some(({ name }) => name === 'workbench_invoke'))
  const catalog = unwrap(await call('discover'))
  assert.ok(
    catalog.actions.some(
      ({ id, inputSchema }) =>
        id === 'editor.open' && inputSchema.properties.path.description.includes('relative')
    )
  )
  const banner = page.getByText('VelarOS is using your Workbench · 按Esc退出', { exact: true })
  const batch = unwrap(
    await call('run', {
      steps: [
        { action: 'editor.open', args: { path: 'sample.txt' } },
        { action: 'settings.read', args: { key: 'agentReviewChanges' } },
      ],
    })
  )
  assert.equal(batch[0].document.id, 'sample.txt')
  assert.equal(batch[1].value, true)
  await expect(banner).toBeHidden()
  await expect(page.locator('[data-workbench-code-path="sample.txt"]')).toBeVisible()
  assert.equal(unwrap(await call('acquire')).active, true)
  assert.ok(unwrap(await call('inspect')).items.length > 0)
  const invalid = await call('invoke', { action: 'editor.open' })
  assert.equal(invalid.error.code, 'INVALID_ARGUMENT')
  assert.match(invalid.error.message, /editor\.open args: path:/u)
  await expect(banner).toBeVisible()
  const box = await banner.boundingBox()
  const editorPane = await page.locator('[data-tour-id="workbench-editor"]').boundingBox()
  assert.ok(Math.abs(box.x + box.width / 2 - (editorPane.x + editorPane.width / 2)) < 4)
  assert.equal(Math.round(box.y - editorPane.y), 12)
  const edge = page.locator('[data-workbench-agent-edge]')
  await expect(edge).toBeVisible()
  assert.equal(await edge.evaluate((element) => getComputedStyle(element).pointerEvents), 'none')
  assert.equal(
    await banner.evaluate((element) => getComputedStyle(element, '::before').animationName),
    await edge.evaluate((element) => getComputedStyle(element).animationName)
  )
  assert.ok(
    await banner.evaluate((element) => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--workbench-theme-color, var(--primary))'
      element.append(probe)
      const matches = getComputedStyle(element).color === getComputedStyle(probe).color
      probe.remove()
      return matches
    })
  )
  assert.ok(
    await banner.evaluate(
      (element, { x, y, width, height }) =>
        document.elementFromPoint(x + width / 2, y + height / 2) === element,
      box
    )
  )
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2 + 110, { steps: 5 })
  await page.mouse.up()
  await expect.poll(async () => Math.round((await banner.boundingBox()).y - box.y)).toBe(110)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 })
  await page.mouse.up()

  async function action(action, args, target, mode, view) {
    const result = await call('invoke', { action, args, target, mode, view })
    unwrap(result)
    return result
  }

  const ui = unwrap(await call('inspect', { sections: ['controls'] }))
  const projectControl = ui.items.find(
    (entry) => /^(Project|项目)/u.test(entry.label) && entry.role === 'button'
  )
  assert.ok(projectControl, JSON.stringify(ui.items.map(({ label }) => label)))
  assert.ok(!ui.items.some(({ label }) => label === 'Workbench Agent'))
  await action('ui.perform', { verb: 'focus' }, projectControl.ref)
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
    projectControl.label
  )
  const commands = unwrap(await call('inspect', { sections: ['commands'] }))
  const command = commands.items.find((entry) => entry.attributes.command === 'find-in-files')
  assert.ok(command?.enabled)
  await action('command.dispatch', {}, command.ref)

  const openedGuide = await action('editor.open', { path: 'guide.txt' })
  const explain = (document, body) =>
    action(
      'editor.annotate',
      {
        annotations: [{ startLine: 2, endLine: 2, title: 'Guide notes', body }],
      },
      document
    )
  const explanation = await explain(openedGuide.value.document, 'This describes the guide.')
  const marker = page.locator(`details[data-comment-id="${explanation.value.annotations[0].id}"]`)
  const bubble = marker.locator('.cm-workbenchCommentMarkerBubble')
  await expect(bubble).toContainText('This describes the guide.')
  await expect(bubble).toBeInViewport()
  await expect(bubble.locator('textarea')).toHaveCount(0)
  const guideScroller = page.locator('[data-workbench-code-path="guide.txt"] .cm-scroller')
  await guideScroller.evaluate((scroller) => {
    scroller.scrollTop = scroller.scrollHeight
  })
  await expect(bubble).not.toBeInViewport()
  await guideScroller.evaluate((scroller) => scroller.scrollTo(0, 0))
  await expect(bubble).toBeInViewport()
  await bubble.getByRole('button', { name: /^(Close|关闭)$/u }).click()
  await expect(bubble).toBeHidden()
  await expect(marker).toBeVisible()
  await marker.locator('summary').hover()
  await expect(marker.locator('summary')).toHaveCSS('cursor', 'pointer')
  await expect(bubble).toBeHidden()
  await marker.locator('summary').click()
  await expect(bubble).toBeVisible()
  const secondLine = guide.indexOf('\n') + 1
  const changedGuide = await action(
    'editor.applyEdits',
    {
      edits: [{ from: secondLine, to: secondLine + 'Guide'.length, text: 'Updated' }],
    },
    openedGuide.value.document,
    'apply'
  )
  await expect(marker).toHaveCount(0)
  const replacement = await explain(changedGuide.value.document, 'This describes the revised line.')
  const newMarker = page.locator(
    `details[data-comment-id="${replacement.value.annotations[0].id}"]`
  )
  await newMarker.getByRole('button', { name: /^(Delete|删除)$/u }).click()
  await expect(newMarker).toHaveCount(0)

  const opened = await action('editor.open', {
    path: 'sample.txt',
    location: { line: 1, column: 7 },
  })
  await expect(page.locator('.cm-content')).toContainText('hello world')
  const composer = page.locator('textarea').filter({ visible: true })
  await expect(composer).toHaveAccessibleName(/^(用 @ 引用文件|Use @ to reference files)$/u)
  await composer.fill('@')
  const fileOptions = page.getByRole('listbox', { name: /Reference a file|引用文件/u })
  await expect(fileOptions.getByRole('option')).toHaveCount(2)
  await expect(fileOptions.getByRole('option').nth(0)).toContainText('sample.txt')
  await expect(fileOptions.getByRole('option').nth(1)).toContainText('guide.txt')
  await expect(fileOptions.locator('small, button')).toHaveCount(0)
  await expect(fileOptions.getByRole('option').first().locator('svg')).toHaveCount(1)
  await expect(fileOptions.getByRole('option').first()).toHaveCSS('border-radius', '0px')
  assert.ok((await fileOptions.boundingBox()).y < (await composer.boundingBox()).y)
  await composer.press('ArrowDown')
  await expect(fileOptions.getByRole('option').nth(1)).toHaveAttribute('aria-selected', 'true')
  await composer.press('ArrowUp')
  await expect(fileOptions.getByRole('option').nth(0)).toHaveAttribute('aria-selected', 'true')
  await composer.press('ArrowDown')
  await composer.press('Enter')
  await expect(fileOptions).toBeHidden()
  await expect(
    page.locator('[data-chat-input-root="true"]').getByText('guide.txt', { exact: true })
  ).toBeVisible()
  await expect(composer).toHaveValue('')
  for (const path of mentionPaths) await action('editor.open', { path })
  await composer.fill('@')
  await expect(fileOptions.locator('small')).toHaveText(['src/index.txt', 'test/index.txt'])
  for (const detail of await fileOptions.locator('small').all()) {
    assert.ok(
      await detail.evaluate((path) => {
        const name = path.previousElementSibling.getBoundingClientRect()
        const detail = path.getBoundingClientRect()
        return detail.left >= name.right && detail.top < name.bottom && name.top < detail.bottom
      })
    )
  }
  await expect(fileOptions.getByRole('option')).toHaveCount(14)
  const list = fileOptions.locator('[class*="workbenchFileMentionList"]')
  const listSize = await list.evaluate((element) => ({
    height: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }))
  assert.ok(listSize.scrollHeight > listSize.height)
  await composer.press('ArrowUp')
  await expect(fileOptions.getByRole('option').last()).toHaveAttribute('aria-selected', 'true')
  await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await composer.fill('')
  await action('editor.open', { path: 'sample.txt' })
  const before = await action('editor.read', undefined, opened.value.document)
  assert.equal(before.value.text, greeting)
  const editRequest = { edits: [{ from: 6, to: 11, text: 'Workbench' }] }
  const edited = await action('editor.applyEdits', editRequest, before.value.document)
  await expect(page.locator('[data-workbench-agent-playback]')).toHaveCount(0)
  await expect(page.locator('.cm-content')).toContainText('hello Workbench')
  await expect(page.locator('.cm-editor.cm-focused')).toBeVisible()
  const review = page.locator('[data-workbench-agent-review]')
  const undo = review.getByRole('button', { name: /^(Undo|撤销)$/u })
  await expect(review.getByRole('button')).toHaveCount(1)
  await expect(undo).toHaveCSS('border-top-width', '0px')
  const oldCode = review.locator('.cm-diffLineDel')
  const newCode = page.locator('.cm-line.cm-diffLineAdd').filter({ hasText: 'hello Workbench' })
  await expect(oldCode).toHaveText('world')
  await expect(newCode).toBeInViewport()
  assert.ok((await undo.boundingBox()).y < (await oldCode.boundingBox()).y)
  assert.ok((await oldCode.boundingBox()).y < (await newCode.boundingBox()).y)
  const stale = await call('invoke', {
    action: 'editor.read',
    target: before.value.document,
  })
  assert.equal(stale.error.code, 'STALE_REFERENCE')
  assert.equal(
    (await action('editor.read', {}, edited.value.document, 'read')).value.text,
    'hello Workbench\n'
  )
  await undo.click()
  await expect(page.locator('.cm-line').filter({ hasText: 'hello world' })).toBeVisible()
  await expect(review).toHaveCount(0)
  const original = await action('editor.open', { path: 'sample.txt' })
  const kept = await action('editor.applyEdits', editRequest, original.value.document)
  const savedKept = await action('editor.save', {}, kept.value.document, 'apply')
  assert.equal(await readFile(file, 'utf8'), 'hello Workbench\n')

  const another = await action('editor.open', { path: 'src/notes-0.txt' }, undefined, undefined, {
    show: false,
  })
  await expect(page.locator('[data-workbench-code-path="sample.txt"]')).toBeVisible()
  const allEdited = unwrap(
    await call('run', {
      steps: [
        {
          action: 'editor.applyEdits',
          args: { edits: [{ from: 0, to: 0, text: 'note ' }] },
          target: another.value.document,
          view: { show: false },
        },
        {
          action: 'editor.applyEdits',
          args: { edits: [{ from: 0, to: 0, text: '// ' }] },
          target: savedKept.value.document,
          view: { show: false },
        },
      ],
    })
  )
  assert.ok(allEdited.every(({ changed }) => changed))
  await expect(page.locator('[data-workbench-code-path="sample.txt"]')).toBeVisible()
  await action('editor.open', { path: 'src/notes-0.txt' })
  await expect(page.locator('.cm-line.cm-diffLineAdd')).toContainText('note src/notes-0.txt')
  const editedSample = await action('editor.open', { path: 'sample.txt' })
  await action('editor.save', {}, editedSample.value.document, 'apply')
  await page
    .getByRole('tab', { name: 'sample.txt', exact: true })
    .locator('..')
    .getByRole('button', { name: /Close tab|关闭标签/u })
    .click()
  await expect(page.getByRole('tab', { name: 'sample.txt', exact: true })).toHaveCount(0)
  await action('editor.open', { path: 'sample.txt' })
  await expect(page.locator('.cm-line').filter({ hasText: '// hello Workbench' })).toBeVisible()
  await expect(review).toHaveCount(0)

  const hoverFile = await action('editor.open', { path: 'hover.ts' })
  const diagnostic = page
    .locator('[data-workbench-code-path="hover.ts"] .cm-lintRange-error')
    .first()
  await expect(diagnostic).toBeVisible({ timeout: 15_000 })
  await diagnostic.hover()
  await expect(page.locator('.cm-tooltip-hover')).toBeVisible()
  const hoverExplanation = await action(
    'editor.annotate',
    {
      annotations: [{ startLine: 1, endLine: 1, body: 'Explaining this line.' }],
    },
    hoverFile.value.document
  )
  const hoverBubble = page.locator(
    `[data-comment-id="${hoverExplanation.value.annotations[0].id}"] .cm-workbenchCommentMarkerBubble`
  )
  await hoverBubble.hover({ position: { x: 20, y: 20 } })
  await delay(1350)
  await expect(page.locator('.cm-tooltip-hover')).toHaveCount(0)
  await action('editor.open', { path: 'sample.txt' })

  const {
    value: { job },
  } = await action('search.start', { query: 'hello', kind: 'text' })
  await expect
    .poll(async () => (await action('search.results', {}, job, 'read')).value.matches[0]?.path)
    .toBe('sample.txt')
  const globalSearch = page.getByRole('dialog').filter({ has: page.getByRole('combobox') })
  await expect(globalSearch).toBeHidden()
  const displayedSearch = action('search.results', {}, job, 'read', { show: true, holdMs: 800 })
  await expect(globalSearch.getByRole('combobox')).toHaveValue('hello')
  await displayedSearch

  const setting = await action('settings.read', { key: 'editorWordWrap' })
  await action(
    'settings.update',
    {
      key: 'editorWordWrap',
      value: !setting.value.value,
    },
    undefined,
    'apply'
  )
  await expect(globalSearch).toBeHidden()
  assert.ok(
    !app.windows().some((window) => new URL(window.url()).searchParams.get('view') === 'settings')
  )
  await action('settings.reveal', { key: 'editorWordWrap' })
  const settings = app
    .windows()
    .find((window) => new URL(window.url()).searchParams.get('view') === 'settings')
  assert.ok(settings, 'Settings window opened')
  await expect(settings.locator('[data-workbench-agent-banner]')).toHaveCount(0)
  await expect(settings.locator('[data-workbench-agent-setting="editorWordWrap"]')).toBeVisible()
  await expect(
    settings.locator('[data-workbench-agent-setting="editorWordWrap"] [role="switch"]')
  ).toHaveAttribute('aria-checked', String(!setting.value.value))
  await action('settings.reveal', { key: 'agentReviewChanges' })
  await expect(settings.locator('[data-settings-page="ide-control"]')).toBeVisible()
  await expect(
    settings.locator('[data-workbench-agent-setting="agentReviewChanges"] [role="switch"]')
  ).toHaveAttribute('aria-checked', 'true')
  const settingsClosed = settings.waitForEvent('close')

  const startup = await action(
    'runConfigurations.configure',
    {
      name: 'Agent smoke startup',
      command: 'echo workbench-agent-ready',
    },
    undefined,
    'apply'
  )
  await settingsClosed
  await expect(page.getByRole('dialog')).toBeHidden()
  await action('runConfigurations.reveal', { id: startup.value.configuration.id })
  const runConfigurationDialog = page.locator(
    `[data-workbench-run-configuration="${startup.value.configuration.id}"]`
  )
  await expect(runConfigurationDialog).toBeVisible()
  const run = await action(
    'console.run',
    {
      configurationId: startup.value.configuration.id,
    },
    undefined,
    'apply'
  )
  await expect(runConfigurationDialog).toBeHidden()
  await expect(page.locator('[data-terminal-chrome="true"]')).toBeHidden()
  await expect
    .poll(async () => (await action('console.output', {}, run.value.job, 'read')).value.lines, {
      timeout: 10_000,
    })
    .toContain('workbench-agent-ready')
  const displayedRun = action('console.output', {}, run.value.job, 'read', {
    show: true,
    holdMs: 500,
  })
  await expect(page.locator('[data-terminal-chrome="true"]')).toBeVisible()
  await displayedRun

  const beforePause = await action('editor.open', { path: 'sample.txt' })
  await expect(page.locator('[data-terminal-chrome="true"]')).toBeHidden()
  const playback = call('invoke', {
    action: 'editor.demonstrate',
    target: beforePause.value.document,
    args: {
      steps: [
        { at: { line: 1, column: 1 }, replace: 8, text: 'hi', intervalMs: 16 },
        { pauseMs: 150 },
        {
          at: { line: 1, column: 4 },
          replace: 9,
          text: 'interrupted block '.repeat(16),
          intervalMs: 25,
        },
      ],
    },
  })
  await expect(page.locator('[data-workbench-agent-playback]')).toContainText('interrupted')

  await (await app.browserWindow(page)).evaluate((project) => {
    project.focus()
    project.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    project.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  })
  await expect(banner).toBeHidden()
  await expect(edge).toBeHidden()
  const interrupted = await playback
  assert.equal(interrupted.error.code, 'PAUSED')
  assert.equal(interrupted.error.details.outcome, 'partial')
  assert.equal(interrupted.error.details.completedSteps, 2)
  assert.equal(interrupted.error.details.interruptedStep, 3)
  await expect(page.locator('[data-workbench-agent-playback]')).toHaveCount(0)
  await expect(page.locator('.cm-content')).toContainText('hi Workbench')
  const events = unwrap(await call('watch', { limit: 200 }))
  const pause = events.events.find(({ event }) => event.kind === 'control.paused')?.event
  assert.equal(pause?.reason, 'USER_ESCAPE')
  assert.equal((await call('inspect')).error.code, 'PAUSED')
  await page.getByRole('button', { name: /Allow Agent to resume|允许 Agent 继续操作/u }).click()
  const resumed = unwrap(await call('watch', { after: events.next, waitMs: 1000 }))
  assert.ok(resumed.events.some(({ event }) => event.kind === 'control.resumable'))
  assert.equal(unwrap(await call('acquire')).active, true)
  const failingTest = await action('editor.open', { path: pythonTestPath }, undefined, 'apply', {
    show: true,
    holdMs: 0,
  })
  const pythonEditor = page.locator(`[data-workbench-code-path="${pythonTestPath}"]`)
  await pythonEditor.locator('.cm-workbenchTestRunButton').first().click()
  let failedRun
  await expect
    .poll(
      async () => {
        const { items } = unwrap(await call('inspect', { sections: ['jobs'] }))
        failedRun = items.find(({ attributes }) => attributes.status === 'failed')
        return failedRun?.attributes.exitCode
      },
      { timeout: 15_000 }
    )
    .toBe(1)
  const failureOutput = (await action('console.output', {}, failedRun.ref, 'read')).value
  assert.equal(failureOutput.exit.code, 1)
  assert.equal(failureOutput.exit.interrupted, false)
  assert.deepEqual(failureOutput.exit.tests, { passed: 0, failed: 1, skipped: 0 })
  assert.ok(
    failureOutput.exit.problems.some(({ path, line }) => path === pythonTestPath && line === 5)
  )
  const staleReplay = await call('invoke', {
    action: 'console.run',
    args: { failedRun: { ...failedRun.ref, revision: 'stale' } },
  })
  assert.equal(staleReplay.error.code, 'STALE_REFERENCE')
  const expected = pythonDraft.indexOf('5)')
  const fixed = await action(
    'editor.applyEdits',
    {
      edits: [{ from: expected, to: expected + 1, text: '4' }],
    },
    failingTest.value.document,
    'apply'
  )
  await action('editor.save', {}, fixed.value.document, 'apply')
  const verification = await action('console.run', { failedRun: failedRun.ref }, undefined, 'apply')
  let verifiedOutput
  await expect
    .poll(
      async () => {
        verifiedOutput = (await action('console.output', {}, verification.value.job, 'read')).value
        return verifiedOutput.exit?.code
      },
      { timeout: 15_000 }
    )
    .toBe(0)
  assert.deepEqual(verifiedOutput.exit.tests, { passed: 1, failed: 0, skipped: 0 })
  assert.deepEqual(verifiedOutput.exit.problems, [])

  assert.equal(unwrap(await call('release')).released, true)
  await expect(banner).toBeHidden()
  console.info(
    'Workbench MCP, visible editors, code explanations, file mentions, search, settings, startup, Python repair verification and Esc pause passed.'
  )
} finally {
  for (const { timer } of pending.values()) clearTimeout(timer)
  adapter?.stdin.end()
  if (app) await app.close()
  await delay(100)
  const expectedPrefix = join(resolve(tmpdir()), 'workbench-agent-electron-')
  if (resolve(scratch).startsWith(expectedPrefix))
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 })
}
