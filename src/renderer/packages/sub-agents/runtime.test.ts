import type { Message, SessionHeader } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => {
  const records = new Map<string, { header: any; messages: any[] }>()
  const active = new Map<string, Set<string>>()
  const calls = { create: 0, insert: 0 }
  const sessions = {
    getSessionHeader: vi.fn(async (id: string) => (records.has(id) ? { header: records.get(id)!.header } : null)),
    createSession: vi.fn(async (input: any, _previous: unknown, options: { requestedId: string }) => {
      calls.create++
      const { messages, ...header } = input
      const record = { header: { ...header, id: options.requestedId }, messages: [...messages] }
      if (records.has(options.requestedId)) throw new Error('Already exists')
      records.set(options.requestedId, record)
      return record.header
    }),
    readSessionMessages: vi.fn(async ({ sessionId, messageIds }: { sessionId: string; messageIds: string[] }) => ({
      messages: records.get(sessionId)?.messages.filter((m) => messageIds.includes(m.id)) ?? [],
    })),
    readSessionConversationState: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      lastAssistantMessage: records
        .get(sessionId)
        ?.messages.filter((m) => m.role === 'assistant')
        .at(-1),
    })),
    readSessionGenerationControl: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      awaitingPauseDecision: records
        .get(sessionId)
        ?.messages.some((m) => m.contentParts.some((p: any) => p.state === 'paused')),
      anyReplyGenerating: (active.get(sessionId)?.size ?? 0) > 0,
      pausedMessageIds:
        records
          .get(sessionId)
          ?.messages.filter((message) => message.contentParts.some((part: any) => part.state === 'paused'))
          .map((message) => message.id) ?? [],
    })),
    insertMessages: vi.fn(async (id: string, messages: any[]) => {
      calls.insert++
      records.get(id)!.messages.push(...messages)
    }),
    updateMessage: vi.fn(async (id: string, messageId: string, update: (message: any) => any) => {
      const record = records.get(id)!
      const index = record.messages.findIndex((message) => message.id === messageId)
      record.messages[index] = update(record.messages[index])
    }),
    updateSessionHeader: vi.fn(async (id: string, update: (header: any) => any) => {
      const record = records.get(id)!
      record.header = update(record.header)
      return record.header
    }),
  }
  const orchestrate = vi.fn(async (id: string, target: any) => {
    const saved = records.get(id)!.messages.find((m) => m.id === target.id)
    saved.generating = false
    saved.finishReason = 'stop'
    saved.contentParts = [{ type: 'text', text: 'Child answer' }]
    saved.usage = { inputTokens: 10, outputTokens: 3, totalTokens: 13 }
  })
  return { records, active, calls, sessions, orchestrate, stop: vi.fn(async () => {}), web: vi.fn(), kb: vi.fn() }
})
vi.mock('@/app/renderer-application', () => ({
  rendererApplication: {
    sessions: fixture.sessions,
    generationRuntime: {
      getActiveMessageIds: (id: string) => fixture.active.get(id) ?? new Set(),
      list: (id: string) => [...(fixture.active.get(id) ?? [])].map(() => ({ phase: 'paused' })),
      get: (id: string, messageId: string) =>
        fixture.active.get(id)?.has(messageId) ? { phase: 'paused' } : undefined,
      clear: (id: string, messageId: string) => fixture.active.get(id)?.delete(messageId),
    },
  },
}))
vi.mock('@/adapters/CurrentGenerationService', () => ({
  currentGenerationService: { orchestrate: fixture.orchestrate },
}))
vi.mock('@/packages/mcp/session-tools', () => ({ setSessionMCPSelection: vi.fn() }))
vi.mock('@/stores/session/generation-cancellation', () => ({ stopAllMessageGenerations: fixture.stop }))
vi.mock('@/stores/uiStore', () => ({
  uiStore: { getState: () => ({ setSessionWebBrowsing: fixture.web, addSessionKnowledgeBase: fixture.kb }) },
}))

import { subAgentRequestFingerprint } from '@chatbox/core/application/sub-agents'
import { createSubAgentToolHost } from './runtime'

const parentSettings: SessionHeader['settings'] = { provider: 'p', modelId: 'm', subAgentsEnabled: true }
const preferences = {
  provider: 'p',
  modelId: 'm',
  toolNames: ['read_file'],
  mcpServerIds: ['a'],
  skillNames: ['s'],
  workingDirectories: ['/work'],
  commandApprovalMode: 'smart' as const,
}
const task = { systemPrompt: 'Child role', firstMessage: 'Do the task', preferences, toolCallId: 'call-1' }

