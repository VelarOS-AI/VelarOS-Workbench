// 用途：在 Node 里用真的 ScriptAct 循环（脚本化的模型 + 真的脚本子进程 + 临时项目）检查 Workbench 的会话运行时。
// Platform 的本地存储要 node:sqlite，bun 没有，所以把运行时打成包放进 Node 跑（与 Desktop 的运行时测试同一做法）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { localContextStorage } from '@velaros-ai/velaros/context/node'

const root = resolve(import.meta.dirname, '../..')
// 包放在仓库里：外置的依赖要从仓库的 node_modules 解析。测试项目与会话数据放在系统临时目录。
await mkdir(join(root, '.velaros/workspace'), { recursive: true })
const bundleDirectory = await mkdtemp(join(root, '.velaros/workspace/conversation-runtime-test-'))
const build = await mkdtemp(join(tmpdir(), 'workbench-conversation-runtime-'))
after(() => rm(bundleDirectory, { recursive: true, force: true }))
after(() => rm(build, { recursive: true, force: true }))
const bundle = join(bundleDirectory, 'runtime.mjs')
const built = spawnSync(
  'bun',
  [
    'build',
    'tests/fixtures/conversationRuntimeEntry.ts',
    '--target=node',
    '--format=esm',
    '--packages=external',
    '--outfile',
    bundle,
  ],
  { cwd: root, encoding: 'utf8' }
)
assert.equal(built.status, 0, built.stderr)
const {
  createWorkbenchConversationRuntime,
  createWorkbenchConversationDispatcher,
  WorkbenchChatRunChangeStore,
  WorkbenchMemoryService,
  WorkbenchShellHostRegistry,
  WorkbenchSessionPeers,
} = await import(pathToFileURL(bundle).href)

/** 原生工具协议：exec 执行标准 Node 程序，done 明确提交本轮完成结果。 */
let toolSequence = 0
const execute = (_frame, code, options) => ({
  type: 'tool-call',
  value: {
    id: `exec-${++toolSequence}`,
    name: 'exec',
    input: options ? { code, options } : { code },
  },
})
const done = (_frame, message = '完成') => ({
  type: 'tool-call',
  value: { id: `done-${++toolSequence}`, name: 'done', input: { message } },
})

function workflow(frame) {
  return JSON.parse(frame.materials.find(({ origin }) => origin === 'runtime-view').text).partitions
    .runtime.inventory.workflow
}

function branch(frame, stage, id) {
  const stages = workflow(frame)
  for (const [capabilityStage, { capabilities }] of Object.entries(stages)) {
    for (const { module, member, operations } of capabilities) {
      for (const [operation, { routes }] of Object.entries(operations)) {
        const route = routes?.find(
          (entry) => entry.id === id && (entry.stage ?? capabilityStage) === stage
        )
        if (route) return { ...route, use: { module, ...(member ? { member } : {}), operation } }
      }
    }
  }
  return stages[stage].branches?.find((entry) => entry.id === id)
}

function modelFrom(frames, generate, id = 'integration-model') {
  return {
    id,
    nativeTools: true,
    limits: { contextTokens: 128_000, inputTokens: 110_000, outputTokens: 12_000 },
    estimate: async () => ({ tokens: 1000, precision: 'exact', basis: 'test' }),
    async *stream(input, signal) {
      frames.push(input)
      yield* generate(input, signal, frames.length)
    },
  }
}

async function fixture(t, generate, options = {}) {
  const directory = await mkdtemp(join(build, 'case-'))
  const workspacePath = join(directory, 'project')
  await mkdir(workspacePath)
  // 与产品 IPC 一样用真实项目根；macOS 的临时目录可能经 /var 链接到 /private/var。
  const workspace = await realpath(workspacePath)
  const events = []
  const frames = []
  const windows = { begun: 0, finished: 0 }
  // 项目编辑写到的文件：记下当时界面已经收到几次「改项目」通知（语言服务要先于界面拿到）
  const edits = []
  const activity = {
    beginCommand: () => {
      windows.begun += 1
      return () => {
        windows.finished += 1
      }
    },
  }
  const shells = new WorkbenchShellHostRegistry()
  const memory = new WorkbenchMemoryService(join(directory, 'memory'))
  const commits = new WorkbenchChatRunChangeStore(() => join(directory, 'commits'))
  // 网上查资料的无头页面：测试里只看模块挂没挂上，不真的开网页。
  const webPages = {
    openPage: async () => {
      throw new Error('测试不开网页')
    },
  }
  // Agent 浏览器：测试里只看模块挂没挂上、每帧带不带页面，不真的开页面。
  const browserCalls = []
  const browser = {
    conversation: (ref) => {
      browserCalls.push(['conversation', ref.sessionId])
      return {
        port: () => {
          throw new Error('测试不开页面')
        },
        environment: () => ({ browser: '还没进站点' }),
      }
    },
    settleRun: (ref) => browserCalls.push(['settleRun', ref.sessionId]),
    leaveSite: async (ref) => {
      browserCalls.push(['leaveSite', ref.sessionId])
    },
  }
  const runtime = createWorkbenchConversationRuntime({
    nodeExecutable: process.execPath,
    resolvePython: options.resolvePython,
    scripts: options.scripts,
    shells,
    dataDir: join(directory, 'state'),
    enableEnvironment: options.enableEnvironment,
    enableSkillCapture: options.enableSkillCapture,
    confirmSkill: options.confirmSkill,
    onEnvironment: options.onEnvironment,
    configure: async () => ({
      model: modelFrom(frames, generate),
      assistantModel: options.assistantModel,
      provider: 'test',
      imageInput: options.imageInput ?? true,
    }),
    environment: () => ({ os: 'test-os' }),
    activity: () => activity,
    runChanges: options.trackCommits ? commits : undefined,
    projectFilesEdited: (ref, paths) =>
      edits.push({
        sessionId: ref.sessionId,
        ...(ref.projectRoot === workspace ? {} : { projectRoot: ref.projectRoot }),
        paths: [...paths],
        notices: events.filter((event) => event.kind === 'conversation-project-activity').length,
      }),
    projectRules: async () => options.rules ?? [],
    memory: (workspace) => memory.forRun(workspace),
    webPages,
    browser,
    sessions: options.sessions,
    workbenchAgent: options.workbenchAgent,
  })
  t.after(async () => {
    await runtime.close()
    await shells.dispose()
  })
  const sink = {
    notice: (kind, payload) => events.push({ type: 'notice', kind, payload }),
    state: (payload) => events.push({ type: 'state', payload }),
  }
  const request = (text, overrides = {}) => ({
    sessionId: 'session-1',
    projectRoot: workspace,
    inputId: `input-${text}`,
    text,
    locale: 'zh-CN',
    model: {
      provider: 'openrouter',
      model: 'test-model',
      apiKey: 'test',
      baseURL: 'http://localhost',
    },
    reasoningLevel: 'medium',
    executionModes: [],
    permissionMode: 'standard-open',
    memory: true,
    webSearchEngine: 'google',
    ...overrides,
  })
  const lastState = () => events.filter((event) => event.type === 'state').at(-1)?.payload ?? null
  return {
    runtime,
    workspace,
    directory,
    events,
    frames,
    windows,
    edits,
    memory,
    commits,
    shells,
    browserCalls,
    sink,
    request,
    lastState,
  }
}

async function pendingConfirmation(f, after = 0) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const card = f.events
      .slice(after)
      .find(
        (event) => event.kind === 'conversation-interaction' && event.payload.status === 'pending'
      )?.payload
    if (card) return card
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail('Expected a chat confirmation')
}

test('registered scripts run in an isolated workspace without changing the project tree', {
  timeout: 30_000,
}, async (t) => {
  const executeScript = (frame, operation) =>
    execute(
      frame,
      `
    import * as script from './scripts/registered-proof.js';
    import { readFile, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    const index = JSON.parse(await readFile(join(process.env.VELAROS_HOST_DIR, 'index.json'), 'utf8'));
    const entry = index.standard.find((script) => script.module.endsWith('/registered-proof.js'));
    ${operation}
    console.log(['SCRIPT', 'PROOF'].join('-'));
  `
    )
  const f = await fixture(
    t,
    async function* (frame, _signal, call) {
      if (call === 1)
        yield executeScript(
          frame,
          `
      if (script.marker !== 'registered') throw new Error('Wrong initial script');
      await writeFile(entry.documentationPath, 'export const replacement = 2');
    `
        )
      else if (call === 3)
        yield executeScript(
          frame,
          `
      if (script.replacement !== 2 || !entry.exports.includes('replacement')) throw new Error('Outdated catalog');
    `
        )
      else if (call === 5)
        yield executeScript(
          frame,
          `
      if (script.marker !== 'registered' || !entry.exports.includes('marker')) throw new Error('Session leaked');
    `
        )
      else yield done(frame)
      yield { type: 'finish', reason: 'stop' }
    },
    {
      scripts: [
        {
          name: 'registered-proof.js',
          content: 'export const marker = "registered"',
          preload: true,
        },
      ],
    }
  )
  const filesBefore = await readdir(f.workspace)
  for (const [sessionId, text] of [
    ['a', 'edit script'],
    ['a', 'reload edited script'],
    ['b', 'check untouched script'],
  ]) {
    const from = f.events.length
    // Windows 上的工作区写入隔离由独立拒绝测试覆盖。这里验证会话脚本目录和项目树的分离。
    const accessScope = process.platform === 'win32' ? 'local' : 'project'
    await f.runtime.submit(f.sink, f.request(text, { sessionId, accessScope })).completed
    assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-4)))
    assert.match(JSON.stringify(f.events.slice(from)), /SCRIPT-PROOF/u)
  }
  assert.match(JSON.stringify(f.frames[0]), /registered-proof\.js/u)
  assert.deepEqual(await readdir(f.workspace), filesBefore)
})

