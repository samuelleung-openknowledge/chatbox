import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Avatar, Button, FileButton, Flex, MultiSelect, Stack, Switch, Text, Textarea, TextInput } from '@mantine/core'
import { isMobileSkillEnabled, MOBILE_SKILL_IDS } from '@shared/mobile-work/skill-settings'
import { COPILOT_PROMPT_MAX_CHARS, type CopilotDetail } from '@shared/types'
import { IconMessageCircle2Filled, IconPhoto, IconUpload } from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuidv4 } from 'uuid'
import { currentBlobStorage } from '@/adapters/CurrentBlobStorage'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { handleImageInputAndSave, ImageInStorage } from '@/components/Image'
import ModelSelectorV2 from '@/components/ModelSelectorV2'
import { useCopilotMemory } from '@/hooks/useCopilots'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { trackingEvent } from '@/packages/event'
import { BUILTIN_MCP_SERVERS } from '@/packages/mcp/builtin'
import { skillsController } from '@/packages/skills/controller'
import platform from '@/platform'
import { StorageKeyGenerator } from '@/storage/StoreStorage'
import { useMcpSettings, useSettingsStore } from '@/stores/settingsStore'
import { CopilotMemoriesList } from './CopilotMemoriesList'

const MAX_IMAGE_SIZE = 5 * 1024 * 1024 // 5MB

export interface CopilotSettingsModalProps {
  copilot?: CopilotDetail | null
  onSave: (copilot: CopilotDetail) => void
  onDelete?: (id: string) => void
  mode?: 'create' | 'edit'
}

