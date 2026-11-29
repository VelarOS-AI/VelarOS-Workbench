import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { z } from 'zod'

import {
  agentError,
  type AgentMethod,
  hasWorkbenchAgentControlCharacters,
  WorkbenchAgentMethodDescriptions,
  WorkbenchAgentMethods,
} from '../../shared/workbenchAgent'

import type { AgentClient, WorkbenchAgentHost } from './WorkbenchAgentHost'

const ConnectionLifetime = 4 * 60 * 60_000
const PairingLifetime = 60_000
const MaxMessageBytes = 1024 * 1024
const toolSchemas = Object.entries(WorkbenchAgentMethods).map(([name, schema]) => ({
  name: `workbench_${name}`,
  description: WorkbenchAgentMethodDescriptions[name as AgentMethod],
  inputSchema: z.toJSONSchema(schema),
}))

interface AgentLocalServerOptions {
  host: WorkbenchAgentHost
  endpointFile: string
  approve(projectRoot: string, clientName: string, signal: AbortSignal): Promise<boolean>
}

function token(): string {
  return randomBytes(32).toString('base64url')
}
function matches(left: unknown, right: string): boolean {
  return (
    typeof left === 'string' &&
    Buffer.byteLength(left) === Buffer.byteLength(right) &&
    timingSafeEqual(Buffer.from(left), Buffer.from(right))
  )
}