beforeEach(() => {
  fixture.records.clear()
  fixture.active.clear()
  fixture.calls.create = 0
  fixture.calls.insert = 0
  fixture.orchestrate.mockClear()
  fixture.stop.mockClear()
  fixture.web.mockClear()
  fixture.kb.mockClear()
  fixture.records.set('parent', {
    header: { id: 'parent', name: 'Parent', type: 'chat', settings: parentSettings },
    messages: [],
  })
})

describe('sub-agent session runtime', () => {
  it('creates a visible, non-recursive child and reuses the same request on retry', async () => {
    const host = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'parent-message',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    const [first, second] = (await Promise.all([host.start(task), host.start(task)])) as Array<{ subAgentId: string }>
    expect(first.subAgentId).toBe(second.subAgentId)
    expect(fixture.calls.create).toBe(1)
    const child = fixture.records.get(first.subAgentId)!
    expect(child.header.settings.subAgentsEnabled).toBe(false)
    expect(child.header.settings.subAgent).toMatchObject({
      parentSessionId: 'parent',
      systemPrompt: 'Child role',
      allowedToolNames: ['read_file'],
    })
    expect(child.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant'])
    expect(await host.wait({ subAgentId: first.subAgentId })).toMatchObject({
      state: 'completed',
      answer: 'Child answer',
      usage: { totalTokens: 13 },
      usageStatus: 'reported',
      usageScope: 'latest_turn',
    })
    await host.start(task)
    expect(fixture.calls.create).toBe(1)
  })

  it('marks missing provider usage as unknown rather than zero', async () => {
    const host = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'parent-message',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    const child = (await host.start(task)) as { subAgentId: string }
    await host.wait({ subAgentId: child.subAgentId })
    const assistant = fixture.records.get(child.subAgentId)!.messages.find((message) => message.role === 'assistant')!
    assistant.usage = {}
    expect(await host.status({ subAgentId: child.subAgentId })).toMatchObject({
      usageStatus: 'unknown',
      usageScope: 'latest_turn',
      usage: undefined,
    })
  })

  it('does not label a length-limited child response as complete', async () => {
    const host = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'parent-message',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    const child = (await host.start(task)) as { subAgentId: string }
    await host.wait({ subAgentId: child.subAgentId })
    const assistant = fixture.records.get(child.subAgentId)!.messages.find((message) => message.role === 'assistant')!
    assistant.finishReason = 'length'
    expect(await host.status({ subAgentId: child.subAgentId })).toMatchObject({
      state: 'incomplete',
      answer: 'Child answer',
      finishReason: 'length',
    })
  })

  it('stops a child waiting for approval without approving or executing the action', async () => {
    const host = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'parent-message',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    const child = (await host.start(task)) as { subAgentId: string }
    await host.wait({ subAgentId: child.subAgentId })
    const assistant = fixture.records.get(child.subAgentId)!.messages.find((message) => message.role === 'assistant')!
    assistant.contentParts = [
      {
        type: 'tool-call',
        state: 'paused',
        toolCallId: 'danger',
        toolName: 'run_command',
        pauseReason: { type: 'user_exec_approval' },
      },
      { type: 'tool-call', state: 'call', toolCallId: 'sibling', toolName: 'read_file' },
    ]
    fixture.active.set(child.subAgentId, new Set([assistant.id]))
    expect(await host.status({ subAgentId: child.subAgentId })).toMatchObject({ state: 'awaiting_user' })
    expect(await host.stop({ subAgentId: child.subAgentId })).toMatchObject({ state: 'stopped' })
    const saved = fixture.records.get(child.subAgentId)!.messages.find((message) => message.id === assistant.id)!
    expect(saved.finishReason).toBe('canceled')
    expect(saved.contentParts[0]).toMatchObject({ state: 'error', result: { cancelled: true } })
    expect(saved.contentParts[1]).toMatchObject({ state: 'error', result: { cancelled: true } })
    expect(fixture.orchestrate).toHaveBeenCalledTimes(1)
    expect(fixture.stop).toHaveBeenCalledWith(child.subAgentId)
  })

  it('does not imply that external work necessarily stopped when canceled', async () => {
    const host = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'parent-message',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    const child = (await host.start(task)) as { subAgentId: string }
    await host.wait({ subAgentId: child.subAgentId })
    const assistant = fixture.records.get(child.subAgentId)!.messages.find((message) => message.role === 'assistant')!
    assistant.finishReason = 'canceled'
    fixture.active.set(child.subAgentId, new Set([assistant.id]))
    expect(await host.status({ subAgentId: child.subAgentId })).toMatchObject({ state: 'stopping' })
    fixture.active.delete(child.subAgentId)
    expect(await host.status({ subAgentId: child.subAgentId })).toMatchObject({
      state: 'stopped',
      message: expect.stringContaining('may still be running'),
    })
  })

  it('distinguishes reused tool-call IDs from different parent messages', async () => {
    const firstHost = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'turn-a',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    const secondHost = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'turn-b',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    const first = (await firstHost.start(task)) as { subAgentId: string }
    const second = (await secondHost.start(task)) as { subAgentId: string }
    expect(first.subAgentId).not.toBe(second.subAgentId)
    await Promise.all([
      firstHost.wait({ subAgentId: first.subAgentId }),
      secondHost.wait({ subAgentId: second.subAgentId }),
    ])
    await firstHost.message({ subAgentId: first.subAgentId, message: 'first', toolCallId: 'same-id' })
    await secondHost.message({ subAgentId: first.subAgentId, message: 'second', toolCallId: 'same-id' })
    expect(fixture.calls.insert).toBe(2)
  })

  it('rejects conflicting retries and cross-conversation access', async () => {
    const host = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'parent-message',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    const child = (await host.start(task)) as { subAgentId: string }
    await expect(host.start({ ...task, firstMessage: 'Different' })).rejects.toThrow('identity conflict')
    const other = createSubAgentToolHost({
      parentSessionId: 'other',
      parentMessageId: 'parent-message',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    await expect(other.wait({ subAgentId: child.subAgentId })).rejects.toThrow('not found')
  })

  it('continues the same child and does not duplicate a retried follow-up', async () => {
    const host = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'parent-message',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    const child = (await host.start(task)) as { subAgentId: string }
    await host.wait({ subAgentId: child.subAgentId })
    const follow = { subAgentId: child.subAgentId, message: 'Clarify', toolCallId: 'follow-1' }
    expect(await host.message(follow)).toMatchObject({ state: 'completed', answer: 'Child answer' })
    expect(await host.message(follow)).toMatchObject({ state: 'completed', answer: 'Child answer' })
    expect(fixture.calls.insert).toBe(1)
    await expect(host.message({ ...follow, message: 'Different' })).rejects.toThrow('identity conflict')
  })

  it('updates only an idle child and rejects a stale settings revision', async () => {
    const host = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'parent-message',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    const child = (await host.start(task)) as { subAgentId: string }
    await host.wait({ subAgentId: child.subAgentId })
    const current = await host.getPreferences({ subAgentId: child.subAgentId })
    const revision = subAgentRequestFingerprint('configure-current', child.subAgentId, current)
    const changed = { ...current, mcpServerIds: [], commandApprovalMode: 'always_ask' as const }
    expect(
      await host.configure({ subAgentId: child.subAgentId, expectedFingerprint: revision, preferences: changed })
    ).toMatchObject({ state: 'configured', preferences: { mcpServerIds: [], commandApprovalMode: 'always_ask' } })
    expect(
      await host.configure({ subAgentId: child.subAgentId, expectedFingerprint: revision, preferences: changed })
    ).toMatchObject({ state: 'configured' })
    await expect(
      host.configure({ subAgentId: child.subAgentId, expectedFingerprint: revision, preferences: current })
    ).rejects.toThrow('settings changed')
  })

  it('does not start children from a child session or disabled parent', async () => {
    const disabled = createSubAgentToolHost({
      parentSessionId: 'parent',
      parentMessageId: 'parent-message',
      parentSettings: parentSettings!,
      webBrowsing: false,
    })
    fixture.records.get('parent')!.header.settings.subAgentsEnabled = false
    await expect(disabled.start(task)).rejects.toThrow('not enabled')
    fixture.records.get('parent')!.header.settings = {
      ...parentSettings,
      subAgentsEnabled: true,
      subAgent: { parentSessionId: 'another' },
    }
    await expect(disabled.start(task)).rejects.toThrow('not enabled')
  })
})