const CopilotSettingsModal = NiceModal.create(
  ({ copilot, onSave, onDelete: _onDelete, mode = 'create' }: CopilotSettingsModalProps) => {
    const modal = useModal()
    const { t } = useTranslation()
    const isSmallScreen = useIsSmallScreen()
    const [formData, setFormData] = useState<CopilotDetail | null>(null)
    const [errors, setErrors] = useState<Record<string, string>>({})
    const { readEnabled: readCopilotMemoryEnabled, setEnabled: setCopilotMemory } = useCopilotMemory()
    const [memoryEnabled, setMemoryEnabled] = useState<boolean>()
    const mcp = useMcpSettings()
    const desktopSkillNames = useSettingsStore((state) => state.skills.enabledSkillNames)
    const mobileSkillPreferences = useSettingsStore((state) => state.mobileSkillPreferences)
    const globalSkillNames =
      platform.type === 'mobile'
        ? MOBILE_SKILL_IDS.filter((name) => isMobileSkillEnabled(name, mobileSkillPreferences))
        : desktopSkillNames
    const [availableSkills, setAvailableSkills] = useState<Array<{ name: string; description: string }>>([])
    const [skillsLoadError, setSkillsLoadError] = useState(false)

    useEffect(() => {
      if (!modal.visible) return
      let active = true
      setSkillsLoadError(false)
      if (platform.type === 'mobile') {
        setAvailableSkills(MOBILE_SKILL_IDS.map((name) => ({ name, description: '' })))
        return () => {
          active = false
        }
      }
      void skillsController.discoverSkills().then(
        (skills) => {
          if (active) setAvailableSkills(skills)
        },
        () => {
          if (active) setSkillsLoadError(true)
        }
      )
      return () => {
        active = false
      }
    }, [modal.visible])

    useEffect(() => {
      if (!modal.visible) return

      let active = true
      if (copilot) {
        setFormData({ ...copilot })
        setMemoryEnabled(undefined)
        readCopilotMemoryEnabled(copilot.id)
          .then((enabled) => {
            if (active) setMemoryEnabled(enabled)
          })
          .catch((error) => console.error('CopilotSettingsModal: failed to load memory ownership', error))
      } else {
        setFormData({
          id: uuidv4(),
          name: '',
          prompt: '',
          description: '',
        })
        setMemoryEnabled(false)
      }
      setErrors({})

      // Snapshot the switch when the modal opens; it is applied on save like every
      // other field, so later changes elsewhere must not overwrite the draft.
      return () => {
        active = false
      }
    }, [modal.visible, copilot, readCopilotMemoryEnabled])

    const updateField = <K extends keyof CopilotDetail>(field: K, value: CopilotDetail[K]) => {
      if (!formData) return
      setFormData({ ...formData, [field]: value })
      if (errors[field]) {
        setErrors({ ...errors, [field]: '' })
      }
    }

    const handleIconUpload = (file: File | null) => {
      if (!file || !formData) return
      if (file.size > MAX_IMAGE_SIZE) {
        setErrors((prev) => ({ ...prev, avatar: t('Support jpg or png file smaller than 5MB') }))

        return
      }
      const key = StorageKeyGenerator.picture(`copilot-icon:${formData.id}`)
      handleImageInputAndSave(
        file,
        key,
        () => {
          updateField('avatar', { type: 'storage-key', storageKey: key })
        },
        (k, v) => currentBlobStorage.set(k, v)
      )
    }

    const handleBackgroundUpload = (file: File | null) => {
      if (!file || !formData) return
      if (file.size > MAX_IMAGE_SIZE) {
        setErrors((prev) => ({ ...prev, backgroundImage: t('Support jpg or png file smaller than 5MB') }))
        return
      }
      const key = StorageKeyGenerator.picture(`copilot-bg:${formData.id}`)
      handleImageInputAndSave(
        file,
        key,
        () => {
          updateField('backgroundImage', { type: 'storage-key', storageKey: key })
        },
        (k, v) => currentBlobStorage.set(k, v)
      )
    }

    const validate = (): boolean => {
      if (!formData) return false
      const newErrors: Record<string, string> = {}

      if (!formData.name?.trim()) {
        newErrors.name = t('cannot be empty')
      }
      if (!formData.prompt?.trim()) {
        newErrors.prompt = t('cannot be empty')
      } else if (formData.prompt.trim().length > COPILOT_PROMPT_MAX_CHARS) {
        newErrors.prompt = t('Prompt cannot exceed {{max}} characters', { max: COPILOT_PROMPT_MAX_CHARS })
      }

      setErrors(newErrors)
      return Object.keys(newErrors).length === 0
    }

    const handleClose = () => {
      modal.resolve()
      modal.hide()
    }

    const handleSave = () => {
      if (!formData || memoryEnabled === undefined) return
      if (!validate()) return

      const trimmedData = {
        createdAt: Date.now(),
        ...formData,
        name: formData.name.trim(),
        prompt: formData.prompt.trim(),
        description: formData.description?.trim(),
        updatedAt: Date.now(),
      }

      onSave(trimmedData)
      setCopilotMemory({ id: trimmedData.id, name: trimmedData.name }, memoryEnabled)
      trackingEvent(mode === 'edit' ? 'edit_copilot' : 'create_copilot', { event_category: 'user' })
      modal.resolve(trimmedData)
      modal.hide()
    }

    if (!formData) return null

    return (
      <AdaptiveModal
        opened={modal.visible}
        onClose={handleClose}
        title={t('Copilot Settings')}
        centered
        size="lg"
        trapFocus={false}
      >
        <Stack
          gap="md"
          className="max-h-[70vh] overflow-y-auto border border-solid border-chatbox-border-primary rounded-lg p-sm"
        >
          {/* Title */}
          <TextInput
            label={
              <Text size="sm" fw={500}>
                {t('Title')}
                <Text component="span" c="red">
                  *
                </Text>
              </Text>
            }
            placeholder={t('Title') || ''}
            value={formData.name || ''}
            onChange={(e) => updateField('name', e.currentTarget.value)}
            error={errors.name}
            autoFocus={!isSmallScreen}
          />

          {/* Icon and Background Image */}
          <Flex gap="xl">
            {/* Icon Upload */}
            <Stack gap="xs" className="flex-1">
              <Text size="sm" fw={500}>
                {t('Icon')}
              </Text>
              <Flex align="center" gap="sm">
                {formData.avatar?.type === 'storage-key' || formData.avatar?.type === 'url' || formData.picUrl ? (
                  <Avatar
                    src={formData.avatar?.type === 'url' ? formData.avatar.url : formData.picUrl || ''}
                    alt={formData.name}
                    size={48}
                    radius="lg"
                    className="flex-shrink-0 border border-solid border-chatbox-border-primary"
                  >
                    {formData.avatar?.type === 'storage-key' ? (
                      <ImageInStorage
                        storageKey={formData.avatar.storageKey}
                        className="object-cover object-center w-full h-full"
                      />
                    ) : (
                      formData.name?.charAt(0)?.toUpperCase()
                    )}
                  </Avatar>
                ) : (
                  <Stack
                    w={48}
                    h={48}
                    align="center"
                    justify="center"
                    className="rounded-lg bg-chatbox-background-brand-secondary"
                  >
                    <ScalableIcon icon={IconMessageCircle2Filled} size={28} className="text-chatbox-tint-brand" />
                  </Stack>
                )}
                <FileButton onChange={handleIconUpload} accept="image/png,image/jpeg">
                  {(props) => (
                    <Button
                      {...props}
                      variant="outline"
                      size="xs"
                      leftSection={<ScalableIcon icon={IconUpload} size={14} />}
                    >
                      {t('Upload')}
                    </Button>
                  )}
                </FileButton>
              </Flex>
              {errors.avatar && (
                <Text size="xs" c="red">
                  {errors.avatar}
                </Text>
              )}
            </Stack>

            {/* Background Image Upload */}
            <Stack gap="xs" className="flex-1">
              <Text size="sm" fw={500}>
                {t('Set Background Image')}
              </Text>
              <Flex align="center" gap="sm">
                {formData.backgroundImage ? (
                  <Avatar
                    src={formData.backgroundImage?.type === 'url' ? formData.backgroundImage.url : ''}
                    size={48}
                    radius="lg"
                    className="flex-shrink-0 border border-solid border-chatbox-border-primary"
                  >
                    {formData.backgroundImage?.type === 'storage-key' && (
                      <ImageInStorage
                        storageKey={formData.backgroundImage.storageKey}
                        className="object-cover object-center w-full h-full"
                      />
                    )}
                  </Avatar>
                ) : (
                  <Stack
                    w={48}
                    h={48}
                    align="center"
                    justify="center"
                    className="rounded-lg bg-chatbox-background-secondary border border-dashed border-chatbox-border-primary"
                  >
                    <ScalableIcon icon={IconPhoto} size={20} className="text-chatbox-tint-tertiary" />
                  </Stack>
                )}
                <FileButton onChange={handleBackgroundUpload} accept="image/png,image/jpeg">
                  {(props) => (
                    <Button
                      {...props}
                      variant="outline"
                      size="xs"
                      leftSection={<ScalableIcon icon={IconUpload} size={14} />}
                    >
                      {t('Upload')}
                    </Button>
                  )}
                </FileButton>
              </Flex>
              {errors.backgroundImage && (
                <Text size="xs" c="red">
                  {errors.backgroundImage}
                </Text>
              )}
            </Stack>
          </Flex>

          {/* Description */}
          <Textarea
            label={
              <Text size="sm" fw={500}>
                {t('Description')}
              </Text>
            }
            placeholder={t('Description') || ''}
            value={formData.description || ''}
            onChange={(e) => updateField('description', e.currentTarget.value)}
            error={errors.description}
            minRows={3}
            maxRows={5}
            autosize
          />

          {/* Prompt Content */}
          <Textarea
            label={
              <Text size="sm" fw={500}>
                {t('Prompt Content')}
                <Text component="span" c="red">
                  *
                </Text>
              </Text>
            }
            placeholder={t('Copilot Prompt Demo') || ''}
            value={formData.prompt || ''}
            onChange={(e) => updateField('prompt', e.currentTarget.value)}
            error={errors.prompt}
            description={t('{{count}} / {{max}} characters', {
              count: (formData.prompt || '').length,
              max: COPILOT_PROMPT_MAX_CHARS,
            })}
            maxLength={COPILOT_PROMPT_MAX_CHARS}
            minRows={5}
            maxRows={10}
            autosize
          />

          {/* Model defaults are copied when a conversation is created. */}
          <Stack gap="xs">
            <Text size="sm" fw={500}>
              {t('Copilot default model')}
            </Text>
            <Text size="xs" c="dimmed">
              {t('Applied to new chats only. You can change the model in each chat.')}
            </Text>
            <ModelSelectorV2
              position="bottom-start"
              width={320}
              withinPortal
              showAuto
              autoText={t('Follow new chat default') || ''}
              selectedProviderId={formData.defaultModel?.provider}
              selectedModelId={formData.defaultModel?.modelId}
              searchPosition="top"
              onSelect={(provider, modelId) =>
                updateField('defaultModel', provider && modelId ? { provider, modelId } : undefined)
              }
            >
              <Button variant="outline" fullWidth>
                {formData.defaultModel
                  ? `${formData.defaultModel.provider} / ${formData.defaultModel.modelId}`
                  : t('Follow new chat default')}
              </Button>
            </ModelSelectorV2>
          </Stack>

          {/* Each optional list follows global settings until explicitly configured. */}
          <Stack gap="xs">
            <Flex justify="space-between" align="center" gap="md">
              <Stack gap={2}>
                <Text size="sm" fw={500}>
                  {t('Copilot MCP defaults')}
                </Text>
                <Text size="xs" c="dimmed">
                  {t('Choose MCP servers for new chats. They connect when used and do not change global settings.')}
                </Text>
              </Stack>
              <Switch
                aria-label={t('Use custom MCP defaults') || ''}
                checked={formData.toolDefaults?.mcpServerIds !== undefined}
                onChange={(event) =>
                  updateField('toolDefaults', {
                    ...formData.toolDefaults,
                    mcpServerIds: event.currentTarget.checked
                      ? [
                          ...mcp.enabledBuiltinServers,
                          ...mcp.servers.filter((server) => server.enabled).map((server) => server.id),
                        ]
                      : undefined,
                  })
                }
              />
            </Flex>
            {formData.toolDefaults?.mcpServerIds !== undefined && (
              <MultiSelect
                aria-label={t('MCP servers for this Copilot') || ''}
                placeholder={t('Select MCP servers') || ''}
                searchable
                data={[
                  ...new Map([
                    ...BUILTIN_MCP_SERVERS.map(
                      (server) => [server.id, { value: server.id, label: server.name }] as const
                    ),
                    ...mcp.servers.map((server) => [server.id, { value: server.id, label: server.name }] as const),
                    ...formData.toolDefaults.mcpServerIds
                      .filter(
                        (id) => !BUILTIN_MCP_SERVERS.some((s) => s.id === id) && !mcp.servers.some((s) => s.id === id)
                      )
                      .map((id) => [id, { value: id, label: `${id} (${t('Unavailable')})` }] as const),
                  ]).values(),
                ]}
                value={formData.toolDefaults.mcpServerIds}
                onChange={(ids) => updateField('toolDefaults', { ...formData.toolDefaults, mcpServerIds: ids })}
                comboboxProps={{ withinPortal: true }}
              />
            )}
          </Stack>
          <Stack gap="xs">
            <Flex justify="space-between" align="center" gap="md">
              <Stack gap={2}>
                <Text size="sm" fw={500}>
                  {t('Copilot Skill defaults')}
                </Text>
                <Text size="xs" c="dimmed">
                  {t('Choose Skills for new chats without changing global settings.')}
                </Text>
              </Stack>
              <Switch
                aria-label={t('Use custom Skill defaults') || ''}
                checked={formData.toolDefaults?.enabledSkillNames !== undefined}
                onChange={(event) =>
                  updateField('toolDefaults', {
                    ...formData.toolDefaults,
                    enabledSkillNames: event.currentTarget.checked ? [...globalSkillNames] : undefined,
                  })
                }
              />
            </Flex>
            {formData.toolDefaults?.enabledSkillNames !== undefined && (
              <>
                {skillsLoadError && (
                  <Text size="xs" c="red">
                    {t('Could not load Skills. Existing selections are retained.')}
                  </Text>
                )}
                <MultiSelect
                  aria-label={t('Skills for this Copilot') || ''}
                  placeholder={t('Select Skills') || ''}
                  searchable
                  data={[
                    ...new Map([
                      ...availableSkills.map(
                        (skill) => [skill.name, { value: skill.name, label: skill.name }] as const
                      ),
                      ...formData.toolDefaults.enabledSkillNames
                        .filter((name) => !availableSkills.some((skill) => skill.name === name))
                        .map((name) => [name, { value: name, label: `${name} (${t('Unavailable')})` }] as const),
                    ]).values(),
                  ]}
                  value={formData.toolDefaults.enabledSkillNames}
                  onChange={(names) =>
                    updateField('toolDefaults', { ...formData.toolDefaults, enabledSkillNames: names })
                  }
                  comboboxProps={{ withinPortal: true }}
                />
              </>
            )}
          </Stack>

          <Flex justify="space-between" align="center" gap="md">
            <Stack gap={2}>
              <Text size="sm" fw={500}>
                {t('Enable sub-agents')}
              </Text>
              <Text size="xs" c="dimmed">
                {platform.isDesktopLike
                  ? t('This Copilot may delegate tasks to sub-agents in new conversations.')
                  : t('Sub-agents are not yet integrated into mobile or web Work Mode.')}
              </Text>
            </Stack>
            <Switch
              aria-label={t('Enable sub-agents') || ''}
              checked={formData.subAgentsEnabled === true}
              disabled={!platform.isDesktopLike}
              onChange={(event) => updateField('subAgentsEnabled', event.currentTarget.checked)}
            />
          </Flex>

          {/* Memory */}
          <Stack gap="xs">
            <Flex justify="space-between" align="center" gap="md" wrap="nowrap">
              <Stack gap={2} className="min-w-0">
                <Text size="sm" fw={500}>
                  {t('Copilot Memory')}
                </Text>
                <Text size="xs" c="dimmed">
                  {t('All chats with this Copilot use its shared memory when on, or follow Global Memory when off.')}
                </Text>
              </Stack>
              <Switch
                checked={memoryEnabled ?? false}
                disabled={memoryEnabled === undefined}
                onChange={(e) => setMemoryEnabled(e.currentTarget.checked)}
              />
            </Flex>
            {mode === 'edit' && <CopilotMemoriesList copilotId={formData.id} />}
          </Stack>
        </Stack>

        {/* Footer Actions */}
        <Flex justify="flex-end" align="center" mt="lg">
          <Flex gap="sm">
            <Button variant="outline" onClick={handleClose}>
              {t('cancel')}
            </Button>
            <Button disabled={memoryEnabled === undefined} onClick={handleSave}>
              {t('save')}
            </Button>
          </Flex>
        </Flex>
      </AdaptiveModal>
    )
  }
)

export default CopilotSettingsModal
