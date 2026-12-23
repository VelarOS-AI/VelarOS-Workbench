import { TimerScope } from '@velaros-ai/velaros/core/utils/TimerScope'

const StreamTimeoutMs = 50_000
const MaxRetryMs = 60_000

export async function requestReleaseEvents(
  request: typeof fetch,
  url: string,
  signal: AbortSignal,
  accessToken?: string
): Promise<Response> {
  const connect = new AbortController()
  const timer = setTimeout(() => connect.abort(), 8_000)
  try {
    const headers = new Headers({ Accept: 'text/event-stream' })
    if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)
    return await request(url, {
      headers,
      signal: AbortSignal.any([signal, connect.signal]),
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
    })
  } finally {
    clearTimeout(timer)
  }
}

export function isReleaseEventStream(response: Response): boolean {
  return (
    response.ok &&
    response.body !== null &&
    /^text\/event-stream\b/iu.test(response.headers.get('content-type') ?? '')
  )
}

/** Cloud sends an invalidation on connection and whenever the current release changes. */
export class ReleaseUpdateEvents {
  readonly #timers = new TimerScope({ name: 'ReleaseUpdateEvents' })
  #running = false
  #disposed = false
  #attempt?: AbortController
  #retry?: ReturnType<TimerScope['after']>
  #retryMs = 1_000
  #reconciling = false
  #invalidated = false

  public constructor(
    private readonly open: (signal: AbortSignal) => Promise<Response>,
    private readonly reconcile: () => Promise<unknown>,
    private readonly onError: (error: unknown) => void
  ) {}

  public get hasPendingRelease(): boolean {
    return this.#invalidated
  }

  public start(): void {
    if (this.#running || this.#disposed) return
    this.#running = true
    this.reconnect()
  }

  public reconnect(): void {
    if (!this.#running || this.#disposed) return
    this.#retry?.dispose()
    this.#attempt?.abort()
    const attempt = new AbortController()
    this.#attempt = attempt
    void this.#consume(attempt)
  }

  public dispose(): void {
    this.#disposed = true
    this.#attempt?.abort()
    this.#timers.dispose()
  }

  async #consume(attempt: AbortController): Promise<void> {
    let heartbeat = this.#timers.after(StreamTimeoutMs, () => attempt.abort(), { unref: true })
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const response = await this.open(attempt.signal)
      reader = response.body?.getReader()
      if (!reader || !isReleaseEventStream(response)) {
        throw new Error(`Update event stream returned HTTP ${response.status} or an invalid body.`)
      }
      const decoder = new TextDecoder()
      let buffer = ''
      let releaseEvent = false
      while (!attempt.signal.aborted) {
        const { value, done } = await reader.read()
        if (done || attempt.signal.aborted) break
        heartbeat.dispose()
        heartbeat = this.#timers.after(StreamTimeoutMs, () => attempt.abort(), { unref: true })
        buffer += decoder.decode(value, { stream: true })
        let newline = buffer.indexOf('\n')
        while (newline !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/u, '')
          buffer = buffer.slice(newline + 1)
          if (line === ': heartbeat') this.#retryMs = 1_000
          if (line === 'event: release') releaseEvent = true
          if (!line) {
            if (releaseEvent) {
              this.#invalidate()
            }
            releaseEvent = false
          }
          newline = buffer.indexOf('\n')
        }
        if (buffer.length > 8_192) throw new Error('Update event stream line is too long.')
      }
    } catch (error) {
      if (!attempt.signal.aborted && !this.#disposed) this.onError(error)
    } finally {
      heartbeat.dispose()
      await reader?.cancel().catch(() => undefined)
      if (!this.#disposed && this.#attempt === attempt) this.#scheduleRetry()
    }
  }

  #scheduleRetry(): void {
    this.#retry?.dispose()
    const delay = this.#retryMs + Math.floor((Math.random() * this.#retryMs) / 4)
    this.#retryMs = Math.min(MaxRetryMs, this.#retryMs * 2)
    this.#retry = this.#timers.after(delay, () => this.reconnect(), { unref: true })
  }

  #invalidate(): void {
    this.#invalidated = true
    if (!this.#reconciling) void this.#reconcile()
  }

  async #reconcile(): Promise<void> {
    this.#reconciling = true
    try {
      while (this.#invalidated && !this.#disposed) {
        this.#invalidated = false
        await this.reconcile()
      }
    } catch (error) {
      if (!this.#disposed) {
        this.onError(error)
        this.#attempt?.abort()
      }
    } finally {
      this.#reconciling = false
    }
  }
}
