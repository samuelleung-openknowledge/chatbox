import {
  getSubAgentPermissionExpansion,
  resolveSubAgentPreferences,
  type SubAgentOverrides,
  type SubAgentPreferences,
  subAgentRequestFingerprint,
} from '@chatbox/core/application/sub-agents'
import { validatedToolSchema } from '@shared/validated-tool-schema'
import type { ToolSet } from 'ai'
import { t } from 'i18next'
import { z } from 'zod'
import { requestAppActionApproval } from '@/packages/app-action-approval'

export const SUB_AGENT_TOOLS = [
  'start_sub_agent',
  'wait_sub_agent',
  'message_sub_agent',
  'status_sub_agent',
  'configure_sub_agent',
  'stop_sub_agent',
] as const
const overrideSchema = z
  .object({
    provider: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    toolNames: z.array(z.string().min(1)).optional(),
    mcpServerIds: z.array(z.string().min(1)).optional(),
    skillNames: z.array(z.string().min(1)).optional(),
    workingDirectories: z.array(z.string().min(1)).optional(),
    commandApprovalMode: z.enum(['always_ask', 'smart', 'full_access']).optional(),
  })
  .strict()
const startSchema = z
  .object({
    systemPrompt: z.string().refine((text) => !!text.trim(), 'systemPrompt is required'),
    firstMessage: z.string().refine((text) => !!text.trim(), 'firstMessage is required'),
    preferences: overrideSchema.optional(),
  })
  .strict()
const referenceSchema = z.object({ subAgentId: z.string().min(1) }).strict()
const messageSchema = referenceSchema.extend({
  message: z.string().refine((text) => !!text.trim(), 'message is required'),
})
const configureSchema = referenceSchema.extend({ preferences: overrideSchema })
const preferenceJsonSchema = {
  type: 'object' as const,
  properties: {
    provider: { type: 'string' as const },
    modelId: { type: 'string' as const },
    toolNames: { type: 'array' as const, items: { type: 'string' as const } },
    mcpServerIds: { type: 'array' as const, items: { type: 'string' as const } },
    skillNames: { type: 'array' as const, items: { type: 'string' as const } },
    workingDirectories: { type: 'array' as const, items: { type: 'string' as const } },
    commandApprovalMode: { type: 'string' as const, enum: ['always_ask', 'smart', 'full_access'] },
  },
  additionalProperties: false,
}

export interface SubAgentToolHost {
  start(input: {
    systemPrompt: string
    firstMessage: string
    preferences: SubAgentPreferences
    toolCallId: string
    signal?: AbortSignal
  }): Promise<unknown>
  wait(input: { subAgentId: string; signal?: AbortSignal }): Promise<unknown>
  status(input: { subAgentId: string }): Promise<unknown>
  stop(input: { subAgentId: string }): Promise<unknown>
  getPreferences(input: { subAgentId: string }): Promise<SubAgentPreferences>
  configure(input: {
    subAgentId: string
    expectedFingerprint: string
    preferences: SubAgentPreferences
  }): Promise<unknown>
  message(input: { subAgentId: string; message: string; toolCallId: string; signal?: AbortSignal }): Promise<unknown>
}

