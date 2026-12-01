import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

import { describe, test } from 'bun:test'

import { setWorkbenchMainLocale } from '../src/main/i18n/workbenchMainLocale'
import type {
  WorkbenchContentSearchTask,
  WorkbenchContentSearchTaskResult,
  WorkbenchContentSearchWorkerRequest,
  WorkbenchContentSearchWorkerResponse,
} from '../src/main/workspace/ContentSearchTask'
import {
  type WorkbenchContentSearchWorkerPort,
  WorkbenchContentSearchWorkerSession,
} from '../src/main/workspace/ContentSearchWorkerHost'

/**
 * 搜索 worker 会话（主进程这边）：久没有动静就结束 worker 并说卡在哪个文件上，心跳说明它还活着。
 * 取消的业务先返回，close 等物理退出，后继不能越过未完成的终止票；worker 意外退出，请求以错误结束。
 * worker 用假的，时间可控。
 */

class FakeSearchWorker extends EventEmitter implements WorkbenchContentSearchWorkerPort {
  public readonly requests: WorkbenchContentSearchWorkerRequest[] = []
  public terminated = false

  public postMessage(message: WorkbenchContentSearchWorkerRequest): void {
    this.requests.push(message)
  }

  public reply(response: WorkbenchContentSearchWorkerResponse): void {
    this.emit('message', response)
  }

  public terminate(): Promise<number> {
    this.terminated = true
    return Promise.resolve(1)
  }
}

const Task: WorkbenchContentSearchTask = {
  projectRoot: '/project',
  paths: ['a.ts', 'slow.ts'],
  openPaths: [],
  query: { query: 'needle', matchCase: false, wholeWord: false, regex: false },
  limit: 100,
  maxResultsPerFile: 100,
}

const Done: WorkbenchContentSearchTaskResult = {
  files: [],
  openPathsInScope: [],
  truncated: false,
  skippedLargeFileCount: 0,
}

function openSession(stallTimeoutMs: number) {
  const workers: FakeSearchWorker[] = []
  const session = new WorkbenchContentSearchWorkerSession(() => {
    const worker = new FakeSearchWorker()
    workers.push(worker)
    return worker
  }, stallTimeoutMs)
  return { session, workers }
}

function rejectsWith(code: string, message: RegExp) {
  return (error: unknown) => {
    const failure = error as { code?: string; message?: string }
    assert.equal(failure.code, code)
    assert.match(failure.message ?? '', message)
    return true
  }
}