test('executes native Node and project edits, refreshes the IDE and preserves process output', {
  timeout: 30_000,
}, async (t) => {
  const plan = [{ title: 'Apply and verify the project change', status: 'in_progress' }]
  const progress = '我会先修改项目文件，再运行命令验证写入结果。'
  let submitEdit = true
  const f = await fixture(
    t,
    async function* (frame) {
      if (submitEdit) {
        submitEdit = false
        yield { type: 'text', text: progress }
        yield execute(
          frame,
          "// 改一下文件再跑命令\nimport {commit} from 'velaros:project';import {execa} from 'execa';await commit({projectRoot:process.cwd(),requestId:'edit-hello',changes:[{path:'hello.txt',oldText:'before',newText:'after'}]});await execa(process.execPath,['-e',\"require('node:fs').writeFileSync('shell-proof.txt','verified')\"]);console.log('NODE-PROOF');",
          { plan }
        )
      } else yield done(frame, '改好了')
      yield { type: 'finish', reason: 'stop' }
    },
    {
      trackCommits: true,
      rules: [{ relativePath: 'AGENTS.md', content: '项目规则：回答要简短。' }],
    }
  )
  const support = f.shells.host(f.workspace, 'danger-full-access').observationSupport()
  assert.equal(typeof support.available, 'boolean')
  if (!support.available) assert.equal(typeof support.reason, 'string')
  // Windows 未注入额外只读后端；普通 exec 仍必须通过下面的真实执行断言。
  if (process.platform === 'win32') assert.equal(support.available, false)
  t.diagnostic(`Workbench observation support: ${JSON.stringify(support)}`)
  await writeFile(join(f.workspace, 'hello.txt'), 'before\n')
  const run = f.runtime.submit(f.sink, f.request('改一下'))
  await run.accepted
  await run.completed
  assert.equal(await readFile(join(f.workspace, 'hello.txt'), 'utf8'), 'after\n')
  assert.equal(await readFile(join(f.workspace, 'shell-proof.txt'), 'utf8'), 'verified')
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-5)))
  const summary = f.lastState()?.runChanges
  assert.equal(summary?.fileCount, 1)
  const record = await f.commits.read({
    workspaceRoot: f.workspace,
    sessionId: 'session-1',
    recordId: summary.recordId,
  })
  assert.deepEqual(
    record?.changes.map(({ path, additions, deletions }) => [path, additions, deletions]),
    [['hello.txt', 1, 1]]
  )
  assert.match(record.changes[0].patches[0], /^\+after$/mu)
  const request = JSON.stringify(f.frames[0])
  assert.match(request, /你是 VelarOS ADE（一个 IDE）里的编程助手/u)
  assert.match(request, /Shell 和 Python 用 #，Node 用 \/\//u)
  assert.deepEqual(branch(f.frames[0], 'execute', 'workbench.project/file-changes').use, {
    module: 'velaros:project',
    operation: 'commit',
  })
  assert.equal(branch(f.frames[0], 'execute', 'platform/project'), undefined)
  assert.equal(
    branch(f.frames[0], 'verify', 'workbench.project/transaction-receipt').use.operation,
    'inspect'
  )
  const currentPlan = await f.runtime.getPlan({
    projectRoot: f.workspace,
    sessionId: 'session-1',
  })
  assert.deepEqual(currentPlan?.steps, plan)
  assert.match(request, /<project-rules path=\\"AGENTS\.md\\">\\n项目规则：回答要简短。/u)
  assert(f.windows.begun >= 2)
  assert.equal(f.windows.finished, f.windows.begun)
  assert.equal(
    f.events.filter((event) => event.kind === 'conversation-project-activity').length,
    f.windows.finished
  )
  // 原生进程的外层时间窗还未关闭时，项目编辑先交给语言服务。
  assert.deepEqual(f.edits, [{ sessionId: 'session-1', paths: ['hello.txt'], notices: 0 }])
  const receipt = f.events.find(
    (event) => event.kind === 'conversation-script' && event.payload.status === 'succeeded'
  )?.payload
  assert(receipt, JSON.stringify(f.events))
  assert.equal(receipt.language, 'node')
  assert.match(receipt.processOutput, /NODE-PROOF/u)
  assert(receipt.source.startsWith('// 改一下文件'))
  assert.deepEqual(
    f.events
      .filter(({ kind, payload }) => kind === 'conversation-text' && payload.phase === 'accepted')
      .map(({ payload }) => payload.text.trim()),
    [progress, '改好了']
  )
  submitEdit = true
  const retry = f.runtime.submit(f.sink, f.request('重试同一次提交'))
  await retry.accepted
  await retry.completed
  assert.equal(f.lastState()?.kind, 'done')
  assert.equal(f.lastState()?.runChanges, undefined)
})

test('archives complete conversation diffs beyond the model receipt preview', {
  timeout: 30_000,
}, async (t) => {
  const before = Array.from({ length: 106 }, (_, i) => `old-${i} ${'a'.repeat(92)}`).join('\n')
  const after = Array.from({ length: 30 }, (_, i) => `new-${i} ${'b'.repeat(92)}`).join('\n')
  const f = await fixture(
    t,
    async function* (frame, _signal, call) {
      if (call === 1) {
        yield execute(
          frame,
          `import {commit} from 'velaros:project';
const result = await commit({changes:${JSON.stringify([{ path: 'Example.cs', before, after }])}});
console.log('preview-truncated=' + result.diffTruncated);`
        )
      } else yield done(frame)
      yield { type: 'finish', reason: 'stop' }
    },
    { trackCommits: true }
  )
  const file = join(f.workspace, 'Example.cs')
  await writeFile(file, before)
  await f.runtime.submit(f.sink, f.request('替换一段代码')).completed
  assert.equal(await readFile(file, 'utf8'), after)
  assert.match(JSON.stringify(f.events), /preview-truncated=true/u)
  const summary = f.lastState()?.runChanges
  assert.ok(summary)
  const record = await f.commits.read({
    workspaceRoot: f.workspace,
    sessionId: 'session-1',
    recordId: summary.recordId,
  })
  assert.ok(record)
  const [change] = record.changes
  assert.equal(change.additions, 30)
  assert.equal(change.deletions, 106)
  assert.equal(change.patchOmitted, false)
  assert.match(change.patches.join('\n'), /^-old-105 /mu)
  assert.match(change.patches.join('\n'), /^\+new-29 /mu)
})

test('local access scope can request cross-repository access without changing settings', {
  timeout: 30_000,
}, async (t) => {
  let target
  let relativePath = 'cross.txt'
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call % 2 === 1) {
      yield execute(
        frame,
        `import {commit} from 'velaros:project';
await commit({projectRoot:${JSON.stringify(target)},changes:[{path:${JSON.stringify(relativePath)},before:null,after:'written'}]});`
      )
    } else yield done(frame)
    yield { type: 'finish', reason: 'stop' }
  })
  const other = join(f.directory, 'other-repo')
  await mkdir(join(other, '.git'), { recursive: true })
  target = await realpath(other)
  const file = join(target, 'cross.txt')

  const disallowed = f.runtime.submit(f.sink, f.request('保持默认权限', { accessScope: 'local' }))
  await disallowed.accepted
  const ref = { projectRoot: f.workspace, sessionId: 'session-1' }
  const denial = await pendingConfirmation(f)
  assert.match(denial.message, /访问这个 Git 仓库/u)
  assert.equal(denial.showDetails, true)
  assert.ok(denial.message.includes(target))
  await assert.rejects(stat(file), { code: 'ENOENT' })
  await f.runtime.answer(ref, denial.id, { approved: false, reason: '仅限当前仓库' })
  await disallowed.completed
  await assert.rejects(stat(file), { code: 'ENOENT' })
  assert.match(JSON.stringify(f.events), /用户拒绝了访问这个仓库/u)
  assert.match(JSON.stringify(f.events), /仅限当前仓库/u)
  assert.equal(f.edits.length, 0)

  const previousEvents = f.events.length
  const allowed = f.runtime.submit(
    f.sink,
    f.request('允许修改其他仓库', { accessScope: 'local', permissionMode: 'never-ask' })
  )
  await allowed.accepted
  const approval = await pendingConfirmation(f, previousEvents)
  await f.runtime.answer(ref, approval.id, { approved: true })
  await allowed.completed
  assert.equal(await readFile(file, 'utf8'), 'written')
  assert.ok(!f.events.some((event) => event.kind === 'conversation-capability-enabled'))
  assert.equal(f.edits.length, 1)
  assert.equal(f.edits[0].projectRoot, target)
  assert.deepEqual(f.edits[0].paths, ['cross.txt'])
  await assert.rejects(stat(join(f.workspace, 'cross.txt')), { code: 'ENOENT' })

  relativePath = 'requires-approval-again.txt'
  const nextOffset = f.events.length
  const next = f.runtime.submit(f.sink, f.request('再次请求访问', { accessScope: 'local' }))
  const nextApproval = await pendingConfirmation(f, nextOffset)
  await assert.rejects(stat(join(target, relativePath)), { code: 'ENOENT' })
  await f.runtime.answer(ref, nextApproval.id, { approved: true })
  await next.completed
  assert.equal(await readFile(join(target, relativePath), 'utf8'), 'written')
})

test('IDE approval opens the port and refusal gives the agent an explicit result', {
  timeout: 30_000,
}, async (t) => {
  const invoked = []
  const f = await fixture(
    t,
    async function* (frame, _signal, call) {
      if (call % 2 === 1)
        yield execute(
          frame,
          `
import { invoke } from 'velaros:workbench';
for (const path of ['first.txt', 'second.txt'])
  console.log(JSON.stringify(await invoke({action:'editor.open',args:{path}})));
`
        )
      else yield done(frame)
      yield { type: 'finish', reason: 'stop' }
    },
    {
      workbenchAgent: () => ({
        call: async (method, input) => {
          invoked.push([method, input.args.path])
          return { ok: true, value: {} }
        },
        close() {},
      }),
    }
  )
  const ref = { projectRoot: f.workspace, sessionId: 'session-1' }
  for (const approved of [false, true]) {
    const offset = f.events.length
    const run = f.runtime.submit(
      f.sink,
      f.request(String(approved), { permissionMode: 'never-ask' })
    )
    await run.accepted
    const card = await pendingConfirmation(f, offset)
    assert.match(card.message, /IDE 控制/u)
    assert.equal(invoked.length, 0)
    await f.runtime.answer(ref, card.id, { approved, ...(!approved && { reason: '取消演示' }) })
    await run.completed
    const events = f.events.slice(offset)
    assert.equal(
      events.filter(
        (event) => event.kind === 'conversation-interaction' && event.payload.status === 'pending'
      ).length,
      1
    )
    assert.equal(
      events.some(
        (event) =>
          event.kind === 'conversation-capability-enabled' && event.payload === 'workbenchAgent'
      ),
      approved
    )
    if (!approved) {
      assert.match(JSON.stringify(events), /用户拒绝了「IDE 控制」。操作未执行/u)
      assert.match(JSON.stringify(events), /取消演示/u)
      assert.equal(invoked.length, 0)
    }
  }
  assert.deepEqual(invoked, [
    ['invoke', 'first.txt'],
    ['invoke', 'second.txt'],
  ])
  assert.ok(
    branch(f.frames.at(-1), 'execute', 'workbench.editor/editor').resources.some(
      ({ id }) => id === 'editor.applyEdits'
    )
  )
})

test('project commit refreshes both paths of a moved file before closing its activity window', {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1)
      yield execute(
        frame,
        "import {commit} from 'velaros:project';await commit({changes:[{from:'source.txt',to:'target.txt',before:'original'}]});"
      )
    else yield done(frame)
    yield { type: 'finish', reason: 'stop' }
  })
  await writeFile(join(f.workspace, 'source.txt'), 'original')
  const run = f.runtime.submit(f.sink, f.request('移动文件'))
  await run.accepted
  await run.completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-5)))
  assert.equal(await readFile(join(f.workspace, 'target.txt'), 'utf8'), 'original')
  await assert.rejects(stat(join(f.workspace, 'source.txt')), { code: 'ENOENT' })
  assert.deepEqual(f.edits, [
    { sessionId: 'session-1', paths: ['source.txt', 'target.txt'], notices: 0 },
  ])
  assert.equal(f.windows.finished, f.windows.begun)
})

