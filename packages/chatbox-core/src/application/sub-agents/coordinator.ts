import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils'

export type SubAgentMessage = { role: 'user' | 'assistant'; content: string }

/** Values must come from the host's resolved parent session, never from model-provided arguments. */
export interface SubAgentPreferences {
  provider: string
  modelId: string
  toolNames: string[]
  mcpServerIds: string[]
  skillNames: string[]
  workingDirectories: string[]
  commandApprovalMode: 'always_ask' | 'smart' | 'full_access'
}

export interface SubAgentOverrides {
  provider?: string
  modelId?: string
  toolNames?: string[]
  mcpServerIds?: string[]
  skillNames?: string[]
  workingDirectories?: string[]
  commandApprovalMode?: SubAgentPreferences['commandApprovalMode']
}

export interface SubAgentCaller {
  sessionId: string
  /** Host-derived identity. A child may never create another child. */
  kind: 'parent' | 'subagent'
  enabled: boolean
  preferences: SubAgentPreferences
}

export interface SubAgentRequest {
  systemPrompt: string
  firstMessage: string
  preferences?: SubAgentOverrides
}

export interface SubAgentTurn {
  content: string
  /** Host may mark an incomplete result, such as a request for input or an interrupted run. */
  status: 'completed' | 'needs_input' | 'incomplete'
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number }
}

export interface SubAgentHost {
  createId(): string
  /** Must enforce the user's approvals before returning any expanded permissions. */
  authorize(options: {
    parentSessionId: string
    inherited: SubAgentPreferences
    requested: SubAgentPreferences
    signal?: AbortSignal
  }): Promise<SubAgentPreferences>
  /** The host must omit all sub-agent creation tools from this execution. */
  run(options: {
    agentId: string
    parentSessionId: string
    systemPrompt: string
    messages: readonly SubAgentMessage[]
    preferences: SubAgentPreferences
    signal: AbortSignal
  }): Promise<SubAgentTurn>
}

export type SubAgentState = 'queued' | 'running' | 'idle' | 'stopping' | 'stopped' | 'failed'
export interface SubAgentSnapshot {
  id: string
  parentSessionId: string
  systemPrompt: string
  preferences: SubAgentPreferences
  messages: SubAgentMessage[]
  state: SubAgentState
  /** A running operation was interrupted; external side effects may still have occurred. */
  interruptedWhileRunning?: boolean
  lastTurn?: SubAgentTurn
  error?: string
}

interface RunningAgent {
  snapshot: SubAgentSnapshot
  controller: AbortController
  pending: Promise<SubAgentTurn>
  queued: number
  parentSignal?: AbortSignal
  parentAbort?: () => void
}

function copyPreferences(value: SubAgentPreferences): SubAgentPreferences {
  if (!value || typeof value !== 'object') throw new Error('Invalid sub-agent preferences')
  requireText(value.provider, 'Provider')
  requireText(value.modelId, 'Model')
  for (const key of ['toolNames', 'mcpServerIds', 'skillNames', 'workingDirectories'] as const) {
    if (!Array.isArray(value[key]) || value[key].some((entry) => typeof entry !== 'string' || !entry.trim())) {
      throw new Error(`Invalid sub-agent ${key}`)
    }
  }
  if (!['always_ask', 'smart', 'full_access'].includes(value.commandApprovalMode)) {
    throw new Error('Invalid sub-agent command approval mode')
  }
  return {
    provider: value.provider,
    modelId: value.modelId,
    toolNames: [...value.toolNames],
    mcpServerIds: [...value.mcpServerIds],
    skillNames: [...value.skillNames],
    workingDirectories: [...value.workingDirectories],
    commandApprovalMode: value.commandApprovalMode,
  }
}

export function resolveSubAgentPreferences(
  inherited: SubAgentPreferences,
  overrides?: SubAgentOverrides
): SubAgentPreferences {
  const baseline = copyPreferences(inherited)
  const definedOverrides = Object.fromEntries(
    Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined)
  ) as SubAgentOverrides
  return copyPreferences({ ...baseline, ...definedOverrides })
}

