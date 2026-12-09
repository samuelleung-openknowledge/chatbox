import { prepareRemoteMCPTools } from '@chatbox/core/mcp'
import { mcpController } from './controller'
import { prepareSessionMCPTools } from './session-tools'

export async function prepareMobileMCPTools(
  options: Omit<Parameters<typeof prepareRemoteMCPTools>[0], 'controller'> & {
    selectedServerIds?: string[]
    sessionId?: string
  }
) {
  if (options.selectedServerIds === undefined) return prepareRemoteMCPTools({ ...options, controller: mcpController })
  if (!options.enabled || !options.model.isSupportToolUse('agent')) return { tools: {}, unavailable: [] }
  if (!options.sessionId) throw new Error('Session MCP selection requires a session identity')
  return {
    tools: await prepareSessionMCPTools(options.sessionId, options.selectedServerIds, options.settings, options.signal),
    unavailable: [],
  }
}