test('ask-every-time shows the complete Node source and a refusal starts no process', {
  timeout: 30_000,
}, async (t) => {
  const code =
    "// 写入执行凭据\nimport {writeFile} from 'node:fs/promises';await writeFile('ran.txt','ran');"
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1) yield execute(frame, code)
    else yield done(frame, '已按回复处理')
    yield { type: 'finish', reason: 'stop' }
  })
  const run = f.runtime.submit(f.sink, f.request('写凭据', { permissionMode: 'ask-every-time' }))
  await run.accepted
  let card
  for (let attempt = 0; attempt < 200 && !card; attempt++) {
    card = f.events.find(
      (event) => event.kind === 'conversation-interaction' && event.payload.status === 'pending'
    )?.payload
    if (!card) await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert(card, 'expected Node approval')
  assert.equal(card.message, code)
  await f.runtime.answer({ projectRoot: f.workspace, sessionId: 'session-1' }, card.id, {
    approved: false,
  })
  await run.completed
  await assert.rejects(stat(join(f.workspace, 'ran.txt')), { code: 'ENOENT' })
  assert.equal(f.windows.begun, 0)
  assert.equal(f.lastState()?.kind, 'done')
})

const reviewReply = (data) =>
  JSON.stringify({
    summary: 'Verified work',
    objective: 'Review',
    completed: [],
    remaining: [],
    blockers: [],
    artifacts: [],
    suggestions: [],
    ...data,
  })

function reviewAssistant(reviews) {
  return async () =>
    modelFrom([], async function* (frame) {
      if (frame.materials.some((item) => item.origin === 'work-brief')) {
        const { memory, request } = JSON.parse(frame.compiledPrompt)
        let result = null
        if (memory) {
          const candidates = [
            '以后这个项目统一用 Bun',
            '以后直接在当前分支修改',
            '这个项目不需要兼容旧版本',
            '这个项目改用 pnpm',
          ]
          const statement = candidates.find((item) => request.includes(item))
          if (statement) {
            reviews.push({ scopes: memory.scopes, statement })
            result = {
              scope: memory.scopes.includes('project') ? 'project' : memory.scopes[0],
              statement,
              topic: statement.includes('pnpm')
                ? 'pnpm'
                : statement.includes('Bun')
                  ? 'Bun'
                  : statement.includes('分支')
                    ? '分支修改'
                    : '兼容旧版本',
            }
          }
        }
        yield { type: 'text', text: reviewReply({ memory: result }) }
      } else yield { type: 'text', text: '{"action":"delegate"}' }
      yield { type: 'finish', reason: 'stop' }
    })
}

test('assistant reads only the approved convention after successful publication and respects revocation', async (t) => {
  const reviews = []
  const f = await fixture(
    t,
    async function* (frame) {
      yield done(frame, '完成')
      yield { type: 'finish', reason: 'stop' }
    },
    { assistantModel: reviewAssistant(reviews) }
  )
  let authorized = true
  const sink = {
    ...f.sink,
    projectMemory: { authorized: () => authorized },
  }
  const scope = f.memory.forRun(f.workspace)
  const text = '修复构建。以后这个项目统一用 Bun。'
  await f.runtime.submit(sink, f.request(text, { automaticMemory: false })).completed
  await f.runtime.submit(sink, f.request(text, { automaticMemory: true, inputId: 'revoked' }))
    .completed
  authorized = false
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(await scope.list(), [])
  assert.equal(f.frames.length, 2)
  authorized = true
  await f.runtime.submit(sink, f.request(text, { inputId: 'approved' })).completed
  assert.equal(f.lastState().kind, 'done')
  for (let i = 0; i < 200 && (await scope.list()).length === 0; i++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(
    (await scope.list()).map((e) => e.content),
    ['以后这个项目统一用 Bun']
  )
  assert.equal(f.frames.length, 3)
  assert.ok(reviews.some((r) => r.statement === '以后这个项目统一用 Bun'))
  await f.runtime.submit(
    sink,
    f.request('这个项目改用 pnpm。', { automaticMemory: true, inputId: 'correction' })
  ).completed
  for (let i = 0; i < 200 && (await scope.list())[0]?.content !== '这个项目改用 pnpm'; i++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal((await scope.list())[0].content, '这个项目改用 pnpm')
  await f.runtime.submit(sink, f.request('帮我安装依赖', { inputId: 'read-again' })).completed
  const view = JSON.parse(f.frames.at(-1).materials.find((m) => m.origin === 'runtime-view').text)
  assert.deepEqual(
    view.partitions.runtime.recalledMemory.map((item) => item.text),
    ['这个项目改用 pnpm']
  )
})

test('project memory deletion checks the version displayed before another client edited it', async (t) => {
  const f = await fixture(t, async function* () {})
  const workspace = await realpath(f.workspace)
  const scope = f.memory.forRun(workspace)
  const item = {
    id: 'release',
    title: 'Release',
    description: 'Release process',
    type: 'work',
    content: 'before',
  }
  await scope.save(item)
  const signal = AbortSignal.timeout(2000)
  const id = 'auto-rule-branch'
  const text = '以后直接在当前分支修改'
  const reservation = await scope.reserveSuggestion(
    workspace,
    { id, text, value: text, source: 'b'.repeat(64), issuedAt: 1 },
    signal
  )
  await scope.acceptSuggestion(
    { id, title: text, description: text, content: text, type: 'work' },
    reservation,
    signal
  )
  await scope.withdrawSuggestion(workspace, id, 'c'.repeat(64), text, 2, signal)
  const visible = await f.memory.listEntries(workspace)
  assert.deepEqual(
    visible.map((entry) => entry.id),
    [item.id]
  )
  assert.equal((await scope.conventionState(id, signal)).revision, null)
  const [seen] = visible
  const update = await scope.save({ ...item, content: 'after', expectedRevision: seen.revision })
  await assert.rejects(f.memory.removeEntry(workspace, item.id, seen.revision), {
    code: 'CONFLICT',
  })
  assert.equal((await scope.list())[0].content, 'after')
  assert.equal((await f.memory.removeEntry(workspace, item.id, update.revision)).removed, true)
})

test('saves project memory from the work tree, recalls it in another session and respects disabled memory', {
  timeout: 30_000,
}, async (t) => {
  const text = '构建用 bun run build，先跑 bun install。'
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1) {
      const remember = branch(frame, 'execute', 'platform/remember')
      assert.ok(remember, 'The work tree offers scoped memory.save')
      const { use } = remember
      assert.deepEqual(use, { module: 'velaros:system', member: 'memory', operation: 'save' })
      yield execute(
        frame,
        `import {${use.member} as storage} from ${JSON.stringify(use.module)};
           const receipt = await storage.${use.operation}(${JSON.stringify({ text })});
           console.log('memory-saved:' + JSON.stringify(receipt));`
      )
    } else if (call === 3)
      yield execute(
        frame,
        "// 查构建记忆和网页能力\nimport {memory} from 'velaros:system';import {search} from 'velaros:web';console.log('memory-recall:' + JSON.stringify(await memory.recall({query:'构建'})));console.log('web-module:' + typeof search);"
      )
    else if (call === 5)
      yield execute(
        frame,
        "// 检查当前记忆操作\nimport {modules} from 'velaros:system';console.log('memory-available:'+(await modules.list({space:'system'})).items[0].operations.includes('memory.recall'));"
      )
    else yield done(frame, '好了')
    yield { type: 'finish', reason: 'stop' }
  })
  const scope = f.memory.forRun(await realpath(f.workspace))
  assert.deepEqual(await scope.list(), [])
  await f.runtime.submit(f.sink, f.request('记住项目的构建命令')).completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-3)))
  assert.match(JSON.stringify(f.frames[1]), /memory-saved:/u)
  assert.deepEqual(
    (await scope.list()).map(({ content }) => content),
    [text]
  )
  await f.runtime.submit(f.sink, f.request('构建怎么跑', { sessionId: 'session-2' })).completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-3)))
  assert.deepEqual(branch(f.frames[2], 'orient', 'platform/recall').use, {
    module: 'velaros:system',
    member: 'memory',
    operation: 'recall',
  })
  assert.doesNotMatch(JSON.stringify(f.frames[2]), /memory-recall:/u)
  assert.match(JSON.stringify(f.frames[3]), /构建用 bun run build/u)
  assert.match(JSON.stringify(f.frames[3]), /web-module:function/u)
  await f.runtime.submit(f.sink, f.request('再问一次', { memory: false, sessionId: 'session-3' }))
    .completed
  assert.equal(branch(f.frames[4], 'orient', 'platform/recall'), undefined)
  assert.equal(branch(f.frames[4], 'execute', 'platform/remember'), undefined)
  assert.match(JSON.stringify(f.frames[5]), /memory-available:false/u)
  assert.doesNotMatch(JSON.stringify(f.frames[5]), /构建用 bun run build/u)
})

test('discovers project and browser capabilities on demand and settles the session browser', {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1)
      yield execute(
        frame,
        "// 查看代码能力\nimport {open} from 'velaros:browser';import {modules} from 'velaros:system';console.log('browser-module:'+typeof open);console.log('mounted:'+JSON.stringify(await modules.list({limit:64}))); "
      )
    else yield done(frame, '好了')
    yield { type: 'finish', reason: 'stop' }
  })
  await f.runtime.submit(f.sink, f.request('有哪些模块')).completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-3)))
  assert.match(JSON.stringify(f.frames[0]), /还没进站点/u)
  const observed = JSON.stringify(f.frames[1])
  assert.match(observed, /browser-module:function/u)
  for (const moduleId of [
    'velaros:browser',
    'velaros:devtools',
    'velaros:cdp',
    'velaros:web',
    'velaros:project',
    'velaros:code',
    'velaros:images',
    'velaros:agents',
    'velaros:sandbox',
    'velaros:features',
  ])
    assert(observed.includes(moduleId), moduleId)
  assert(!observed.includes('velaros:office'))
  assert.equal(branch(f.frames[0], 'execute', 'workbench.sandbox/rehearse').use.operation, 'create')
  assert.equal(
    branch(f.frames[0], 'investigate', 'workbench.features/custom').use.operation,
    'search'
  )
  assert.deepEqual(f.browserCalls, [
    ['conversation', 'session-1'],
    ['settleRun', 'session-1'],
  ])
  const ref = { projectRoot: f.workspace, sessionId: 'session-1' }
  await Promise.all([f.runtime.deleteSession(ref), f.runtime.deleteSession(ref)])
  assert.deepEqual(
    f.browserCalls.filter(([kind]) => kind === 'leaveSite'),
    [['leaveSite', 'session-1']]
  )
})

