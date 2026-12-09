import { isMobileSkillEnabled, MOBILE_SKILL_IDS } from '@shared/mobile-work/skill-settings'
import { useCallback, useMemo } from 'react'
import { rendererApplication } from '@/app/renderer-application'
import { setSessionMCPSelection } from '@/packages/mcp/session-tools'
import platform from '@/platform'
import { useSessionSettings } from '@/stores/session/session-settings'
import { useMcpSettings, useSettingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'

export function updateToolSelection(current: readonly string[], id: string, enabled: boolean): string[] {
  return enabled ? [...new Set([...current, id])] : current.filter((item) => item !== id)
}

/** Overrides are stored per chat. Undefined retains the original global-following behavior. */
export function useSessionToolPreferences(sessionId: string) {
  const isNew = sessionId === 'new'
  const draft = useUIStore((state) => state.newSessionState)
  const setDraft = useUIStore((state) => state.setNewSessionState)
  const { sessionSettings } = useSessionSettings(isNew ? null : sessionId)
  const mcp = useMcpSettings()
  const desktopSkills = useSettingsStore((state) => state.skills.enabledSkillNames)
  const mobilePreferences = useSettingsStore((state) => state.mobileSkillPreferences)
  const globalSkills = useMemo(
    () =>
      platform.type === 'mobile'
        ? MOBILE_SKILL_IDS.filter((name) => isMobileSkillEnabled(name, mobilePreferences))
        : desktopSkills,
    [desktopSkills, mobilePreferences]
  )
  const globalMcp = useMemo(
    () => [...mcp.enabledBuiltinServers, ...mcp.servers.filter((server) => server.enabled).map((server) => server.id)],
    [mcp.enabledBuiltinServers, mcp.servers]
  )
  const mcpOverride = isNew ? draft.mcpServerIds : sessionSettings.mcpServerIds
  const skillOverride = isNew ? draft.enabledSkillNames : sessionSettings.enabledSkillNames
  const mcpServerIds = mcpOverride ?? globalMcp
  const enabledSkillNames = skillOverride ?? globalSkills

  const setOne = useCallback(
    async (key: 'mcpServerIds' | 'enabledSkillNames', id: string, enabled: boolean) => {
      const inherited = key === 'mcpServerIds' ? globalMcp : globalSkills
      if (isNew) {
        setDraft((current) => ({ ...current, [key]: updateToolSelection(current[key] ?? inherited, id, enabled) }))
        return
      }
      const updated = await rendererApplication.sessions.updateSessionHeader(sessionId, (current) => {
        if (!current) throw new Error('Session not found')
        return {
          ...current,
          settings: {
            ...current.settings,
            [key]: updateToolSelection(current.settings?.[key] ?? inherited, id, enabled),
          },
        }
      })
      if (key === 'mcpServerIds') {
        const latest = await rendererApplication.sessions.getSessionHeader(sessionId).catch(() => ({ header: updated }))
        setSessionMCPSelection(sessionId, latest?.header.settings?.mcpServerIds)
      }
    },
    [globalMcp, globalSkills, isNew, sessionId, setDraft]
  )

  return {
    mcpServerIds,
    enabledSkillNames,
    mcpFollowsGlobal: mcpOverride === undefined,
    skillsFollowGlobal: skillOverride === undefined,
    setMcpEnabled: (id: string, enabled: boolean) => setOne('mcpServerIds', id, enabled),
    setSkillEnabled: (id: string, enabled: boolean) => setOne('enabledSkillNames', id, enabled),
  }
}
