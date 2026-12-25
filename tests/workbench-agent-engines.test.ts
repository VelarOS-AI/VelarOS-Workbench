import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

import { afterEach, beforeEach, describe, spyOn, test } from 'bun:test'

import { createWorkbenchConversationDispatcher } from '../src/main/conversation/WorkbenchConversationDispatcher'
import { WorkbenchConversationRecovery } from '../src/main/conversation/WorkbenchConversationRecovery'
import type {
  WorkbenchConversationRuntimeApi,
  WorkbenchConversationSink,
} from '../src/main/conversation/WorkbenchConversationRuntime'
import { WorkbenchSessionPeers } from '../src/main/conversation/WorkbenchSessionPeers'
import { CodexEngine } from '../src/main/engines/CodexEngine'
import { WorkbenchEngineConversationRuntime } from '../src/main/engines/WorkbenchEngineConversationRuntime'
import {
  EngineProcessCloseError,
  spawnEngineProcess,
  terminateEngineProcess,
  waitForEngineProcessClose,
  withTimeout,
} from '../src/main/engines/WorkbenchEngineProcess'
import { WorkbenchEngineSessionStore } from '../src/main/engines/WorkbenchEngineSessionStore'
import { CommandHelper } from '../src/main/workspace/CommandHelper'
import {
  ConversationInteractionNotice,
  type ConversationInteractionProjection,
  ConversationTextNotice,
  type ConversationTextProjection,
  ConversationThinkingNotice,
  ConversationToolCallNotice,
  type ConversationToolCallProjection,
  type WorkbenchConversationSendRequest,
  type WorkbenchConversationState,
  type WorkbenchPermissionConfirmationMode,
} from '../src/shared/workbenchConversation'

/** 假的 Codex app-server：JSON-RPC 握手、开 thread、跑一个回合（命令审批、改文件、计划、正文）。 */
const FakeCodex = String.raw`#!/usr/bin/env node
const fs = require('fs')
const path = require('path')
const readline = require('readline')
const log = (entry) => fs.appendFileSync(process.env.FAKE_ENGINE_LOG, JSON.stringify(entry) + '\n')
const out = (message) => process.stdout.write(JSON.stringify(message) + '\n')
if (process.argv[2] !== 'app-server') process.exit(2)
log({ codexProcess: process.pid })
const waiting = new Map()
let nextId = 1000
let threadSequence = 0
let turnSequence = 0
let held = false
const turns = new Map()
function gate(method, action) {
  if (held || process.env.FAKE_CODEX_HOLD_METHOD !== method) return action()
  held = true
  log({ codexHeld: method })
  const file = process.env.FAKE_CODEX_RELEASE_FILE
  let released = false
  const release = () => {
    if (released || !fs.existsSync(file)) return
    released = true
    watcher.close()
    action()
  }
  const watcher = fs.watch(path.dirname(file), release)
  release()
}
const rl = readline.createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
function request(method, params) {
  const id = nextId++
  out({ id, method, params })
  return new Promise((resolve) => waiting.set(id, resolve))
}
rl.on('line', (line) => {
  const message = JSON.parse(line)
  if (message.id !== undefined && message.method === undefined) {
    const resolve = waiting.get(message.id)
    if (resolve) resolve(message.result)
    return
  }
  log({ codex: message.method, params: message.params })
  switch (message.method) {
    case 'initialize': return gate(message.method, () => out(process.env.FAKE_CODEX_INITIALIZE_ERROR
      ? { id: message.id, error: { code: -32000, message: 'Initialize rejected' } }
      : { id: message.id, result: { userAgent: 'fake-codex' } }))
    case 'account/read': return out({ id: message.id, result: { account: { type: 'chatgpt', email: null, planType: 'pro' }, requiresOpenaiAuth: true } })
    case 'config/read': return out({ id: message.id, result: { config: { model_providers: { gateway: { name: 'Gateway' } } } } })
    case 'model/list': return out({ id: message.id, result: { data: [
      { id: 'gpt-x', model: 'gpt-x', displayName: 'GPT X', description: 'fast', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
    ], nextCursor: null } })
    case 'thread/start': {
      const threadId = 'thread-' + (++threadSequence)
      return gate(message.method, () => out({ id: message.id, result: { thread: { id: threadId } } }))
    }
    case 'thread/resume': return gate(message.method, () => out({ id: message.id, result: { thread: { id: message.params.threadId } } }))
    case 'thread/goal/set':
    case 'thread/goal/clear':
      return gate(message.method, () => out(process.env.FAKE_CODEX_GOAL_ERROR
        ? { id: message.id, error: { code: -32000, message: 'Goal storage unavailable' } }
        : { id: message.id, result: {} }))
    case 'turn/start': {
      const turnId = 'turn-' + (++turnSequence)
      const reply = () => out({ id: message.id, result: { turn: { id: turnId, status: 'inProgress', items: [] } } })
      if (process.env.FAKE_CODEX_EVENTS_BEFORE_REPLY) {
        gate(message.method, reply)
        return void turn(message.params, turnId)
      }
      return gate(message.method, () => { reply(); void turn(message.params, turnId) })
    }
    case 'turn/interrupt': {
      const { threadId, turnId } = message.params
      out({ id: message.id, result: {} })
      if (turns.get(threadId) === turnId) {
        turns.delete(threadId)
        out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted', error: null } } })
      }
      return
    }
  }
})
async function turn(params, turnId) {
  const threadId = params.threadId
  const cwd = params.cwd
  turns.set(threadId, turnId)
  out({ method: 'turn/started', params: { threadId, turn: { id: turnId } } })
  if (params.input.some((item) => item.type === 'text' && item.text.includes('slow'))) return
  out({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { last: { inputTokens: 25 }, modelContextWindow: 100 } } })
  out({ method: 'item/completed', params: { threadId, turnId, item: { id: 'compact', type: 'contextCompaction' } } })
  out({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'r1', delta: 'Thinking it over', summaryIndex: 0 } })
  out({ method: 'turn/plan/updated', params: { threadId, turnId, explanation: null, plan: [{ step: 'Run tests', status: 'inProgress' }] } })
  const command = { type: 'commandExecution', id: 'cmd-1', command: 'npm test', cwd, status: 'inProgress' }
  out({ method: 'item/started', params: { threadId, turnId, item: command } })
  const approval = await request('item/commandExecution/requestApproval', { threadId, turnId, itemId: 'cmd-1', command: 'npm test', cwd, reason: 'needs network' })
  log({ approval })
  const accepted = approval.decision === 'accept'
  if (accepted) out({ method: 'item/commandExecution/outputDelta', params: { threadId, turnId, itemId: 'cmd-1', delta: 'ok\n' } })
  out({ method: 'item/completed', params: { threadId, turnId, item: { ...command, status: accepted ? 'completed' : 'declined', exitCode: accepted ? 0 : null, aggregatedOutput: accepted ? 'ok\n' : null, durationMs: 5 } } })
  const change = { type: 'fileChange', id: 'fc-1', changes: [{ path: cwd + '/src/a.ts', kind: { type: 'update', move_path: null }, diff: '+x' }], status: 'inProgress' }
  out({ method: 'item/started', params: { threadId, turnId, item: change } })
  out({ method: 'item/completed', params: { threadId, turnId, item: { ...change, status: 'completed' } } })
  out({ method: 'turn/plan/updated', params: { threadId, turnId, explanation: null, plan: [{ step: 'Run tests', status: 'completed' }] } })
  out({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-1', delta: 'All ' } })
  out({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'msg-1', delta: 'done.' } })
  out({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: 'msg-1', text: 'All done.' } } })
  out({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', error: null } } })
  turns.delete(threadId)
}
`

