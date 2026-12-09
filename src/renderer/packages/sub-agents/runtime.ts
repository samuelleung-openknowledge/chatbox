import { type SubAgentPreferences, subAgentRequestFingerprint } from '@chatbox/core/application/sub-agents'
import { withSessionGenerationLock } from '@chatbox/core/generation'
import { createMessage, type Message, type SessionHeader, type SessionSettings } from '@shared/types'
import { resolveCommandApprovalMode } from '@shared/types/command-execution'
import { v5 as uuidv5 } from 'uuid'
import { currentGenerationService } from '@/adapters/CurrentGenerationService'
import { rendererApplication } from '@/app/renderer-application'
import { setSessionMCPSelection } from '@/packages/mcp/session-tools'
import type { SubAgentToolHost } from '@/packages/model-calls/toolsets/sub-agents'
import { uiStore } from '@/stores/uiStore'

const NAMESPACE = 'e56b0e1e-529d-4a25-a66c-7d754d613419'
const jobs = new Map<string, Promise<void>>()
const creations = new Map<string, { fingerprint: string; promise: Promise<{ subAgentId: string; state: string }> }>()

function childId(parentSessionId: string, parentMessageId: string, toolCallId: string): string {
  return uuidv5(JSON.stringify([parentSessionId, parentMessageId, toolCallId]), NAMESPACE)
}
function messageId(
  childSessionId: string,
  parentMessageId: string,
  toolCallId: string,
  role: 'user' | 'assistant'
): string {
  return uuidv5(JSON.stringify([childSessionId, parentMessageId, toolCallId, role]), NAMESPACE)
}
function finalText(message: Message | undefined): string {
  if (!message) return ''
  const text = message.contentParts.findLast(
    (part): part is Extract<Message['contentParts'][number], { type: 'text' }> =>
      part.type === 'text' && !part.protocolOnly
  )
  return text?.text ?? ''
}
function waitForJob(job: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return job
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Cancelled'))
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(signal.reason ?? new Error('Cancelled'))
    }
    signal.addEventListener('abort', abort, { once: true })
    job.then(
      () => {
        signal.removeEventListener('abort', abort)
        resolve()
      },
      (error) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      }
    )
  })
}

async function ownedChild(parentSessionId: string, id: string): Promise<SessionHeader> {
  const read = await rendererApplication.sessions.getSessionHeader(id)
  const child = read?.header
  if (!child || child.settings?.subAgent?.parentSessionId !== parentSessionId)
    throw new Error('Sub-agent not found in this conversation')
  return child
}

function preferencesOf(child: SessionHeader): SubAgentPreferences {
  const settings = child.settings
  const marker = settings?.subAgent
  if (!settings?.provider || !settings.modelId || !marker || !settings.mcpServerIds || !settings.enabledSkillNames) {
    throw new Error('Sub-agent configuration is incomplete')
  }
  return {
    provider: settings.provider,
    modelId: settings.modelId,
    toolNames: [...marker.allowedToolNames],
    mcpServerIds: [...settings.mcpServerIds],
    skillNames: [...settings.enabledSkillNames],
    workingDirectories: [...(settings.workingDirectories ?? [])],
    commandApprovalMode: resolveCommandApprovalMode(settings),
  }
}

