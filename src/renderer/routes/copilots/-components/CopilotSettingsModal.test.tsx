// @vitest-environment jsdom
import NiceModal from '@ebay/nice-modal-react'
import { MantineProvider } from '@mantine/core'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const memory = vi.hoisted(() => ({ read: vi.fn(async () => false), save: vi.fn() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/hooks/useCopilots', () => ({
  useCopilotMemory: () => ({ readEnabled: memory.read, setEnabled: memory.save }),
}))
vi.mock('@/hooks/useScreenChange', () => ({ useIsSmallScreen: () => false }))
vi.mock('@/components/Image', () => ({ handleImageInputAndSave: vi.fn(), ImageInStorage: () => null }))
vi.mock('@/adapters/CurrentBlobStorage', () => ({ currentBlobStorage: { set: vi.fn() } }))
vi.mock('@/packages/event', () => ({ trackingEvent: vi.fn() }))
vi.mock('@/platform', () => ({ default: { type: 'desktop', isDesktopLike: true } }))
vi.mock('@/packages/mcp/builtin', () => ({ BUILTIN_MCP_SERVERS: [{ id: 'builtin', name: 'Builtin' }] }))
vi.mock('@/packages/skills/controller', () => ({
  skillsController: { discoverSkills: vi.fn(async () => [{ name: 'skill-a', description: '' }]) },
}))
vi.mock('@/stores/settingsStore', () => ({
  useMcpSettings: () => ({
    enabledBuiltinServers: ['builtin'],
    servers: [{ id: 'custom', name: 'Custom', enabled: false }],
  }),
  useSettingsStore: (
    select: (s: { skills: { enabledSkillNames: string[] }; mobileSkillPreferences: undefined }) => unknown
  ) => select({ skills: { enabledSkillNames: ['skill-a'] }, mobileSkillPreferences: undefined }),
}))
vi.mock('@/storage/StoreStorage', () => ({ StorageKeyGenerator: { picture: (key: string) => key } }))
vi.mock('./CopilotMemoriesList', () => ({ CopilotMemoriesList: () => null }))
vi.mock('@/components/ModelSelectorV2', () => ({
  default: ({ children, onSelect }: { children: ReactNode; onSelect: (provider: string, model: string) => void }) => (
    <div>
      {children}
      <button onClick={() => onSelect('test-provider', 'test-model')}>fixture model</button>
      <button onClick={() => onSelect('', '')}>fixture follow default</button>
    </div>
  ),
}))
vi.mock('@/components/common/AdaptiveModal', () => ({
  AdaptiveModal: ({ children, opened, title }: { children: ReactNode; opened: boolean; title: string }) =>
    opened ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null,
}))

import CopilotSettingsModal from './CopilotSettingsModal'

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Copilot default model settings', () => {
  const copilot = { id: 'tutor', name: 'Tutor', prompt: 'Help the user' }
  async function show(initial: typeof copilot & { defaultModel?: { provider: string; modelId: string } }) {
    const onSave = vi.fn()
    render(
      <MantineProvider>
        <NiceModal.Provider />
      </MantineProvider>
    )
    act(() => {
      void NiceModal.show(CopilotSettingsModal, { copilot: initial, mode: 'edit', onSave })
    })
    await screen.findByRole('dialog', { name: 'Copilot Settings' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'save' })).not.toHaveProperty('disabled', true))
    return onSave
  }

  it('saves a selected model with the existing Copilot', async () => {
    const onSave = await show(copilot)
    fireEvent.click(screen.getByRole('button', { name: 'fixture model' }))
    expect(screen.getByText('test-provider / test-model')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'tutor',
        prompt: 'Help the user',
        defaultModel: { provider: 'test-provider', modelId: 'test-model' },
      })
    )
  })

  it('saves independent MCP and Skill defaults without changing global selections', async () => {
    const onSave = await show(copilot)
    fireEvent.click(screen.getByRole('switch', { name: 'Use custom MCP defaults' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Use custom Skill defaults' }))
    expect(screen.getByRole('textbox', { name: 'MCP servers for this Copilot' })).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Skills for this Copilot' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    expect(onSave.mock.calls[0][0].toolDefaults).toEqual({ mcpServerIds: ['builtin'], enabledSkillNames: ['skill-a'] })
  })

  it('saves whether this Copilot allows sub-agents', async () => {
    const onSave = await show(copilot)
    fireEvent.click(screen.getByRole('switch', { name: 'Enable sub-agents' }))
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    expect(onSave.mock.calls[0][0].subAgentsEnabled).toBe(true)
  })

  it('can return an existing Copilot to the new chat default', async () => {
    const onSave = await show({ ...copilot, defaultModel: { provider: 'old', modelId: 'model' } })
    fireEvent.click(screen.getByRole('button', { name: 'fixture follow default' }))
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    expect(onSave.mock.calls[0][0].defaultModel).toBeUndefined()
  })
})