interface Rig {
  root: string
  project: string
  log: string
  runtime: WorkbenchEngineConversationRuntime
  sessions: WorkbenchEngineSessionStore
  activity: string[]
  edited: string[][]
  env: Record<string, string>
}

let rig: Rig

beforeEach(async () => {
  const root = await mkdtemp(join(tmpdir(), 'workbench engines-'))
  const bin = join(root, 'bin')
  const project = join(root, 'project')
  await Promise.all([
    writeFile(join(root, 'log.jsonl'), ''),
    (async () => {
      await mkdir(bin, { recursive: true })
      await mkdir(project, { recursive: true })
      if (process.platform === 'win32') {
        await writeFile(join(bin, 'codex.cjs'), FakeCodex)
        await writeFile(join(bin, 'codex.cmd'), '@echo off\r\nnode "%~dp0codex.cjs" %*\r\n')
      } else {
        await writeFile(join(bin, 'codex'), FakeCodex)
        await chmod(join(bin, 'codex'), 0o755)
      }
    })(),
  ])
  const env: Record<string, string> = {
    PATH: [bin, process.env.PATH ?? ''].join(delimiter),
    HOME: process.env.HOME ?? root,
    FAKE_ENGINE_LOG: join(root, 'log.jsonl'),
  }
  const environment = { getEnvironment: async () => ({ ...process.env, ...env }) }
  const sessions = new WorkbenchEngineSessionStore(root)
  const activity: string[] = []
  const edited: string[][] = []
  rig = {
    root,
    project,
    log: join(root, 'log.jsonl'),
    sessions,
    activity,
    edited,
    env,
    runtime: new WorkbenchEngineConversationRuntime({
      engines: [new CodexEngine(environment, '0.0.0-test')],
      sessions,
      activity: () => ({
        beginCommand: () => {
          activity.push('begin')
          return () => activity.push('end')
        },
      }),
      projectFilesEdited: (_ref, paths) => edited.push([...paths]),
    }),
  }
})

afterEach(async () => {
  await rig.runtime.close()
  await rm(rig.root, { recursive: true, force: true })
})

interface Recorded {
  sink: WorkbenchConversationSink
  notices: Array<{ kind: string; payload: unknown }>
  states: WorkbenchConversationState[]
}

