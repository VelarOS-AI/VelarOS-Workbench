import { connect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

import { AppError } from '@velaros-ai/velaros/core/error'
import { isRecord } from '@velaros-ai/velaros/core/utils/unknownJsonRecord'

import { WorkbenchInspectorHost } from './WorkbenchDebugLaunch'

const MaxHeaderSize = 4096
const MaxMessageSize = 4 * 1024 * 1024
const RequestTimeout = 10_000

export async function connectWorkbenchDap(
  port: number,
  timeout: number,
  signal: AbortSignal
): Promise<Socket> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    const socket = connect({ host: WorkbenchInspectorHost, port })
    try {
      await new Promise<void>((resolve, reject) => {
        const abort = () => socket.destroy(signal.reason as Error)
        socket.once('connect', () => {
          signal.removeEventListener('abort', abort)
          resolve()
        })
        socket.once('error', (error) => {
          signal.removeEventListener('abort', abort)
          reject(error)
        })
        signal.addEventListener('abort', abort, { once: true })
      })
      return socket
    } catch (error) {
      socket.destroy()
      if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error
      await delay(80, undefined, { signal })
    }
  }
  throw new AppError('TIMEOUT', 'Debug adapter did not open its loopback port')
}

export class WorkbenchDapConnection {
  private buffer: Buffer = Buffer.alloc(0)
  private nextId = 1
  private pending = new Map<
    number,
    {
      resolve: (body: unknown) => void
      reject: (error: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  public constructor(
    private readonly socket: Duplex,
    onEvent: (event: string, body: Record<string, unknown>) => void,
    onClose: () => void,
    private readonly jvm = false
  ) {
    socket.on('data', (chunk: Buffer) => {
      try {
        this.buffer = Buffer.concat([this.buffer, chunk])
        for (let message = this.readMessage(); message !== null; message = this.readMessage()) {
          if (message.type === 'event' && typeof message.event === 'string') {
            onEvent(message.event, isRecord(message.body) ? message.body : {})
          } else if (message.type === 'response' && typeof message.request_seq === 'number') {
            const pending = this.pending.get(message.request_seq)
            if (!pending) continue
            this.pending.delete(message.request_seq)
            clearTimeout(pending.timer)
            if (message.success === true) pending.resolve(message.body ?? {})
            else
              pending.reject(
                new AppError(
                  'UNAVAILABLE',
                  String(message.message ?? 'Debug adapter rejected the request')
                )
              )
          }
        }
      } catch {
        socket.destroy()
      }
    })
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(new AppError('CLOSED', 'Debug adapter disconnected'))
      }
      this.pending.clear()
      onClose()
    })
  }

  public send<T = Record<string, unknown>>(
    command: string,
    args?: Record<string, unknown>,
    timeoutMs = RequestTimeout
  ): Promise<T> {
    if (this.socket.destroyed)
      return Promise.reject(new AppError('CLOSED', 'Debug adapter disconnected'))
    const seq = this.nextId++
    const json = JSON.stringify({ seq, type: 'request', command, arguments: args })
    const request = this.jvm
      ? encodeJvmRequest(seq, command, args)
      : `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq)
        reject(new AppError('TIMEOUT', `Debug adapter request timed out: ${command}`))
      }, timeoutMs)
      this.pending.set(seq, { resolve: (body) => resolve(body as T), reject, timer })
      this.socket.write(request)
    })
  }

  public close(): void {
    this.socket.destroy()
  }

  private readMessage(): Record<string, unknown> | null {
    if (this.jvm) {
      const end = this.buffer.indexOf('\n')
      if ((end < 0 ? this.buffer.length : end) > MaxMessageSize)
        throw new Error('JVM debug response is too large')
      if (end < 0) return null
      const message: unknown = JSON.parse(this.buffer.subarray(0, end).toString('utf8'))
      this.buffer = this.buffer.subarray(end + 1)
      if (!isRecord(message)) throw new Error('Invalid debug protocol message')
      return message
    }
    const end = this.buffer.indexOf('\r\n\r\n')
    if (end < 0 && this.buffer.length <= MaxHeaderSize) return null
    if (end < 0 || end > MaxHeaderSize) throw new Error('Invalid debug protocol header')
    const length = Number(
      /(?:^|\r\n)Content-Length:\s*(\d+)\s*(?:\r\n|$)/iu.exec(
        this.buffer.subarray(0, end).toString('ascii')
      )?.[1]
    )
    if (!length || length > MaxMessageSize) throw new Error('Invalid debug protocol message length')
    const messageEnd = end + 4 + length
    if (this.buffer.length < messageEnd) return null
    const message: unknown = JSON.parse(this.buffer.subarray(end + 4, messageEnd).toString('utf8'))
    this.buffer = this.buffer.subarray(messageEnd)
    if (!isRecord(message)) throw new Error('Invalid debug protocol message')
    return message
  }
}

/** The JDK sidecar uses UTF-8 lines and base64 arguments so it needs no Maven dependencies. */
function encodeJvmRequest(
  seq: number,
  command: string,
  args: Record<string, unknown> | undefined
): string {
  let values: Array<string | number> = []
  if (command === 'setBreakpoints') {
    const source = args?.source as { path: string }
    const breakpoints = args?.breakpoints as Array<{ line: number }>
    values = [source.path, ...breakpoints.map(({ line }) => line)]
  } else if (command === 'setExceptionBreakpoints') {
    values = args?.filters as string[]
  } else if (command === 'evaluate') {
    values = [String(args?.expression), Number(args?.frameId ?? 0)]
  } else if (command === 'variables' || command === 'scopes') {
    values = [Number(args?.variablesReference ?? args?.frameId)]
  }
  return (
    [seq, command, ...values.map((value) => Buffer.from(String(value)).toString('base64'))].join(
      '\t'
    ) + '\n'
  )
}
