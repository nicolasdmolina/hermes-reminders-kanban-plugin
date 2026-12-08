// Agent pickup is a host Switch, as core Settings renders every on/off row (ToggleRow).
// State comes from useDelegation (GET /delegation), never from the board envelope.
import { Button, Codicon, Dialog, DialogContent, DialogTitle, Popover, PopoverContent, PopoverTrigger, Switch, Tip } from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'

import { useTaskLinks } from '../api/task-link-setup.js'
import { pickedLists } from '../lib/agent-settings.js'
import { sharedSwitchState, switchingTarget } from '../lib/pickup-owner.js'
import { problemText } from '../lib/delegation-outcomes.js'
import { linksGate } from '../lib/link-setup.js'
import { readyCount } from '../lib/reconciliation.js'
import { LinkSetup, TaskLinksFact } from '../link-setup/LinkSetup.jsx'
import { DisabledSetting, ModelFact, ModelRow, PickupListsRow, PickupOwnerRow, ReasoningRow } from './AgentSettings.jsx'
import { $selectedElsewhere, elsewhereOf, usePickupOwner } from './usePickupOwner.js'
import { usePickupSettings } from './usePickupSettings.js'
import { useModelCatalog } from './useAgentSettings.js'
import './styles.js'

const LOCAL = 'Phone access off'

const MAX = 10

/** 'on' | 'off' | 'loading' | 'unavailable', and why it is unavailable. */
export function pickupPhase(delegation) {
  if (delegation.error) return { phase: 'unavailable', why: problemText(null, delegation.error) }
  const data = delegation.data
  if (!data) return { phase: 'loading' }
  if (data.status !== 'ok') return { phase: 'unavailable', why: problemText(data) }
  if (data.blocked) return { phase: 'unavailable', why: problemText({ status: 'attention', reason: data.blocked }) }
  return { phase: data.pickup_enabled ? 'on' : 'off' }
}

export const pickupWaiting = (phase, agent, lists) => phase === 'on' && agent?.settings?.pickup_lists != null && !pickedLists(agent.settings.pickup_lists, (lists ?? []).map(list => list.id)).length

/** Board header: "Pickup off" / "Pickup on · 1/3" / "Pickup waiting", opening the Agent popover.
 *  agent: useAgentSettings. lists: the board's lists, [{ id, title }]. */