/** 记下这一轮的通知与状态；有卡在等回答时按 answer 回答。 */
function record(
  answer?: (
    card: ConversationInteractionProjection
  ) => Parameters<WorkbenchEngineConversationRuntime['answer']>[2]
): Recorded {
  const recorded: Recorded = {
    notices: [],
    states: [],
    sink: {
      notice: (kind, payload) => {
        recorded.notices.push({ kind, payload })
        const card = payload as ConversationInteractionProjection
        if (kind === ConversationInteractionNotice && card.status === 'pending' && answer)
          queueMicrotask(() => {
            void rig.runtime.answer(ref(), card.id, answer(card))
          })
      },
      state: (payload) => recorded.states.push(payload),
    },
  }
  return recorded
}

function ref(): { projectRoot: string; sessionId: string } {
  return { projectRoot: rig.project, sessionId: 'chat-1' }
}

function request(
  text: string,
  permissionMode: WorkbenchPermissionConfirmationMode,
  model?: string
): WorkbenchConversationSendRequest {
  return {
    ...ref(),
    inputId: 'input-1',
    text,
    locale: 'zh-CN',
    model: { provider: 'openrouter', model: 'unused', apiKey: '', baseURL: '' },
    reasoningLevel: 'xhigh',
    executionModes: [],
    permissionMode,
    memory: false,
    webSearchEngine: 'google',
    engine: { id: 'codex', model },
  }
}

async function run(recorded: Recorded, body: WorkbenchConversationSendRequest): Promise<void> {
  const { accepted, completed } = rig.runtime.submit(recorded.sink, body)
  await accepted
  await completed
}

function latest<T extends { id: string }>(recorded: Recorded, kind: string): Map<string, T> {
  const byId = new Map<string, T>()
  for (const notice of recorded.notices)
    if (notice.kind === kind) byId.set((notice.payload as T).id, notice.payload as T)
  return byId
}

async function readLog(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(rig.log, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

async function waitForEngineLog(
  predicate: (entry: Record<string, unknown>) => boolean
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await readLog()).some(predicate)) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail('The engine fixture did not reach its controlled wait')
}

