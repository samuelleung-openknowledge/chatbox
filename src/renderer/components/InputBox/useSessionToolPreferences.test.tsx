// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  draft: {} as { mcpServerIds?: string[]; enabledSkillNames?: string[] },
  session: { settings: {} as { mcpServerIds?: string[]; enabledSkillNames?: string[] } },
  mcp: {
    enabledBuiltinServers: ['builtin'],
    servers: [
      { id: 'global', enabled: true },
      { id: 'off', enabled: false },
    ],
  },
  skills: { enabledSkillNames: ['global-skill'] },
  write: vi.fn(),
}))
vi.mock('@/platform', () => ({ default: { type: 'desktop' } }))
vi.mock('@/stores/settingsStore', () => ({
  useMcpSettings: () => state.mcp,
  useSettingsStore: (select: (value: typeof state) => unknown) => select(state),
}))
vi.mock('@/stores/session/session-settings', () => ({
  useSessionSettings: () => ({ sessionSettings: state.session.settings }),
}))
vi.mock('@/stores/uiStore', () => ({
  useUIStore: (select: (value: object) => unknown) =>
    select({
      newSessionState: state.draft,
      setNewSessionState: (updater: (value: typeof state.draft) => typeof state.draft) => {
        state.draft = updater(state.draft)
      },
    }),
}))
vi.mock('@/packages/mcp/session-tools', () => ({ setSessionMCPSelection: vi.fn() }))
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    sessions: { updateSessionHeader: state.write, getSessionHeader: async () => ({ header: state.session }) },
  },
}))

import { updateToolSelection, useSessionToolPreferences } from './useSessionToolPreferences'

beforeEach(() => {
  state.draft = {}
  state.session = { settings: {} }
  state.write.mockReset().mockImplementation(async (_id, updater) => {
    state.session = updater(state.session)
  })
})

describe('per-session tool preferences', () => {
  it('creates an independent draft selection without changing global settings', async () => {
    const { result, rerender } = renderHook(() => useSessionToolPreferences('new'))
    expect(result.current.mcpServerIds).toEqual(['builtin', 'global'])
    await act(async () => {
      await result.current.setMcpEnabled('off', true)
    })
    rerender()
    expect(result.current.mcpServerIds).toEqual(['builtin', 'global', 'off'])
    expect(state.mcp.servers.find((s) => s.id === 'off')?.enabled).toBe(false)
    await act(async () => {
      await result.current.setSkillEnabled('global-skill', false)
    })
    expect(state.draft.enabledSkillNames).toEqual([])
    expect(state.skills.enabledSkillNames).toEqual(['global-skill'])
  })

  it('updates the persisted session and leaves other selections alone', async () => {
    state.session.settings = { mcpServerIds: ['off'], enabledSkillNames: ['skill-a'] }
    const { result } = renderHook(() => useSessionToolPreferences('session-1'))
    await act(async () => {
      await result.current.setMcpEnabled('off', false)
    })
    expect(state.write).toHaveBeenCalledWith('session-1', expect.any(Function))
    expect(state.session.settings).toEqual({ mcpServerIds: [], enabledSkillNames: ['skill-a'] })
    expect(state.mcp.servers[1].enabled).toBe(false)
  })

  it('deduplicates enables and does not mutate the input list', () => {
    const current = ['a']
    expect(updateToolSelection(current, 'a', true)).toEqual(['a'])
    expect(updateToolSelection(current, 'b', true)).toEqual(['a', 'b'])
    expect(updateToolSelection(current, 'a', false)).toEqual([])
    expect(current).toEqual(['a'])
  })
})