/** Bind a retried tool call to its exact task and effective privileges. */
export function subAgentRequestFingerprint(
  systemPrompt: string,
  firstMessage: string,
  preferences: SubAgentPreferences
): string {
  const normalized = copyPreferences(preferences)
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify({ systemPrompt, firstMessage, preferences: normalized }))))
}

/** Differences which may require user approval. Model/provider changes are not tool permissions. */
export function getSubAgentPermissionExpansion(
  inherited: SubAgentPreferences,
  requested: SubAgentPreferences
): string[] {
  const result: string[] = []
  for (const key of ['toolNames', 'mcpServerIds', 'skillNames', 'workingDirectories'] as const) {
    for (const item of requested[key]) if (!inherited[key].includes(item)) result.push(`${key}: ${item}`)
  }
  // No MCP-specific names means all tools in the selected servers. Removing the
  // last specific name therefore widens access even though the list got shorter.
  const wasMcpFiltered = inherited.toolNames.some((name) => name.startsWith('mcp__'))
  const isMcpFiltered = requested.toolNames.some((name) => name.startsWith('mcp__'))
  if (wasMcpFiltered && !isMcpFiltered && requested.mcpServerIds.length > 0) {
    result.push('MCP tool scope: selected tools → all tools in selected servers')
  }
  const rank = { always_ask: 0, smart: 1, full_access: 2 } as const
  if (rank[requested.commandApprovalMode] > rank[inherited.commandApprovalMode]) {
    result.push(`commandApprovalMode: ${inherited.commandApprovalMode} → ${requested.commandApprovalMode}`)
  }
  return result
}

function copySnapshot(value: SubAgentSnapshot): SubAgentSnapshot {
  return {
    ...value,
    preferences: copyPreferences(value.preferences),
    messages: value.messages.map((message) => ({ ...message })),
    lastTurn: value.lastTurn
      ? { ...value.lastTurn, usage: value.lastTurn.usage && { ...value.lastTurn.usage } }
      : undefined,
  }
}

