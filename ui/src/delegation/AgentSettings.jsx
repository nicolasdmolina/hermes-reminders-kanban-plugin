import * as sdk from '@hermes/plugin-sdk'
import { Button, Checkbox, Codicon, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, reasoningEffortLabel, Tip } from '@hermes/plugin-sdk'
import { useState } from 'react'

import { capabilitiesOf, defaultModel, effectiveModel, modelAvailable, modelName, pickedLists, pickupListsLabel, reasoningLevels, reasoningRowState, toggleList } from '../lib/agent-settings.js'
import { pickupOwnerChoices, pickupOwnerView } from '../lib/pickup-owner.js'
import { useEfforts, useModelCatalog } from './useAgentSettings.js'
import './styles.js'

// Reached through the namespace: a Desktop build without the shared model menu still loads the
// plugin, and the Model row then shows the saved value without a menu.
const { ModelCatalogMenu, ModelMenuCloseContext } = sdk

const DEFAULT = 'default'

function Warning({ label, tone = 'danger' }) {
  return (
    <Tip label={label}>
      <span aria-label={label} className="rk-setting-warn" data-tone={tone} role="img" tabIndex={0}>
        <Codicon name="warning" size="0.75rem" />
      </span>
    </Tip>
  )
}

function Pending({ children }) {
  return (
    <span className="rk-setting-pending">
      <Codicon aria-label="Loading" name="loading" size="0.7rem" spinning />
      <span>{children}</span>
    </span>
  )
}

function Chooser({ children, disabled, label, value, warn }) {
  return (
    <DropdownMenuTrigger asChild disabled={disabled}>
      <Button aria-label={`${label}: ${value}`} className="rk-setting-trigger" data-warn={warn || undefined} size="xs" variant="ghost">
        <span className="rk-setting-value">{children ?? value}</span>
        <Codicon className="rk-setting-chevron" name="chevron-down" size="0.7rem" />
      </Button>
    </DropdownMenuTrigger>
  )
}