export async function startWorkbenchAgentLocalServer({
  host,
  endpointFile,
  approve,
}: AgentLocalServerOptions) {
  const bootstrap = token()
  const directory =
    process.platform === 'win32'
      ? undefined
      : await mkdtemp(join(tmpdir(), 'velaros-workbench-agent-'))
  const endpoint = directory
    ? join(directory, 'host.sock')
    : `\\\\.\\pipe\\velaros-workbench-agent-${randomUUID()}`
  const sockets = new Set<Socket>()
  const reconnect = new Map<string, { client: AgentClient; expires: number; active: boolean }>()
  let pendingApprovals = 0
  const server = createServer((socket) => {
    if (sockets.size >= 24) {
      socket.destroy()
      return
    }
    sockets.add(socket)
    const lifetime = new AbortController()
    const handshakeTimer = setTimeout(() => socket.destroy(), 10_000)
    let buffer = Buffer.alloc(0)
    let authenticated = false
    let pair: { key: string; expires: number; projectRoot: string; name: string } | undefined
    let identity: { client: AgentClient; expires: number; active: boolean } | undefined
    let inFlight = 0
    let approving = false
    const cleanup = (): void => {
      clearTimeout(handshakeTimer)
      lifetime.abort()
      sockets.delete(socket)
      if (identity) {
        identity.active = false
        host.disconnect(identity.client.id)
      }
    }
    socket.once('close', cleanup)
    socket.on('error', () => socket.destroy())

    function write(value: unknown): void {
      if (socket.destroyed) return
      const message = `${JSON.stringify(value)  }\n`
      if (socket.writableLength + Buffer.byteLength(message) > 4 * MaxMessageBytes) {
        socket.destroy()
        return
      }
      socket.write(message)
    }

    function associate(client: AgentClient, expires = Date.now() + ConnectionLifetime) {
      const reconnectToken = token()
      identity = { client, expires, active: true }
      reconnect.set(reconnectToken, identity)
      const expiration = setTimeout(() => socket.destroy(), expires - Date.now())
      socket.once('close', () => clearTimeout(expiration))
      return { connectionId: client.id, reconnectToken, expiresAt: new Date(expires).toISOString() }
    }

    async function handle(line: string): Promise<void> {
      let id: unknown = null
      const error = (code: number, message: string): void =>
        write({ jsonrpc: '2.0', id, error: { code, message } })
      const reply = (result: unknown): void => write({ jsonrpc: '2.0', id, result })
      const denied = (message: string): void =>
        reply({ ok: false, error: agentError('FORBIDDEN', message, 'user_action') })
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        error(-32700, 'Invalid JSON.')
        return
      }
      const request = z
        .object({
          jsonrpc: z.literal('2.0'),
          id: z.union([z.string().max(256), z.number()]),
          method: z.string().max(256),
          params: z.record(z.string(), z.unknown()),
        })
        .safeParse(value)
      if (!request.success) {
        error(-32600, 'Invalid request.')
        return
      }
      id = request.data.id
      const { method, params } = request.data

      if (!authenticated) {
        if (method !== 'workbench.bootstrap' || !matches(params.token, bootstrap)) {
          socket.destroy()
          return
        }
        authenticated = true
        clearTimeout(handshakeTimer)
        reply({ ok: true, value: { tools: toolSchemas } })
        return
      }
      if (method === 'workbench.pair' && !identity) {
        const input = z
          .strictObject({
            projectRoot: z.string().min(1).max(4096),
            clientName: z.string().trim().min(1).max(80),
          })
          .safeParse(params)
        if (
          !input.success ||
          hasWorkbenchAgentControlCharacters(input.data.clientName) ||
          hasWorkbenchAgentControlCharacters(input.data.projectRoot)
        ) {
          denied('Select an open Workbench project and enter a client name.')
          return
        }
        if (approving || pendingApprovals >= 2) {
          reply({
            ok: false,
            error: agentError('BUSY', 'Workbench is handling another pairing request.'),
          })
          return
        }
        approving = true
        pendingApprovals += 1
        try {
          const projectRoot = resolve(input.data.projectRoot)
          const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(PairingLifetime)])
          const approved = await approve(projectRoot, input.data.clientName, signal)
          if (!approved || signal.aborted) {
            denied('The Workbench connection was not approved.')
            return
          }
          pair = {
            key: token(),
            expires: Date.now() + PairingLifetime,
            projectRoot,
            name: input.data.clientName,
          }
          reply({ ok: true, value: { pairingToken: pair.key } })
        } finally {
          approving = false
          pendingApprovals -= 1
        }
        return
      }
      if (method === 'workbench.connect' && !identity) {
        if (!pair || pair.expires < Date.now() || !matches(params.pairingToken, pair.key)) {
          denied('The Workbench pairing credential is invalid.')
          return
        }
        const client = {
          id: randomUUID(),
          name: pair.name,
          projectRoot: pair.projectRoot,
        }
        pair = undefined
        reply({ ok: true, value: associate(client) })
        return
      }
      if (method === 'workbench.reconnect' && !identity) {
        const key = typeof params.reconnectToken === 'string' ? params.reconnectToken : ''
        const previous = reconnect.get(key)
        if (!previous || previous.active || previous.expires < Date.now()) {
          denied('The Workbench reconnection credential is invalid.')
          return
        }
        reconnect.delete(key)
        reply({ ok: true, value: associate(previous.client, previous.expires) })
        return
      }
      if (!identity || identity.expires < Date.now()) {
        denied('Pair this client with Workbench first.')
        return
      }
      const name = method.startsWith('workbench.') ? method.slice(10) : ''
      if (!Object.hasOwn(WorkbenchAgentMethods, name)) {
        error(-32601, 'Unknown method.')
        return
      }
      reply(
        await host.call(
          identity.client,
          name as keyof typeof WorkbenchAgentMethods,
          params,
          lifetime.signal
        )
      )
    }

    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data])
      for (let end = buffer.indexOf(10); end >= 0; end = buffer.indexOf(10)) {
        if (end > MaxMessageBytes || inFlight >= 24) {
          socket.destroy()
          return
        }
        const line = buffer.subarray(0, end).toString('utf8')
        buffer = buffer.subarray(end + 1)
        inFlight += 1
        void handle(line)
          .catch(() => socket.destroy())
          .finally(() => {
            inFlight -= 1
          })
      }
      if (buffer.length > MaxMessageBytes) socket.destroy()
    })
  })
  try {
    const listening = once(server, 'listening')
    server.listen({ path: endpoint, readableAll: false, writableAll: false })
    await listening
    await mkdir(dirname(endpointFile), { recursive: true })
    const pendingFile = `${endpointFile}.${randomUUID()}.tmp`
    try {
      await writeFile(pendingFile, JSON.stringify({ endpoint, bootstrap }), {
        mode: 0o600,
        flag: 'wx',
      })
      await rename(pendingFile, endpointFile)
    } finally {
      await rm(pendingFile, { force: true })
    }
  } catch (error) {
    server.close()
    if (directory) await rm(directory, { recursive: true, force: true })
    throw error
  }
  const prune = setInterval(() => {
    for (const [id, session] of reconnect) if (session.expires < Date.now()) reconnect.delete(id)
  }, 60_000)
  prune.unref()
  return async () => {
    clearInterval(prune)
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((done) => server.close(() => done()))
    const locator = await readFile(endpointFile, 'utf8').catch(() => '')
    if (locator.includes(bootstrap)) await rm(endpointFile, { force: true })
    if (directory) await rm(directory, { recursive: true, force: true })
  }
}