export function PickupControl({ agent, delegation, fallbackReady = 0, lists = [], scope }) {
  const own = pickupPhase(delegation)
  const gate = linksGate(useTaskLinks(delegation))
  const [open, setOpen] = useState(false)
  // Set up opens the link panel in its own dialog; the popover closes first so focus isn't fought over.
  const [linking, setLinking] = useState(false)
  const owner = usePickupOwner(scope, open)
  const shared = sharedPickup(owner)
  const elsewhere = shared.elsewhere
  const phase = shared.phase ?? own.phase
  const why = own.why
  const limits = elsewhere ? null : delegation.limits
  const pickup = usePickupSettings(scope, owner, shared, open, {
    agent, lists, limits: delegation.limits, ready: readyCount(delegation, fallbackReady), setMaximum: delegation.setMaximum
  })
  useEffect(() => {
    $selectedElsewhere.set(elsewhere)
    return () => $selectedElsewhere.set(null)
  }, [elsewhere?.install, elsewhere?.connectionId, elsewhere?.profile, elsewhere?.mac])
  const waiting = !elsewhere && pickupWaiting(phase, agent, lists)
  const base = shared.switching ? 'Pickup switching' : waiting ? 'Pickup waiting' : { on: 'Pickup on', off: 'Pickup off', loading: 'Pickup', unavailable: 'Pickup unavailable' }[phase]
  const label = elsewhere && !shared.switching && phase !== 'loading' ? `${base} · ${elsewhere.mac}` : base
  const local = phase === 'on' && gate.local && !elsewhere
  // Another Mac's last value that it can't confirm right now: the words stay, the dot does not
  // claim live pickup.
  const unsure = Boolean(elsewhere && shared.unconfirmed && shared.selected)
  const dotPhase = shared.switching || waiting || unsure ? 'waiting' : phase
  return (
    <>
      <Popover
        onOpenChange={next => {
          setOpen(next)
          if (next) void delegation.reread()
        }}
        open={open}
      >
        <PopoverTrigger asChild>
          <Button aria-label={`Agent pickup: ${shared.switching && shared.switchingTo ? `switching to ${shared.switchingTo}` : label.replace('Pickup ', '').replace(' · ', ' on ')}${waiting ? ', no lists selected' : ''}${unsure ? ', not confirmed' : ''}${phase === 'on' && limits ? `, ${limits.running} of ${limits.effective_limit} running` : ''}${local ? `, ${LOCAL.toLowerCase()}` : ''}`} className="rk-pickup-trigger" data-phase={dotPhase} size="xs" variant="ghost">
            <span aria-hidden className="rk-pickup-dot" data-phase={dotPhase} />
            <span>{label}</span>
            {phase === 'on' && limits && (
              <span className="rk-pickup-count">
                {limits.running}/{limits.effective_limit}
              </span>
            )}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" aria-labelledby="rk-pickup-title" className="rk-pickup-pop">
          <PickupPanel
            owner={owner}
            pickup={pickup}
            shared={shared}
            delegation={delegation}
            gate={gate}
            open={open}
            scope={scope}
            onSetUp={() => {
              setOpen(false)
              setLinking(true)
            }}
            phase={phase}
            why={why}
          />
        </PopoverContent>
      </Popover>
      {linking && (
        <Dialog onOpenChange={next => !next && setLinking(false)} open>
          <DialogContent
            aria-describedby={undefined}
            className="rk-link-dialog max-w-none"
            // Radix returns focus only to a DialogTrigger: back to the pickup button it came from.
            onCloseAutoFocus={event => (event.preventDefault(), document.querySelector('.rk-pickup-trigger')?.focus())}
            showCloseButton={false}
          >
            <LinkSetup onDone={() => setLinking(false)} Title={DialogTitle} />
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}

export function sharedPickup(owner) {
  const state = owner.state
  // The other Mac's newest known status: a stale read never revives a finished switch.
  const other = owner.otherStatus ?? null
  // A switch on its way: the one this page started (from the click), or one a backend reports.
  const target = switchingTarget({ intent: owner.intent, state, other })
  const switchingTo = target ? (target.install === state?.me?.install ? 'this Mac' : target.mac || 'the other Mac') : null
  if (!owner.paired || !state) return { phase: null, elsewhere: null, selected: null, switching: Boolean(target), switchingTo }
  const switching = Boolean(target)
  const install = state.owner?.install
  // Another Mac's last answer stays the shown value when it is old, marked unconfirmed (no power).
  const { selected, unconfirmed } = owner.selection ?? { selected: null, unconfirmed: false }
  return { phase: selected ? (selected.enabled ? 'on' : 'off') : install ? 'loading' : null, elsewhere: elsewhereOf(owner), selected, unconfirmed, switching, switchingTo }
}

function SharedSwitch({ owner, shared }) {
  const { busy, checked, disabled } = sharedSwitchState({ acting: owner.acting, selected: shared.selected, switching: shared.switching, unconfirmed: shared.unconfirmed })
  return (
    <span aria-busy={busy || undefined} className="rk-switch-hold" data-busy={busy || undefined}>
      <Switch aria-label="Agent pickup" checked={checked} disabled={disabled} onCheckedChange={next => void owner.power(next)} />
    </span>
  )
}

function PickupPanel({ delegation, gate, onSetUp, open, owner, phase, pickup, scope, shared, why }) {
  const { lists, limits, ready } = pickup
  const settings = pickup.settings && !pickup.error
  const notice = pickup.notice ?? pickup.error
  const editKey = JSON.stringify([pickup.id, pickup.device?.revision])
  const on = phase === 'on'
  const catalog = useModelCatalog(scope, open && Boolean(settings), pickup.device)
  return (
    <div className="rk-pickup">
      <div className="rk-pickup-head">
        <h2 id="rk-pickup-title">Agent</h2>
        {owner.paired && shared.selected ? (
          <SharedSwitch owner={owner} shared={shared} />
        ) : owner.paired && shared.phase === 'loading' ? (
          // Another Mac picks up and nothing trustworthy is known about it yet: no made-up switch.
          <span className="rk-pickup-state" data-phase="loading">
            {owner.asking ? 'Checking…' : 'Unavailable'}
          </span>
        ) : phase === 'on' || phase === 'off' ? (
          <PickupSwitch delegation={delegation} gate={gate} on={on} ready={ready} />
        ) : (
          <span className="rk-pickup-state" data-phase={phase}>
            {phase === 'loading' ? 'Checking…' : 'Unavailable'}
          </span>
        )}
      </div>
      <dl className="rk-pickup-facts">
        <PickupOwnerRow owner={owner} notice={notice} />
        {on ? (
          <div>
            <dt>Running</dt>
            <dd>{limits ? `${limits.running} of ${limits.effective_limit}` : '—'}</dd>
          </div>
        ) : (
          <div>
            <dt>Ready to start</dt>
            <dd>{ready ?? '—'}</dd>
          </div>
        )}
        {limits ? (
          <div>
            <dt>Tasks at once</dt>
            <dd><MaximumStepper delegation={pickup} key={editKey} /></dd>
          </div>
        ) : <DisabledSetting label="Tasks at once" />}
        {limits?.effective_limit != null && limits.effective_limit < limits.board_maximum && (
          <div>
            <dt>Hermes allows</dt>
            <dd>{limits.effective_limit}</dd>
          </div>
        )}
        {on && limits?.other_boards_running > 0 && (
          <div>
            <dt>Other boards running</dt>
            <dd>{limits.other_boards_running}</dd>
          </div>
        )}
        {settings && lists ? <PickupListsRow agent={pickup} lists={lists} key={editKey} /> : <DisabledSetting label="Pickup lists" />}
      </dl>
      <h3 className="rk-pickup-group">New tasks</h3>
      <dl className="rk-pickup-facts" key={editKey}>
        {settings ? (
          <>
            <ModelRow agent={pickup} catalog={catalog} />
            <ReasoningRow agent={pickup} catalog={catalog} scope={scope} />
          </>
        ) : (
          <>
            <DisabledSetting label="Model" />
            <DisabledSetting label="Reasoning" />
          </>
        )}
      </dl>
      {(notice || phase === 'unavailable') && (
        <p className="rk-pickup-notice" role="status">{notice ?? why}</p>
      )}
      <dl className="rk-pickup-facts" data-group="links">
        <TaskLinksFact delegation={delegation} onSetUp={onSetUp} />
      </dl>
      {delegation.problem && phase !== 'unavailable' && (
        <p className="rk-pickup-problem" role="alert">
          {delegation.problem}
        </p>
      )}
    </div>
  )
}

/** Agent pickup as a Switch. Off → on runs activate, on → off runs deactivate (nothing new
 *  starts; running tasks finish). It shows the new state while that runs and drops back if it is
 *  refused (the row shows why). gate (linksGate): turning on waits for task links, or Only on
 *  this Mac, instead of failing after a click. A disabled switch gets no pointer or focus events,
 *  so its reason sits on a focusable wrapper. */
export function PickupSwitch({ delegation, gate = null, on, ready = null }) {
  const { activating, deactivating } = delegation
  const busy = activating || deactivating
  const waiting = !on && !busy && gate && !gate.ready
  const count = ready ?? delegation.eligible.length
  const control = (
    <Switch
      aria-label="Agent pickup"
      checked={on ? !deactivating : activating}
      disabled={busy || waiting}
      onCheckedChange={next => void (next ? delegation.activate() : delegation.deactivate())}
    />
  )
  if (waiting) {
    const reason = 'Set up task links first'
    return (
      <Tip label={reason}>
        <span aria-label={`Agent pickup, off. ${reason}`} className="rk-switch-hold" role="group" tabIndex={0}>
          {control}
        </span>
      </Tip>
    )
  }
  if (on || busy || count <= 0) return control
  // The enabled switch is the Tip's trigger itself, so the tip opens on keyboard focus too.
  return <Tip label={count === 1 ? 'Starts 1 Ready task' : `Starts ${count} Ready tasks`}>{control}</Tip>
}

/** Board maximum: − n +. Saves each step; a failed save puts the number back and says why. */
export function MaximumStepper({ delegation }) {
  const saved = delegation.limits?.board_maximum ?? null
  const [value, setValue] = useState(saved)
  const [stepping, setSaving] = useState(false)
  const saving = stepping || Boolean(delegation.maximumPending)
  const [problem, setProblem] = useState(null)
  useEffect(() => {
    if (!saving) setValue(saved)
  }, [saved, saving])
  if (value == null) return <span>—</span>
  const change = async next => {
    if (next < 1 || (next > MAX && next > value) || saving) return
    setValue(next)
    setSaving(true)
    setProblem(null)
    const outcome = await delegation.setMaximum(next)
    setSaving(false)
    if (!outcome.ok) {
      setValue(saved)
      setProblem(outcome.problem)
    }
  }
  return (
    <span className="rk-stepper" data-busy={saving || undefined}>
      <Button aria-label="Fewer tasks at once" disabled={value <= 1 || saving} onClick={() => void change(value - 1)} size="icon-xs" variant="ghost">
        <Codicon name="remove" size="0.75rem" />
      </Button>
      <output aria-live="polite" className="rk-stepper-value">
        {value}
      </output>
      <Button aria-label="More tasks at once" disabled={value >= MAX || saving} onClick={() => void change(value + 1)} size="icon-xs" variant="ghost">
        <Codicon name="add" size="0.75rem" />
      </Button>
      {problem && (
        <Tip label={problem}>
          <span aria-label={problem} className="rk-stepper-problem" role="img" tabIndex={0}>
            <Codicon name="warning" size="0.75rem" />
          </span>
        </Tip>
      )}
    </span>
  )
}

/** Onboarding review step: Task links, Ready for Agent, Agent pickup (a switch), Tasks at once
 *  and Model rows. onSetUpLinks: opens the link panel in place of the review (Setup.jsx passes it).
 *  agent: useAgentSettings; the Model row reads the same saved choice as the Agent popover. */
export function PickupReview({ agent, delegation, fallbackReady, fallbackStart = fallbackReady, onSetUpLinks, scope }) {
  const { phase, why } = pickupPhase(delegation)
  const gate = linksGate(useTaskLinks(delegation))
  return (
    <>
      {onSetUpLinks && <TaskLinksFact delegation={delegation} onSetUp={onSetUpLinks} />}
      <div>
        <dt>Ready for Agent</dt>
        <dd>{readyCount(delegation, fallbackReady)}</dd>
      </div>
      <div>
        <dt>Agent pickup</dt>
        <dd data-phase={phase}>
          {phase === 'on' || phase === 'off' ? (
            <>
              {phase === 'on' && gate.local && <span className="rk-pickup-local">{LOCAL}</span>}
              {delegation.problem && (
                <span className="rk-pickup-problem" role="alert">
                  {delegation.problem}
                </span>
              )}
              <PickupSwitch delegation={delegation} gate={gate} on={phase === 'on'} ready={readyCount(delegation, fallbackStart)} />
            </>
          ) : phase === 'unavailable' ? (
            // The reason is on the page, not behind a hover.
            <span className="rk-pickup-problem" role="status">
              {why}
            </span>
          ) : (
            <span>Checking…</span>
          )}
        </dd>
      </div>
      {phase !== 'unavailable' && (
        <div>
          <dt>Tasks at once</dt>
          <dd>
            <MaximumStepper delegation={delegation} />
          </dd>
        </div>
      )}
      {phase !== 'unavailable' && agent && scope && <ModelFact agent={agent} scope={scope} />}
    </>
  )
}