describe('Codex engine', () => {
  test('cancelling preparation drains its reply without starting a turn', async () => {
    const release = join(rig.root, 'release-preparation')
    rig.env.FAKE_CODEX_HOLD_METHOD = 'thread/start'
    rig.env.FAKE_CODEX_RELEASE_FILE = release
    const submitted = rig.runtime.submit(record().sink, request('hello', 'never-ask'))
    await waitForEngineLog((entry) => entry.codexHeld === 'thread/start')
    let cancelled = false
    const cancellation = rig.runtime.cancel(ref()).then((result) => {
      cancelled = true
      return result
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(cancelled, false)
    await writeFile(release, 'release')
    assert.deepEqual(await cancellation, { aborted: true })
    await assert.rejects(submitted.accepted, /运行已停止/u)
    await assert.rejects(submitted.completed, /运行已停止/u)
    assert.equal(
      (await readLog()).some((entry) => entry.codex === 'turn/start'),
      false
    )
  })

  test('an unconfirmed stop keeps its owner and mapping until a late turn can be interrupted', async () => {
    const release = join(rig.root, 'release-turn')
    rig.env.FAKE_CODEX_HOLD_METHOD = 'turn/start'
    rig.env.FAKE_CODEX_RELEASE_FILE = release
    const first = record()
    const submitted = rig.runtime.submit(first.sink, request('slow held', 'never-ask'))
    await waitForEngineLog((entry) => entry.codexHeld === 'turn/start')
    const deletion = rig.runtime.deleteSession(ref())
    const other = { ...ref(), sessionId: 'chat-2' }
    const second = record()
    const otherRun = rig.runtime.submit(second.sink, {
      ...request('slow other', 'never-ask'),
      ...other,
    })
    await otherRun.accepted
    await assert.rejects(deletion, { code: 'TIMEOUT' })
    assert.equal(await rig.sessions.get('codex', ref()), 'thread-1')
    assert.throws(() => rig.runtime.submit(record().sink, request('again', 'never-ask')))
    assert.equal(
      first.states.some((state) => state.kind === 'aborted'),
      false
    )
    assert.equal(
      second.states.some((state) => state.kind === 'aborted'),
      false
    )

    await writeFile(release, 'release')
    await submitted.accepted
    await submitted.completed
    assert.equal(first.states.at(-1)?.kind, 'aborted')
    assert.equal(
      second.states.some((state) => state.kind === 'aborted'),
      false
    )
    assert.equal((await readLog()).filter((entry) => entry.codexProcess !== undefined).length, 1)
    assert.deepEqual(await rig.runtime.cancel(other), { aborted: true })
    await otherRun.completed
  }, 20_000)

  test('a service change starts a new process while the old turn can still be stopped', async () => {
    let provider: string | null = null
    const engine = new CodexEngine(
      { getEnvironment: async () => ({ ...process.env, ...rig.env }) },
      '0.0.0-test',
      { selection: async () => ({ provider }) }
    )
    const runtime = new WorkbenchEngineConversationRuntime({
      engines: [engine],
      sessions: rig.sessions,
    })
    try {
      const previous = runtime.submit(record().sink, request('slow first service', 'never-ask'))
      await previous.accepted
      provider = 'gateway'
      engine.configurationChanged()
      const current = runtime.submit(record().sink, {
        ...request('new service', 'never-ask'),
        sessionId: 'chat-2',
      })
      await current.accepted
      await current.completed
      assert.deepEqual(await runtime.cancel(ref()), { aborted: true })
      await previous.completed
      const log = await readLog()
      assert.equal(log.filter((entry) => entry.codexProcess !== undefined).length, 2)
      const latestThread = log.filter((entry) => entry.codex === 'thread/start').at(-1)
      assert.equal((latestThread?.params as Record<string, unknown>)?.modelProvider, 'gateway')
    } finally {
      await runtime.close()
    }
  })

  test('a known turn completes before its delayed start acknowledgement', async () => {
    const release = join(rig.root, 'release-acknowledgement')
    rig.env.FAKE_CODEX_HOLD_METHOD = 'turn/start'
    rig.env.FAKE_CODEX_RELEASE_FILE = release
    rig.env.FAKE_CODEX_EVENTS_BEFORE_REPLY = '1'
    const submitted = rig.runtime.submit(record().sink, request('hello', 'never-ask'))
    await submitted.accepted
    await submitted.completed
    await writeFile(release, 'release')
    await run(record(), request('next turn', 'never-ask'))
  })

  test('global close joins engine processes that are still initializing', async () => {
    let enterEnvironment!: () => void
    const entered = new Promise<void>((resolve) => {
      enterEnvironment = resolve
    })
    let releaseEnvironment!: (env: NodeJS.ProcessEnv) => void
    const environment = new Promise<NodeJS.ProcessEnv>((resolve) => {
      releaseEnvironment = resolve
    })
    const beforeSpawn = new WorkbenchEngineConversationRuntime({
      engines: [
        new CodexEngine(
          {
            getEnvironment: () => {
              enterEnvironment()
              return environment
            },
          },
          '0.0.0-test'
        ),
      ],
      sessions: rig.sessions,
    })
    const preparing = beforeSpawn.submit(record().sink, request('hello', 'never-ask'))
    await entered
    const beforeSpawnClose = beforeSpawn.close()
    releaseEnvironment({ ...process.env, ...rig.env })
    await beforeSpawnClose
    await assert.rejects(preparing.accepted, /运行已停止/u)
    await assert.rejects(preparing.completed, /运行已停止/u)
    assert.equal(
      (await readLog()).some((entry) => entry.codexProcess !== undefined),
      false
    )

    rig.env.FAKE_CODEX_HOLD_METHOD = 'initialize'
    rig.env.FAKE_CODEX_RELEASE_FILE = join(rig.root, 'never-release-initialize')
    const codexEnvironment = { getEnvironment: async () => ({ ...process.env, ...rig.env }) }
    const runtime = new WorkbenchEngineConversationRuntime({
      engines: [new CodexEngine(codexEnvironment, '0.0.0-test')],
      sessions: rig.sessions,
    })
    const submitted = runtime.submit(record().sink, request('hello', 'never-ask'))
    await waitForEngineLog((entry) => entry.codexHeld === 'initialize')
    const closing = runtime.close()
    assert.equal(runtime.close(), closing)
    await closing
    await assert.rejects(submitted.accepted, /运行已停止/u)
    await assert.rejects(submitted.completed, /运行已停止/u)
    const pid = (await readLog()).findLast(
      (entry) => typeof entry.codexProcess === 'number'
    )?.codexProcess
    assert.ok(typeof pid === 'number')
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  })

  test('a failed global close preserves the pending run until its actual completion', async () => {
    let finish!: () => void
    const stopped = new Promise<void>((resolve) => {
      finish = resolve
    })
    let finishClose!: () => void
    const processClose = new Promise<void>((resolve) => {
      finishClose = resolve
    })
    const runtime = new WorkbenchEngineConversationRuntime({
      sessions: rig.sessions,
      engines: [
        {
          id: 'codex',
          label: 'controlled engine',
          status: async () => ({ id: 'codex', available: true, models: [] }),
          run: async (input) => {
            input.accepted()
            await stopped
            return { status: 'aborted' }
          },
          close: async () => {
            await processClose
            throw new Error('Process close failed')
          },
        },
      ],
    })
    const recorded = record()
    const submitted = runtime.submit(recorded.sink, request('hello', 'never-ask'))
    await submitted.accepted
    let closeFinished = false
    const closing = runtime.close()
    void closing.catch(() => {
      closeFinished = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(closeFinished, false)
    finishClose()
    await assert.rejects(closing, /Process close failed/u)
    assert.equal(
      recorded.states.some((state) => state.kind === 'aborted'),
      false
    )
    let cancelled = false
    const cancellation = runtime.cancel(ref()).then((result) => {
      cancelled = true
      return result
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(cancelled, false)
    finish()
    assert.deepEqual(await cancellation, { aborted: true })
    await submitted.completed
  })

  test('a concurrent preparation failure remains an error after cancellation and process close', async () => {
    const release = join(rig.root, 'release-failed-initialize')
    rig.env.FAKE_CODEX_HOLD_METHOD = 'initialize'
    rig.env.FAKE_CODEX_RELEASE_FILE = release
    rig.env.FAKE_CODEX_INITIALIZE_ERROR = '1'
    const recorded = record()
    const submitted = rig.runtime.submit(recorded.sink, request('hello', 'never-ask'))
    await waitForEngineLog((entry) => entry.codexHeld === 'initialize')
    const cancellation = rig.runtime.cancel(ref())
    await writeFile(release, 'release')
    await assert.rejects(cancellation, /Initialize rejected/u)
    await assert.rejects(submitted.accepted, /Initialize rejected/u)
    await assert.rejects(submitted.completed, /Initialize rejected/u)
    assert.equal(recorded.states.at(-1)?.kind, 'error')
    const pid = (await readLog()).findLast(
      (entry) => typeof entry.codexProcess === 'number'
    )?.codexProcess
    assert.ok(typeof pid === 'number')
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  })

  test('an admitted failure rejects deletion and preserves the engine mapping despite cancellation', async () => {
    let finish!: () => void
    const failed = new Promise<void>((resolve) => {
      finish = resolve
    })
    const runtime = new WorkbenchEngineConversationRuntime({
      sessions: rig.sessions,
      engines: [
        {
          id: 'codex',
          label: 'controlled failure',
          status: async () => ({ id: 'codex', available: true, models: [] }),
          run: async (input) => {
            await input.sessionStarted('native-failure')
            input.accepted()
            await failed
            throw new Error('Protocol failed after acceptance')
          },
          close: async () => {},
        },
      ],
    })
    const recorded = record()
    const submitted = runtime.submit(recorded.sink, request('hello', 'never-ask'))
    await submitted.accepted
    const deletion = runtime.deleteSession(ref())
    finish()
    await assert.rejects(deletion, /Protocol failed after acceptance/u)
    await assert.rejects(submitted.completed, /Protocol failed after acceptance/u)
    assert.equal(await rig.sessions.get('codex', ref()), 'native-failure')
    assert.equal(recorded.states.at(-1)?.kind, 'error')
    await runtime.close()
  })

  test('termination records TERM and force failures while retaining the physical close receipt', async () => {
    const child = spawnEngineProcess(
      { executable: process.execPath, env: process.env },
      ['-e', 'setInterval(() => {}, 1000)'],
      rig.root
    )
    await once(child, 'spawn')
    const closed = waitForEngineProcessClose(child)
    let physicallyClosed = false
    void closed.then(() => {
      physicallyClosed = true
    })
    const original = CommandHelper.prototype.terminateForegroundProcess
    const signals: NodeJS.Signals[] = []
    const failing = spyOn(CommandHelper.prototype, 'terminateForegroundProcess').mockImplementation(
      (_pid, signal = 'SIGTERM') => {
        signals.push(signal)
        throw new Error(`Cannot send ${signal}`)
      }
    )
    try {
      await assert.rejects(
        terminateEngineProcess(child),
        (error: unknown) => error instanceof EngineProcessCloseError && error.errors.length === 2
      )
      assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
      assert.equal(physicallyClosed, false)
    } finally {
      failing.mockRestore()
      original.call(new CommandHelper(), child.pid, 'SIGKILL')
      await closed
    }
  })

  test('a goal setup failure rejects the input before starting a turn', async () => {
    rig.env.FAKE_CODEX_GOAL_ERROR = '1'
    const recorded = record()
    const submitted = rig.runtime.submit(recorded.sink, {
      ...request('finish the task', 'never-ask'),
      executionModes: ['goal'],
    })
    await assert.rejects(submitted.accepted, /Goal storage unavailable/u)
    await assert.rejects(submitted.completed, /Goal storage unavailable/u)
    assert.equal(
      (await readLog()).some((entry) => entry.codex === 'turn/start'),
      false
    )
    assert.deepEqual(recorded.states.at(-1), { kind: 'error', message: 'Goal storage unavailable' })
  })

  test('runs a turn: plan, command, file change and the answer', async () => {
    const recorded = record(() => assert.fail('standard mode should not ask for npm test'))
    await run(recorded, request('fix it', 'standard-open', 'gpt-x'))

    const texts = [...latest<ConversationTextProjection>(recorded, ConversationTextNotice).values()]
    assert.deepEqual(
      texts.map((text) => [text.phase, text.text]),
      [['accepted', 'All done.']]
    )
    assert.ok(recorded.notices.some((notice) => notice.kind === ConversationThinkingNotice))
    const tools = latest<ConversationToolCallProjection>(recorded, ConversationToolCallNotice)
    const toolList = [...tools.values()]
    const plan = toolList.find((tool) => tool.toolName === 'plan:update')
    assert.deepEqual(plan?.result, {
      explanation: undefined,
      plan: [{ step: 'Run tests', status: 'completed' }],
    })
    const command = toolList.find((tool) => tool.toolName === 'project:run')
    assert.equal(command?.title, 'npm test')
    assert.deepEqual(command?.result, { exitCode: 0, output: 'ok\n', durationMs: 5 })
    const edit = toolList.find((tool) => tool.toolName === 'project:edit')
    assert.equal(edit?.title, '编辑 src/a.ts')
    assert.deepEqual(rig.edited, [['src/a.ts']])
    assert.deepEqual(rig.activity, ['begin', 'end', 'begin', 'end'])
    assert.deepEqual(recorded.states.at(-1), { kind: 'done' })

    const log = await readLog()
    assert.deepEqual(log.find((entry) => entry.approval)?.approval, { decision: 'accept' })
    const turn = log.find((entry) => entry.codex === 'turn/start')?.params as Record<
      string,
      unknown
    >
    assert.equal(turn.approvalPolicy, 'on-request')
    assert.equal((turn.sandboxPolicy as Record<string, unknown>).type, 'workspaceWrite')
    assert.equal(turn.model, 'gpt-x')
    assert.ok(
      recorded.states.some(
        (state) => state.kind === 'context-usage-estimate' && state.percent === 25
      )
    )
    assert.ok(recorded.states.some((state) => state.kind === 'context-compacted'))
    assert.equal(
      log.some((entry) => entry.codex === 'thread/goal/clear'),
      false
    )
    assert.equal(await rig.sessions.get('codex', ref()), 'thread-1')
  })

  test('ask-every-time turns command approvals into cards', async () => {
    const recorded = record((card) => {
      assert.match(card.message, /^运行命令：npm test/u)
      return { declined: true }
    })
    await run(recorded, request('fix it', 'ask-every-time'))
    assert.deepEqual((await readLog()).find((entry) => entry.approval)?.approval, {
      decision: 'decline',
    })
    const command = [
      ...latest<ConversationToolCallProjection>(recorded, ConversationToolCallNotice).values(),
    ].find((tool) => tool.toolName === 'project:run')
    assert.equal(command?.error, '用户拒绝了这条命令。')
    const turn = (await readLog()).find((entry) => entry.codex === 'turn/start')?.params as Record<
      string,
      unknown
    >
    assert.equal(turn.approvalPolicy, 'untrusted')
  })

  test('status lists models; the reasoning level is clamped to what the model supports', async () => {
    const [codex] = await rig.runtime.status(true)
    assert.equal(codex?.available, true)
    assert.deepEqual(codex?.models, [
      { value: 'gpt-x', label: 'GPT X', description: 'fast', isDefault: true },
    ])
    await run(record(), request('hello', 'never-ask', 'gpt-x'))
    const turn = (await readLog()).filter((entry) => entry.codex === 'turn/start').at(-1)
      ?.params as Record<string, unknown>
    assert.equal(turn.effort, 'high')
    assert.equal(turn.approvalPolicy, 'never')
    assert.deepEqual(turn.sandboxPolicy, { type: 'dangerFullAccess' })
    // 下一轮接着同一条 thread
    await run(record(), request('again', 'never-ask', 'gpt-x'))
    const log = await readLog()
    assert.equal(log.filter((entry) => entry.codex === 'thread/start').length, 1)
    const resume = log.find((entry) => entry.codex === 'thread/resume')?.params as Record<
      string,
      unknown
    >
    assert.equal(resume.threadId, 'thread-1')
  })
})

describe('engine session ownership', () => {
  test('a failed identity write cannot publish a new mapping and retry persists that same identity', async () => {
    const directory = join(rig.root, 'agent-engines')
    await mkdir(directory)
    await mkdir(join(directory, 'sessions.json'))
    await assert.rejects(rig.sessions.set('codex', ref(), 'retry-thread'))
    assert.equal(await rig.sessions.get('codex', ref()), null)

    await rm(join(directory, 'sessions.json'), { recursive: true })
    await rig.sessions.set('codex', ref(), 'retry-thread')
    assert.equal(
      await new WorkbenchEngineSessionStore(rig.root).get('codex', ref()),
      'retry-thread'
    )
  })

  test('an engine ending without acceptance rejects both receipts', async () => {
    const runtime = new WorkbenchEngineConversationRuntime({
      sessions: rig.sessions,
      engines: [
        {
          id: 'codex',
          label: 'test engine',
          status: async () => ({ id: 'codex', available: true, models: [] }),
          run: async () => ({ status: 'completed' }),
          close: async () => {},
        },
      ],
    })
    const recorded = record()
    const submitted = runtime.submit(recorded.sink, request('hello', 'never-ask'))
    await assert.rejects(submitted.accepted, /未确认接纳/u)
    await assert.rejects(submitted.completed, /未确认接纳/u)
    assert.equal(recorded.states.at(-1)?.kind, 'error')
    await runtime.close()
  })

  test('new Codex identities preserve older Claude Code mappings until their chat is deleted', async () => {
    const other = { ...ref(), sessionId: 'chat-2' }
    const dir = join(rig.root, 'agent-engines')
    const file = join(dir, 'sessions.json')
    await mkdir(dir)
    await writeFile(
      file,
      JSON.stringify({
        sessions: [{ engine: 'claude-code', ...ref(), nativeId: 'claude-1', updatedAt: 1 }],
      })
    )
    await rig.sessions.set('codex', ref(), 'codex-1')
    await rig.sessions.set('codex', other, 'codex-2')
    assert.match(await readFile(file, 'utf8'), /claude-1/u)

    await rig.runtime.deleteSession(ref())

    const reopened = new WorkbenchEngineSessionStore(rig.root)
    assert.doesNotMatch(await readFile(file, 'utf8'), /claude-1/u)
    assert.equal(await reopened.get('codex', ref()), null)
    assert.equal(await reopened.get('codex', other), 'codex-2')
  })

  test('Codex persists its identity before the completed receipt', async () => {
    await run(record(), request('hello', 'never-ask'))
    const reopened = new WorkbenchEngineSessionStore(rig.root)
    assert.equal(await reopened.get('codex', ref()), 'thread-1')
  })
})

test('an already cancelled engine wait rejects even when its work has completed', async () => {
  const reason = new Error('cancelled before waiting')
  await assert.rejects(
    withTimeout(Promise.resolve('done'), 1_000, 'timed out', AbortSignal.abort(reason)),
    (error) => error === reason
  )
})

describe('conversation dispatcher', () => {
  test('deleting during peer preparation joins duplicate deletes and drains the cancelled journal', async () => {
    const recovery = new WorkbenchConversationRecovery(join(rig.root, 'dispatcher-events'))
    const target = ref()
    await rig.sessions.set('codex', target, 'old-thread')
    const preparing = gate()
    const releasePreparation = gate()
    const finishing = gate()
    const releaseFinish = gate()
    const completeRun = gate()
    let starts = 0
    let cancelledRuns = 0
    let platformDeletes = 0
    let settled = 0
    let preparationsCancelled = 0
    const platform = {
      isRunning: () => false,
      subscribeRunOutcome: () => () => {},
      submit: () => {
        starts += 1
        return { accepted: Promise.resolve(), completed: completeRun.promise }
      },
      cancel: async () => {
        cancelledRuns += 1
        completeRun.release()
        return { aborted: true }
      },
      deleteSession: async () => {
        platformDeletes += 1
      },
      close: async () => {},
    } as unknown as WorkbenchConversationRuntimeApi
    const dispatcher = createWorkbenchConversationDispatcher(platform, rig.runtime, recovery)
    dispatcher.subscribeRunSettled(() => {
      settled += 1
      assert.equal(dispatcher.isRunning(target), false)
    })
    const sink = record().sink
    const source = { ...target, sessionId: 'source-chat' }
    const peers = new WorkbenchSessionPeers({
      runtime: dispatcher,
      assertAdmission: (request) => {
        assert.equal(request.projectRoot, target.projectRoot)
      },
      catalog: () => [
        { sessionId: source.sessionId, title: 'source' },
        { sessionId: target.sessionId, title: 'target' },
      ],
      prepare: async (task, signal) => {
        const run = await recovery.begin(target, task.inputId, false)
        preparing.release()
        await releasePreparation.promise
        return {
          sink,
          finish: async ({ started }) => {
            assert.equal(started, false)
            assert.equal(signal.aborted, true)
            const event = await recovery.append(run, {
              type: 'state',
              payload: { kind: 'aborted', message: 'cancelled before execution' },
            })
            assert.equal(event.streamId, run.id)
            assert.equal(event.sequence, 1)
            assert.equal(typeof event.emittedAt, 'number')
            finishing.release()
            await releaseFinish.promise
          },
        }
      },
      prepareGuidance: async () => {},
      acceptGuidance: () => {},
      cancelPreparation: () => {
        preparationsCancelled += 1
      },
    })
    const answer = peers
      .forSession({ ...request('hi', 'never-ask'), ...source })
      .ask({ to: target.sessionId, task: 'hi' }, new AbortController().signal)
    void answer.catch(() => undefined)
    await preparing.promise
    assert.equal(dispatcher.isRunning(target), true)
    assert.equal(dispatcher.hasRunningConversation(target.projectRoot), true)
    assert.equal(
      dispatcher.hasRunningConversation(join(target.projectRoot, 'another-project')),
      false
    )
    const deletion = dispatcher.deleteSession(target)
    assert.equal(dispatcher.deleteSession(target), deletion)
    const cancellation = dispatcher.cancel(target)
    let deleted = false
    let cancelled = false
    void deletion.then(() => {
      deleted = true
    })
    void cancellation.then(() => {
      cancelled = true
    })
    assert.throws(() => dispatcher.submit(sink, { ...request('hi', 'never-ask'), ...target }))
    releasePreparation.release()
    await finishing.promise
    assert.equal(deleted, false)
    assert.equal(cancelled, false)
    assert.equal(settled, 0)
    assert.equal(dispatcher.isRunning(target), true)
    assert.equal(platformDeletes, 0)
    releaseFinish.release()
    await Promise.all([deletion, cancellation])
    await assert.rejects(answer)
    assert.equal(starts, 0)
    assert.equal(dispatcher.hasRunningConversation(target.projectRoot), false)
    assert.equal(platformDeletes, 1)
    assert.equal(await rig.sessions.get('codex', target), null)
    assert.equal(await recovery.read(target, {}, false), null)
    assert.equal(settled, 1)
    assert.equal(preparationsCancelled, 1)
    const caller = new AbortController()
    const next = dispatcher.submit(
      sink,
      {
        ...request('new input', 'never-ask'),
        ...target,
        engine: undefined,
      },
      caller.signal
    )
    await next.accepted
    caller.abort()
    assert.equal(cancelledRuns, 0)
    assert.equal(dispatcher.isRunning(target), true)
    assert.equal(dispatcher.hasRunningConversation(target.projectRoot), true)
    completeRun.release()
    await next.completed
    assert.equal(dispatcher.hasRunningConversation(target.projectRoot), false)
    assert.equal(starts, 1)
    peers.close()
    await dispatcher.close()
  })

  test('a failed backend delete waits for the other backend and journal before deletion and close reject', async () => {
    const recovery = new WorkbenchConversationRecovery(join(rig.root, 'dispatcher-events'))
    const target = ref()
    await recovery.begin(target, 'previous-input', false)
    const deletingEngine = gate()
    const releaseEngine = gate()
    const removingJournal = gate()
    const releaseJournal = gate()
    const failure = new Error('Platform deletion failed')
    let engineDeletes = 0
    let platformDeletes = 0
    let removes = 0
    let closes = 0
    const platform = {
      deleteSession: async () => {
        platformDeletes += 1
        throw failure
      },
      close: async () => {
        closes += 1
      },
    } as unknown as WorkbenchConversationRuntimeApi
    const engines = {
      deleteSession: async () => {
        engineDeletes += 1
        deletingEngine.release()
        await releaseEngine.promise
      },
      close: async () => {
        closes += 1
      },
    } as unknown as WorkbenchEngineConversationRuntime
    const dispatcher = createWorkbenchConversationDispatcher(platform, engines, {
      remove: async (ref) => {
        removes += 1
        removingJournal.release()
        await releaseJournal.promise
        await recovery.remove(ref)
      },
    })
    const deletion = dispatcher.deleteSession(target)
    await deletingEngine.promise
    const closing = dispatcher.close()
    assert.equal(dispatcher.close(), closing)
    assert.equal(dispatcher.deleteSession(target), deletion)
    let deleted = false
    let closed = false
    void deletion.catch(() => {
      deleted = true
    })
    void closing.catch(() => {
      closed = true
    })
    await assert.rejects(dispatcher.deleteSession({ ...target, sessionId: 'new-chat' }))
    assert.throws(() =>
      dispatcher.submit(record().sink, {
        ...request('hi', 'never-ask'),
        ...target,
      })
    )
    assert.equal(platformDeletes, 1)
    assert.equal(removes, 0)
    assert.equal(deleted, false)
    assert.equal(closed, false)
    releaseEngine.release()
    await removingJournal.promise
    assert.equal(deleted, false)
    assert.equal(closed, false)
    releaseJournal.release()
    await assert.rejects(deletion, (error) => error === failure)
    await assert.rejects(closing, (error) => error === failure)
    assert.equal(engineDeletes, 1)
    assert.equal(platformDeletes, 1)
    assert.equal(removes, 1)
    assert.equal(closes, 2)
    assert.equal(await recovery.read(target, {}, false), null)
  })

  test('engine requests go to the engine runtime, the rest to Platform; answers follow the running side', async () => {
    const calls: string[] = []
    let engineRunning = false
    const platform = new Proxy(
      {},
      {
        get:
          (_target, name: string) =>
          (...args: unknown[]) => {
            calls.push(`platform.${name}`)
            if (name === 'submit')
              return { accepted: Promise.resolve(), completed: Promise.resolve() }
            return Promise.resolve(args.length ? null : undefined)
          },
      }
    ) as unknown as WorkbenchConversationRuntimeApi
    const engines = {
      has: () => engineRunning,
      submit: () => {
        calls.push('engines.submit')
        return { accepted: Promise.resolve(), completed: Promise.resolve() }
      },
      answer: async () => void calls.push('engines.answer'),
      input: async () => void calls.push('engines.input'),
      cancel: async () => {
        calls.push('engines.cancel')
        return { aborted: true }
      },
      deleteSession: async () => void calls.push('engines.deleteSession'),
      cancelProject: async () => void calls.push('engines.cancelProject'),
      close: async () => void calls.push('engines.close'),
      status: async () => [],
    } as unknown as WorkbenchEngineConversationRuntime
    const dispatcher = createWorkbenchConversationDispatcher(
      platform,
      engines,
      new WorkbenchConversationRecovery(join(rig.root, 'dispatcher-events'))
    )
    const sink = record().sink
    const target = { projectRoot: '/work/app', sessionId: 'chat-1' }

    await dispatcher.submit(sink, {
      ...request('hi', 'never-ask'),
      ...target,
    }).completed
    await dispatcher.submit(sink, {
      ...request('hi', 'never-ask'),
      ...target,
      engine: undefined,
    }).completed
    await dispatcher.answer(target, 'card-1', { approved: true })
    engineRunning = true
    await dispatcher.answer(target, 'card-1', { approved: true })
    await dispatcher.input(target, 'yes')
    await dispatcher.cancel(target)
    await assert.rejects(
      dispatcher.guidance(target, { inputId: 'g', text: 'more' }),
      /不支持运行中引导/u
    )
    await dispatcher.deleteSession(target)
    await dispatcher.close()

    assert.deepEqual(calls, [
      'engines.submit',
      'platform.submit',
      'platform.answer',
      'engines.answer',
      'engines.input',
      'engines.cancel',
      'engines.deleteSession',
      'platform.deleteSession',
      'engines.close',
      'platform.close',
    ])
  })
})

function gate(): { promise: Promise<void>; release(): void } {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}
