import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'

export const modelSelection = { provider: 'test', model: 'test' }
export const mockModel = {
  current: () => modelSelection,
  select() { throw new Error('the test agent does not select a model') },
}
export const mockInbox = {
  nextStep: [],
  nextTurn: [],
  clear() {}, append() {}, prepend() {},
  replace: () => false, remove: () => false,
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{callId: import('@deepseek-ai/dsh-llm').ToolCallId, name: string, arguments: Record<string, unknown>, agent: import('@deepseek-ai/dsh-agent').Agent, signal: AbortSignal}} input
 */
export async function executeTestTool(ctx, input) {
  const { callId, name, arguments: args, agent, signal } = input
  const batch = await new NativeToolExecutor(ctx).execute({
    calls: [{ type: 'tool-call', id: ToolCallId(callId), name, arguments: JSON.stringify(args) }],
    agent, signal,
  })
  const result = batch.results[0]?.result
  if (result === undefined) throw new Error('missing test tool result')
  return result
}
