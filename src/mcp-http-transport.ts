import { MCP_SKILLS_EXTENSION, McpError, type McpTransport } from './mcp-source.js'

const PROTOCOL = '2025-11-25'
const SKILL_METHODS = new Set(['skills/list', 'skills/get', 'resources/read'])
const MAX_RESPONSE_BYTES = 24 * 1024 * 1024

export interface McpHttpSourceOptions {
  readonly label: string
  readonly url: string
  /** Name of an environment variable; the token itself never belongs in the profile. */
  readonly bearerTokenEnv?: string
  /** Permit unencrypted private-network traffic explicitly. Loopback is always permitted. */
  readonly allowInsecureHttp?: boolean
  readonly requestTimeoutMs?: number
}

interface Connection {
  readonly sessionId: string | null
  readonly bearer: string | undefined
}

interface ActiveConnection extends Connection {
  readonly inFlight: Set<Promise<unknown>>
}

class HttpStatus extends McpError {
  constructor(readonly status: number) {
    super(-32000, `MCP endpoint returned HTTP ${status}`)
  }
}

export function validateMcpHttpSource(options: McpHttpSourceOptions): URL {
  let url: URL
  try {
    url = new URL(options.url)
  } catch {
    throw new Error('Invalid MCP Skills HTTP endpoint')
  }
  if (url.username || url.password || url.search || url.hash
    || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('MCP Skills endpoint must be an HTTP(S) URL without credentials, query or fragment')
  }
  if (url.protocol === 'http:'
    && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && !options.allowInsecureHttp) {
    throw new Error('MCP Skills HTTP requires HTTPS or explicit allowInsecureHttp')
  }
  if (options.bearerTokenEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(options.bearerTokenEnv)) {
    throw new Error('Invalid MCP Skills bearer environment variable name')
  }
  const timeout = options.requestTimeoutMs ?? 10_000
  if (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > 60_000) {
    throw new Error('MCP Skills HTTP requestTimeoutMs must be an integer from 100 to 60000')
  }
  return url
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function decode(raw: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(raw))
  } catch {
    throw new McpError(-32000, 'MCP endpoint returned invalid JSON')
  }
}

// Process SSE incrementally: the server need not close the response stream after
// sending the matching JSON-RPC response. Ignore unrelated notifications.
async function readReply(response: Response, id: number): Promise<Record<string, unknown>> {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  if ((type !== 'text/event-stream' && type !== 'application/json') || response.body === null) {
    void response.body?.cancel().catch(() => undefined)
    throw new McpError(-32000, 'MCP endpoint returned an unexpected content type')
  }
  const reader = response.body.getReader()
  const utf8 = new TextDecoder()
  const parts: string[] = []
  const data: string[] = []
  let line = ''
  let skipLF = false
  let bytes = 0
  const match = (message: Record<string, unknown> | undefined): message is Record<string, unknown> => {
    if (message?.jsonrpc !== '2.0' || message.id !== id || 'method' in message) return false
    if (!Object.hasOwn(message, 'error')) return Object.hasOwn(message, 'result')
    const error = record(message.error)
    return !Object.hasOwn(message, 'result') && Number.isInteger(error?.code) && typeof error?.message === 'string'
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (value) bytes += value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) throw new McpError(-32000, 'MCP HTTP response exceeds size limit')
      const chunk = done ? utf8.decode() : utf8.decode(value, { stream: true })
      if (type === 'application/json') {
        parts.push(chunk)
        if (!done) continue
        const message = decode(parts.join(''))
        if (match(message)) return message
        break
      }
      // Dispatch CR immediately, even when the stream stays open. Only suppress
      // the following LF if it belongs to that same line ending.
      if (!chunk) {
        if (done) break
        continue
      }
      const text = skipLF && chunk.startsWith('\n') ? chunk.slice(1) : chunk
      skipLF = chunk.endsWith('\r')
      line += text.replace(/\r\n?/gu, '\n')
      for (;;) {
        const end = line.indexOf('\n')
        if (end === -1) break
        const field = line.slice(0, end)
        line = line.slice(end + 1)
        if (field === '' && data.length > 0) {
          const payload = data.join('\n')
          data.length = 0
          if (payload.trim() === '') continue
          const message = decode(payload)
          if (match(message)) return message
        } else if (field.startsWith('data:')) {
          data.push(field.slice(5).replace(/^ /u, ''))
        }
      }
      if (done) break
    }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  throw new McpError(-32000, 'MCP endpoint did not return the corresponding JSON-RPC response')
}

