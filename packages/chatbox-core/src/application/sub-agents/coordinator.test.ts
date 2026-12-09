import { describe, expect, it, vi } from 'vitest'
import { type SubAgentCaller, SubAgentCoordinator, type SubAgentHost, type SubAgentPreferences } from './coordinator'

function preferences(): SubAgentPreferences {
  return {
    provider: 'provider',
    modelId: 'model',
    toolNames: ['read_file'],
    mcpServerIds: ['mcp-a'],
    skillNames: ['skill-a'],
    workingDirectories: ['/work'],
    commandApprovalMode: 'smart',
  }
}
function caller(sessionId = 'parent'): SubAgentCaller {
  return { sessionId, kind: 'parent', enabled: true, preferences: preferences() }
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
function harness() {
  let id = 0
  const authorize = vi.fn<SubAgentHost['authorize']>(async ({ requested }) => requested)
  const run = vi.fn<SubAgentHost['run']>(async () => ({ content: 'done', status: 'completed' }))
  const coordinator = new SubAgentCoordinator({ createId: () => `child-${++id}`, authorize, run })
  return { coordinator, authorize, run }
}
const request = { systemPrompt: 'Be a focused analyst', firstMessage: 'Inspect the task' }

describe('SubAgentCoordinator', () => {
  it('requires a host-approved parent, system prompt and first message before starting', async () => {
    const { coordinator, authorize } = harness()
    await expect(coordinator.start({ ...caller(), enabled: false }, request)).rejects.toThrow('disabled')
    await expect(coordinator.start({ ...caller(), kind: 'subagent' }, request)).rejects.toThrow('cannot create')
    await expect(coordinator.start(caller(), { ...request, systemPrompt: ' ' })).rejects.toThrow('System prompt')
    await expect(coordinator.start(caller(), { ...request, firstMessage: '' })).rejects.toThrow('First message')
    expect(authorize).not.toHaveBeenCalled()
  })

  it('inherits independent copies and lets the authorization host approve requested changes', async () => {
    const { coordinator, authorize, run } = harness()
    const parent = caller()
    const id = await coordinator.start(parent, {
      ...request,
      preferences: { mcpServerIds: ['mcp-b'], commandApprovalMode: 'always_ask' },
    })
    parent.preferences.skillNames.push('mutated')
    const result = await coordinator.wait('parent', id)
    expect(result).toMatchObject({ content: 'done', status: 'completed' })
    expect(authorize.mock.calls[0][0].inherited.mcpServerIds).toEqual(['mcp-a'])
    expect(run.mock.calls[0][0]).toMatchObject({
      parentSessionId: 'parent',
      systemPrompt: request.systemPrompt,
      messages: [{ role: 'user', content: request.firstMessage }],
      preferences: { mcpServerIds: ['mcp-b'], skillNames: ['skill-a'], commandApprovalMode: 'always_ask' },
    })
    expect(coordinator.get('parent', id).messages).toEqual([
      { role: 'user', content: request.firstMessage },
      { role: 'assistant', content: 'done' },
    ])
  })

  it('ignores unset overrides and rejects malformed requested or authorized permissions', async () => {
    const { coordinator, authorize, run } = harness()
    const id = await coordinator.start(caller(), { ...request, preferences: { skillNames: undefined } })
    await coordinator.wait('parent', id)
    expect(run.mock.calls[0][0].preferences.skillNames).toEqual(['skill-a'])
    await expect(
      coordinator.start(caller(), { ...request, preferences: { mcpServerIds: [42] } as never })
    ).rejects.toThrow('Invalid sub-agent mcpServerIds')
    authorize.mockResolvedValueOnce({ ...preferences(), commandApprovalMode: 'invalid' } as never)
    await expect(coordinator.start(caller(), request)).rejects.toThrow('Invalid sub-agent command approval mode')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('does not create or execute a child if authorization rejects', async () => {
    const { coordinator, authorize, run } = harness()
    authorize.mockRejectedValueOnce(new Error('approval denied'))
    await expect(coordinator.start(caller(), request)).rejects.toThrow('approval denied')
    expect(run).not.toHaveBeenCalled()
    expect(coordinator.list('parent')).toEqual([])
  })

  it('allows parent-child follow-ups while keeping each child history isolated', async () => {
    const { coordinator, run } = harness()
    const first = await coordinator.start(caller(), request)
    const second = await coordinator.start(caller(), { systemPrompt: 'Other role', firstMessage: 'Other task' })
    await Promise.all([coordinator.wait('parent', first), coordinator.wait('parent', second)])
    run.mockResolvedValueOnce({ content: 'clarified', status: 'completed' })
    await coordinator.send('parent', first, 'Please clarify')
    expect(run.mock.calls[2][0].messages).toEqual([
      { role: 'user', content: 'Inspect the task' },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'Please clarify' },
    ])
    expect(coordinator.get('parent', second).messages).toEqual([
      { role: 'user', content: 'Other task' },
      { role: 'assistant', content: 'done' },
    ])
    expect(() => coordinator.get('someone-else', first)).toThrow('not found')
  })

  it('returns detached snapshots and leaves usage unknown when the host omits it', async () => {
    const { coordinator } = harness()
    const id = await coordinator.start(caller(), request)
    const result = await coordinator.wait('parent', id)
    expect(result.usage).toBeUndefined()
    const copy = coordinator.get('parent', id)
    copy.preferences.mcpServerIds.push('other')
    copy.messages[0].content = 'altered'
    expect(coordinator.get('parent', id).preferences.mcpServerIds).toEqual(['mcp-a'])
    expect(coordinator.get('parent', id).messages[0].content).toBe(request.firstMessage)
  })

  it('queues follow-up messages in order without running a child twice in parallel', async () => {
    const { coordinator, run } = harness()
    const initial = deferred<{ content: string; status: 'completed' }>()
    run.mockImplementationOnce(() => initial.promise)
    const id = await coordinator.start(caller(), request)
    const next = coordinator.send('parent', id, 'Follow up')
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    initial.resolve({ content: 'first result', status: 'completed' })
    await expect(next).resolves.toMatchObject({ content: 'done' })
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0].messages).toHaveLength(3)
  })

  it('can stop a queued child before host execution starts', async () => {
    const { coordinator, run } = harness()
    const id = await coordinator.start(caller(), request)
    const result = coordinator.wait('parent', id)
    coordinator.stop('parent', id)
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(run).not.toHaveBeenCalled()
    expect(coordinator.get('parent', id).state).toBe('stopped')
  })

  it('does not report stopped until an in-flight host operation settles', async () => {
    const { coordinator, run } = harness()
    const pending = deferred<{ content: string; status: 'completed' }>()
    run.mockImplementationOnce(() => pending.promise)
    const id = await coordinator.start(caller(), request)
    const result = coordinator.wait('parent', id)
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    coordinator.stop('parent', id)
    expect(coordinator.get('parent', id).state).toBe('stopping')
    pending.resolve({ content: 'late result', status: 'completed' })
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(coordinator.get('parent', id).state).toBe('stopped')
    expect(coordinator.get('parent', id).interruptedWhileRunning).toBe(true)
    expect(coordinator.get('parent', id).messages).not.toContainEqual({ role: 'assistant', content: 'late result' })
  })

  it('parent cancellation reaches a running child and prevents queued turns', async () => {
    const { coordinator, run } = harness()
    const pending = deferred<{ content: string; status: 'completed' }>()
    run.mockImplementationOnce(() => pending.promise)
    const parent = new AbortController()
    const id = await coordinator.start(caller(), request, parent.signal)
    const followUp = coordinator.send('parent', id, 'later')
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    parent.abort()
    expect(run.mock.calls[0][0].signal.aborted).toBe(true)
    pending.resolve({ content: 'late', status: 'completed' })
    await expect(followUp).rejects.toMatchObject({ name: 'AbortError' })
    expect(run).toHaveBeenCalledTimes(1)
  })
})
