import { expect, test } from 'bun:test'

import { ReleaseUpdateEvents } from '@velaros-ai/host-runtime/ReleaseUpdateEvents'

test('reconciles on initial and renewed streams and coalesces changes during a check', async () => {
  const encode = new TextEncoder()
  const initial = Promise.withResolvers<void>()
  const followup = Promise.withResolvers<void>()
  const resumed = Promise.withResolvers<void>()
  const reconciled: Array<() => void> = [initial.resolve, followup.resolve, resumed.resolve]
  const firstCheck = Promise.withResolvers<void>()
  let stream!: ReadableStreamDefaultController<Uint8Array>
  let opened = 0
  let checks = 0
  const subscription = new ReleaseUpdateEvents(
    async (signal) => {
      opened++
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller
            signal.addEventListener('abort', () => controller.close(), { once: true })
            controller.enqueue(encode.encode('event: release\ndata: {}\n\n'))
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } }
      )
    },
    async () => {
      reconciled[checks++]?.()
      if (checks === 1) await firstCheck.promise
    },
    (error) => {
      throw error
    }
  )
  try {
    subscription.start()
    subscription.start()
    await initial.promise
    expect(opened).toBe(1)
    stream.enqueue(encode.encode(': heartbeat\r\n\r\nevent: rel'))
    stream.enqueue(encode.encode('ease\r\ndata: {}\r\n\r\nevent: release\ndata: {}\n\n'))
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(checks).toBe(1)
    firstCheck.resolve()
    await followup.promise
    subscription.reconnect()
    await resumed.promise
    expect(opened).toBe(2)
    expect(checks).toBe(3)
  } finally {
    subscription.dispose()
  }
})