test('installs a local Markdown Feature and loads its instructions on the next run', {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1)
      yield execute(
        frame,
        `import { validate, install } from 'velaros:features';
         const input = { path: 'example.md' };
         const definition = await validate(input);
         const feature = await install(input);
         console.log(definition.source + ':' + feature.installed);`
      )
    else if (call === 3)
      yield execute(
        frame,
        `import { list, load } from 'velaros:features';
         const [feature] = await list();
         console.log((await load({ id: feature.id })).instructions);`
      )
    else yield done(frame)
    yield { type: 'finish', reason: 'stop' }
  })
  await writeFile(
    join(f.workspace, 'example.md'),
    '---\nname: example\ndescription: Example Feature\n---\nExample instructions for Workbench.\n'
  )
  const installing = f.runtime.submit(f.sink, f.request('Install the local test Feature'))
  await installing.accepted
  const confirmation = await pendingConfirmation(f)
  await f.runtime.answer({ projectRoot: f.workspace, sessionId: 'session-1' }, confirmation.id, {
    approved: true,
  })
  await installing.completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-3)))
  assert.match(JSON.stringify(f.frames[1]), /markdown:true/u)
  await f.runtime.submit(f.sink, f.request('Load the installed Feature')).completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-3)))
  assert.match(JSON.stringify(f.frames[3]), /Example instructions for Workbench/u)
})

test('host image capability delivers project images and enforces the project path boundary', {
  timeout: 30_000,
}, async (t) => {
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1)
      yield execute(
        frame,
        "// 查看项目图片\nimport assert from 'node:assert/strict';import {view} from 'velaros:images';const result=await view({files:[{path:'tiny.png'},{path:'../outside.png'},{path:'broken.png'}]});assert.equal(result.files[2].error.code,'VALIDATION');assert.deepEqual(result.files[0].sent,{width:1,height:1});assert.equal(result.files[1].error.code,'PERMISSION');console.log('IMAGE-BOUNDARY-VERIFIED');"
      )
    else {
      assert.equal(frame.images.length, 1)
      assert.equal(frame.images[0].data, png)
      yield done(frame)
    }
    yield { type: 'finish', reason: 'stop' }
  })
  await writeFile(join(f.workspace, 'tiny.png'), Buffer.from(png, 'base64'))
  const corrupt = Buffer.from(png, 'base64')
  corrupt[52] ^= 1 // IDAT 校验和
  await writeFile(join(f.workspace, 'broken.png'), corrupt)
  await writeFile(join(f.directory, 'outside.png'), Buffer.from(png, 'base64'))
  await f.runtime.submit(f.sink, f.request('查看项目图片')).completed
  assert.equal(f.frames.length, 2)
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-3)))
  const receipt = f.events.find(
    (event) => event.kind === 'conversation-script' && event.payload.status === 'succeeded'
  )?.payload
  assert(receipt, JSON.stringify(f.events))
  assert.match(receipt.processOutput, /IMAGE-BOUNDARY-VERIFIED/u)
})

test('delivers the compressed preview of image-only guidance to the active model run', {
  timeout: 30_000,
}, async (t) => {
  const image = {
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a+9sAAAAASUVORK5CYII=',
    mediaType: 'image/png',
    label: 'guidance.png',
    preview: {
      mediaType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWAAAAABJRU5ErkJggg==',
    },
  }
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1) {
      entered.resolve()
      await resume.promise
      yield execute(frame, '// 观察当前状态\nconsole.log("ready")')
    } else {
      if (call === 2)
        assert.ok(
          frame.images.some(
            (entry) =>
              entry.data === image.preview.data && entry.mediaType === image.preview.mediaType
          )
        )
      yield done(frame)
    }
    yield { type: 'finish', reason: 'stop' }
  })
  const request = f.request('开始检查')
  const run = f.runtime.submit(f.sink, request)
  await entered.promise
  try {
    await f.runtime.guidance(request, { inputId: 'guide-image', text: '', images: [image] })
  } finally {
    resume.resolve()
  }
  await run.completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-3)))
  assert.ok(
    f.events.some(
      (event) => event.payload.kind === 'input-applied' && event.payload.inputId === 'guide-image'
    )
  )
})

test('queries project diagnostics and imports code tools directly in a regular run', {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1)
      yield execute(
        frame,
        "// 查询项目并使用代码工具\nimport {query} from 'velaros:code';console.log('DIAGNOSTICS:'+JSON.stringify(await query({intent:'diagnostics',path:'answer.ts'})));const tools=['ts-morph','prettier','jsonc-parser','@ast-grep/napi','@playwright/test'];for(const name of tools)await import(name);console.log('CODE-TOOLS:'+tools.length);const {format}=await import('prettier');console.log('FORMATTED:'+await format('const n:number=42',{parser:'typescript',semi:false}));"
      )
    else yield done(frame)
    yield { type: 'finish', reason: 'stop' }
  })
  await writeFile(join(f.workspace, 'answer.ts'), 'export const answer: number = "wrong";')
  await f.runtime.submit(f.sink, f.request('检查代码')).completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-3)))
  const observed = JSON.stringify(f.frames[1])
  assert.match(observed, /DIAGNOSTICS:.*2322/u)
  assert.match(observed, /CODE-TOOLS:5/u)
  assert.match(observed, /FORMATTED:const n: number = 42/u)
})

test('access scope controls native writes outside the project', {
  timeout: 30_000,
}, async (t) => {
  // 让探针目标位于可写根之外，并为 macOS 的 Unix 套接字留出足够路径长度。
  const tempRoot = process.platform === 'darwin' ? '/tmp' : tmpdir()
  const writableTemp = await realpath(await mkdtemp(join(tempRoot, 'wb-scope-')))
  t.after(() => rm(writableTemp, { recursive: true, force: true }))
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) {
    const previous = process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    process.env[key] = writableTemp
  }
  const outside = join(build, 'sandbox-outside.txt')
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call % 2 === 1)
      yield execute(
        frame,
        `// 检查项目写入边界\nimport {writeFile} from 'node:fs/promises';await writeFile(${JSON.stringify(outside)},'outside');`
      )
    else yield done(frame, '已核验边界')
    yield { type: 'finish', reason: 'stop' }
  })
  await f.runtime.submit(f.sink, f.request('写入边界', { accessScope: 'project' })).completed
  await assert.rejects(stat(outside), { code: 'ENOENT' })
  const deniedScript = f.events.find(
    ({ kind, payload }) => kind === 'conversation-script' && payload.status === 'failed'
  )
  // Windows currently rejects this scoped script before launch when no write constraint is available.
  const denial =
    process.platform === 'win32'
      ? /workspace-write.*win32.*已拒绝以裸进程/u
      : /\b(?:EACCES|EPERM|EROFS)\b/u
  assert.match(deniedScript?.payload.error ?? '', denial)
  assert.match(JSON.stringify(f.frames[0]), /workspace-write sandbox/u)
  const changedScope = f.runtime.submit(f.sink, f.request('尝试切换范围', { accessScope: 'local' }))
  await assert.rejects(changedScope.accepted, /请新建会话/u)
  await assert.rejects(changedScope.completed, /请新建会话/u)
  assert.equal(f.frames.length, 2)

  const localEventStart = f.events.length
  await f.runtime.submit(
    f.sink,
    f.request('本机写入', { sessionId: 'session-local', accessScope: 'local' })
  ).completed
  const localScripts = f.events
    .slice(localEventStart)
    .filter(({ kind }) => kind === 'conversation-script')
  assert.ok(
    localScripts.some(({ payload }) => payload.status === 'succeeded'),
    JSON.stringify(localScripts)
  )
  assert.equal(await readFile(outside, 'utf8'), 'outside')
  assert.match(JSON.stringify(f.frames[2]), /full local access/u)
})

test('reports foreground compression until a new context is committed', async (t) => {
  let workRequests = 0
  let maintenanceRequests = 0
  const f = await fixture(t, async function* (frame) {
    if (frame.mode === 'maintenance') {
      const context = frame.materials.find((material) => material.origin === 'context-maintenance')
      if (!context) throw new Error('Unexpected maintenance request')
      maintenanceRequests += 1
      yield {
        type: 'tool-call',
        value: {
          id: 'submit-context',
          name: 'submit',
          input: {
            baseRevision: JSON.parse(context.text).material.baseRevision,
            summary: 'Preserve the request.',
            unresolved: [],
          },
        },
      }
    } else if (++workRequests === 1) {
      yield { type: 'error', code: 'context-limit', message: 'Context window exceeded' }
      return
    } else {
      yield done(frame)
    }
    yield { type: 'finish', reason: 'stop' }
  })
  await f.runtime.submit(f.sink, f.request('验证上下文压缩进度')).completed
  assert.equal(maintenanceRequests, 1)
  assert.equal(workRequests, 2)
  const compactions = f.events.filter((event) => event.payload.kind === 'context-compacted')
  assert.equal(compactions.length, 1)
  assert(compactions[0].payload.timestamp > 0)
  const states = f.events.filter((event) => event.type === 'state').map((event) => event.payload)
  const start = states.findIndex((state) => state.teamPhase === 'collecting-context')
  const applied = states.indexOf(compactions[0].payload)
  assert(start >= 0 && start < applied, JSON.stringify(states))
  assert.equal(states[applied + 1].teamPhase, 'building-prompt')
  assert(states.slice(applied + 1).some((state) => state.teamPhase === 'researching'))
  assert.equal(f.lastState()?.kind, 'done')
})

test('output truncation retries without reconnecting and ends in a resumable pause', async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'text', text: 'partial' }
    yield { type: 'finish', reason: 'length' }
  })
  await f.runtime.submit(f.sink, f.request('验证输出上限')).completed
  const states = f.events.filter((event) => event.type === 'state').map((event) => event.payload)
  assert.equal(
    states.filter((state) => state.teamPhase === 'retrying-output').length,
    2,
    JSON.stringify(states)
  )
  assert(!states.some((state) => state.kind === 'reconnecting' || state.kind === 'error'))
  assert.equal(states.at(-1).kind, 'aborted')
  assert.match(states.at(-1).message, /连续 3 次被截断/)
})

test('reports model reconnection until a retried response succeeds', async (t) => {
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1)
      throw Object.assign(new Error('Connection interrupted'), {
        code: 'MODEL_PROVIDER',
        retryAfterMs: 0,
      })
    yield done(frame)
    yield { type: 'finish', reason: 'stop' }
  })
  await f.runtime.submit(f.sink, f.request('重连测试')).completed
  const states = f.events.filter((event) => event.type === 'state').map((event) => event.payload)
  const retry = states.findIndex((state) => state.kind === 'reconnecting')
  assert.notEqual(retry, -1, JSON.stringify(states))
  assert.equal(states[retry].attempt, 1)
  assert(states[retry].maxAttempts >= 1)
  assert.equal(states[retry].message, 'Connection interrupted')
  const nextProgress = states
    .slice(retry + 1)
    .find(
      (state) => state.kind === 'turn-start' || state.kind === 'turn-end' || state.kind === 'phase'
    )
  assert(
    nextProgress?.kind === 'turn-end' ||
      (nextProgress?.kind === 'phase' && nextProgress.teamPhase !== 'researching'),
    JSON.stringify(states)
  )
  assert.equal(f.lastState()?.kind, 'done')
})

test('rejects a concurrent submission and cancellation aborts the active model', async (t) => {
  const f = await fixture(t, async function* (_frame, signal) {
    await new Promise((resolve) => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', resolve, { once: true })
    })
    signal.throwIfAborted()
  })
  const run = f.runtime.submit(f.sink, f.request('等着'))
  await run.accepted
  assert.throws(() => f.runtime.submit(f.sink, f.request('又一条')), /正在运行/u)
  assert.equal(
    (await f.runtime.cancel({ projectRoot: f.workspace, sessionId: 'session-1' })).aborted,
    true
  )
  await run.completed
  assert.equal(f.lastState()?.kind, 'aborted')
})