export function PickupListsRow({ agent, lists }) {
  const saved = agent.settings.pickup_lists
  const ids = lists.map(list => list.id)
  const label = pickupListsLabel(saved, ids)
  const picked = new Set(pickedLists(saved, ids))
  const busy = Boolean(agent.saving.pickup_lists)
  const problem = agent.problems.pickup_lists
  return (
    <div>
      <dt>Pickup lists</dt>
      <dd>
        {problem && <Warning label={problem} />}
        <DropdownMenu>
          <Chooser label="Pickup lists" value={label} warn={saved != null && !picked.size}>
            {busy ? <Pending>{label}</Pending> : label}
          </Chooser>
          <DropdownMenuContent align="end" className="rk-setting-menu">
            <DropdownMenuItem
              aria-checked={saved == null}
              onSelect={event => {
                event.preventDefault()
                if (saved != null) void agent.save({ pickup_lists: null })
              }}
              role="menuitemcheckbox"
            >
              <span className="rk-check" data-on={saved == null || undefined}>
                <Codicon name="check" size="0.75rem" />
              </span>
              Same as board
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {lists.map(list => (
              <DropdownMenuItem
                aria-checked={picked.has(list.id)}
                key={list.id}
                onSelect={event => {
                  // The menu stays open, so several lists can be picked in one go.
                  event.preventDefault()
                  void agent.save({ pickup_lists: toggleList(saved, ids, list.id) })
                }}
                role="menuitemcheckbox"
              >
                <Checkbox aria-hidden checked={picked.has(list.id)} className="rk-check-box" tabIndex={-1} />
                <span className="rk-setting-list">{list.title}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </dd>
    </div>
  )
}

export function ModelRow({ agent, catalog }) {
  const [open, setOpen] = useState(false)
  const [removed, setRemoved] = useState(false)
  const saved = agent.settings.model
  const fallback = defaultModel(catalog.data)
  const { stale } = effectiveModel(saved, catalog.data)
  const busy = Boolean(agent.saving.model)
  const problem = agent.problems.model
  const defaultLabel = fallback ? `Hermes default · ${modelName(fallback)}` : 'Hermes default'
  const value = saved ? (stale ? 'Not available' : modelName(saved)) : defaultLabel
  function canSelect(model) {
    if (!model || modelAvailable(catalog.data, model)) return true
    setRemoved(true)
    setOpen(false)
    void catalog.refetch()
    return false
  }
  const choose = async next => {
    setOpen(false)
    if (!canSelect(next)) return false
    if (next?.model === saved?.model && next?.provider === saved?.provider) return true
    return Boolean((await agent.chooseModel(next))?.ok)
  }
  const controller = {
    allowSpeed: false,
    current: { effort: agent.settings?.reasoning ?? '', fast: false, model: saved?.model ?? '', provider: saved?.provider ?? '' },
    // A new task's depth is the Reasoning row's: picking a model never pins one by itself.
    applyPreset: () => {},
    presetFor: () => ({}),
    select: (model, provider) => choose({ model, provider }),
    setOptions: (patch, row) => {
      if (patch.effort === undefined) return
      const model = { model: row.model, provider: row.provider }
      if (!canSelect(model)) return
      void agent.save({ ...(row.isActive ? {} : { model }), reasoning: patch.effort || null })
    }
  }
  const catalogReady = Boolean(catalog.data) && !catalog.isError
  const menuOpen = value => {
    if (value) {
      catalog.prepareMenu()
      setRemoved(false)
    }
    setOpen(value)
  }
  return (
    <div>
      <dt>Model</dt>
      <dd>
        {problem ? (
          <Warning label={problem} />
        ) : removed ? (
          <Warning label="That model isn't available. Choose another model." />
        ) : catalogReady && stale ? (
          <Warning label={`${saved.model} isn't available. New tasks use the Hermes default.`} />
        ) : null}
        {!catalogReady ? (
          <Button aria-label={catalog.isPending ? 'Model: Checking…' : 'Model: Unavailable'} className="rk-setting-trigger" disabled size="xs" variant="ghost">
            {catalog.isPending ? 'Checking…' : 'Unavailable'}
          </Button>
        ) : ModelCatalogMenu ? (
          <DropdownMenu onOpenChange={menuOpen} open={open}>
            <Chooser label="Model" value={value} warn={stale}>
              {busy ? <Pending>{value}</Pending> : value}
            </Chooser>
            <DropdownMenuContent align="end" className="rk-model-menu">
              <ModelMenuCloseContext.Provider value={() => setOpen(false)}>
                <ModelCatalogMenu
                  controller={controller}
                  header={
                    <DropdownMenuItem aria-checked={!saved} onSelect={() => choose(null)} role="menuitemcheckbox">
                      <span className="rk-check" data-on={!saved || undefined}>
                        <Codicon name="check" size="0.75rem" />
                      </span>
                      {defaultLabel}
                    </DropdownMenuItem>
                  }
                  {...catalog.menu}
                />
              </ModelMenuCloseContext.Provider>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span className="rk-setting-value">{value}</span>
        )}
        {saved && (
          <Tip label="Use Hermes default">
            <Button aria-label="Use Hermes default" className="rk-setting-reset" disabled={busy} onClick={() => choose(null)} size="icon-xs" variant="ghost">
              <Codicon name="discard" size="0.75rem" />
            </Button>
          </Tip>
        )}
      </dd>
    </div>
  )
}

export function ReasoningRow({ agent, catalog, scope }) {
  const saved = agent.settings?.reasoning ?? null
  const { model, stale } = effectiveModel(agent.settings?.model ?? null, catalog.data)
  const capabilities = capabilitiesOf(catalog.data, model)
  const route = useEfforts(scope, model, Boolean(agent.settings && catalog.data), agent.device)
  const levels = reasoningLevels(route.efforts, capabilities)
  if (levels && !levels.length) return <DisabledSetting label="Reasoning" value="Not supported" />
  const busy = Boolean(agent.saving.reasoning)
  const problem = agent.problems.reasoning
  // What a new task will really send: a saved level this model lacks is clamped, and says so; with
  // the saved model unavailable nothing here would be sent, so the row only says Default.
  const row = reasoningRowState({ saved, stale, levels })
  const effective = row.level
  const label = effective ? reasoningEffortLabel(effective) : 'Default'
  if (!levels || !catalog.data || catalog.isError) {
    const loading = catalog.isPending || (model && route.pending && !catalog.isError)
    return <DisabledSetting label="Reasoning" value={loading ? 'Checking…' : 'Unavailable'} />
  }
  return (
    <div>
      <dt>Reasoning</dt>
      <dd>
        {problem ? (
          <Warning label={problem} />
        ) : row.note === 'stale' ? (
          <Warning label={`Choose an available model to set reasoning. New tasks use the default until then.`} tone="attention" />
        ) : row.note === 'clamped' ? (
          <Warning label={`${reasoningEffortLabel(saved)} isn't offered on ${modelName(model)}. New tasks use ${effective ? reasoningEffortLabel(effective) : 'the default'}.`} tone="attention" />
        ) : null}
        {!row.interactive ? (
          <span aria-label={`Reasoning: ${label}`} className="rk-setting-value rk-setting-muted" role="status">
            {label}
          </span>
        ) : (
          <DropdownMenu>
            <Chooser disabled={busy} label="Reasoning" value={label}>
              {busy ? <Pending>{label}</Pending> : label}
            </Chooser>
            <DropdownMenuContent align="end" className="rk-setting-menu">
              {[DEFAULT, ...levels].map(level => {
                const on = level === DEFAULT ? !saved : saved === level
                return (
                  <DropdownMenuItem aria-checked={on} key={level} onSelect={() => on || void agent.save({ reasoning: level === DEFAULT ? null : level })} role="menuitemcheckbox">
                    <span className="rk-check" data-on={on || undefined}>
                      <Codicon name="check" size="0.75rem" />
                    </span>
                    {level === DEFAULT ? 'Default' : reasoningEffortLabel(level)}
                  </DropdownMenuItem>
                )
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </dd>
    </div>
  )
}

export function ModelFact({ agent, scope }) {
  const catalog = useModelCatalog(scope, true)
  const saved = agent.settings?.model ?? null
  const fallback = defaultModel(catalog.data)
  const { stale } = effectiveModel(saved, catalog.data)
  return (
    <div>
      <dt>Model</dt>
      <dd>
        {!agent.settings ? (
          <Pending>Hermes default</Pending>
        ) : saved && stale ? (
          <>
            <Warning label={`${saved.model} isn't available. New tasks use the Hermes default.`} />
            <span>Not available</span>
          </>
        ) : saved ? (
          modelName(saved)
        ) : fallback ? (
          `Hermes default · ${modelName(fallback)}`
        ) : (
          'Hermes default'
        )}
      </dd>
    </div>
  )
}

export function PickupOwnerRow({ owner, notice }) {
  if (!owner.supported) return null
  // The other Mac's newest known status: a stale read never revives a finished switch.
  const other = owner.otherStatus ?? null
  const view = pickupOwnerView(owner.state, { other, acting: Boolean(owner.acting), intent: owner.intent })
  const choices = pickupOwnerChoices(owner.state, owner.pair, owner.pairProblem)
  const busy = view.busy || Boolean(owner.acting)
  // Paired, the standby offline: the selected Mac still pauses and resumes; switching waits.
  const warning = owner.problem ?? view.problem ?? (owner.paired && owner.pairProblem !== notice ? owner.pairProblem : null)
  const unlooked = owner.discovery === false && !owner.paired
  return (
    <div>
      <dt>Picks up on</dt>
      <dd>
        {owner.error ? (
          <Warning label="Couldn't read which Mac picks up" />
        ) : !owner.state ? (
          <Pending>Checking…</Pending>
        ) : (
          <>
            {warning && <Warning label={warning} tone={owner.problem || view.tone === 'danger' ? 'danger' : 'attention'} />}
            {view.retry && (
              <Button disabled={Boolean(owner.acting)} onClick={() => void owner.resume()} size="xs" variant="secondary">
                Retry
              </Button>
            )}
            {view.tone === 'pending' ? (
              // A switch on its way is a status, not a choice: readable, no chevron, the whole name.
              <span aria-live="polite" className="rk-setting-progress" role="status">
                <Codicon aria-hidden name="loading" size="0.7rem" spinning />
                <span>{view.label}</span>
              </span>
            ) : (
            <DropdownMenu>
              <Chooser disabled={busy} label="Picks up on" value={view.label} warn={view.tone === 'danger'}>
                {/* The other Mac's last answer is old: its name stays, with a spinner while it is asked again. */}
                {/* A spinner only while it is being asked again, never beside a known failure. */}
                {busy || (owner.selection?.unconfirmed && !warning) ? <Pending>{view.label}</Pending> : view.label}
              </Chooser>
              <DropdownMenuContent align="end" className="rk-setting-menu">
                {choices.map(choice => (
                  <DropdownMenuItem
                    aria-checked={choice.current}
                    disabled={Boolean(choice.disabled) || Boolean(owner.acting) || view.busy}
                    key={choice.install}
                    onSelect={() => choice.current || void owner.choose(choice.install)}
                    role="menuitemcheckbox"
                  >
                    <span className="rk-check" data-on={choice.current || undefined}>
                      <Codicon name="check" size="0.75rem" />
                    </span>
                    <span className="rk-setting-list">{choice.label}</span>
                    {(choice.disabled || choice.detail) && <span className="rk-setting-note">{choice.disabled ?? choice.detail}</span>}
                  </DropdownMenuItem>
                ))}
                {unlooked && <DropdownMenuItem disabled>This Desktop can't look for other Macs</DropdownMenuItem>}
                {owner.discoveryFailed && <DropdownMenuItem disabled>Couldn't look for your other Macs</DropdownMenuItem>}
                {/* Something to fix on another Mac (or Desktop couldn't look): looking again is one step. */}
                {(owner.discoveryFailed || choices.some(choice => choice.disabled && !choice.current)) && !owner.asking && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onSelect={event => {
                        event.preventDefault()
                        owner.lookAgain()
                      }}
                    >
                      Look again
                    </DropdownMenuItem>
                  </>
                )}
                {owner.asking && !unlooked && (
                  <DropdownMenuItem disabled>
                    <Pending>Looking for your other Macs</Pending>
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            )}
          </>
        )}
      </dd>
    </div>
  )
}

export function DisabledSetting({ label, value = '—' }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        <Button aria-label={`${label}: ${value === '—' ? 'Unavailable' : value}`} className="rk-setting-trigger" disabled size="xs" variant="ghost">
          {value}
        </Button>
      </dd>
    </div>
  )
}
