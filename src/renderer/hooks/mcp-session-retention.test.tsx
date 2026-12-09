// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  retained: false,
  settings: { mcp: { enabledBuiltinServers: ['builtin'] as string[], servers: [{ id: 'custom', enabled: true }] } },
  start: vi.fn(),
  stop: vi.fn(),
}))
vi.mock('@/packages/mcp/builtin', () => ({
  BUILTIN_MCP_SERVERS: [{ id: 'builtin' }],
  getBuiltinServerConfig: (id: string) => ({ id, enabled: true }),
}))
vi.mock('@/packages/mcp/controller', () => ({ mcpController: { startServer: state.start, stopServer: state.stop } }))
vi.mock('@/packages/mcp/session-tools', () => ({ isSessionMCPServerRetained: () => state.retained }))
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: (select: (state: object) => unknown) =>
    select({
      setSettings: (update: (value: typeof state.settings) => void) => update(state.settings),
    }),
}))
vi.mock('@/utils/track', () => ({ trackEvent: vi.fn() }))

import { useToggleMCPServer } from './mcp'

beforeEach(() => {
  state.retained = false
  state.settings.mcp.enabledBuiltinServers = ['builtin']
  state.settings.mcp.servers[0].enabled = true
  state.start.mockReset()
  state.stop.mockReset()
})

describe('global MCP switch with active session selections', () => {
  it.each(['custom', 'builtin'])('keeps %s connected if a conversation still selects it', (id) => {
    state.retained = true
    const { result } = renderHook(() => useToggleMCPServer())
    act(() => result.current(id, false))
    expect(state.stop).not.toHaveBeenCalled()
    if (id === 'custom') expect(state.settings.mcp.servers[0].enabled).toBe(false)
    else expect(state.settings.mcp.enabledBuiltinServers).toEqual([])
  })
  it('stops a globally disabled server when no conversation retains it', () => {
    const { result } = renderHook(() => useToggleMCPServer())
    act(() => result.current('custom', false))
    expect(state.stop).toHaveBeenCalledWith('custom')
  })
})