/** Read-only Streamable HTTP MCP transport; only explicitly configured Skills sources use it. */
export class McpHttpTransport implements McpTransport {
  private readonly endpoint: URL
  private readonly timeout: number
  private readonly lifetime = new AbortController()
  private pendingConnection?: Promise<ActiveConnection>
  private activeConnection?: ActiveConnection
  private readonly cleanups = new Set<Promise<void>>()
  private nextId = 1

  constructor(
    private readonly options: McpHttpSourceOptions,
    /** For programmatic sources only; supplied by trusted local code. It receives no server data. */
    private readonly resolveBearer?: () => string | undefined,
  ) {
    if (options.bearerTokenEnv !== undefined && resolveBearer !== undefined) {
      throw new Error('Configure only one MCP Skills bearer source')
    }
    this.endpoint = validateMcpHttpSource(options)
    this.timeout = options.requestTimeoutMs ?? 10_000
  }

  async request(method: string, params?: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!SKILL_METHODS.has(method)) throw new McpError(-32601, 'MCP HTTP Skills method not permitted')
    for (let attempt = 0; attempt < 2; attempt += 1) {
      signal?.throwIfAborted()
      const pending = this.connection()
      const connection = await waitFor(pending, signal)
      if (connection !== this.activeConnection) continue
      if (this.bearer() !== connection.bearer) {
        this.retire(connection)
        continue
      }
      const request = this.post(method, params, connection, signal)
      connection.inFlight.add(request)
      try {
        return (await request).result
      } catch (error) {
        if (!(error instanceof HttpStatus) || attempt !== 0 || signal?.aborted) throw error
        const sessionExpired = error.status === 404 && connection.sessionId !== null
        const credentialsRotated = error.status === 401 && this.bearer() !== connection.bearer
        if (!sessionExpired && !credentialsRotated) throw error
        this.retire(connection, sessionExpired)
      } finally {
        connection.inFlight.delete(request)
      }
    }
    throw new McpError(-32000, 'MCP HTTP session could not be restored')
  }

  async close(): Promise<void> {
    this.lifetime.abort()
    if (this.activeConnection) this.retire(this.activeConnection)
    await Promise.all(this.cleanups)
  }

  private retire(connection: ActiveConnection, expired = false): void {
    if (this.activeConnection !== connection) return
    delete this.pendingConnection
    delete this.activeConnection
    if (expired || connection.sessionId === null) return
    // New credentials can initialize independently while old requests drain.
    const cleanup = Promise.allSettled(connection.inFlight).then(() => this.terminate(connection))
    this.cleanups.add(cleanup)
    void cleanup.then(() => this.cleanups.delete(cleanup))
  }

  private async terminate(connection: Connection): Promise<void> {
    if (connection.sessionId === null) return
    const headers = new Headers({
      'MCP-Protocol-Version': PROTOCOL,
      'Mcp-Session-Id': connection.sessionId,
    })
    if (connection.bearer !== undefined) headers.set('Authorization', 'Bearer ' + connection.bearer)
    try {
      const response = await fetch(this.endpoint, {
        method: 'DELETE', redirect: 'error', headers, signal: AbortSignal.timeout(2_000),
      })
      void response.body?.cancel().catch(() => undefined)
    } catch {
      // Termination is best effort (servers may not implement it).
    }
  }

  private connection(): Promise<ActiveConnection> {
    this.lifetime.signal.throwIfAborted()
    if (this.pendingConnection) return this.pendingConnection
    const pending = this.initialize()
    this.pendingConnection = pending
    void pending.catch(() => {
      if (this.pendingConnection === pending) delete this.pendingConnection
    })
    return pending
  }

  private bearer(): string | undefined {
    let bearer: string | undefined
    try {
      bearer = this.resolveBearer !== undefined ? this.resolveBearer()
        : this.options.bearerTokenEnv === undefined ? undefined : process.env[this.options.bearerTokenEnv]
    } catch {
      throw new McpError(-32000, 'Configured MCP Skills bearer source could not be resolved')
    }
    if ((this.resolveBearer !== undefined || this.options.bearerTokenEnv !== undefined) && !bearer?.trim()) {
      throw new McpError(-32000, 'Configured MCP Skills bearer source is not set')
    } else if (bearer !== undefined && !/^[A-Za-z0-9._~+/-]+=*$/u.test(bearer)) {
      throw new McpError(-32000, 'Configured MCP Skills bearer source is malformed')
    }
    return bearer
  }

  private async initialize(): Promise<ActiveConnection> {
    const bearer = this.bearer()
    const initial = await this.post('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: { extensions: { [MCP_SKILLS_EXTENSION]: {} } },
      clientInfo: { name: 'dsh-skillflux', version: '0.5.0' },
    }, { sessionId: null, bearer })
    const result = record(initial.result)
    const extensions = record(record(result?.capabilities)?.extensions)
    const connection: ActiveConnection = { sessionId: initial.sessionId, bearer, inFlight: new Set() }
    try {
      if (result?.protocolVersion !== PROTOCOL) {
        throw new McpError(-32000, 'MCP endpoint did not negotiate protocol ' + PROTOCOL)
      }
      await this.post('notifications/initialized', undefined, connection)
      if (record(extensions?.[MCP_SKILLS_EXTENSION]) === undefined) {
        throw new McpError(-32601, 'MCP endpoint does not advertise the Skills extension')
      }
      this.lifetime.signal.throwIfAborted()
      this.activeConnection = connection
      return connection
    } catch (error) {
      await this.terminate(connection)
      throw error
    }
  }

  private async post(method: string, params: unknown, connection: Connection, signal?: AbortSignal) {
    const id = method === 'notifications/initialized' ? undefined : this.nextId++
    const headers = new Headers({
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
    })
    if (method !== 'initialize') headers.set('MCP-Protocol-Version', PROTOCOL)
    if (connection.sessionId !== null) headers.set('Mcp-Session-Id', connection.sessionId)
    if (connection.bearer !== undefined) headers.set('Authorization', 'Bearer ' + connection.bearer)
    const timeout = AbortSignal.timeout(this.timeout)
    const response = await fetch(this.endpoint, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal: AbortSignal.any([timeout, this.lifetime.signal, ...(signal === undefined ? [] : [signal])]),
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw new HttpStatus(response.status)
    }
    if (id === undefined) {
      void response.body?.cancel().catch(() => undefined)
      return { sessionId: connection.sessionId, result: undefined }
    }
    const message = await readReply(response, id)
    if ('error' in message) {
      const error = record(message.error)
      // The upstream message may contain private material. Log only the code.
      const code = typeof error?.code === 'number' ? error.code : -32000
      throw new McpError(code, `MCP ${method} failed (JSON-RPC ${code})`)
    }
    if (!Object.hasOwn(message, 'result')) throw new McpError(-32000, 'MCP response has no result')
    return { sessionId: response.headers.get('mcp-session-id'), result: message.result }
  }
}

async function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  signal.throwIfAborted()
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const settled = () => signal.removeEventListener('abort', abort)
    void promise.then(value => { settled(); resolve(value) }, error => { settled(); reject(error) })
  })
}