test('archives completed edits when the rest of a round is stopped', {
  timeout: 30_000,
}, async (t) => {
  let reachedWait
  const saves = []
  const waiting = new Promise((resolve) => {
    reachedWait = resolve
  })
  const f = await fixture(
    t,
    async function* (frame, signal, call) {
      if (call === 1) {
        yield execute(
          frame,
          `
import { commit } from 'velaros:project';
import { invoke } from 'velaros:workbench';
await commit({changes:[{path:'hello.txt',before:'before',after:'middle'}]});
await invoke({action:'editor.save',target:{kind:'document',id:'hello.txt',revision:'1'}});
`
        )
      } else if (call === 2) {
        reachedWait()
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        signal.throwIfAborted()
      } else {
        yield done(frame)
      }
      yield { type: 'finish', reason: 'stop' }
    },
    {
      trackCommits: true,
      workbenchAgent: () => ({
        async call(_method, input) {
          assert.equal(input.action, 'editor.save')
          const before = await readFile(file, 'utf8')
          await writeFile(file, 'after')
          saves.push({ path: 'hello.txt', before, after: 'after', savedAt: Date.now() })
          return { ok: true, value: { saved: true } }
        },
        close() {},
        editorSaves: async () => saves,
      }),
    }
  )
  const file = join(f.workspace, 'hello.txt')
  await writeFile(file, 'before')
  const run = f.runtime.submit(f.sink, f.request('改文件后停止', { workbenchAgent: true }))
  await run.accepted
  await waiting
  assert.equal(await readFile(file, 'utf8'), 'after')
  await f.runtime.cancel({ projectRoot: f.workspace, sessionId: 'session-1' })
  await run.completed
  const state = f.lastState()
  assert.equal(state?.kind, 'aborted')
  assert.equal(state.runChanges?.fileCount, 1)
  const record = await f.commits.read({
    workspaceRoot: f.workspace,
    sessionId: 'session-1',
    recordId: state.runChanges.recordId,
  })
  assert.equal(record?.changes[0]?.path, 'hello.txt')
  assert.equal(record.changes[0].patches.length, 2)
  assert.match(record.changes[0].patches[0], /\+middle/u)
  assert.match(record.changes[0].patches[1], /-middle[\s\S]*\+after/u)

  await f.runtime.submit(f.sink, f.request('继续但不改文件')).completed
  assert.equal(f.lastState()?.kind, 'done')
  assert.equal(f.lastState()?.runChanges, undefined)
})

test('provides enabled IDE instructions and delivers a pause to the next run', {
  timeout: 30_000,
}, async (t) => {
  const calls = []
  let paused
  let resumedEvent
  let modelWaiting
  const waiting = new Promise((resolve) => {
    modelWaiting = resolve
  })
  const f = await fixture(
    t,
    async function* (frame, signal, call) {
      if (call === 2) {
        yield execute(
          frame,
          "// Use Workbench\nimport { run } from 'velaros:workbench'; console.log(await run({ steps: [{ action: 'editor.open', args: { path: 'src/main.ts' } }] }));"
        )
      } else if (call === 3) {
        modelWaiting()
        await new Promise((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', resolve, { once: true })
        })
        signal.throwIfAborted()
      } else {
        yield done(frame)
      }
      yield { type: 'finish', reason: 'stop' }
    },
    {
      workbenchAgent: (_request, onPause, eventId) => {
        paused = onPause
        resumedEvent = eventId
        return {
          call: async (method, input) => {
            calls.push({ method, input })
            return { ok: true, value: {} }
          },
          close() {},
          checkpoint: async () => [
            {
              action: 'editor.open',
              args: { path: 'src/main.ts' },
              status: 'succeeded',
            },
          ],
        }
      },
    }
  )
  await f.runtime.submit(f.sink, f.request('Workbench off')).completed
  assert.match(
    branch(f.frames[0], 'execute', 'workbench.editor/editor').guidance,
    /第一个操作会请求聊天批准|first action requires approval/u
  )
  assert.doesNotMatch(f.frames[0].instructions, /editor\.applyEdits.*"oldText"/u)
  assert.doesNotMatch(
    f.frames[0].instructions,
    /declare module ["']velaros:workbench-workspace|workspace\.inspect\(/u
  )
  const background = Object.values(workflow(f.frames[0]))
    .flatMap(({ capabilities }) => capabilities)
    .find(({ module }) => module === 'velaros:workbench-workspace')
  assert.match(background.summary, /discover\(\)/u)
  assert.equal(background.operationCount, 7)
  assert.equal(paused, undefined)
  const stateRoot = join(f.directory, 'state', 'foundation-v1')
  const [sessionDir] = await readdir(stateRoot)
  const storageOptions = { path: join(stateRoot, sessionDir, 'context.sqlite') }
  // Recreate the binding emitted by a Workbench build from before the feature was installed.
  const old = localContextStorage(storageOptions)
  const session = 'session-1'
  const state = await old.load(session)
  const binding = state.records.find(({ title }) => title === 'runtime:binding')
  const current = JSON.parse(await old.get(session, binding.objectId))
  const previous = JSON.stringify({
    ...current,
    modules: current.modules.filter(
      (module) =>
        !['velaros:workbench', 'velaros:sandbox', 'velaros:features'].includes(module.moduleId)
    ),
  })
  const previousId = await old.put(session, previous)
  assert.ok(
    await old.compareAndSwap(session, state.version, {
      ...state,
      version: state.version + 1,
      records: state.records.map((record) =>
        record === binding ? { ...record, objectId: previousId, chars: previous.length } : record
      ),
    })
  )
  await old.close()

  const enabled = f.runtime.submit(f.sink, f.request('Workbench on', { workbenchAgent: true }))
  await enabled.accepted
  await waiting
  const editor = branch(f.frames[1], 'execute', 'workbench.editor/editor')
  assert.equal(editor.use.module, 'velaros:workbench')
  assert.match(editor.guidance, /run/u)
  for (const action of ['editor.applyEdits', 'editor.demonstrate'])
    assert.ok(editor.resources.some((resource) => resource.input.action === action))
  assert.deepEqual(
    calls.map(({ method }) => method),
    ['run']
  )
  assert.deepEqual(calls[0].input, {
    steps: [{ action: 'editor.open', args: { path: 'src/main.ts' } }],
  })
  paused({ eventId: 'pause-event', reason: 'USER_ESCAPE' })
  await enabled.completed
  assert.equal(f.lastState()?.kind, 'aborted')
  assert.match(f.lastState()?.message, /Esc/u)

  f.runtime.recordAgentEditUndo({
    projectRoot: f.workspace,
    sessionId: 'session-1',
    path: 'example.ts',
    line: 2,
    column: 4,
    rejected: 'let rejected = 1',
    restored: 'const original = 0',
    truncated: false,
  })
  await f.runtime.submit(f.sink, f.request('继续')).completed
  assert.equal(resumedEvent, 'pause-event')
  assert.match(f.frames.at(-1).instructions, /user paused the previous IDE run with Esc/u)
  assert.match(f.frames.at(-1).instructions, /"status":"succeeded"/u)
  assert.match(
    f.frames.at(-1).instructions,
    /"path":"example.ts".*"rejected":"let rejected = 1".*"restored":"const original = 0"/u
  )
  await f.runtime.submit(f.sink, f.request('Next turn')).completed
  assert.doesNotMatch(f.frames.at(-1).instructions, /"rejected":"let rejected = 1"/u)
  const reopened = localContextStorage(storageOptions)
  try {
    const migrated = await reopened.load(session)
    const audit = migrated.records.find(
      ({ title }) => title === 'workbench:prior-agent-module-binding'
    )
    assert.equal(await reopened.get(session, audit.objectId), previous)
  } finally {
    await reopened.close()
  }
})

test('cancel stops a running native Node process and closes its write window', {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t, async function* (frame) {
    yield execute(
      frame,
      "// 等待取消\nimport {writeFile} from 'node:fs/promises';await writeFile('started.txt','started');await new Promise(resolve=>setTimeout(resolve,30000));await writeFile('finished.txt','finished');"
    )
    yield { type: 'finish', reason: 'stop' }
  })
  const run = f.runtime.submit(f.sink, f.request('运行到取消'))
  await run.accepted
  let started = false
  for (let i = 0; i < 200 && !started; i++) {
    started = await stat(join(f.workspace, 'started.txt')).then(
      () => true,
      () => false
    )
    if (!started) await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert(started)
  await f.runtime.cancel({ projectRoot: f.workspace, sessionId: 'session-1' })
  await run.completed
  await assert.rejects(stat(join(f.workspace, 'finished.txt')), { code: 'ENOENT' })
  assert.equal(f.lastState()?.kind, 'aborted')
  assert.equal(f.windows.begun, f.windows.finished)
})

test('deleting a session clears its persistent goal and notes', async (t) => {
  const f = await fixture(t, async function* (frame) {
    yield done(frame)
    yield { type: 'finish', reason: 'stop' }
  })
  const ref = { projectRoot: f.workspace, sessionId: 'session-1' }
  assert.equal(await f.runtime.getGoal(ref), null)
  await f.runtime.submit(f.sink, f.request('随便说一句')).completed
  assert.equal(f.lastState()?.kind, 'done')
  await f.runtime.deleteSession(ref)
  assert.equal(await f.runtime.getGoal(ref), null)
})

test('text-only models receive the image fallback', async (t) => {
  const f = await fixture(
    t,
    async function* (frame) {
      yield done(frame)
      yield { type: 'finish', reason: 'stop' }
    },
    { imageInput: false }
  )
  await f.runtime.submit(
    f.sink,
    f.request('看图', {
      images: [
        { data: Buffer.from('fake').toString('base64'), mediaType: 'image/png', label: 'shot.png' },
      ],
    })
  ).completed
  assert.match(JSON.stringify(f.frames.at(-1)), /当前模型不能看图/u)
})

test('discovers npm metadata without loading implementation and imports the project version when used', {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1)
      yield execute(
        frame,
        "// 查看可用包目录\nimport {readFile} from 'node:fs/promises';const catalog=JSON.parse(await readFile(process.env.VELAROS_HOST_DIR+'/index.json','utf8'));console.log('PACKAGE:'+JSON.stringify(catalog.packages.find(pkg=>pkg.name==='prettier')));"
      )
    else if (call === 3)
      yield execute(
        frame,
        "// 按需使用项目依赖\nimport {format} from 'prettier';console.log(await format('source'));"
      )
    else yield done(frame)
    yield { type: 'finish', reason: 'stop' }
  })
  const dependency = join(f.workspace, 'node_modules', 'prettier')
  const marker = join(f.workspace, 'loaded.txt')
  await mkdir(dependency, { recursive: true })
  await writeFile(
    join(dependency, 'package.json'),
    JSON.stringify({ name: 'prettier', version: '1.0.0', type: 'module', exports: './index.js' })
  )
  await writeFile(
    join(dependency, 'index.js'),
    `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'loaded');export const format=(text)=>'WORKSPACE:'+text;`
  )
  await f.runtime.submit(f.sink, f.request('发现代码工具')).completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-3)))
  assert.match(JSON.stringify(f.frames[1]), /PACKAGE:.*workspace/u)
  await assert.rejects(stat(marker), { code: 'ENOENT' })
  await f.runtime.submit(f.sink, f.request('使用格式化')).completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-3)))
  assert.match(JSON.stringify(f.frames[3]), /WORKSPACE:source/u)
  assert.equal(await readFile(marker, 'utf8'), 'loaded')
})

