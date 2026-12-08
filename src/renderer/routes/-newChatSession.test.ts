import { describe, expect, it } from 'vitest'
import {
  applyCopilotModelToNewSession,
  applyCopilotToNewSession,
  clearCopilotFromNewSession,
  getNewChatAssistantFields,
} from './-newChatSession'

describe('getNewChatAssistantFields', () => {
  it('carries the assistant name and avatar set while the chat was new', () => {
    expect(
      getNewChatAssistantFields({
        assistantAvatarKey: 'avatar',
        assistantName: ' Mover ',
        picUrl: 'https://example.com/a.png',
        backgroundImage: { type: 'storage-key', storageKey: 'bg' },
      })
    ).toEqual({
      assistantAvatarKey: 'avatar',
      assistantName: 'Mover',
      picUrl: 'https://example.com/a.png',
      backgroundImage: { type: 'storage-key', storageKey: 'bg' },
    })
  })

  it('leaves the name unset when none was entered', () => {
    expect(getNewChatAssistantFields({ assistantName: '  ' }).assistantName).toBeUndefined()
    expect(getNewChatAssistantFields({}).assistantName).toBeUndefined()
  })
})

describe('new Copilot conversation identity', () => {
  const untitled = { id: 'new', name: 'Untitled', type: 'chat' as const, threadName: '' }
  const copilot = {
    id: 'writer',
    avatar: { type: 'storage-key' as const, storageKey: 'avatar' },
    picUrl: 'https://example.com/legacy.png',
    backgroundImage: { type: 'storage-key' as const, storageKey: 'bg' },
  }

  it('keeps Untitled or a user title while attaching Copilot avatar fields', () => {
    expect(applyCopilotToNewSession(untitled, copilot)).toMatchObject({
      name: 'Untitled',
      copilotId: 'writer',
      assistantAvatarKey: 'avatar',
      picUrl: copilot.picUrl,
      backgroundImage: copilot.backgroundImage,
      threadName: '',
    })
    expect(
      applyCopilotToNewSession({ ...untitled, name: 'Q2 budget review' }, { ...copilot, avatar: undefined })
    ).toMatchObject({
      name: 'Q2 budget review',
      copilotId: 'writer',
      picUrl: copilot.picUrl,
    })
  })

  it('copies a Copilot model to the matching new chat without mutating other settings', () => {
    const draft = {
      ...untitled,
      copilotId: 'writer',
      settings: { provider: 'old', modelId: 'old-model', temperature: 0.5 },
    }
    const selected = { ...copilot, defaultModel: { provider: 'new', modelId: 'new-model' } }
    const result = applyCopilotModelToNewSession(draft, selected)
    expect(result.settings).toEqual({ provider: 'new', modelId: 'new-model', temperature: 0.5 })
    expect(draft.settings.modelId).toBe('old-model')
    if (!result.settings) throw new Error('Missing session settings')
    result.settings.modelId = 'changed-in-this-chat'
    expect(selected.defaultModel.modelId).toBe('new-model')
  })

  it('keeps the draft model for legacy or malformed defaults and mismatched Copilots', () => {
    const draft = { ...untitled, copilotId: 'writer', settings: { provider: 'old', modelId: 'old-model' } }
    expect(applyCopilotModelToNewSession(draft, copilot)).toBe(draft)
    expect(applyCopilotModelToNewSession(draft, { ...copilot, defaultModel: { provider: '', modelId: 'model' } })).toBe(
      draft
    )
    expect(
      applyCopilotModelToNewSession(draft, {
        ...copilot,
        id: 'other',
        defaultModel: { provider: 'new', modelId: 'model' },
      })
    ).toBe(draft)
  })

  it('clears Copilot identity without renaming the conversation', () => {
    const cleared = clearCopilotFromNewSession({
      ...untitled,
      name: 'Q2 budget review',
      copilotId: 'writer',
      assistantAvatarKey: 'avatar',
    })
    expect(cleared.name).toBe('Q2 budget review')
    expect(cleared.copilotId).toBeUndefined()
    expect(cleared.assistantAvatarKey).toBeUndefined()
    expect(cleared.picUrl).toBeUndefined()
    expect(cleared.backgroundImage).toBeUndefined()
  })
})
