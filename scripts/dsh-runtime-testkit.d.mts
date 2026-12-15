import type { Context } from '@deepseek-ai/cordis'
import type { Agent, Inbox, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

export const modelSelection: ModelSelection
export const mockModel: Agent['model']
export const mockInbox: Inbox
export function executeTestTool(ctx: Context, input: {
  callId: ToolCallId
  name: string
  arguments: Record<string, unknown>
  agent: Agent
  signal: AbortSignal
}): Promise<ToolExecutionResult>