test('native project sessions delegate to a visible peer and receive its completed result', {
  timeout: 30_000,
}, async (t) => {
  let peers
  const members = [
    { sessionId: 'session-1', title: '代码审查' },
    { sessionId: 'session-peer', title: '代码检查' },
  ]
  const prepared = []
  const outcomes = []
  const f = await fixture(
    t,
    async function* (frame, _signal, call) {
      if (call === 1)
        yield execute(
          frame,
          "// 交接代码检查\nimport {ask} from 'velaros:sessions';console.log('PEER:'+JSON.stringify(await ask({to:'session-peer',task:'检查项目代码并回复 child-proof'})));"
        )
      else yield done(frame, call === 2 ? 'child-proof' : 'parent-proof')
      yield { type: 'finish', reason: 'stop' }
    },
    { sessions: (request) => peers.forSession(request) }
  )
  const dispatcher = createWorkbenchConversationDispatcher(
    f.runtime,
    { has: () => false },
    { remove: async () => {} }
  )
  peers = new WorkbenchSessionPeers({
    runtime: dispatcher,
    assertAdmission: (request) => {
      assert.equal(request.projectRoot, f.workspace)
    },
    catalog: () => members,
    prepare: async (task) => {
      prepared.push(task)
      return { sink: f.sink, finish: async () => {} }
    },
    cancelPreparation: () => assert.fail('the prepared peer should be accepted'),
    prepareGuidance: async () => assert.fail('this case delegates a task, not guidance'),
    acceptGuidance: () => assert.fail('this case delegates a task, not guidance'),
  })
  t.after(() => peers.close())
  const off = f.runtime.subscribeRunOutcome((outcome) => outcomes.push(outcome))
  t.after(off)
  const run = f.runtime.submit(f.sink, f.request('交接任务'))
  const approval = await pendingConfirmation(f)
  assert.equal(prepared.length, 0)
  assert.match(JSON.stringify(approval), /session-peer/u)
  assert.match(JSON.stringify(approval), /检查项目代码并回复 child-proof/u)
  const ref = { projectRoot: f.workspace, sessionId: 'session-1' }
  await f.runtime.answer(ref, approval.id, { approved: true })
  await run.completed
  const summaries = await peers.forSession(f.request('查看')).list()
  assert.equal(summaries.find((peer) => peer.self).recentTasks[0].status, 'completed')
  assert.equal(summaries.find((peer) => !peer.self).recentTasks[0].summary, '')
  assert.equal(prepared.length, 1)
  assert.equal(
    f.frames.some((frame) => frame.background === 'routing'),
    false
  )
  assert.equal(f.frames.length, 3, JSON.stringify(f.events.slice(-4)))
  assert.match(JSON.stringify(f.frames[2]), /child-proof/u)
  assert.match(JSON.stringify(f.frames[2]), /completed/u)
  assert.deepEqual(
    outcomes.map((outcome) => outcome.result.answer),
    ['child-proof', 'parent-proof']
  )
  assert.equal(f.runtime.isRunning({ projectRoot: f.workspace, sessionId: 'session-1' }), false)
})

test('background consoles retain launch-project ownership across cwd and same-id sessions', {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(t, async function* () {
    yield { type: 'finish', reason: 'stop' }
  })
  const firstRoot = await realpath(f.workspace)
  const otherDirectory = join(f.directory, 'other-project')
  await mkdir(otherDirectory)
  const secondRoot = await realpath(otherDirectory)
  const first = f.shells.host(firstRoot, 'danger-full-access')
  const second = f.shells.host(secondRoot, 'danger-full-access')
  const changes = []
  const off = f.shells.addBackgroundTasksListener((event) => changes.push(event))
  t.after(off)
  const command = {
    file: process.execPath,
    args: [
      '-e',
      'console.log("console-ready");process.stdin.on("data",text=>console.log("echo:"+text.toString().trim()));',
    ],
  }
  const options = {
    sessionId: 'same-id',
    background: true,
    interactive: true,
    cwd: secondRoot,
    nativeCommand: command,
  }
  const a = (await first.runCommand('node interactive-test', options)).backgroundProcess
  const b = (await second.runCommand('node interactive-test', options)).backgroundProcess
  assert(a?.taskId && b?.taskId)
  const request = { taskId: a.taskId, sessionId: 'same-id' }
  assert.deepEqual(
    (await first.listBackgroundTasks({ sessionId: 'same-id' })).map((task) => task.id),
    [a.taskId]
  )
  assert.deepEqual(
    (await second.listBackgroundTasks({ sessionId: 'same-id' })).map((task) => task.id),
    [b.taskId]
  )
  await assert.rejects(f.shells.writeConsoleInput({ ...request, text: 'foreign' }, secondRoot), {
    code: 'NOT_FOUND',
  })
  await assert.rejects(f.shells.terminateBackgroundTask({ ...request, force: true }, secondRoot), {
    code: 'NOT_FOUND',
  })
  await assert.rejects(
    f.shells.writeConsoleInput({ ...request, sessionId: 'other', text: 'foreign' }, firstRoot),
    { code: 'PERMISSION' }
  )
  assert.equal(
    (await f.shells.writeConsoleInput({ ...request, text: 'hello' }, firstRoot)).accepted,
    true
  )
  let output = ''
  for (let attempt = 0; attempt < 50 && !output.includes('echo:hello'); attempt++) {
    output = (await first.listBackgroundTasks({ taskId: a.taskId }))[0]?.recentOutput ?? ''
    if (!output.includes('echo:hello')) await new Promise((done) => setTimeout(done, 20))
  }
  assert.match(output, /echo:hello/u)
  assert.equal(
    (await f.shells.terminateBackgroundTask({ ...request, force: false }, firstRoot)).statusAfter,
    'exited'
  )
  assert.equal((await second.listBackgroundTasks({ onlyRunning: true })).length, 1)
  assert.equal(await f.shells.terminateSessionBackgroundTasks('same-id', secondRoot), 0)
  assert.equal((await second.listBackgroundTasks({ onlyRunning: true })).length, 0)
  assert(changes.some((event) => event.projectRoot === firstRoot && event.sessionId === 'same-id'))
  assert(changes.some((event) => event.projectRoot === secondRoot && event.sessionId === 'same-id'))
})

test('cancelling a console while its launch environment loads starts no process', {
  timeout: 30_000,
}, async (t) => {
  const workspace = await mkdtemp(join(build, 'console-cancel-'))
  await writeFile(
    join(workspace, 'server.cjs'),
    "require('node:fs').writeFileSync('started.txt','started');setInterval(()=>{},1000)"
  )
  const entered = Promise.withResolvers()
  const environment = Promise.withResolvers()
  const shells = new WorkbenchShellHostRegistry({
    getEnvironment: async () => {
      entered.resolve()
      return environment.promise
    },
  })
  t.after(() => shells.dispose())
  const controller = new AbortController()
  const starting = shells.startConsoleCommand(
    { sessionId: 'console-cancel', cwd: workspace, command: 'node server.cjs', sandbox: false },
    controller.signal
  )
  const cancelled = assert.rejects(starting, /cancel launch/u)
  await entered.promise
  controller.abort(new Error('cancel launch'))
  environment.resolve({ ...process.env })
  await cancelled
  assert.deepEqual(await shells.listBackgroundTasks(), [])
  await assert.rejects(stat(join(workspace, 'started.txt')), { code: 'ENOENT' })
})

test('an accepted console outlives cancellation of its launching call', {
  timeout: 30_000,
}, async (t) => {
  const workspace = await mkdtemp(join(build, 'console-accepted-'))
  await writeFile(join(workspace, 'server.cjs'), "console.log('READY');setInterval(()=>{},1000)")
  const shells = new WorkbenchShellHostRegistry()
  t.after(() => shells.dispose())
  const controller = new AbortController()
  const { task } = await shells.startConsoleCommand(
    { sessionId: 'console-accepted', cwd: workspace, command: 'node server.cjs', sandbox: false },
    controller.signal
  )
  controller.abort(new Error('the launching call ended'))

  let output = ''
  for (let attempt = 0; attempt < 100 && !output.includes('READY'); attempt++) {
    output = (
      await shells.readConsoleOutput({ taskId: task.id, sessionId: task.sessionId }, workspace)
    ).text
    if (!output.includes('READY')) await new Promise((done) => setTimeout(done, 20))
  }
  assert.match(output, /READY/u)
  assert.equal(
    (await shells.listBackgroundTasks({ taskId: task.id }, workspace))[0]?.status,
    'running'
  )
})

test('real child execution reaches the Workbench thread transcript before resources close', {
  timeout: 30_000,
}, async (t) => {
  const f = await fixture(
    t,
    async function* (frame, _signal, call) {
      if (call === 1)
        yield execute(
          frame,
          "// 派发独立审查\nimport {start,wait} from 'velaros:agents';const job=await start({title:'检查输出，保留标点',task:'打印 CHILD_TRACE_PROOF 再完成'});await wait({id:job.id});"
        )
      else if (call === 2)
        yield execute(
          frame,
          "// 检查并提交\nimport {commit} from 'velaros:project';await commit({changes:[{path:'worker.txt',before:null,after:'worker'}]});console.log('CHILD_TRACE_PROOF'.repeat(800))"
        )
      else yield done(frame, call === 3 ? '子任务完成' : '父任务完成')
      yield { type: 'usage', inputTokens: 1000, outputTokens: 20, cacheReadTokens: 800 }
      yield { type: 'finish', reason: 'stop' }
    },
    { trackCommits: true }
  )
  const run = f.runtime.submit(f.sink, f.request('test child trace'))
  await run.accepted
  await run.completed
  assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-5)))
  assert.equal(
    branch(f.frames[1], 'execute', 'workbench.project/file-changes').use.operation,
    'commit'
  )
  assert.match(f.frames[0].instructions, /velaros:agents.*start.*resume.*title.*task.*input/u)
  const summary = f.lastState()?.runChanges
  assert.equal(summary?.fileCount, 1)
  const record = await f.commits.read({
    workspaceRoot: f.workspace,
    sessionId: 'session-1',
    recordId: summary.recordId,
  })
  assert.equal(record?.changes[0].path, 'worker.txt')
  const agents = f.events
    .filter((event) => event.kind === 'conversation-agent')
    .map((event) => event.payload)
  assert(
    agents.some(
      (agent) =>
        agent.status === 'completed' && agent.agentId && agent.title === '检查输出，保留标点'
    )
  )
  assert(
    agents.some((agent) =>
      agent.activity?.some(
        (item) =>
          item.kind === 'conversation-script' &&
          item.payload.status === 'succeeded' &&
          item.payload.processOutput?.includes('CHILD_TRACE_PROOF') &&
          item.payload.processOutput.length <= 6000 &&
          item.payload.processOutputTruncated
      )
    ),
    JSON.stringify(agents)
  )
  const usage = f.events
    .filter((event) => event.type === 'state' && event.payload.kind === 'usage-telemetry')
    .map((event) => event.payload)
  const unique = new Map(usage.map((item) => [item.requestId, item]))
  assert([...unique.values()].some((item) => item.agentRole === 'parent'))
  assert([...unique.values()].some((item) => item.agentRole === 'child'))
  assert.equal(
    [...unique.values()].filter((item) => item.coverage === 'known').length,
    f.frames.length
  )
})