function requireText(value: string, field: string): void {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} is required`)
}

function abortError(): Error {
  const error = new Error('Sub-agent stopped')
  error.name = 'AbortError'
  return error
}

/** In-memory coordination only. The application host supplies durable storage, tools and approvals. */
export class SubAgentCoordinator {
  private readonly agents = new Map<string, RunningAgent>()
  constructor(private readonly host: SubAgentHost) {}

  async start(caller: SubAgentCaller, request: SubAgentRequest, signal?: AbortSignal): Promise<string> {
    if (caller.kind !== 'parent') throw new Error('Sub-agents cannot create sub-agents')
    if (!caller.enabled) throw new Error('Sub-agents are disabled for this Copilot')
    requireText(caller.sessionId, 'Parent session')
    requireText(request.systemPrompt, 'System prompt')
    requireText(request.firstMessage, 'First message')
    if (signal?.aborted) throw signal.reason ?? abortError()

    const inherited = copyPreferences(caller.preferences)
    const requested = resolveSubAgentPreferences(inherited, request.preferences)
    // Never assume a model-supplied change is authorized, even if it looks like a reduction.
    const authorized = await this.host.authorize({
      parentSessionId: caller.sessionId,
      inherited: copyPreferences(inherited),
      requested: copyPreferences(requested),
      signal,
    })
    if (signal?.aborted) throw signal.reason ?? abortError()
    const id = this.host.createId()
    requireText(id, 'Sub-agent ID')
    if (this.agents.has(id)) throw new Error('Duplicate sub-agent ID')

    const controller = new AbortController()
    const snapshot: SubAgentSnapshot = {
      id,
      parentSessionId: caller.sessionId,
      systemPrompt: request.systemPrompt,
      preferences: copyPreferences(authorized),
      messages: [],
      state: 'idle',
    }
    const agent: RunningAgent = {
      snapshot,
      controller,
      pending: Promise.resolve({ content: '', status: 'incomplete' }),
      queued: 0,
    }
    if (signal) {
      agent.parentSignal = signal
      agent.parentAbort = () => this.stop(caller.sessionId, id)
      signal.addEventListener('abort', agent.parentAbort, { once: true })
      if (signal.aborted) controller.abort(signal.reason)
    }
    this.agents.set(id, agent)
    // The first task is queued before the handle becomes visible.
    agent.pending = this.enqueue(agent, request.firstMessage)
    void agent.pending.catch(() => undefined)
    return id
  }

  private owned(parentSessionId: string, agentId: string): RunningAgent {
    const agent = this.agents.get(agentId)
    if (!agent || agent.snapshot.parentSessionId !== parentSessionId) throw new Error('Sub-agent not found')
    return agent
  }

  get(parentSessionId: string, agentId: string): SubAgentSnapshot {
    return copySnapshot(this.owned(parentSessionId, agentId).snapshot)
  }

  list(parentSessionId: string): SubAgentSnapshot[] {
    return [...this.agents.values()]
      .filter((agent) => agent.snapshot.parentSessionId === parentSessionId)
      .map((agent) => copySnapshot(agent.snapshot))
  }

  /** Queue another parent message; each child retains only its own conversation. */
  send(parentSessionId: string, agentId: string, message: string): Promise<SubAgentTurn> {
    requireText(message, 'Message')
    const agent = this.owned(parentSessionId, agentId)
    if (agent.controller.signal.aborted) return Promise.reject(abortError())
    agent.pending = this.enqueue(agent, message)
    return agent.pending
  }

  wait(parentSessionId: string, agentId: string): Promise<SubAgentTurn> {
    return this.owned(parentSessionId, agentId).pending
  }

  stop(parentSessionId: string, agentId: string): void {
    const agent = this.owned(parentSessionId, agentId)
    if (agent.controller.signal.aborted) return
    const running = agent.snapshot.state === 'running'
    if (running) agent.snapshot.interruptedWhileRunning = true
    agent.snapshot.state = running ? 'stopping' : 'stopped'
    agent.controller.abort(abortError())
    this.detachParentSignal(agent)
  }

  private detachParentSignal(agent: RunningAgent): void {
    if (agent.parentSignal && agent.parentAbort) agent.parentSignal.removeEventListener('abort', agent.parentAbort)
    agent.parentSignal = undefined
    agent.parentAbort = undefined
  }

  private enqueue(agent: RunningAgent, text: string): Promise<SubAgentTurn> {
    // Continue after a previous failure so the parent can send a correction or retry.
    const predecessor = agent.pending.catch(() => undefined)
    agent.queued += 1
    if (agent.snapshot.state !== 'running') agent.snapshot.state = 'queued'
    return predecessor.then(async () => {
      agent.queued -= 1
      if (agent.controller.signal.aborted) throw abortError()
      agent.snapshot.messages.push({ role: 'user', content: text })
      agent.snapshot.state = 'running'
      agent.snapshot.error = undefined
      try {
        const result = await this.host.run({
          agentId: agent.snapshot.id,
          parentSessionId: agent.snapshot.parentSessionId,
          systemPrompt: agent.snapshot.systemPrompt,
          messages: agent.snapshot.messages.map((message) => ({ ...message })),
          preferences: copyPreferences(agent.snapshot.preferences),
          signal: agent.controller.signal,
        })
        if (agent.controller.signal.aborted) throw abortError()
        if (
          !result ||
          typeof result.content !== 'string' ||
          !['completed', 'needs_input', 'incomplete'].includes(result.status)
        ) {
          throw new Error('Invalid sub-agent result')
        }
        agent.snapshot.messages.push({ role: 'assistant', content: result.content })
        agent.snapshot.lastTurn = { ...result, usage: result.usage && { ...result.usage } }
        agent.snapshot.state = agent.queued ? 'queued' : 'idle'
        return { ...result, usage: result.usage && { ...result.usage } }
      } catch (error) {
        if (agent.controller.signal.aborted) {
          agent.snapshot.state = 'stopped'
          throw abortError()
        }
        agent.snapshot.state = agent.queued ? 'queued' : 'failed'
        agent.snapshot.error = error instanceof Error ? error.message : String(error)
        throw error
      }
    })
  }
}
