// Actual read-only SEP-2640 probe for an explicitly supplied HTTP(S) MCP endpoint.
// Credentials are read from SKILLFLUX_HTTP_TOKEN and are never emitted. Only
// this smoke process uses automatic approval; no LLM calls or Skill shell
// execution. All cache writes are put in a temporary DSH_HOME.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { agentEvents } from '@deepseek-ai/dsh-agent'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { ToolCallId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SkillFluxService, { McpHttpTransport, McpSkillsClient } from '../lib/index.js'
import { mockInbox, mockModel, modelSelection, executeTestTool } from './dsh-runtime-testkit.mjs'

const url = process.env.SKILLFLUX_HTTP_URL
const name = process.env.SKILLFLUX_HTTP_SKILL
assert(url && name, 'Set SKILLFLUX_HTTP_URL and SKILLFLUX_HTTP_SKILL')
const options = {
  label: 'live-gateway-probe',
  url,
  allowInsecureHttp: process.env.SKILLFLUX_HTTP_ALLOW_INSECURE === '1',
  ...(process.env.SKILLFLUX_HTTP_TOKEN ? { bearerTokenEnv: 'SKILLFLUX_HTTP_TOKEN' } : {}),
}
const root = await mkdtemp(join(tmpdir(), 'skillflux-http-live-'))
const disposers = []
const startedAt = Date.now()
const signal = AbortSignal.timeout(120_000)
const transport = new McpHttpTransport(options)
process.env.DSH_HOME = root

try {
  const client = new McpSkillsClient(transport)
  const listing = await client.listSkills(signal)
  assert.equal(listing.partial, false, 'gateway returned a partial/invalid listing')
  const matches = listing.entries.filter(entry => entry.frontmatter.name === name)
  assert.equal(matches.length, 1, 'expected exactly one matching published skill')
  const [listed] = matches
  const skill = await client.getSkill(listed.uri, signal)
  assert.deepEqual(skill, listed, 'skills/get does not match skills/list')
  let verifiedBytes = 0
  for (const resource of skill.resources) {
    const raw = await client.readResource(resource.uri, signal)
    assert.equal(raw.length, resource.size, 'a skill resource has a wrong length')
    assert.equal('sha256:' + createHash('sha256').update(raw).digest('hex'), resource.digest, 'a skill resource has a wrong digest')
    verifiedBytes += raw.length
  }

  const context = new Context()
  for (const [plugin, config] of [
    [SystemPrompt], [ToolRuntime], [SessionProjections], [AgentRegistry], [SkillRegistry], [CommandRuntime],
    [SkillFluxService, {
      approvalPolicy: 'automatic',
      usageTracking: false,
      cacheAutoPrune: false,
      remoteDiscovery: 'off',
      mcpTrustedServers: [options.label],
      mcpHttpSources: [options],
      routes: [],
    }],
  ]) {
    const fiber = context.plugin(plugin, config)
    await fiber.await()
    disposers.push(fiber.dispose)
  }
  assert.deepEqual(context.skillFlux.mcpSourceLabels(), [options.label], 'explicit source was not registered')
  const id = SessionId('skillflux-http-live')
  const session = Session.create(id, [], { version: 4, isSeeded: false, id, createdAt: Date.now(), cwd: root })
  const agent = {
    id, options: {}, session, status: 'running', ctx: context, inbox: mockInbox, model: mockModel,
    send() {}, followup() {}, steer() {}, cancel() {},
    inject() { throw new Error('unexpected agent.inject') },
    runMaintenance: operation => operation(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  const messages = [createUserMessage({
    content: [{ type: 'text', text: `Use ${name} skill. ${skill.frontmatter.description}` }],
    source: { kind: 'user' },
  })]
  const decision = await agentEvents(context, agent).waterfall(
    'agent/pre-step', { messages, turn: 1, step: 1, modelSelection, signal },
    () => Promise.resolve({ kind: 'enter', messages }),
  )
  assert.equal(decision.kind, 'enter')
  const candidate = context.skillFlux.state(agent).published.candidates
    .find(entry => entry.origin === 'mcp' && entry.skillUri === skill.uri)
  assert.ok(candidate, 'named skill did not appear in the Harness discovery shortlist')
  const loaded = await executeTestTool(context, {
    callId: ToolCallId('skillflux-http-live-read'), name: 'skill', arguments: { name: candidate.name },
    agent, signal,
  })
  assert.equal(loaded.isError, false, 'the Harness skill tool did not load the verified skill')
  assert.ok(loaded.content.some(block => block.type === 'text' && block.text.length > 0))
  const entry = (await context.skillFlux.listCache()).find(cached => cached.manifest.origin === 'mcp')
  assert.ok(entry, 'the SkillFlux content-bound MCP cache has no loaded entry')
  console.log(JSON.stringify({
    skillsListed: listing.entries.length,
    skill: name,
    resourcesVerified: skill.resources.length,
    bytesVerified: verifiedBytes,
    harnessSkillLoaded: true,
  }))
} finally {
  const teardownAt = Date.now()
  await transport.close()
  const transportClosedAt = Date.now()
  for (const dispose of disposers.reverse()) await dispose()
  await rm(root, { recursive: true, force: true })
  console.error(JSON.stringify({runMs: teardownAt - startedAt, transportCloseMs: transportClosedAt - teardownAt, disposalMs: Date.now() - teardownAt}))
}