export function buildSubAgentTools(
  inherited: SubAgentPreferences,
  host: SubAgentToolHost,
  catalog?: { mcpServers: Array<{ id: string; name: string }>; skills: string[] }
): ToolSet {
  return {
    start_sub_agent: {
      description:
        'Start a task-specific sub-agent with its own context. Both systemPrompt and firstMessage are required. It cannot create sub-agents. Tools, MCP, Skills and permissions inherit yours unless explicitly overridden. toolNames controls non-MCP tools; select MCP servers with mcpServerIds. Optionally include exact MCP tool names in toolNames to narrow the selected servers to those tools; without MCP tool names all selected MCP tools are available. Additional permissions require user approval. Returns an ID; use wait_sub_agent to receive its answer or approval status. Inherited tool names: ' +
        JSON.stringify(inherited.toolNames) +
        (catalog
          ? '; configured MCP servers: ' +
            JSON.stringify(catalog.mcpServers) +
            '; available Skills: ' +
            JSON.stringify(catalog.skills)
          : ''),
      inputSchema: validatedToolSchema({
        type: 'object',
        properties: {
          systemPrompt: { type: 'string', description: 'The system instructions you assign to the child.' },
          firstMessage: { type: 'string', description: 'The first task message for the child.' },
          preferences: preferenceJsonSchema,
        },
        required: ['systemPrompt', 'firstMessage'],
        additionalProperties: false,
      }),
      execute: async (input, options) => {
        const request = startSchema.parse(input)
        const requested = resolveSubAgentPreferences(inherited, request.preferences as SubAgentOverrides | undefined)
        if (requested.toolNames.some((name) => (SUB_AGENT_TOOLS as readonly string[]).includes(name))) {
          throw new Error('Sub-agents cannot create or control sub-agents')
        }
        const expanded = getSubAgentPermissionExpansion(inherited, requested)
        const fingerprint = subAgentRequestFingerprint(request.systemPrompt, request.firstMessage, requested)
        const approval = options as typeof options & {
          approved?: boolean
          approvalDetails?: { type?: string; requestFingerprint?: string }
        }
        const approved =
          approval.approved === true &&
          approval.approvalDetails?.type === 'subagent_permissions' &&
          approval.approvalDetails.requestFingerprint === fingerprint
        if (expanded.length && !approved) {
          await requestAppActionApproval(
            options.toolCallId,
            'subagent.permissions',
            t('Approve sub-agent permissions') || 'Approve sub-agent permissions',
            `${t('Sub-agent system prompt')}:\n${request.systemPrompt}\n\n${t('First task')}:\n${request.firstMessage}\n\n${t('Additional permissions')}:\n${expanded.join('\n')}`,
            { type: 'subagent_permissions', requestFingerprint: fingerprint }
          )
        }
        return host.start({
          ...request,
          preferences: requested,
          toolCallId: options.toolCallId,
          signal: options.abortSignal,
        })
      },
    },
    wait_sub_agent: {
      description:
        'Wait for a sub-agent started in this conversation. Returns its answer, failure, or a request for the user to review a paused approval. Does not include the full child transcript.',
      inputSchema: validatedToolSchema({
        type: 'object',
        properties: { subAgentId: { type: 'string' } },
        required: ['subAgentId'],
        additionalProperties: false,
      }),
      execute: async (input, options) => host.wait({ ...referenceSchema.parse(input), signal: options.abortSignal }),
    },
    status_sub_agent: {
      description: 'Check a sub-agent started in this conversation without waiting for it to finish.',
      inputSchema: validatedToolSchema({
        type: 'object',
        properties: { subAgentId: { type: 'string' } },
        required: ['subAgentId'],
        additionalProperties: false,
      }),
      execute: async (input) => host.status(referenceSchema.parse(input)),
    },
    stop_sub_agent: {
      description:
        'Stop a sub-agent started in this conversation, including its pending approval. Cancellation cannot undo external actions that have already occurred or guarantee external processes have stopped.',
      inputSchema: validatedToolSchema({
        type: 'object',
        properties: { subAgentId: { type: 'string' } },
        required: ['subAgentId'],
        additionalProperties: false,
      }),
      execute: async (input) => host.stop(referenceSchema.parse(input)),
    },
    configure_sub_agent: {
      description:
        'Change a sub-agent’s model, tools, MCP, Skills, working directories or approval mode for its next turn. Unspecified values remain unchanged. Broader permissions require user approval. Waits for a running turn to finish; pending approvals must first be resolved.',
      inputSchema: validatedToolSchema({
        type: 'object',
        properties: { subAgentId: { type: 'string' }, preferences: preferenceJsonSchema },
        required: ['subAgentId', 'preferences'],
        additionalProperties: false,
      }),
      execute: async (input, options) => {
        const request = configureSchema.parse(input)
        const current = await host.getPreferences({ subAgentId: request.subAgentId })
        const requested = resolveSubAgentPreferences(current, request.preferences)
        if (requested.toolNames.some((name) => (SUB_AGENT_TOOLS as readonly string[]).includes(name)))
          throw new Error('Sub-agents cannot create or control sub-agents')
        const expectedFingerprint = subAgentRequestFingerprint('configure-current', request.subAgentId, current)
        const fingerprint = subAgentRequestFingerprint(expectedFingerprint, request.subAgentId, requested)
        const expanded = getSubAgentPermissionExpansion(current, requested)
        const approval = options as typeof options & {
          approved?: boolean
          approvalDetails?: { type?: string; requestFingerprint?: string }
        }
        const approved =
          approval.approved === true &&
          approval.approvalDetails?.type === 'subagent_permissions' &&
          approval.approvalDetails.requestFingerprint === fingerprint
        if (expanded.length && !approved) {
          await requestAppActionApproval(
            options.toolCallId,
            'subagent.permissions',
            t('Approve sub-agent permissions') || 'Approve sub-agent permissions',
            `${t('Open sub-agent')}: ${request.subAgentId}\n\n${t('Additional permissions')}:\n${expanded.join('\n')}`,
            { type: 'subagent_permissions', requestFingerprint: fingerprint }
          )
        }
        return host.configure({ subAgentId: request.subAgentId, expectedFingerprint, preferences: requested })
      },
    },
    message_sub_agent: {
      description:
        'Send a follow-up message to a sub-agent started in this conversation and wait for its answer. The child retains its own earlier conversation.',
      inputSchema: validatedToolSchema({
        type: 'object',
        properties: { subAgentId: { type: 'string' }, message: { type: 'string' } },
        required: ['subAgentId', 'message'],
        additionalProperties: false,
      }),
      execute: async (input, options) =>
        host.message({ ...messageSchema.parse(input), toolCallId: options.toolCallId, signal: options.abortSignal }),
    },
  }
}