async function readStatus(parentSessionId: string, id: string, assistantId?: string) {
  await ownedChild(parentSessionId, id)
  const activeIds = [...rendererApplication.generationRuntime.getActiveMessageIds(id)]
  const [conversation, requested] = await Promise.all([
    rendererApplication.sessions.readSessionConversationState({ sessionId: id }),
    assistantId
      ? rendererApplication.sessions.readSessionMessages({ sessionId: id, messageIds: [assistantId] })
      : Promise.resolve(null),
  ])
  const last = assistantId
    ? requested?.messages.find((message) => message.id === assistantId)
    : conversation?.lastAssistantMessage
  const paused = last?.contentParts.some((part) => part.type === 'tool-call' && part.state === 'paused')
  const usageReported = Object.values(last?.usage ?? {}).some((value) => typeof value === 'number')
  const state = paused
    ? 'awaiting_user'
    : last?.finishReason === 'canceled' && (jobs.has(id) || activeIds.includes(last.id))
      ? 'stopping'
      : last?.generating && (jobs.has(id) || activeIds.includes(last.id))
        ? 'running'
        : last?.generating || !last
          ? 'interrupted'
          : last?.error || last?.finishReason === 'error'
            ? 'failed'
            : last?.finishReason === 'canceled'
              ? 'stopped'
              : last?.finishReason === 'stop'
                ? 'completed'
                : 'incomplete'
  return {
    subAgentId: id,
    state,
    answer: state === 'completed' || state === 'incomplete' ? finalText(last) : undefined,
    error: state === 'failed' ? last?.error : undefined,
    finishReason: last?.finishReason,
    usage: usageReported ? last?.usage : undefined,
    usageStatus: usageReported ? 'reported' : 'unknown',
    usageScope: 'latest_turn',
    message:
      state === 'awaiting_user'
        ? 'The child is waiting for user approval. Open its conversation to review it.'
        : state === 'interrupted'
          ? 'The child was interrupted; open its conversation to inspect or retry.'
          : state === 'incomplete'
            ? 'The child response may be incomplete. Inspect its finish reason and continue if appropriate.'
            : state === 'stopping' || state === 'stopped'
              ? 'Cancellation was requested; external actions may already have happened or may still be running.'
              : undefined,
  }
}

function launch(id: string, target: Message, signal?: AbortSignal): void {
  const job = withSessionGenerationLock(id, async () => {
    await currentGenerationService.orchestrate(id, target, {
      operationType: 'send_message',
      skipAgentModeSuggestion: true,
      externalAbortSignal: signal,
    })
  })
  jobs.set(id, job)
  void job
    .finally(() => {
      if (jobs.get(id) === job) jobs.delete(id)
    })
    .catch(() => undefined)
}