test('persistent console survives task completion, is isolated and stops on session deletion', {
  timeout: 30000,
}, async (t) => {
  const f = await fixture(t, async function* (frame, _signal, call) {
    if (call === 1)
      yield execute(
        frame,
        "// 启动交付服务\nimport * as service from 'velaros:console';console.log(await service.start({command:'node server.cjs'}));"
      )
    else yield done(frame, '服务已交付')
    yield { type: 'usage', inputTokens: 1000, outputTokens: 20, cacheReadTokens: 800 }
    yield { type: 'finish', reason: 'stop' }
  })
  await writeFile(
    join(f.workspace, 'server.cjs'),
    "require('node:http').createServer((q,s)=>s.end('service-proof')).listen(0,'127.0.0.1',function(){console.log('READY:'+this.address().port)})"
  )
  const request = f.request('常驻服务')
  const run = f.runtime.submit(f.sink, request)
  await run.accepted
  await run.completed
  assert.equal(f.lastState()?.kind, 'done')
  const tasks = await f.shells.listBackgroundTasks(
    { sessionId: request.sessionId, onlyRunning: true },
    f.workspace
  )
  assert.equal(
    tasks.length,
    1,
    JSON.stringify({ tasks: await f.shells.listBackgroundTasks(), events: f.events })
  )
  const task = tasks[0]
  let output = ''
  for (let i = 0; i < 100 && !output.includes('READY:'); i++) {
    output = (
      await f.shells.readConsoleOutput(
        { taskId: task.id, sessionId: request.sessionId },
        f.workspace
      )
    ).text
    if (!output.includes('READY:')) await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const port = /READY:(\d+)/u.exec(output)?.[1]
  assert.ok(port, output)
  assert.equal(await (await fetch('http://127.0.0.1:' + port)).text(), 'service-proof')
  await assert.rejects(
    f.shells.readConsoleOutput({ taskId: task.id, sessionId: 'other' }, f.workspace)
  )
  await f.runtime.deleteSession({ projectRoot: f.workspace, sessionId: request.sessionId })
  assert.equal((await f.shells.listBackgroundTasks({ onlyRunning: true }, f.workspace)).length, 0)
})

test('project workflow adapts verification to the chosen depth and keeps one write route', async (t) => {
  for (const [reasoningLevel, expected] of Object.entries({
    low: undefined,
    medium: /run the closest check to the changed entry point|最贴近改动入口的一项检查/u,
    high: /existing checks for the affected entry point and its direct callers|受影响入口及直接调用方/u,
    xhigh:
      /Verify the original failure path, then the callers and package boundaries|先复查原失败路径/u,
    max: /Verify the original failure path, then the callers and package boundaries|先复查原失败路径/u,
  })) {
    await t.test(reasoningLevel, async (t) => {
      const f = await fixture(t, async function* (frame) {
        yield done(frame)
        yield { type: 'finish', reason: 'stop' }
      })
      const run = f.runtime.submit(f.sink, f.request('Locate a project symbol', { reasoningLevel }))
      await run.accepted
      await run.completed
      assert.equal(f.lastState()?.kind, 'done', JSON.stringify(f.events.slice(-5)))
      const frame = f.frames[0]
      if (expected) assert.match(frame.instructions, expected)
      else
        assert.doesNotMatch(
          frame.instructions,
          /changed entry point|direct callers|original failure path|最贴近改动入口|受影响入口及直接调用方|先复查原失败路径/u
        )
      assert.equal(branch(frame, 'execute', 'platform/project'), undefined)
      assert.equal(
        branch(frame, 'execute', 'workbench.project/file-changes').use.operation,
        'commit'
      )
      assert.equal(branch(frame, 'execute', 'platform/delegate-subtask').use.operation, 'start')
    })
  }
})

test('project Codex skills are discoverable and load as text without installation', async (t) => {
  let started = false
  const f = await fixture(t, async function* (frame) {
    if (!started) {
      started = true
      yield execute(
        frame,
        `
        import { search, load } from 'velaros:features'
        const [match] = await search({ query: 'sheet-audit' })
        if (match?.scope !== 'project') throw Error('project scope is missing')
        const skill = await load({ id: match.id })
        if (skill.feature.installed || skill.feature.grants.length) throw Error('unexpected skill install')
        console.log(skill.instructions)
      `
      )
    } else yield done(frame)
    yield { type: 'finish', reason: 'stop' }
  })
  const skill = join(f.workspace, '.agents', 'skills', 'sheet-audit')
  await mkdir(skill, { recursive: true })
  await writeFile(
    join(skill, 'SKILL.md'),
    '---\nname: sheet-audit\ndescription: Verify report totals.\n---\nCHECK_SHEET_TOTALS\n'
  )
  const run = f.runtime.submit(f.sink, f.request('Review report totals'))
  await run.accepted
  await run.completed
  const receipt = f.events.find(
    (event) => event.kind === 'conversation-script' && event.payload.status === 'succeeded'
  )?.payload
  assert.match(receipt?.processOutput ?? '', /CHECK_SHEET_TOTALS/u)
})

test('disabled Python is not resolved through PATH for ADE chat', async (t) => {
  let started = false
  let checks = 0
  const f = await fixture(
    t,
    async function* (frame) {
      if (!started) {
        started = true
        yield execute(frame, 'print(123*456)', { language: 'python' })
      } else yield done(frame)
      yield { type: 'finish', reason: 'stop' }
    },
    {
      resolvePython: async () => {
        checks++
        return undefined
      },
    }
  )
  const run = f.runtime.submit(f.sink, f.request('计算乘积'))
  await run.accepted
  await run.completed
  assert.ok(checks > 0)
  assert.ok(started)
  assert.equal(
    f.events.some(
      (event) =>
        event.kind === 'conversation-script' &&
        event.payload.status === 'succeeded' &&
        event.payload.language === 'python'
    ),
    false
  )
})

test('removing the Python installation revokes an already opened ADE session', async (t) => {
  const generation = new AbortController()
  let started = false
  const f = await fixture(
    t,
    async function* (frame) {
      if (!started) {
        started = true
        generation.abort()
        yield execute(frame, 'print(123*456)', { language: 'python' })
      } else yield done(frame)
      yield { type: 'finish', reason: 'stop' }
    },
    {
      resolvePython: async () => ({
        name: 'python',
        generation: 'removed',
        executable: process.execPath,
        revoked: generation.signal,
      }),
    }
  )
  const run = f.runtime.submit(f.sink, f.request('计算乘积'))
  await run.accepted
  await run.completed
  assert.ok(started)
  assert.ok(
    f.events.some(
      (event) =>
        event.kind === 'conversation-script' &&
        event.payload.status === 'failed' &&
        event.payload.language === 'python'
    )
  )
})

test('Python host traces identify the actual interpreter and deliver its output', async (t) => {
  const pythonExecutable = process.env.WORKBENCH_TEST_PYTHON_EXECUTABLE
  const python = pythonExecutable ?? (process.platform === 'win32' ? 'python.exe' : 'python3')
  if (pythonExecutable) assert.equal(spawnSync(python, ['--version']).status, 0)
  else if (spawnSync(python, ['--version']).status !== 0) return t.skip('Python 3 not available')
  let started = false
  const f = await fixture(
    t,
    async function* (frame) {
      if (!started) {
        started = true
        const script = pythonExecutable
          ? "import sys, os, pandas; print(sys.executable); assert os.environ['PYTHONNOUSERSITE'] == '1'; print(pandas.Series([123]).iloc[0] * 456)"
          : 'print(123*456)'
        yield execute(frame, script, { language: 'python' })
      } else yield done(frame)
      yield { type: 'finish', reason: 'stop' }
    },
    {
      resolvePython: async () => ({
        name: 'python',
        generation: 'fixture',
        executable: spawnSync(python, ['-c', 'import sys;print(sys.executable)'], {
          encoding: 'utf8',
        }).stdout.trim(),
      }),
    }
  )
  const run = f.runtime.submit(f.sink, f.request('计算乘积'))
  await run.accepted
  await run.completed
  const receipt = f.events.find(
    (event) => event.kind === 'conversation-script' && event.payload.status === 'succeeded'
  )?.payload
  assert.equal(receipt?.language, 'python')
  assert.match(receipt.processOutput, /56088/)
  if (pythonExecutable) assert.ok(receipt.processOutput.includes(pythonExecutable))
})

test('peer cancellation cannot release a later handoff before the first admission', async (t) => {
  const starts = []
  const listeners = new Set()
  const admitted = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const peers = new WorkbenchSessionPeers({
    runtime: {
      isRunning: () => false,
      subscribeRunOutcome: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      submit: (_, task) => {
        starts.push(task.text)
        entered.resolve()
        const accepted = starts.length === 1 ? admitted.promise : Promise.resolve()
        void accepted.then(() => {
          for (const listener of listeners)
            listener({
              ...task,
              result: { session: task.sessionId, status: 'completed', answer: 'ok', reason: null },
            })
        })
        return { accepted }
      },
    },
    assertAdmission: () => {},
    catalog: () => [{ sessionId: 'source' }, { sessionId: 'target' }],
  })
  t.after(() => peers.close())
  const port = peers.forSession({
    projectRoot: process.cwd(),
    sessionId: 'source',
    model: {
      provider: 'openrouter',
      model: 'test-model',
      apiKey: 'test',
      baseURL: 'http://localhost',
    },
  })
  const ask = (task, signal = new AbortController().signal) =>
    port.ask({ to: 'target', task }, signal)
  const first = ask('one')
  await entered.promise
  const cancellation = new AbortController()
  const second = ask('two', cancellation.signal)
  cancellation.abort()
  await assert.rejects(second)
  const third = ask('three')
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(starts.length, 1)
  admitted.resolve()
  await Promise.all([first, third])
  assert.equal(starts.length, 2)
  assert.match(starts[1], /three$/u)
  assert.equal(listeners.size, 0)
})

test('work brief reads actual execution and scopes follow-up suggestions to the submitted input', async (t) => {
  const requests = []
  const f = await fixture(
    t,
    async function* (frame, _signal, call) {
      if (call === 1) {
        yield { type: 'text', text: '正在核查订单' }
        yield execute(frame, "console.log('checked-orders')")
      } else yield done(frame, '已核查')
      yield { type: 'finish', reason: 'stop' }
    },
    {
      assistantModel: async () =>
        modelFrom(
          requests,
          async function* (input) {
            if (input.materials.some((item) => item.origin === 'task-decision')) {
              yield {
                type: 'text',
                text:
                  requests.length === 1
                    ? '{"action":"delegate","relation":"new"}'
                    : '{"action":"delegate","relation":"continue","turn":0}',
              }
              yield { type: 'finish', reason: 'stop' }
              return
            }
            yield {
              type: 'text',
              text: JSON.stringify({
                summary: '检查已运行',
                review: {
                  topic: 'new',
                  confirmed: ['核对有效订单'],
                  revoked: ['旧口径'],
                  criteria: ['核验订单'],
                  gaps: ['待重跑'],
                },
                objective: '检查',
                completed: ['核查'],
                remaining: ['复测'],
                blockers: [],
                artifacts: [],
                suggestions: [
                  { title: '复测', reason: '有变更', prompt: '复测变更', confidence: 0.8 },
                ],
              }),
            }
            yield { type: 'finish', reason: 'stop' }
          },
          'brief-assistant'
        ),
    }
  )
  const payload = f.request('检查订单')
  const delivered = []
  const unsubscribe = f.runtime.subscribeRunOutcome((outcome) =>
    delivered.push(outcome.result.answer)
  )
  await f.runtime.submit(f.sink, payload).completed
  unsubscribe()
  assert.deepEqual(delivered, ['已核查'])
  const suggestions = await f.runtime.nextSuggestions(payload, payload.inputId, 'zh')
  assert.equal(requests.length, 2)
  assert(requests[0].materials.some((m) => m.origin === 'task-decision'))
  assert.match(requests[1].compiledPrompt, /succeeded/u)
  assert.equal(suggestions[0]?.prompt, '复测变更')
  assert.equal((await f.runtime.taskBrief(payload)).summary, '检查已运行')
  assert.deepEqual(await f.runtime.nextSuggestions(payload, payload.inputId, 'en'), [])
  const next = f.request('继续复测')
  await f.runtime.submit(f.sink, next).completed
  await f.runtime.nextSuggestions(next, next.inputId, 'zh')
  assert.equal(
    requests.filter((r) => r.materials.some((m) => m.origin === 'task-decision')).length,
    1
  )
  const firstWork = f.frames[0],
    followup = f.frames.at(-1)
  assert.ok(firstWork.cacheKey)
  assert.ok(requests[0].cacheKey)
  assert.notEqual(requests[0].cacheKey, requests[1].cacheKey)
  assert.notEqual(firstWork.cacheKey, requests[0].cacheKey)
  assert.equal(followup.cacheKey, firstWork.cacheKey)
  assert.equal(followup.instructions, firstWork.instructions)
  assert.deepEqual(followup.response.tools, firstWork.response.tools)
  assert.doesNotMatch(JSON.stringify(followup.history), /Referenced exchange/)
  assert.doesNotMatch(followup.dynamic.text, /Referenced exchange/)
  assert.match(JSON.stringify(followup), /已核查/)
  const evidence = JSON.parse(requests[1].compiledPrompt)
  assert.equal(evidence.delivery, 'submitted')
  assert.equal(evidence.answer, '已核查')
  const state = JSON.parse(requests.at(-1).compiledPrompt).topics[0]
  assert.deepEqual(state.confirmed, ['核对有效订单'])
  assert.deepEqual(state.revoked, ['旧口径'])
  assert.deepEqual(state.gaps, ['待重跑'])
  assert.doesNotMatch(followup.dynamic.text, /核对有效订单|旧口径/)
  assert.doesNotMatch(followup.instructions, /核对有效订单/)
})

test('project rules in Workbench use the assistant only for workspace decisions', async (t) => {
  const reviews = []
  const f = await fixture(
    t,
    async function* (frame) {
      yield done(frame, '完成')
      yield { type: 'finish', reason: 'stop' }
    },
    { assistantModel: reviewAssistant(reviews) }
  )
  const sink = {
    ...f.sink,
    projectMemory: { authorized: () => true },
  }
  const scope = f.memory.forRun(f.workspace)
  await f.runtime.submit(sink, f.request('我喜欢写周报时先列风险。')).completed
  await f.runtime.submit(
    sink,
    f.request('以后直接在当前分支修改。', { sourceSessionId: 'parent', inputId: 'delegated' })
  ).completed
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(await scope.list(), [])
  const text = '这个项目不需要兼容旧版本'
  await f.runtime.submit(sink, f.request(text + '。')).completed
  for (let i = 0; i < 200 && !(await scope.list()).length; i++)
    await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(
    (await scope.list()).map((e) => e.content),
    [text]
  )
  await f.runtime.submit(sink, f.request('重构时如何处理旧版？', { sessionId: 'another' }))
    .completed
  const frame = JSON.parse(f.frames.at(-1).materials.find((m) => m.origin === 'runtime-view').text)
  assert.deepEqual(
    frame.partitions.runtime.recalledMemory.map((m) => m.text),
    [text]
  )
  assert.ok(reviews.some((r) => r.statement === text))
  assert.equal(f.frames.filter((f) => f.background === 'memory').length, 0)
})

for (const route of ['answer', 'disabled', 'dependent'])
  test('task scheduler routes ADE ' + route, async (t) => {
    const direct = route === 'answer'
    const enabled = route !== 'disabled'
    let decisions = 0
    const f = await fixture(
      t,
      async function* (input) {
        yield done(input, 'main result')
        yield { type: 'finish', reason: 'stop' }
      },
      {
        assistantModel: enabled
          ? async () =>
              modelFrom([], async function* (input) {
                const decision = input.materials.some((item) => item.origin === 'task-decision')
                if (decision) decisions++
                yield {
                  type: 'text',
                  text: decision
                    ? direct
                      ? '{"action":"answer","relation":"independent","content":"aux result"}'
                      : '{"action":"answer","relation":"followup","content":"bad shortcut"}'
                    : '{}',
                }
                yield { type: 'finish', reason: 'stop' }
              })
          : false,
      }
    )
    const run = f.runtime.submit(
      f.sink,
      f.request(route === 'dependent' ? '之前定的方案呢？' : '你好')
    )
    await run.accepted
    await run.completed
    assert.deepEqual(
      f.events.filter((e) => e.kind === 'conversation-activity').map((e) => e.payload.activity),
      enabled ? ['orient', null] : []
    )
    assert.equal(decisions, Number(enabled))
    assert.doesNotMatch(JSON.stringify(f.events), /bad shortcut/)
    assert.equal(f.frames.length, Number(!direct))
    assert.match(JSON.stringify(f.events), direct ? /aux result/ : /main result/)
  })

for (const mode of ['approve', 'deny', 'cancel', 'never-ask', 'off'])
  test('ADE task skill approval ' + mode, { timeout: 15000 }, async (t) => {
    const metrics = []
    const approval = Promise.withResolvers(),
      decision = Promise.withResolvers()
    let reviews = 0
    const f = await fixture(
      t,
      async function* (frame, _, call) {
        yield call < 3
          ? execute(frame, 'console.log("private-result")')
          : done(frame, 'Verified the project release.')
        yield { type: 'finish', reason: 'stop' }
      },
      {
        confirmSkill: async (detail, _, signal) => {
          approval.resolve({ detail, signal })
          return decision.promise
        },
        enableSkillCapture: () => mode !== 'off',
        onEnvironment: (e) => metrics.push(e),
        assistantModel: async () =>
          modelFrom([], async function* (input) {
            const capture =
              input.materials.some((item) => item.origin === 'work-brief') &&
              JSON.parse(input.compiledPrompt).skill
            if (capture) {
              reviews++
              assert(!JSON.stringify(input).includes('private-result'))
            }
            yield {
              type: 'text',
              text: input.materials.some((item) => item.origin === 'work-brief')
                ? reviewReply({
                    skill: capture
                      ? {
                          save: true,
                          slug: 'check-release',
                          name: 'Release checks',
                          description: 'Verify release packaging',
                          reason: 'Reusable steps',
                          steps: ['Build the package', 'Check the version'],
                          verify: 'Check the hashes',
                        }
                      : null,
                  })
                : '{"action":"delegate"}',
            }
            yield { type: 'finish', reason: 'stop' }
          }),
      }
    )
    const req = f.request('Verify release', {
      permissionMode: mode === 'never-ask' ? mode : 'standard-open',
    })
    const run = f.runtime.submit(f.sink, req)
    await run.accepted
    await run.completed
    assert.equal(f.lastState().kind, 'done')
    await f.runtime.nextSuggestions(req, req.inputId, 'zh')
    assert.equal(metrics.filter((event) => event.counter === 'task.reviewAdopted').length, 1)
    if (mode === 'approve' || mode === 'deny' || mode === 'cancel') {
      const { detail, signal } = await approval.promise
      assert.match(detail, /Release checks/)
      if (mode === 'cancel') {
        await f.runtime.cancel(req)
        assert(signal.aborted)
      }
      decision.resolve(mode !== 'deny')
    }
    if (mode !== 'off' && mode !== 'cancel')
      for (
        let i = 0;
        i < 150 &&
        !metrics.some((e) => ['task.captureSaved', 'task.captureDeclined'].includes(e.counter));
        i++
      )
        await new Promise((resolve) => setTimeout(resolve, 10))
    const activities = f.events
      .filter((e) => e.kind === 'conversation-activity')
      .map((e) => e.payload.activity)
    assert.deepEqual(activities, ['orient', null])
    assert.equal(reviews, Number(mode !== 'off'))
    const path = join(f.workspace, 'skills', 'check-release', 'SKILL.md')
    const saved = mode === 'approve' || mode === 'never-ask'
    if (saved) assert.match(await readFile(path, 'utf8'), /Check the hashes/)
    else await assert.rejects(readFile(path), { code: 'ENOENT' })
    assert.equal(
      metrics.some((e) => e.counter === 'task.captureSaved'),
      saved
    )
    assert(!JSON.stringify(metrics).includes('private-result'))
  })

for (const revoked of [true, false])
  test('ADE schedules before main and respects revocation ' + revoked, async (t) => {
    const sequence = []
    let enabled = true
    const f = await fixture(
      t,
      async function* (frame) {
        sequence.push('main')
        assert.equal(JSON.stringify(frame).includes('Use the selected executables'), !revoked)
        yield done(frame)
        yield { type: 'finish', reason: 'stop' }
      },
      {
        enableEnvironment: () => true,
        assistantModel: async () =>
          modelFrom([], async function* (input) {
            if (input.materials.some((x) => x.origin === 'task-decision')) {
              sequence.push('assistant')
              enabled = !revoked
            }
            yield { type: 'text', text: '{"action":"delegate","tools":["node"]}' }
            yield { type: 'finish', reason: 'stop' }
          }),
      }
    )
    const run = f.runtime.submit(
      { ...f.sink, assistantAuthorized: () => enabled },
      f.request('完成检查')
    )
    await run.completed
    assert.deepEqual(sequence, ['assistant', 'main'])
  })
