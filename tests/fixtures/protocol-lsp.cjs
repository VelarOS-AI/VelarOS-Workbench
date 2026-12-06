// 协议边界用的假语言服务器：验证"服务端也会发请求"和大消息分块两条链路。
// mode='server-request'：initialize 期间主动发三条服务端请求（其中一条 id 与客户端的
// initialize 请求撞车），并把客户端的回复结果编码进 completion 的 label 里。
// mode='chunked'：把一条大响应拆成头部分段 + 64 KiB 的 body 分块发出。
let buffer = Buffer.alloc(0)
const mode = process.argv[2] ?? 'server-request'
const ChunkBytes = 64 * 1024
const LargeBodyChars = 512 * 1024

const observed = {
  registerCapability: 'none',
  unknownMethod: 'none',
  configuration: 'none',
  workspaceFolders: 'none',
}
let observedFileChanges = []
let openedDocument = null
let rootUri
let symbolsReady = false

function send(message) {
  const json = JSON.stringify(message)
  process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`)
}

function sendChunked(message) {
  const json = JSON.stringify(message)
  const body = Buffer.from(json, 'utf8')
  // 故意把 \r\n\r\n 分隔符拆到两次写入里，逼客户端跨 chunk 找帧边界。
  process.stdout.write(`Content-Length: ${body.length}\r\n`)
  process.stdout.write('\r\n')
  for (let offset = 0; offset < body.length; offset += ChunkBytes)
    process.stdout.write(body.subarray(offset, Math.min(offset + ChunkBytes, body.length)))
}

function largeLabel() {
  // 混入多字节字符，确保客户端不是按 chunk 逐块解码 UTF-8。
  return '组件'.repeat(LargeBodyChars / 2)
}

function initializeResult(id) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      capabilities: {
        completionProvider: {},
        hoverProvider: true,
        ...(mode === 'workspace-symbols' || mode === 'rust-workspace-symbols'
          ? { workspaceSymbolProvider: true }
          : {}),
        ...(mode === 'file-operations'
          ? { workspace: { fileOperations: { willRename: { filters: [
                { scheme: 'file', pattern: { glob: '**/*.protocol', matches: 'file', options: { ignoreCase: true } } },
                { scheme: 'file', pattern: { glob: '**/modules', matches: 'folder' } },
              ] } } } }
          : {}),
        ...(mode === 'extension'
          ? {
              experimental: { velar: { ownershipGraph: { protocolVersion: 1 } } },
            }
          : {}),
      },
      serverInfo: { name: 'Protocol Fixture Language Server', version: '1.0.0' },
    },
  }
}

function handleClientRequest(message) {
  switch (message.method) {
    case 'initialize':
      rootUri = message.params.rootUri
      if (
        mode === 'rust-workspace-symbols' &&
        !message.params.capabilities.experimental?.serverStatusNotification
      )
        process.exit(3)
      if (mode === 'file-operations') {
        if (!message.params.capabilities.workspace.fileOperations.willDelete) process.exit(3)
        send({
          jsonrpc: '2.0',
          id: 'register-delete',
          method: 'client/registerCapability',
          params: { registrations: [{
            id: 'delete-source',
            method: 'workspace/willDeleteFiles',
            registerOptions: { filters: [
              { scheme: 'file', pattern: { glob: '**/*.protocol', matches: 'file' } },
            ] },
          }] },
        })
      }
      if (mode === 'server-request') {
        // 与客户端 initialize 请求同一个 id：按 id 分派的客户端会用它错误地 resolve 掉自己的 Promise。
        send({
          jsonrpc: '2.0',
          id: message.id,
          method: 'client/registerCapability',
          params: { registrations: [] },
        })
        send({ jsonrpc: '2.0', id: 'unknown-1', method: 'custom/serverOnly', params: {} })
        send({
          jsonrpc: '2.0',
          id: 'config-1',
          method: 'workspace/configuration',
          params: { items: [{ section: 'python' }, { section: 'editor' }, { section: 'python.analysis' }] },
        })
        send({ jsonrpc: '2.0', id: 'folders-1', method: 'workspace/workspaceFolders' })
      }
      send(initializeResult(message.id))
      break
    case 'textDocument/formatting':
      send({
        id: message.id,
        result: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            newText: JSON.stringify(message.params?.options),
          },
        ],
      })
      break
    case 'textDocument/completion':
      if (mode === 'chunked') {
        sendChunked({
          jsonrpc: '2.0',
          id: message.id,
          result: { items: [{ label: largeLabel(), kind: 14 }] },
        })
        break
      }
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { items: [{ label: JSON.stringify(observed), kind: 14 }] },
      })
      if (mode === 'diagnostic-gate' && openedDocument) {
        send({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: {
            uri: openedDocument.uri,
            version: openedDocument.version,
            diagnostics: [
              {
                message: 'fixture diagnostic',
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              },
            ],
          },
        })
      }
      break
    case 'textDocument/didOpen':
      openedDocument = message.params?.textDocument
      break
    case 'textDocument/didChange':
      if (openedDocument?.uri === message.params?.textDocument?.uri)
        openedDocument.version = message.params.textDocument.version
      break
    case 'workspace/didChangeWatchedFiles':
      observedFileChanges = message.params?.changes ?? []
      break
    case 'workspace/symbol': {
      if (mode === 'rust-workspace-symbols' && !symbolsReady) {
        send({ jsonrpc: '2.0', id: message.id, result: [] })
        setTimeout(() => {
          symbolsReady = true
          send({
            jsonrpc: '2.0',
            method: 'experimental/serverStatus',
            params: { health: 'ok', quiescent: true },
          })
        }, 60)
        break
      }
      const range = { start: { line: 1, character: 4 }, end: { line: 1, character: 12 } }
      const uri = new URL('definition.protocol', rootUri + '/').href
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: [
          { name: message.params.query, kind: 12, containerName: 'Example', location: { uri, range } },
          { name: 'missingRange', kind: 12, location: { uri } },
          { name: 'outside', kind: 12, location: { uri: new URL('../outside.protocol', rootUri + '/').href, range } },
        ],
      })
      break
    }
    case 'workspace/willRenameFiles':
    case 'workspace/willDeleteFiles':
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { changes: { [openedDocument.uri]: [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          newText: JSON.stringify({ files: message.params.files, text: openedDocument.text }),
        }] } },
      })
      break
    case 'velar/ownershipGraph':
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { params: message.params, fileChanges: observedFileChanges },
      })
      break
    case 'shutdown':
      send({ jsonrpc: '2.0', id: message.id, result: null })
      break
    case 'exit':
      process.exit(0)
      break
    default:
      if (message.id !== undefined)
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'not found' } })
  }
}

function handleClientResponse(message) {
  const outcome = message.error
    ? `error:${message.error.code}`
    : JSON.stringify(message.result ?? null)
  switch (message.id) {
    case 'unknown-1':
      observed.unknownMethod = outcome
      break
    case 'config-1':
      observed.configuration = outcome
      break
    case 'folders-1':
      observed.workspaceFolders = outcome
      break
    default:
      // initialize 的 id 与我们的 registerCapability 请求相同，回到这里就是客户端确实回了信。
      observed.registerCapability = outcome
  }
}

function handle(message) {
  if (typeof message.method === 'string') {
    handleClientRequest(message)
    return
  }
  handleClientResponse(message)
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  while (true) {
    const boundary = buffer.indexOf('\r\n\r\n')
    if (boundary < 0) break
    const header = buffer.subarray(0, boundary).toString('ascii')
    const match = /Content-Length:\s*(\d+)/iu.exec(header)
    if (!match) process.exit(2)
    const size = Number(match[1])
    const end = boundary + 4 + size
    if (buffer.length < end) break
    const body = buffer.subarray(boundary + 4, end).toString('utf8')
    buffer = buffer.subarray(end)
    handle(JSON.parse(body))
  }
})