export function createSubAgentToolHost(options: {
  parentSessionId: string
  parentMessageId: string
  parentSettings: SessionSettings
  webBrowsing: boolean
  knowledgeBase?: { id: number; name: string }
}): SubAgentToolHost {
  const { parentSessionId } = options
  return {
    async start(input) {
      if (input.signal?.aborted) throw input.signal.reason ?? new Error('Cancelled')
      const parent = (await rendererApplication.sessions.getSessionHeader(parentSessionId))?.header
      if (!parent || parent.settings?.subAgent || parent.settings?.subAgentsEnabled !== true)
        throw new Error('Sub-agents are not enabled for this conversation')
      const id = childId(parentSessionId, options.parentMessageId, input.toolCallId)
      const fingerprint = subAgentRequestFingerprint(input.systemPrompt, input.firstMessage, input.preferences)
      const existingFlight = creations.get(id)
      if (existingFlight) {
        if (existingFlight.fingerprint !== fingerprint) throw new Error('Sub-agent request identity conflict')
        return existingFlight.promise
      }
      const flight = (async () => {
        let child = (await rendererApplication.sessions.getSessionHeader(id))?.header
        if (child) {
          if (
            child.settings?.subAgent?.parentSessionId !== parentSessionId ||
            child.settings.subAgent.requestFingerprint !== fingerprint
          ) {
            throw new Error('Sub-agent request identity conflict')
          }
          return { subAgentId: id, state: (await readStatus(parentSessionId, id)).state }
        }
        const preferences = input.preferences
        const childSettings: SessionSettings = {
          ...options.parentSettings,
          provider: preferences.provider,
          modelId: preferences.modelId,
          workingDirectories: [...preferences.workingDirectories],
          commandApprovalMode: preferences.commandApprovalMode,
          agentFullAccess: preferences.commandApprovalMode === 'full_access' ? true : undefined,
          mcpServerIds: [...preferences.mcpServerIds],
          enabledSkillNames: [...preferences.skillNames],
          subAgentsEnabled: false,
          subAgent: {
            parentSessionId,
            parentMessageId: options.parentMessageId,
            parentToolCallId: input.toolCallId,
            requestFingerprint: fingerprint,
            systemPrompt: input.systemPrompt,
            allowedToolNames: [...preferences.toolNames],
          },
          sessionPromptContextSnapshot: undefined,
          agentMode: { value: 'on', locked: true, lockReason: 'message_sent' },
        }
        const system = createMessage('system', input.systemPrompt)
        const user = createMessage('user', input.firstMessage)
        const assistant = createMessage('assistant', '')
        assistant.generating = true
        try {
          child = await rendererApplication.sessions.createSession(
            {
              name: `Sub-agent: ${input.firstMessage.trim().replace(/\s+/g, ' ').slice(0, 60)}`,
              type: 'chat',
              copilotId: parent.copilotId,
              assistantName: 'Sub-agent',
              settings: childSettings,
              messages: [system, user, assistant],
            },
            undefined,
            { requestedId: id }
          )
        } catch (error) {
          const recovered = (await rendererApplication.sessions.getSessionHeader(id))?.header
          if (
            !recovered ||
            recovered.settings?.subAgent?.parentSessionId !== parentSessionId ||
            recovered.settings.subAgent.requestFingerprint !== fingerprint
          )
            throw error
          // A write may have landed before reporting failure. Never blindly run it twice.
          return { subAgentId: id, state: 'interrupted' }
        }
        uiStore.getState().setSessionWebBrowsing(id, preferences.toolNames.includes('web_search'))
        if (options.knowledgeBase) uiStore.getState().addSessionKnowledgeBase(id, options.knowledgeBase)
        launch(id, assistant, input.signal)
        return { subAgentId: id, state: 'running' }
      })()
      creations.set(id, { fingerprint, promise: flight })
      try {
        return await flight
      } finally {
        if (creations.get(id)?.promise === flight) creations.delete(id)
      }
    },
    async status(input) {
      return readStatus(parentSessionId, input.subAgentId)
    },
    async stop(input) {
      const id = input.subAgentId
      await ownedChild(parentSessionId, id)
      const wasActive =
        jobs.has(id) || rendererApplication.generationRuntime.list(id).some((state) => state.phase !== 'paused')
      const { stopAllMessageGenerations } = await import('@/stores/session/generation-cancellation')
      await stopAllMessageGenerations(id)
      const cancelPaused = () =>
        withSessionGenerationLock(id, async () => {
          const active = [...rendererApplication.generationRuntime.getActiveMessageIds(id)]
          const control = await rendererApplication.sessions.readSessionGenerationControl({
            sessionId: id,
            activeGenerationMessageIds: active,
            includePersisted: true,
          })
          for (const messageId of control?.pausedMessageIds ?? []) {
            let canceled = false
            await rendererApplication.sessions.updateMessage(id, messageId, (message) => {
              if (!message) throw new Error('Sub-agent message is no longer available')
              if (!message.contentParts.some((part) => part.type === 'tool-call' && part.state === 'paused'))
                return message
              canceled = true
              return {
                ...message,
                generating: false,
                finishReason: 'canceled',
                status: [],
                contentParts: message.contentParts.map((part) =>
                  part.type === 'tool-call' && (part.state === 'paused' || part.state === 'call')
                    ? {
                        ...part,
                        state: 'error' as const,
                        pauseReason: undefined,
                        resultStorageKey: undefined,
                        resultImageStorageKey: undefined,
                        resultImageMediaType: undefined,
                        result: {
                          error: 'Stopped by the parent agent; any pending approval was not granted.',
                          cancelled: true,
                        },
                      }
                    : part
                ),
              }
            })
            const state = rendererApplication.generationRuntime.get(id, messageId)
            if (canceled && state?.phase === 'paused') rendererApplication.generationRuntime.clear(id, messageId, state)
          }
        })
      if (wasActive || jobs.has(id)) {
        void cancelPaused().catch((error) => console.error('Failed to finish stopping sub-agent', error))
        return {
          subAgentId: id,
          state: 'stopping',
          message: 'Cancellation was requested; external actions may already have happened or may still be running.',
        }
      }
      await cancelPaused()
      return readStatus(parentSessionId, id)
    },
    async getPreferences(input) {
      return preferencesOf(await ownedChild(parentSessionId, input.subAgentId))
    },
    async configure(input) {
      const id = input.subAgentId
      await ownedChild(parentSessionId, id)
      const updated = await withSessionGenerationLock(id, async () => {
        const active = [...rendererApplication.generationRuntime.getActiveMessageIds(id)]
        const control = await rendererApplication.sessions.readSessionGenerationControl({
          sessionId: id,
          activeGenerationMessageIds: active,
          includePersisted: true,
        })
        if (control?.awaitingPauseDecision || control?.anyReplyGenerating)
          throw new Error('Sub-agent is running or waiting for approval; resolve it before changing settings')
        return rendererApplication.sessions.updateSessionHeader(id, (current) => {
          if (!current || current.settings?.subAgent?.parentSessionId !== parentSessionId)
            throw new Error('Sub-agent not found in this conversation')
          const existing = preferencesOf(current)
          const currentFingerprint = subAgentRequestFingerprint('configure-current', id, existing)
          if (currentFingerprint !== input.expectedFingerprint) {
            if (currentFingerprint === subAgentRequestFingerprint('configure-current', id, input.preferences))
              return current
            throw new Error('Sub-agent settings changed; review the new settings and retry')
          }
          const next = input.preferences
          return {
            ...current,
            settings: {
              ...current.settings,
              provider: next.provider,
              modelId: next.modelId,
              workingDirectories: [...next.workingDirectories],
              commandApprovalMode: next.commandApprovalMode,
              agentFullAccess: next.commandApprovalMode === 'full_access' ? true : undefined,
              mcpServerIds: [...next.mcpServerIds],
              enabledSkillNames: [...next.skillNames],
              subAgentsEnabled: false,
              subAgent: { ...current.settings.subAgent, allowedToolNames: [...next.toolNames] },
            },
          }
        })
      })
      setSessionMCPSelection(id, updated.settings?.mcpServerIds)
      uiStore.getState().setSessionWebBrowsing(id, input.preferences.toolNames.includes('web_search'))
      return { subAgentId: id, state: 'configured', preferences: preferencesOf(updated) }
    },
    async wait(input) {
      await ownedChild(parentSessionId, input.subAgentId)
      const job = jobs.get(input.subAgentId)
      if (job) await waitForJob(job, input.signal)
      return readStatus(parentSessionId, input.subAgentId)
    },
    async message(input) {
      const id = input.subAgentId
      await ownedChild(parentSessionId, id)
      const current = jobs.get(id)
      if (current) await waitForJob(current, input.signal)
      const status = await readStatus(parentSessionId, id)
      if (
        status.state === 'awaiting_user' ||
        status.state === 'running' ||
        status.state === 'stopping' ||
        status.state === 'interrupted'
      )
        return status
      const userId = messageId(id, options.parentMessageId, input.toolCallId, 'user')
      const assistantId = messageId(id, options.parentMessageId, input.toolCallId, 'assistant')
      await withSessionGenerationLock(id, async () => {
        const existing = await rendererApplication.sessions.readSessionMessages({
          sessionId: id,
          messageIds: [userId, assistantId],
        })
        if (existing?.messages.length) {
          const user = existing.messages.find((message) => message.id === userId)
          if (
            !user ||
            finalText(user) !== input.message ||
            !existing.messages.some((message) => message.id === assistantId)
          ) {
            throw new Error('Sub-agent message identity conflict or incomplete write')
          }
          return
        }
        const active = [...rendererApplication.generationRuntime.getActiveMessageIds(id)]
        const control = await rendererApplication.sessions.readSessionGenerationControl({
          sessionId: id,
          activeGenerationMessageIds: active,
          includePersisted: true,
        })
        if (control?.awaitingPauseDecision || control?.anyReplyGenerating)
          throw new Error('Sub-agent is busy or waiting for approval')
        const user = { ...createMessage('user', input.message), id: userId }
        const assistant = { ...createMessage('assistant', ''), id: assistantId, generating: true }
        await rendererApplication.sessions.insertMessages(id, [user, assistant])
        // This lock is released before launch acquires its own lock.
        queueMicrotask(() => launch(id, assistant, input.signal))
      })
      // The scheduled launch must be registered before waiting.
      await Promise.resolve()
      const job = jobs.get(id)
      if (job) await waitForJob(job, input.signal)
      return readStatus(parentSessionId, id, assistantId)
    },
  }
}
