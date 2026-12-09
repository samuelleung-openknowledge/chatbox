import { getBuiltinServerConfig } from '@chatbox/core/mcp'
import type { Settings } from '@shared/types'
import type { ToolSet } from 'ai'
import { settingsStore } from '@/stores/settingsStore'
import { mcpController } from './controller'

// Connections are shared with the existing MCP controller so stateful servers stay connected
// between replies. Selection and active-request leases decide which connections may be stopped.
const sessionSelections = new Map<string, Set<string>>()
const scopes = new Map<AbortSignal, { ids: Set<string>; onAbort: () => void }>()

/** Stable across different selections, so a paused call cannot resolve to another server. */
export function sessionMCPToolName(serverId: string, name: string): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(`${serverId}\0${name}`)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  }
  return `${name.slice(0, 47)}_${hash.toString(16).padStart(16, '0')}`
}

export function isSessionMCPServerRetained(id: string): boolean {
  return (
    [...sessionSelections.values()].some((ids) => ids.has(id)) || [...scopes.values()].some(({ ids }) => ids.has(id))
  )
}

function globallyEnabled(id: string): boolean {
  const mcp = settingsStore.getState().getSettings().mcp
  return mcp.enabledBuiltinServers.includes(id) || mcp.servers.some((server) => server.id === id && server.enabled)
}

async function stopIfUnused(id: string): Promise<void> {
  if (!isSessionMCPServerRetained(id) && !globallyEnabled(id)) await mcpController.stopServer(id)
}

/** Update the current in-memory selection when a chat's persisted preferences change. */
export function setSessionMCPSelection(sessionId: string, ids: readonly string[] | undefined): void {
  const previous = sessionSelections.get(sessionId) ?? new Set<string>()
  if (ids === undefined) sessionSelections.delete(sessionId)
  else sessionSelections.set(sessionId, new Set(ids))
  for (const id of previous) if (!ids?.includes(id)) void stopIfUnused(id)
}

/** Forget a deleted server; its owner is responsible for stopping the connection. */
export function forgetSessionMCPServer(id: string): void {
  for (const ids of sessionSelections.values()) ids.delete(id)
}

export async function releaseSessionMCPTools(signal: AbortSignal): Promise<void> {
  const scope = scopes.get(signal)
  if (!scope) return
  scopes.delete(signal)
  signal.removeEventListener('abort', scope.onAbort)
  await Promise.allSettled([...scope.ids].map(stopIfUnused))
}

export async function prepareSessionMCPTools(
  sessionId: string,
  ids: readonly string[],
  settings: Pick<Settings, 'mcp' | 'licenseKey'>,
  signal: AbortSignal
): Promise<ToolSet> {
  if (signal.aborted) throw signal.reason ?? new Error('MCP request was cancelled')
  if (scopes.has(signal)) throw new Error('MCP tools were already prepared for this request')

  const configs = [...new Set(ids)].map((id) => {
    const builtin = getBuiltinServerConfig(id, settings.licenseKey)
    const custom = settings.mcp.servers.filter((server) => server.id === id)
    if (custom.length > 1 || (builtin && custom.length)) throw new Error(`Ambiguous MCP server ID: ${id}`)
    const config = custom[0] ?? builtin
    if (!config) throw new Error(`MCP server is no longer configured: ${id}`)
    return { ...config, enabled: true }
  })

  const onAbort = () => {
    void releaseSessionMCPTools(signal)
  }
  scopes.set(signal, { ids: new Set(ids), onAbort })
  signal.addEventListener('abort', onAbort, { once: true })
  setSessionMCPSelection(sessionId, ids)
  try {
    await Promise.all(configs.map((config) => mcpController.startServer(config, { interactive: true, signal })))
    if (signal.aborted) throw signal.reason ?? new Error('MCP request was cancelled')
    const failed = configs.filter((config) => mcpController.getServer(config.id)?.status.state !== 'running')
    if (failed.length) {
      const details = failed.map((config) => {
        let message = mcpController.getServer(config.id)?.status.error
        if (message && config.transport.type === 'stdio') {
          for (const arg of config.transport.args) if (arg.length >= 4) message = message.split(arg).join('[redacted]')
        }
        return message ? `${config.name}: ${message}` : config.name
      })
      throw new Error(`Could not connect MCP servers: ${details.join('; ')}`)
    }
    const tools: ToolSet = {}
    for (const config of configs) {
      for (const [name, tool] of Object.entries(mcpController.getAvailableTools(new Set([config.id])))) {
        const stableName = sessionMCPToolName(config.id, name)
        if (stableName in tools) throw new Error(`MCP tool name collision for server: ${config.name}`)
        tools[stableName] = tool
      }
    }
    return tools
  } catch (error) {
    await releaseSessionMCPTools(signal)
    throw error
  }
}