void describe('content search worker session', () => {
  void test('a worker that goes quiet while scanning a file is ended, naming the file', async () => {
    const { session, workers } = openSession(50)
    const searching = session.search(Task)
    const worker = workers[0]!
    const { id } = worker.requests[0]!
    worker.reply({ id, kind: 'file', path: 'a.ts' })
    worker.reply({ id, kind: 'file', path: 'slow.ts' })

    await assert.rejects(searching, rejectsWith('TIMEOUT', /slow\.ts/u))
    assert.equal(worker.terminated, true)
  })

  void test('heartbeats keep a worker that waits on the disk going; a stall after one names no file', async () => {
    const { session, workers } = openSession(80)
    const searching = session.search(Task)
    const worker = workers[0]!
    const { id } = worker.requests[0]!
    worker.reply({ id, kind: 'file', path: 'a.ts' })
    // 比判定卡住的时限长得多，但一直有心跳。
    for (let beat = 0; beat < 6; beat += 1) {
      await delay(40)
      worker.reply({ id, kind: 'heartbeat' })
    }
    worker.reply({ id, kind: 'result', result: Done })
    assert.deepEqual(await searching, Done)
    assert.equal(worker.terminated, false)
    await session.close()
    assert.equal(worker.terminated, true)

    // 心跳说明上一个文件已经搜完：之后没了动静，不能怪到那个文件头上。
    const quiet = openSession(50)
    const stalled = quiet.session.search(Task)
    const quietWorker = quiet.workers[0]!
    const quietId = quietWorker.requests[0]!.id
    quietWorker.reply({ id: quietId, kind: 'file', path: 'a.ts' })
    quietWorker.reply({ id: quietId, kind: 'heartbeat' })
    await assert.rejects(stalled, (error: unknown) => {
      const failure = error as { code?: string; message?: string }
      assert.equal(failure.code, 'TIMEOUT')
      assert.doesNotMatch(failure.message ?? '', /a\.ts/u)
      return true
    })
  })

  void test('cancelling retires the worker until physical termination; late messages are ignored', async () => {
    const { session, workers } = openSession(60_000)
    const controller = new AbortController()
    const batches: unknown[] = []
    const searching = session.search(Task, {
      signal: controller.signal,
      onBatch: (batch) => batches.push(batch),
    })
    const worker = workers[0]!
    const { id } = worker.requests[0]!
    const terminated = Promise.withResolvers<number>()
    worker.terminate = () => {
      worker.terminated = true
      return terminated.promise
    }
    assert.equal((worker.requests[0] as { stream?: boolean }).stream, true)
    controller.abort()
    assert.equal(await searching, null)
    assert.equal(worker.terminated, true)

    worker.reply({ id, kind: 'batch', batch: { files: [], openPathsInScope: ['a.ts'] } })
    assert.deepEqual(batches, [])

    // 同一会话的新请求须先等实际退出，不能因业务取消已结算就腾出物理槽位。
    const again = session.search(Task)
    assert.equal(workers.length, 1)
    terminated.resolve(1)
    await delay(0)
    const next = workers[1]!
    assert.equal((next.requests[0] as { stream?: boolean }).stream, false)
    next.reply({ id: next.requests[0]!.id, kind: 'result', result: Done })
    assert.deepEqual(await again, Done)
    await session.close()
  })

  void test('a late exit frees the worker slot without changing a failed close receipt', async () => {
    const { session, workers } = openSession(60_000)
    const controller = new AbortController()
    const searching = session.search(Task, { signal: controller.signal })
    const worker = workers[0]!
    const terminated = Promise.withResolvers<number>()
    const failure = new Error('termination failed')
    let attempts = 0
    worker.terminate = () => {
      attempts += 1
      return terminated.promise
    }
    controller.abort()
    assert.equal(await searching, null)
    const next = session.search(Task)
    const rejected = assert.rejects(next, (error: unknown) => error === failure)
    assert.equal(workers.length, 1)
    terminated.reject(failure)
    await rejected
    await assert.rejects(session.search(Task), (error: unknown) => error === failure)
    assert.equal(workers.length, 1)
    worker.emit('exit', 1)
    const recovered = session.search(Task)
    const replacement = workers[1]!
    replacement.reply({ id: replacement.requests[0]!.id, kind: 'result', result: Done })
    assert.deepEqual(await recovered, Done)
    replacement.terminate = () => {
      attempts += 1
      return Promise.reject(failure)
    }
    const closing = session.close()
    assert.equal(session.close(), closing)
    await assert.rejects(closing, (error: unknown) => error === failure)
    replacement.emit('exit', 1)
    assert.equal(session.close(), closing)
    await assert.rejects(session.close(), (error: unknown) => error === failure)
    assert.equal(workers.length, 2)
    assert.equal(attempts, 2)
  })

  void test('a replace that hangs names its file; a worker that exits fails the request', async () => {
    const { session, workers } = openSession(50)
    const replacing = session.replace(
      { content: 'aaaa', query: Task.query, replacement: 'b' },
      'src/long.ts'
    )
    // 接下请求以后再没有动静。起 worker 花的时间不算：没接下之前不按这个时限判。
    await delay(120)
    assert.equal(workers[0]!.terminated, false)
    workers[0]!.reply({ id: workers[0]!.requests[0]!.id, kind: 'started' })
    await assert.rejects(replacing, rejectsWith('TIMEOUT', /src\/long\.ts/u))
    assert.equal(workers[0]!.terminated, true)

    const crashed = openSession(60_000)
    const searching = crashed.session.search(Task)
    crashed.workers[0]!.emit('exit', 1)
    await assert.rejects(searching, rejectsWith('CLOSED', /意外中断/u))

    // 撞到堆上限：worker 出错退出，主进程没事，给出能看懂的说明。
    const exhausted = openSession(60_000)
    const heavy = exhausted.session.search(Task)
    exhausted.workers[0]!.emit(
      'error',
      Object.assign(new RangeError('Worker terminated due to reaching memory limit'), {
        code: 'ERR_WORKER_OUT_OF_MEMORY',
      })
    )
    await assert.rejects(heavy, rejectsWith('LIMIT', /内存太多/u))
    assert.equal(exhausted.workers[0]!.terminated, true)
  })

  void test('each request carries the interface language, and the session writes its errors in it', async () => {
    setWorkbenchMainLocale('en-US')
    try {
      const { session, workers } = openSession(50)
      const searching = session.search(Task)
      const worker = workers[0]!
      const request = worker.requests[0]!
      assert.equal(request.locale, 'en-US')
      worker.reply({ id: request.id, kind: 'file', path: 'slow.ts' })
      await assert.rejects(
        searching,
        rejectsWith('TIMEOUT', /^Matching in slow\.ts took too long/u)
      )

      setWorkbenchMainLocale('zh-CN')
      const replacing = session.replace(
        { content: 'a', query: Task.query, replacement: 'b' },
        'a.ts'
      )
      assert.equal(workers[1]!.requests[0]!.locale, 'zh-CN')
      const cancelled = assert.rejects(replacing, rejectsWith('CANCELLED', /搜索已结束/u))
      await session.close()
      await cancelled
    } finally {
      setWorkbenchMainLocale('zh-CN')
    }
  })
})
