// The model one task starts with: a chip beside the dialog's Delegate. Nothing picked means this
// Mac's New tasks model (the Agent popover's); a pick goes with that one Delegate and is not saved.
import * as sdk from '@hermes/plugin-sdk'
import { Button, Codicon, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, reasoningEffortLabel, Tip } from '@hermes/plugin-sdk'
import { useState } from 'react'

import { capabilitiesOf, effectiveModel, modelAvailable, modelName, startLevel, taskModelLabel } from '../lib/agent-settings.js'
import { useCatalogEfforts, useModelCatalog } from './useAgentSettings.js'
import './styles.js'

// Reached through the namespace, as in AgentSettings.jsx: a Desktop build without the shared model
// menu still loads the plugin, and Delegate then shows without the chip.
const { ModelCatalogMenu, ModelMenuCloseContext } = sdk

/** pick: null, or { model, provider, reasoning? } (reasoning only when picked for this task). */
export function TaskModel({ agent, disabled = false, onPick, pick, scope }) {
  const [open, setOpen] = useState(false)
  const catalog = useModelCatalog(scope, Boolean(ModelCatalogMenu))
  // Read with the chip, not on open, so the menu's first paint already has each model's level.
  const effortsOf = useCatalogEfforts(scope, catalog.data, Boolean(ModelCatalogMenu && agent.settings?.reasoning))
  // Without the menu, the settings or Hermes' models there is nothing to pick from.
  if (!ModelCatalogMenu || !agent.settings || !catalog.data || catalog.isError) return null
  const usual = effectiveModel(agent.settings.model, catalog.data).model
  const usualName = usual ? modelName(usual) : null
  const label = taskModelLabel(pick, reasoningEffortLabel) ?? usualName ?? 'Default'
  const choose = next => {
    if (next && !modelAvailable(catalog.data, next)) {
      // Hermes stopped listing it since the menu was read: the pick stays as it was.
      setOpen(false)
      void catalog.refetch()
      return false
    }
    onPick(next)
    return true
  }
  // A model picked without a level starts with this Mac's Reasoning as that model takes it (Hermes
  // clamps it when the chat starts), so a row shows that level, not the saved one.
  const inherited = (provider, model) => startLevel(agent.settings.reasoning, effortsOf(provider, model), capabilitiesOf(catalog.data, { model, provider }))
  const ownLevel = Boolean(pick && 'reasoning' in pick)
  const controller = {
    allowSpeed: false,
    // The level shown is the one this task would start with: its own, else this Mac's.
    current: {
      effort: (ownLevel ? pick.reasoning : pick ? inherited(pick.provider, pick.model) : null) ?? '',
      effortPending: Boolean(pick && !ownLevel && agent.settings.reasoning && effortsOf(pick.provider, pick.model) === undefined),
      fast: false,
      model: pick?.model ?? '',
      provider: pick?.provider ?? ''
    },
    applyPreset: () => {},
    presetFor: (provider, model) => {
      const effort = inherited(provider, model)
      return effort ? { effort } : {}
    },
    select: (model, provider) => {
      setOpen(false)
      return choose({ model, provider })
    },
    setOptions: (patch, row) => {
      if (patch.effort !== undefined) choose({ model: row.model, provider: row.provider, reasoning: patch.effort || null })
    }
  }
  return (
    <DropdownMenu
      onOpenChange={value => {
        if (value) catalog.prepareMenu()
        setOpen(value)
      }}
      open={open}
    >
      <Tip label="Model for this task">
        <DropdownMenuTrigger asChild disabled={disabled}>
          <Button aria-label={`Model for this task: ${label}`} className="rk-task-model" data-picked={pick ? '' : undefined} size="xs" variant="ghost">
            <span className="rk-setting-value">{label}</span>
            <Codicon className="rk-setting-chevron" name="chevron-down" size="0.7rem" />
          </Button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="rk-model-menu">
        <ModelMenuCloseContext.Provider value={() => setOpen(false)}>
          <ModelCatalogMenu
            controller={controller}
            header={
              <DropdownMenuItem
                aria-checked={!pick}
                onSelect={() => {
                  setOpen(false)
                  onPick(null)
                }}
                role="menuitemcheckbox"
              >
                <span className="rk-check" data-on={!pick || undefined}>
                  <Codicon name="check" size="0.75rem" />
                </span>
                {usualName ? `Default · ${usualName}` : 'Default'}
              </DropdownMenuItem>
            }
            {...catalog.menu}
          />
        </ModelMenuCloseContext.Provider>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
