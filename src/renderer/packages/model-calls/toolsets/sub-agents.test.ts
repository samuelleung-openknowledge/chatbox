import { resolveSubAgentPreferences, subAgentRequestFingerprint } from '@chatbox/core/application/sub-agents'
import { describe, expect, it, vi } from 'vitest'
import { AppActionApprovalPausedError } from '@/packages/app-action-approval'
import { buildSubAgentTools } from './sub-agents'

const inherited = {
  provider: 'p',
  modelId: 'm',
  toolNames: ['read_file'],
  mcpServerIds: ['a'],
  skillNames: ['s'],
  workingDirectories: ['/work'],
  commandApprovalMode: 'smart' as const,
}
function setup() {
  const host = {
    start: vi.fn(async () => ({ subAgentId: 'child' })),
    wait: vi.fn(async () => ({})),
    status: vi.fn(async () => ({})),
    stop: vi.fn(async () => ({})),
    getPreferences: vi.fn(async () => inherited),
    configure: vi.fn(async () => ({})),
    message: vi.fn(async () => ({})),
  }
  return { host, tools: buildSubAgentTools(inherited, host) }
}
const context = { toolCallId: 'call-1', messages: [], abortSignal: new AbortController().signal } as never
const start = { systemPrompt: 'Research accurately', firstMessage: 'Find the answer' }

describe('parent-facing sub-agent tools', () => {
  it('requires both prompt and first task', async () => {
    const { host, tools } = setup()
    await expect(
      tools.start_sub_agent.execute?.({ systemPrompt: '', firstMessage: 'hello' }, context)
    ).rejects.toThrow()
    await expect(tools.start_sub_agent.execute?.({ systemPrompt: 'ok', firstMessage: ' ' }, context)).rejects.toThrow()
    expect(host.start).not.toHaveBeenCalled()
  })
  it('inherits all preferences without asking approval for unchanged permissions', async () => {
    const { host, tools } = setup()
    await tools.start_sub_agent.execute?.(start, context)
    expect(host.start).toHaveBeenCalledWith(expect.objectContaining({ ...start, preferences: inherited }))
  })
  it('pauses for expansion and only executes after the host approves the same tool call', async () => {
    const { host, tools } = setup()
    const request = { ...start, preferences: { mcpServerIds: ['a', 'b'], commandApprovalMode: 'full_access' as const } }
    await expect(tools.start_sub_agent.execute?.(request, context)).rejects.toBeInstanceOf(AppActionApprovalPausedError)
    expect(host.start).not.toHaveBeenCalled()
    const requested = resolveSubAgentPreferences(inherited, request.preferences)
    const approvalDetails = {
      type: 'subagent_permissions',
      requestFingerprint: subAgentRequestFingerprint(request.systemPrompt, request.firstMessage, requested),
    }
    await tools.start_sub_agent.execute?.(request, { ...(context as object), approved: true, approvalDetails } as never)
    expect(host.start).toHaveBeenCalledWith(
      expect.objectContaining({
        preferences: expect.objectContaining({ mcpServerIds: ['a', 'b'], commandApprovalMode: 'full_access' }),
      })
    )
  })
  it('does not accept approval for a different configuration', async () => {
    const { host, tools } = setup()
    const request = { ...start, preferences: { mcpServerIds: ['a', 'b'] } }
    await expect(
      tools.start_sub_agent.execute?.(request, {
        ...(context as object),
        approved: true,
        approvalDetails: { type: 'subagent_permissions', requestFingerprint: 'different' },
      } as never)
    ).rejects.toBeInstanceOf(AppActionApprovalPausedError)
    expect(host.start).not.toHaveBeenCalled()
  })
  it('allows narrowing an existing child and requires a bound approval to expand it', async () => {
    const { host, tools } = setup()
    await tools.configure_sub_agent.execute?.({ subAgentId: 'child', preferences: { toolNames: [] } }, context)
    expect(host.configure).toHaveBeenCalledWith(
      expect.objectContaining({ preferences: expect.objectContaining({ toolNames: [] }) })
    )
    host.configure.mockClear()
    const request = { subAgentId: 'child', preferences: { mcpServerIds: ['a', 'b'] } }
    await expect(tools.configure_sub_agent.execute?.(request, context)).rejects.toBeInstanceOf(
      AppActionApprovalPausedError
    )
    expect(host.configure).not.toHaveBeenCalled()
    const current = subAgentRequestFingerprint('configure-current', 'child', inherited)
    const approved = subAgentRequestFingerprint(
      current,
      'child',
      resolveSubAgentPreferences(inherited, request.preferences)
    )
    await tools.configure_sub_agent.execute?.(request, {
      ...(context as object),
      approved: true,
      approvalDetails: { type: 'subagent_permissions', requestFingerprint: approved },
    } as never)
    expect(host.configure).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedFingerprint: current,
        preferences: expect.objectContaining({ mcpServerIds: ['a', 'b'] }),
      })
    )
  })

  it('requires approval when removing the last MCP tool filter would enable all selected MCP tools', async () => {
    const { host, tools } = setup()
    host.getPreferences.mockResolvedValue({ ...inherited, toolNames: ['read_file', 'mcp__one__read'] })
    await expect(
      tools.configure_sub_agent.execute?.({ subAgentId: 'child', preferences: { toolNames: ['read_file'] } }, context)
    ).rejects.toBeInstanceOf(AppActionApprovalPausedError)
    expect(host.configure).not.toHaveBeenCalled()
    await tools.configure_sub_agent.execute?.(
      { subAgentId: 'child', preferences: { toolNames: ['read_file'], mcpServerIds: [] } },
      context
    )
    expect(host.configure).toHaveBeenCalledOnce()
  })

  it('rejects nested agent tools even if approval was provided', async () => {
    const { host, tools } = setup()
    await expect(
      tools.start_sub_agent.execute?.({ ...start, preferences: { toolNames: ['start_sub_agent'] } }, {
        ...(context as object),
        approved: true,
      } as never)
    ).rejects.toThrow('cannot create')
    expect(host.start).not.toHaveBeenCalled()
  })
})
