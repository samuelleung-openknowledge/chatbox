import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => {
  const fail = new Set<string>()
  const settings = {
    mcp: {
      enabledBuiltinServers: [] as string[],
      servers: [
        { id: 'one', name: 'One', enabled: false, transport: { type: 'http' as const, url: 'https://one.test' } },
        { id: 'two', name: 'Two', enabled: false, transport: { type: 'http' as const, url: 'https://two.test' } },
      ],
    },
  }
  const servers = new Map<string, { instance: { status: { state: string; error?: string } }; config: { id: string } }>()
  const controller = {
    servers,
    startServer: vi.fn(async (config: { id: string }) => {
      if (!servers.has(config.id))
        servers.set(config.id, { instance: { status: { state: fail.has(config.id) ? 'idle' : 'running' } }, config })
    }),
    stopServer: vi.fn(async (id: string) => {
      servers.delete(id)
    }),
    getServer: (id: string) => servers.get(id)?.instance,
    getAvailableTools: (ids: Set<string>) =>
      Object.fromEntries([...ids].filter((id) => servers.has(id)).map((id) => [`tool-${id}`, {}])),
  }
  return { fail, settings, controller }
})
vi.mock('@/stores/settingsStore', () => ({
  settingsStore: { getState: () => ({ getSettings: () => fixture.settings }) },
}))
vi.mock('./controller', () => ({ mcpController: fixture.controller }))
vi.mock('@chatbox/core/mcp', () => ({
  getBuiltinServerConfig: (id: string) =>
    id === 'builtin'
      ? { id, name: 'Builtin', enabled: true, transport: { type: 'http', url: 'https://example.test' } }
      : null,
}))

import {
  isSessionMCPServerRetained,
  prepareSessionMCPTools,
  releaseSessionMCPTools,
  sessionMCPToolName,
  setSessionMCPSelection,
} from './session-tools'

beforeEach(() => {
  fixture.fail.clear()
  fixture.controller.servers.clear()
  fixture.controller.startServer.mockClear()
  fixture.controller.stopServer.mockClear()
  fixture.settings.mcp.servers.forEach((server) => {
    server.enabled = false
  })
})
afterEach(() => {
  for (const id of ['chat-a', 'chat-b', 'chat-c']) setSessionMCPSelection(id, undefined)
})

describe('session-scoped MCP selection with shared connections', () => {
  it('starts a globally disabled server and keeps it connected between replies', async () => {
    const signal = new AbortController().signal
    expect(await prepareSessionMCPTools('chat-a', ['one'], fixture.settings, signal)).toEqual({
      [sessionMCPToolName('one', 'tool-one')]: {},
    })
    expect(fixture.controller.startServer.mock.calls[0][0]).toMatchObject({ id: 'one', enabled: true })
    expect(fixture.settings.mcp.servers[0].enabled).toBe(false)
    await releaseSessionMCPTools(signal)
    expect(fixture.controller.stopServer).not.toHaveBeenCalled()
    expect(isSessionMCPServerRetained('one')).toBe(true)
    setSessionMCPSelection('chat-a', [])
    await vi.waitFor(() => expect(fixture.controller.stopServer).toHaveBeenCalledWith('one'))
  })

  it('filters each request and only stops a connection after its last selected chat releases it', async () => {
    const a = new AbortController(),
      b = new AbortController(),
      c = new AbortController()
    expect(await prepareSessionMCPTools('chat-a', ['one'], fixture.settings, a.signal)).toEqual({
      [sessionMCPToolName('one', 'tool-one')]: {},
    })
    expect(await prepareSessionMCPTools('chat-b', ['two'], fixture.settings, b.signal)).toEqual({
      [sessionMCPToolName('two', 'tool-two')]: {},
    })
    await prepareSessionMCPTools('chat-c', ['one'], fixture.settings, c.signal)
    const shared = fixture.controller.getServer('one')
    expect(shared).toBeDefined()
    a.abort()
    setSessionMCPSelection('chat-a', [])
    await releaseSessionMCPTools(c.signal)
    expect(fixture.controller.getServer('one')).toBe(shared)
    expect(fixture.controller.getServer('two')).toBeDefined()
    setSessionMCPSelection('chat-c', [])
    await vi.waitFor(() => expect(fixture.controller.getServer('one')).toBeUndefined())
    expect(fixture.controller.getServer('two')).toBeDefined()
    await releaseSessionMCPTools(b.signal)
  })

  it('does not stop a globally enabled server after a chat deselects it', async () => {
    fixture.settings.mcp.servers[0].enabled = true
    const signal = new AbortController().signal
    await prepareSessionMCPTools('chat-a', ['one'], fixture.settings, signal)
    await releaseSessionMCPTools(signal)
    setSessionMCPSelection('chat-a', [])
    expect(fixture.controller.stopServer).not.toHaveBeenCalled()
  })

  it('fails closed for missing or unavailable servers and keeps global preferences untouched', async () => {
    const signal = new AbortController().signal
    fixture.fail.add('one')
    await expect(prepareSessionMCPTools('chat-a', ['one'], fixture.settings, signal)).rejects.toThrow(
      'Could not connect MCP servers: One'
    )
    expect(fixture.settings.mcp.servers[0].enabled).toBe(false)
    await expect(prepareSessionMCPTools('chat-b', ['missing'], fixture.settings, signal)).rejects.toThrow(
      'no longer configured'
    )
  })

  it('uses stable bounded names that bind each tool to its server', () => {
    const a = sessionMCPToolName('one', 'mcp__same__tool')
    expect(a).toBe(sessionMCPToolName('one', 'mcp__same__tool'))
    expect(a).not.toBe(sessionMCPToolName('two', 'mcp__same__tool'))
    expect(sessionMCPToolName('one', 'x'.repeat(200))).toHaveLength(64)
  })

  it('exposes no tools for an explicit empty selection', async () => {
    const signal = new AbortController().signal
    expect(await prepareSessionMCPTools('chat-a', [], fixture.settings, signal)).toEqual({})
    expect(fixture.controller.startServer).not.toHaveBeenCalled()
    await releaseSessionMCPTools(signal)
  })
})
