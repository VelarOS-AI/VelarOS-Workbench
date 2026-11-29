import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'

const { values: options } = parseArgs({
  options: {
    endpoint: { type: 'string' },
    project: { type: 'string' },
    name: { type: 'string', default: 'Codex' },
  },
})
if (!options.endpoint || !options.project) {
  console.error(
    'Usage: node workbench-agent-mcp.mjs --endpoint <workbench-agent.json> --project <open project>'
  )
  process.exitCode = 2
} else {
  await run()
}

async function run() {
  const pending = new Map()
  let socket
  let sequence = 0
  let endpoint
  let pairing
  let reconnectToken
  let previousEndpoint
  let protocolVersion
  const supportedVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
  const suppressed = new Set()
  const write = (value) => process.stdout.write(JSON.stringify(value) + '\n')

  function request(method, params) {
    return new Promise((accept, reject) => {
      if (!socket || socket.destroyed) {
        reject(new Error('Workbench connection closed.'))
        return
      }
      const id = ++sequence
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('Workbench request timed out.'))
      }, 65_000)
      pending.set(id, { accept, reject, timer })
      socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  function unwrap(reply) {
    if (reply.ok) return reply.value
    throw new Error(reply.error.message)
  }

  async function connect() {
    const { endpoint: address, bootstrap } = JSON.parse(await readFile(options.endpoint, 'utf8'))
    if (
      !(
        typeof address === 'string' &&
        (address.startsWith('\\\\.\\pipe\\velaros-workbench-agent-') ||
          /[/\\]velaros-workbench-agent-[^/\\]+[/\\]host\.sock$/u.test(address))
      ) ||
      typeof bootstrap !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/u.test(bootstrap)
    )
      throw new Error('Invalid Workbench endpoint file.')
    const connection = createConnection(address)
    socket = connection
    connection.on('error', () => connection.destroy())
    connection.once('close', () => {
      endpoint = undefined
      pairing = undefined
      for (const { reject, timer } of pending.values()) {
        clearTimeout(timer)
        reject(new Error('Workbench connection closed.'))
      }
      pending.clear()
    })
    await once(connection, 'connect')
    const responses = createInterface({ input: connection, crlfDelay: Infinity })
    responses.on('line', (line) => {
      let response
      try {
        response = JSON.parse(line)
      } catch {
        connection.destroy()
        return
      }
      const waiting = pending.get(response.id)
      if (!waiting) return
      pending.delete(response.id)
      clearTimeout(waiting.timer)
      if (response.error) waiting.reject(new Error(response.error.message))
      else waiting.accept(response.result)
    })
    if (address !== previousEndpoint) reconnectToken = undefined
    previousEndpoint = address
    return unwrap(await request('workbench.bootstrap', { token: bootstrap }))
  }

  function catalog() {
    endpoint ??= connect().catch((error) => {
      endpoint = undefined
      socket?.destroy()
      throw error
    })
    return endpoint
  }

  async function pair() {
    await catalog()
    if (reconnectToken) {
      const response = await request('workbench.reconnect', { reconnectToken })
      if (response.ok) {
        reconnectToken = response.value.reconnectToken
        return
      }
      reconnectToken = undefined
    }
    const approval = unwrap(
      await request('workbench.pair', {
        projectRoot: resolve(options.project),
        clientName: options.name,
      })
    )
    const connected = unwrap(
      await request('workbench.connect', { pairingToken: approval.pairingToken })
    )
    reconnectToken = connected.reconnectToken
  }

  function toolResult(value, failed = !value.ok) {
    return {
      content: [{ type: 'text', text: JSON.stringify(value) }],
      ...(['2025-11-25', '2025-06-18'].includes(protocolVersion) && { structuredContent: value }),
      isError: failed,
    }
  }

  async function handle(message) {
    switch (message.method) {
      case 'initialize': {
        const requested = message.params?.protocolVersion
        protocolVersion = supportedVersions.includes(requested) ? requested : supportedVersions[0]
        return {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'velaros-workbench', version: '1.0.0' },
          instructions:
            'Pair once with an open Workbench project. Use workbench_discover with {} for action schemas. workbench_invoke enters control, executes one action and exits. Example: { action: "editor.open", args: { path: "src/main.ts" } }. workbench_run({ steps }) executes a sequence in one control scope and exits automatically. If subsequent calls depend on references returned by earlier calls, use workbench_acquire, perform the workflow, and workbench_release when done. Stop immediately on PAUSED.',
        }
      }
      case 'ping':
        return {}
      case 'tools/list': {
        const { tools } = await catalog()
        return { tools }
      }
      case 'tools/call': {
        const { name, arguments: input = {} } = message.params ?? {}
        try {
          const { tools } = await catalog()
          if (!tools.some((tool) => tool.name === name)) throw new Error('Unknown Workbench tool.')
          pairing ??= pair().catch((error) => {
            pairing = undefined
            throw error
          })
          await pairing
          const reply = await request(`workbench.${name.slice('workbench_'.length)}`, input)
          return toolResult(reply)
        } catch (error) {
          return toolResult({
            ok: false,
            error: { code: 'UNAVAILABLE', message: error.message, recovery: 'user_action' },
          })
        }
      }
      default:
        throw Object.assign(new Error('Unknown method.'), { code: -32601 })
    }
  }

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  input.on('line', (line) => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON.' } })
      return
    }
    if (message.method === 'notifications/cancelled') {
      if (suppressed.size < 1000) suppressed.add(message.params?.requestId)
      return
    }
    if (!Object.hasOwn(message, 'id')) return
    const { id } = message
    void handle(message).then(
      (result) => {
        if (!suppressed.delete(id)) write({ jsonrpc: '2.0', id, result })
      },
      (error) => {
        if (!suppressed.delete(id))
          write({
            jsonrpc: '2.0',
            id,
            error: {
              code: typeof error.code === 'number' ? error.code : -32603,
              message: error.message,
            },
          })
      }
    )
  })
  await once(input, 'close')
  socket?.destroy()
}
