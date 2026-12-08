import type { CopilotDetail, SessionHeader } from '@shared/types'

type AssistantIdentity = Pick<SessionHeader, 'assistantAvatarKey' | 'assistantName' | 'picUrl' | 'backgroundImage'>
type NewSessionCopilot = Pick<CopilotDetail, 'id' | 'avatar' | 'picUrl' | 'backgroundImage'>

/** Assistant look chosen while the chat was still new, carried into the session that gets created. */
export function getNewChatAssistantFields(session: AssistantIdentity): AssistantIdentity {
  return {
    assistantAvatarKey: session.assistantAvatarKey,
    assistantName: session.assistantName?.trim() || undefined,
    picUrl: session.picUrl,
    backgroundImage: session.backgroundImage,
  }
}

/** Copilot identity for a new chat. Conversation title stays on `session.name`. */
export function applyCopilotToNewSession(session: SessionHeader, copilot: NewSessionCopilot): SessionHeader {
  return {
    ...session,
    copilotId: copilot.id,
    assistantAvatarKey: copilot.avatar?.type === 'storage-key' ? copilot.avatar.storageKey : undefined,
    picUrl: copilot.avatar?.type === 'url' ? copilot.avatar.url : copilot.picUrl,
    backgroundImage: copilot.backgroundImage,
    threadName: session.threadName ?? '',
  }
}

/** Copy a valid Copilot model into a new-chat draft once, without modifying the Copilot. */
export function applyCopilotModelToNewSession(
  session: SessionHeader,
  copilot: Pick<CopilotDetail, 'id' | 'defaultModel'>
): SessionHeader {
  const model = copilot.defaultModel
  if (
    session.copilotId !== copilot.id ||
    typeof model?.provider !== 'string' ||
    !model.provider.trim() ||
    typeof model?.modelId !== 'string' ||
    !model.modelId.trim()
  )
    return session
  return { ...session, settings: { ...session.settings, provider: model.provider, modelId: model.modelId } }
}

export function clearCopilotFromNewSession(session: SessionHeader): SessionHeader {
  return {
    ...session,
    copilotId: undefined,
    assistantAvatarKey: undefined,
    picUrl: undefined,
    backgroundImage: undefined,
  }
}
