import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { McpHttpTransport, validateMcpHttpSource } from '../src/mcp-http-transport.js'
import { MCP_SKILLS_EXTENSION, McpSkillsClient } from '../src/mcp-source.js'

const PROTOCOL = '2025-11-25'

async function serverWith(handler: (r: IncomingMessage, w: ServerResponse) => Promise<void>) {
  const server = createServer((r, w) => { void handler(r, w).catch(() => { w.writeHead(500).end() }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('invalid local address')
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () => { server.close(); server.closeAllConnections() },
  }
}

async function rpc(request: IncomingMessage): Promise<{ id?: number; method: string; params?: unknown }> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

describe('MCP Streamable HTTP Skills transport', () => {
  it('negotiates once, sends notifications, consumes JSON/SSE and renews an expired session', async () => {
    const methods: { method: string; session?: string | string[]; protocol?: string | string[]; auth?: string }[] = []
    let generation = 0
    const server = await serverWith(async (request, response) => {
      if (request.method === 'DELETE') {
        if (request.headers['mcp-session-id'] !== 'session-2') throw new Error('invalid termination session')
        response.writeHead(204).end()
        return
      }
      const { id, method } = await rpc(request)
      methods.push({
        method,
        ...(request.headers['mcp-session-id'] === undefined ? {} : { session: request.headers['mcp-session-id'] }),
        ...(request.headers['mcp-protocol-version'] === undefined ? {} : { protocol: request.headers['mcp-protocol-version'] }),
        ...(request.headers.authorization === undefined ? {} : { auth: request.headers.authorization }),
      })
      const json = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id, result })
      if (method === 'initialize') {
        response.writeHead(200, {
          'content-type': 'application/json', 'mcp-session-id': `session-${++generation}`,
        }).end(json({ protocolVersion: PROTOCOL, capabilities: { extensions: { [MCP_SKILLS_EXTENSION]: {} } } }))
      } else if (method === 'notifications/initialized') {
        if (id !== undefined) throw new Error('expected notification')
        response.writeHead(202).end()
      } else if (method === 'skills/list') {
        if (generation === 1) { response.writeHead(404).end(); return }
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write(': ping\r\nid: cursor\r\ndata: \r\n\r\n')
        response.write(`data: ${json({ skills: [], resultType: 'complete' })}\r\n\r\n`)
        // Do not end the stream: the caller must finish after the matching response.
      } else {
        response.writeHead(500).end()
      }
    })
    const env = 'SKILLFLUX_HTTP_TRANSPORT_TEST_TOKEN'
    process.env[env] = 'fake-test-token'
    const transport = new McpHttpTransport({ label: 'test', url: server.url, bearerTokenEnv: env })
    try {
      await expect(new McpSkillsClient(transport).listSkills()).resolves.toEqual({ entries: [], partial: false })
      await expect(transport.request('tools/call')).rejects.toThrow('not permitted')
      expect(methods.map(value => [value.method, value.session])).toEqual([
        ['initialize', undefined], ['notifications/initialized', 'session-1'], ['skills/list', 'session-1'],
        ['initialize', undefined], ['notifications/initialized', 'session-2'], ['skills/list', 'session-2'],
      ])
      expect(methods.filter(value => value.method !== 'initialize').every(value => value.protocol === PROTOCOL)).toBe(true)
      expect(methods.every(value => value.auth === 'Bearer fake-test-token')).toBe(true)
    } finally {
      delete process.env[env]
      await transport.close()
      server.close()
    }
  })

  it('does not send requests to endpoints without an advertised Skills extension', async () => {
    const methods: string[] = []
    const server = await serverWith(async (request, response) => {
      const { id, method } = await rpc(request)
      methods.push(method)
      if (method === 'initialize') {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL, capabilities: {} },
        }))
      } else response.writeHead(202).end()
    })
    const transport = new McpHttpTransport({ label: 'test', url: server.url })
    try {
      await expect(transport.request('skills/list')).rejects.toThrow('does not advertise')
      expect(methods).toEqual(['initialize', 'notifications/initialized'])
    } finally {
      await transport.close()
      server.close()
    }
  })

  it('accepts a trusted in-process credential source, renews after rotation and bounds DELETE', async () => {
    let current = 'before-rotation'
    let accepted = current
    let deletes = 0
    const server = await serverWith(async (request, response) => {
      if (request.method === 'DELETE') {
        deletes += 1
        return // The client must not wait indefinitely for an ill-behaved server.
      }
      const { id, method } = await rpc(request)
      if (request.headers.authorization !== 'Bearer ' + accepted) { response.writeHead(401).end(); return }
      if (method === 'notifications/initialized') { response.writeHead(202).end(); return }
      const result = method === 'initialize'
        ? { protocolVersion: PROTOCOL, capabilities: { extensions: { [MCP_SKILLS_EXTENSION]: {} } } }
        : { skills: [], resultType: 'complete' }
      response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': accepted })
        .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
    const transport = new McpHttpTransport({ label: 'test', url: server.url }, () => current)
    try {
      await expect(transport.request('skills/list')).resolves.toMatchObject({ resultType: 'complete' })
      current = accepted = 'after-rotation'
      await expect(transport.request('skills/list')).resolves.toMatchObject({ resultType: 'complete' })
      await expect(transport.close()).resolves.toBeUndefined()
      expect(deletes).toBe(1)
    } finally {
      server.close()
    }
  })

  it('requires secure transport by default and forbids credentials in URLs', () => {
    expect(() => validateMcpHttpSource({ label: 'test', url: 'http://192.0.2.1/mcp' })).toThrow('requires HTTPS')
    expect(() => validateMcpHttpSource({ label: 'test', url: 'https://user:pass@example.test/mcp' })).toThrow('without credentials')
    expect(() => validateMcpHttpSource({ label: 'test', url: 'https://example.test/mcp?token=value' })).toThrow('without credentials')
    expect(validateMcpHttpSource({
      label: 'test', url: 'http://192.0.2.1/mcp', allowInsecureHttp: true,
    }).pathname).toBe('/mcp')
  })
})
