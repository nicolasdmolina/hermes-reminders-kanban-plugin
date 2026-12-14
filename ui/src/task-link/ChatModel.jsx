// The regular Hermes chat's model and effort pills, in the task popup's box (task chat parity,
// ticket 06). They show the task chat's own model and level as Hermes reports them, and a pick
// goes to that chat the way Desktop's composer sends one (Hermes' session.mutate on that chat),
// through the plugin's route. The model menu is the host's own ModelCatalogMenu; the effort menu is the
// host's options rows (ModelOptionsContent, which the SDK does not export), drawn here with the
// host's words. Hermes' chat is the only truth: a pick only asks Hermes, and a pick Hermes keeps
// for the next turn is painted from Hermes' read. A pick changes that chat only, as in the regular
// chat: the task keeps the model it was delegated with (#239).
// The effort menu also has the regular chat's speed rows (ticket 09): Fast and Ultrafast where the
// chat's model offers them, and "Use standard speed" for a chat left on Fast its model no longer
// offers. A speed pick is Hermes' config.set on that chat only, never a setting. The model menu
// has none: a speed belongs to the chat's running model, and the host's per-model memory of one
// is global.
// Desktop only: TaskSection.jsx hands this to TaskConversation (composerPills); the browser page
// has no Hermes model menu and no host to pick through, so its box has no pills.
// Contract: reminders_kanban/api/chat-model-contract.md.
import * as sdk from '@hermes/plugin-sdk'
import { Codicon, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, host, Tip, useI18n, useQuery, useQueryClient } from '@hermes/plugin-sdk'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { isRouted, queryKey, useScope } from '../api/client.js'
import '../delegation/styles.js'
import { useModelCatalog } from '../delegation/useAgentSettings.js'
import { capabilitiesOf, catalogModels, modelAvailable, providerModels } from '../lib/agent-settings.js'
import { createPickLedger, DEFAULT_EFFORT, effortClamp, effortLabel, effortPillTitle, effortRowLabel, EFFORTS, MODEL_COPY, modelPillLabel, modelPillTitle, PICK_UNANSWERED, pickLanded, pickOutcome, pillFit, pillState, readUnreachable, resolveEffort, speedOptions, thinkingOn, waitingPick } from '../lib/chat-model.js'
import { chatModelPath } from '../lib/task-link.js'

// Through the namespace: a Desktop without one of these still loads the plugin. Without the model
// menu there are no pills; the rest have plain stand-ins.
const { GlyphSpinner, ModelCatalogMenu, ModelMenuCloseContext, Switch } = sdk

/**
 * The level each model was last given here, by provider and model, as the host remembers one per
 * model (its model presets): picking that model again picks it at that level. For this Desktop
 * window's life.
 */
const presets = new Map()
const presetId = (provider, model) => `${provider}\u0000${model}`

/**
 * The picks made for each task (owner, link, occurrence), in any popup this window opened
 * (createPickLedger): a warning for a pick that is no longer live opens nothing, and a yes to one
 * sends nothing. A task's entry goes once its newest pick settles.
 */
const picks = createPickLedger()

/** Attempts at a model read Hermes could not answer (readUnreachable) before the pill offers
 *  Retry; React Query waits longer before each (1s, 2s, 4s). */
const READ_RETRIES = 3

/** The host's words for the pills (t.shell.statusbar, t.shell.modelOptions, t.shell.modelMenu,
 *  t.desktop, t.common), each in English where this Hermes has none. */
function useModelCopy() {
  const { t } = useI18n()
  const hosted = {
    ...t?.shell?.statusbar,
    ...t?.shell?.modelOptions,
    pickDeferred: t?.shell?.modelMenu?.pickDeferred,
    refreshModels: t?.shell?.modelMenu?.refreshModels,
    modelSwitchFailed: t?.desktop?.modelSwitchFailed,
    modelSwitchConfirmBody: t?.desktop?.modelSwitchConfirmBody,
    retry: t?.common?.retry
  }
  return Object.fromEntries(Object.entries(MODEL_COPY).map(([name, english]) => [name, typeof hosted[name] === typeof english ? hosted[name] : english]))
}

/** The width of the box the pills sit in (`.rk-composer`), as the host measures its composer's:
 *  0 until measured. anchor: the pills' own element once it is drawn. */
function useComposerWidth(anchor) {
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const box = anchor?.closest('.rk-composer')
    if (!box) return undefined
    const measure = () => setWidth(box.getBoundingClientRect().width)
    measure()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    return () => observer.disconnect()
  }, [anchor])
  return width
}

const Waiting = () => (GlyphSpinner ? <GlyphSpinner className="rk-pill-wait" spinner="braille" /> : <Codicon className="rk-pill-wait" name="loading" size="0.75rem" spinning />)

function Chevron({ compact = false }) {
  const Icon = sdk.icons?.ChevronDown
  const className = compact ? 'rk-pill-chevron' : 'rk-pill-caret'
  return Icon ? <Icon aria-hidden className={className} /> : <Codicon className={className} name="chevron-down" size={compact ? '0.875rem' : '0.625rem'} />
}

/**
 * The two pills for a task's chat. running: Hermes is running a turn there (the chat read's),
 * which a pick made meanwhile waits for. occurrence: the occurrence on screen, which a pick names,
 * so none reaches one that replaced it. chat: the chat the chat read opened (its `session`), so a
 * chat made again for the task is read afresh.
 */
export function ChatPills({ api, chat = null, dest, occurrence = null, running = false }) {
  const scope = useScope()
  const client = useQueryClient()
  const copy = useModelCopy()
  const [anchor, setAnchor] = useState(null)
  const fit = pillFit(useComposerWidth(anchor))
  const path = chatModelPath(dest, occurrence)
  const own = `${dest.owner}\u0000${dest.link}\u0000${occurrence ?? ''}`
  // Read afresh whenever the pills are drawn: the regular chat may have switched this chat since.
  // Hermes out of reach is asked again, as a failed request is; once the attempts run out the
  // model pill offers Retry (read.isError) until a read lands.
  const read = useQuery({
    queryKey: queryKey(scope, 'chat-model', dest.owner, dest.link, occurrence ?? '', chat ?? ''),
    queryFn: async () => {
      const answer = await api.get(path)
      if (readUnreachable(answer)) throw new Error(answer.reason ?? answer.status)
      return answer
    },
    enabled: () => Boolean(ModelCatalogMenu) && isRouted(scope),
    retry: READ_RETRIES,
    staleTime: 30_000,
    refetchOnMount: 'always'
  })
  // Drawn only from a read made since the pills were drawn, so they wait as on a first read: one
  // kept from before may name a model the regular chat has switched from since. A read that
  // failed draws nothing it read before either.
  const fresh = read.isFetchedAfterMount && !read.isError ? read.data : undefined
  const answered = fresh?.status === 'resolved' ? fresh : null
  const settings = answered?.settings ?? null
  // The latest read, for the turn's end below.
  const lastRead = useRef(settings)
  lastRead.current = settings
  // A turn that starts or ends may be the one a pick waited for: what the chat runs on is read
  // again, and once more shortly after a turn ends with a pick waiting, as Hermes resolves it
  // right after the turn.
  const wasRunning = useRef(running)
  useEffect(() => {
    if (wasRunning.current === running) return undefined
    wasRunning.current = running
    void read.refetch()
    if (running || !lastRead.current?.pending) return undefined
    const again = setTimeout(() => void read.refetch(), 2000)
    return () => clearTimeout(again)
  }, [running]) // eslint-disable-line react-hooks/exhaustive-deps
  const catalog = useModelCatalog(scope, Boolean(ModelCatalogMenu))
  // The task's chat, as the read names it (through compression). Null while a read is on its way
  // or failed.
  const named = settings?.chat ?? null
  // The open menu: { name: 'model' | 'effort', chat, offered }. chat: the chat the read named when
  // it opened, which its picks name; offered: the models Hermes listed then (presetId). A read
  // that names another chat closes it, as does one that fails (the pills give way to Retry).
  const [menu, setMenu] = useState(null)
  const menuGone = Boolean(menu) && (read.isError || (named !== null && menu.chat !== named))
  useEffect(() => {
    if (menuGone) setMenu(null)
  }, [menuGone])
  const openMenu = menuGone ? null : menu?.name
  // A pick on its way, drawn over the read at once as the host paints one: { model?, provider?,
  // reasoning?, chat, token }. Once answered, the read says what Hermes made of it, and one Hermes
  // keeps for the next turn is drawn from there (waitingPick) until Hermes resolves it. One for a
  // chat the read no longer names is neither drawn nor sent with a later pick.
  const [onWay, setOnWay] = useState(null)
  // A speed on its way over a model waiting for the next turn keeps that model drawn.
  const sent = onWay && (named === null || onWay.chat === named) ? onWay : null
  const waiting = waitingPick(settings)
  const pending = sent?.speed && waiting ? { ...waiting, speed: sent.speed } : (sent ?? waiting)
  const drop = mine => setOnWay(current => (current?.token === mine ? null : current))
  const newest = mine => picks.newest(own, mine)
  const live = mine => picks.live(own, mine)
  // The last pick made here: a popup that closes takes the dialog from it (picks), unless a
  // newer one, made in another popup since, holds it.
  const madeHere = useRef(0)
  useEffect(
    () => () => {
      if (madeHere.current && live(madeHere.current)) picks.quiet(own)
    },
    [own] // eslint-disable-line react-hooks/exhaustive-deps
  )
  // A read that names another chat takes the dialog from the picks made for the one before, and
  // drops the pick drawn for it.
  const readChat = useRef(named)
  useEffect(() => {
    if (!named || named === readChat.current) return
    if (readChat.current) {
      picks.quiet(own)
      setOnWay(null)
    }
    readChat.current = named
  }, [named]) // eslint-disable-line react-hooks/exhaustive-deps
  const [, remembered] = useState(0)

  const shown = pillState(settings, pending)
  const caps = capabilitiesOf(catalog.data, shown)
  const reasoning = caps?.reasoning ?? true
  // Speed is the running model's: Hermes sets it on the chat now, while a waiting model only
  // starts with the next turn. Levels follow the waiting model, which takes them with it.
  const runsOn = { model: settings?.model ?? '', provider: settings?.provider ?? '' }
  const speedCaps = capabilitiesOf(catalog.data, runsOn)

  // Hermes asked to confirm a waiting model as the turn ended (pending.confirm). It keeps only the
  // token of that question, not its words, and Switch anyway is offered only for a warning shown:
  // the pick is dropped (the pills show what the chat runs on) and the host's words say so, once
  // per asked model in this window. Picked again with the chat quiet, Hermes answers with its own
  // warning, which the host's dialog shows.
  const askedKey = queryKey(scope, 'chat-model-asked', dest.owner, dest.link, occurrence ?? '')
  useEffect(() => {
    if (!settings) return
    const ask = settings.pending?.confirm && settings.pending.model ? settings.pending : null
    const id = ask ? presetId(ask.provider ?? '', ask.model) : null
    if ((client.getQueryData(askedKey) ?? null) === id) return
    client.setQueryData(askedKey, id)
    if (id && !settings.closed) host.notify?.({ kind: 'error', title: copy.modelSwitchFailed, message: copy.modelSwitchConfirmBody })
  }, [settings]) // eslint-disable-line react-hooks/exhaustive-deps

  const post = async body => {
    try {
      return pickOutcome(await api.post(path, body))
    } catch (error) {
      return pickOutcome(null, error)
    }
  }

  // Hermes wants this model confirmed (asked: { message, token, chat }, its warning and the chat
  // that gave it): the pill shows what the chat runs on while the host's own dialog shows Hermes'
  // words. Only Switch anyway sends the pick again, with the token of the warning shown and its
  // chat, so a chat made again for the task since takes nothing from it. If the chat moved on
  // meanwhile, Hermes applies nothing and warns afresh, and that warning is what comes back (to be
  // shown in turn). A yes Hermes asks about with the same token fails, in the host's words. A yes
  // no answer came for is no failure to the host: settle reads what landed. A yes to a dialog
  // that is no longer the pick's (live: a newer pick, the popup closed, another chat) sends
  // nothing: the host says so (isStale), and it is checked again right before the send.
  // Returns the outcome ('declined' for a no).
  const confirm = (mine, body, asked) => {
    drop(mine)
    if (typeof sdk.surfaceModelSwitchConfirm !== 'function' || !asked.message || !asked.token || !asked.chat) return { phase: 'refused', problem: asked.message || copy.modelSwitchConfirmBody }
    let done = { phase: 'declined' }
    return sdk
      .surfaceModelSwitchConfirm({
        confirmMessage: asked.message,
        failureMessage: copy.modelSwitchFailed,
        model: body.model,
        isStale: () => !live(mine),
        repaint: () => setOnWay({ ...body, token: mine }),
        requestConfirmed: async () => {
          if (!live(mine)) return {}
          const outcome = await post({ ...body, confirm: asked.token, chat: asked.chat })
          if (outcome.phase === 'confirm' && (!outcome.token || outcome.token === asked.token)) return { confirm_required: true, confirm_message: outcome.message }
          if (outcome.phase === 'refused') throw new Error(outcome.problem)
          done = outcome
          return { deferred: outcome.phase === 'deferred' }
        },
        rollback: () => drop(mine)
      })
      .then(() => done)
  }

  // A pick's answer, through any warnings Hermes gives for it, to what the pills show: notices
  // for the newest pick only, and the pick stays drawn until the read says what Hermes made of it.
  // A warning opens a dialog only while the pick is live (picks): the host shows one confirm at
  // a time, so one for a pick a newer one replaced, from a popup that closed or for a chat the
  // task no longer holds would dismiss the newer pick's or ask about nothing on screen. A pick no
  // answer came for is judged by the read after it (pickLanded): one that landed is no failure.
  async function settle(mine, body, first) {
    let outcome = first
    while (outcome.phase === 'confirm') {
      if (!live(mine)) {
        drop(mine)
        return
      }
      outcome = await confirm(mine, body, outcome)
    }
    if (outcome.phase === 'superseded') return
    let after = null
    if (outcome.phase === 'unconfirmed') {
      after = await read.refetch()
      const now = !after.isError && after.data?.status === 'resolved' ? after.data.settings : null
      outcome = { phase: pickLanded(now, body) ?? 'unconfirmed' }
    }
    if (newest(mine) && outcome.phase === 'deferred') host.notify?.({ id: `model-pick-deferred-${dest.owner}-${dest.link}`, kind: 'info', message: copy.pickDeferred(body.model ?? copy[body.reasoning] ?? body.reasoning) })
    if (newest(mine) && outcome.phase === 'unconfirmed') host.notify?.({ kind: 'warning', message: PICK_UNANSWERED })
    if (newest(mine) && outcome.phase === 'refused') host.notify?.({ kind: 'error', title: body.model ? copy.modelSwitchFailed : copy.updateFailed, message: outcome.problem })
    if (outcome.phase !== 'applied' && outcome.phase !== 'deferred') drop(mine)
    if (!after) await read.refetch()
    drop(mine)
  }

  // Every pick names the chat its menu was opened on (menu.chat), so a chat made again for the
  // task since takes nothing from it: Hermes refuses one for a chat the task no longer holds.
  const pick = async (fields, chat) => {
    const mine = picks.start(own)
    madeHere.current = mine
    const body = { ...fields, chat }
    setOnWay({ ...body, token: mine })
    try {
      await settle(mine, body, await post(body))
    } finally {
      picks.settled(own, mine)
    }
  }

  // The level a model is picked at: the one it was last given here, else Hermes' own, as the
  // host's menu applies a model's preset with it. None for a model without levels.
  const levelFor = (provider, model) => {
    if (capabilitiesOf(catalog.data, { model, provider })?.reasoning === false) return null
    return presets.get(presetId(provider, model))?.effort ?? shown.fallback
  }
  const controller = {
    allowSpeed: false,
    current: { effort: shown.effort, effortPending: shown.effortPending, effortWire: shown.wire, fast: shown.fast, serviceTier: shown.tier, model: shown.model, provider: shown.provider },
    // The level went out with the model (select).
    applyPreset: () => {},
    presetFor: (provider, model) => presets.get(presetId(provider, model)) ?? {},
    select: (model, provider) => {
      if (!menu) return false
      setMenu(null)
      if (menu.offered.has(presetId(provider, model)) && !modelAvailable(catalog.data, { model, provider })) {
        // A row the menu offered that Hermes stopped listing since: the pick stays as it was.
        void catalog.refetch()
        return false
      }
      // Anything else, Add custom model's entry included, is Hermes' to take or refuse, as in the
      // regular chat.
      const level = levelFor(provider, model)
      void pick({ model, provider, ...(level ? { reasoning: level } : {}) }, menu.chat)
      return true
    },
    setOptions: (patch, row) => {
      // A speed, from the effort menu, is the chat's own: never remembered for a model.
      if (patch.speed !== undefined) return row.isActive && menu && void pick({ speed: patch.speed }, menu.chat)
      if (patch.effort === undefined) return
      presets.set(presetId(row.provider, row.model), { effort: patch.effort })
      if (!row.isActive) return remembered(count => count + 1)
      if (!menu) return
      // A model still on its way (Hermes switches to it when the next turn starts) takes the
      // level with it: one pick holds both, so the pills keep naming the waiting model.
      void pick(pending?.model ? { model: pending.model, provider: pending.provider, reasoning: patch.effort } : { reasoning: patch.effort }, menu.chat)
    }
  }

  const status = fresh?.status
  // No menu to pick from, or a read that says there is no chat (any more): no pills.
  if (!ModelCatalogMenu || (status && status !== 'resolved')) return null
  const disabled = !settings || settings.closed
  const compact = fit === 'compact'
  // Hermes stayed out of reach for every attempt: the model pill reads again when pressed, as the
  // host's model list offers Refresh when it failed to load.
  if (read.isError) {
    const failed = `${copy.readFailed}. ${copy.retry}`
    return (
      <span className="rk-chat-pills" ref={setAnchor}>
        {fit !== 'none' && (
          <Tip label={failed} side="top">
            <button aria-label={failed} className="rk-chat-pill" data-compact={compact || undefined} data-failed="" data-pill="model" disabled={read.isFetching} onClick={() => void read.refetch()} type="button">
              <Codicon name="sync" size="0.75rem" spinning={read.isFetching} />
              {!compact && <span className="rk-pill-text">{copy.retry}</span>}
            </button>
          </Tip>
        )}
      </span>
    )
  }
  const open = name => value => {
    if (value && name === 'model') catalog.prepareMenu()
    setMenu(value ? { name, chat: named, offered: new Set(catalogModels(catalog.data).map(row => presetId(row.provider, row.model))) } : null)
  }
  const modelTitle = modelPillTitle(shown, copy)
  // The speed rows are the running model's; the levels, the shown one's. A shown model without
  // levels keeps the pill for the speed rows, named Options.
  const speeds = speedOptions(runsOn.model, providerModels(catalog.data, runsOn.provider), speedCaps, shown.speed)
  const effortTitle = reasoning ? effortPillTitle(shown, copy) : copy.options
  return (
    <span className="rk-chat-pills" ref={setAnchor}>
      {fit !== 'none' && (
        <DropdownMenu onOpenChange={open('model')} open={openMenu === 'model'}>
          <Tip label={modelTitle} side="top">
            <DropdownMenuTrigger asChild disabled={disabled}>
              <button aria-label={modelTitle} className="rk-chat-pill" data-compact={compact || undefined} data-pill="model" disabled={disabled} type="button">
                {compact ? (
                  <Chevron compact />
                ) : (
                  <>
                    {shown.model ? <span className="rk-pill-text">{modelPillLabel(shown.model, shown, caps)}</span> : <Waiting />}
                    <Chevron />
                  </>
                )}
              </button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align="end" className="rk-model-menu" side="top" sideOffset={8}>
            <ModelMenuCloseContext.Provider value={() => setMenu(null)}>
              <ModelCatalogMenu
                controller={controller}
                {...catalog.menu}
                footer={
                  <DropdownMenuItem
                    className="rk-model-refresh"
                    disabled={catalog.refreshing}
                    onSelect={event => {
                      event.preventDefault()
                      void catalog.refresh()
                    }}
                  >
                    <Codicon name="sync" size="0.75rem" spinning={catalog.refreshing} />
                    {copy.refreshModels}
                  </DropdownMenuItem>
                }
              />
            </ModelMenuCloseContext.Provider>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {fit === 'full' && settings && (reasoning || speeds.any) && (
        <DropdownMenu onOpenChange={open('effort')} open={openMenu === 'effort'}>
          <Tip label={effortTitle} side="top">
            <DropdownMenuTrigger asChild disabled={disabled}>
              <button aria-label={effortTitle} className="rk-chat-pill" data-pill="effort" disabled={disabled} type="button">
                {!reasoning ? <span>{copy.options}</span> : shown.effortPending ? <Waiting /> : <span>{effortLabel(shown.effort, shown.wire)}</span>}
                <Chevron />
              </button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align="end" className="rk-effort-menu" side="top" sideOffset={8}>
            <EffortOptions
              canDisable={caps?.can_disable_reasoning ?? undefined}
              copy={copy}
              onModel={model => controller.select(model, runsOn.provider)}
              onPick={level => controller.setOptions({ effort: level }, { isActive: true, model: shown.model, provider: shown.provider })}
              onSpeed={speed => controller.setOptions({ speed }, { isActive: true, ...runsOn })}
              reasoning={reasoning}
              shown={shown}
              speeds={speeds}
            />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </span>
  )
}

/**
 * The effort menu: the host's options rows for the chat's model (ModelOptionsContent): Thinking,
 * where the shown model has levels and can turn it off, the speed rows (speeds: lib/chat-model.js
 * speedOptions, for the model the chat runs on now), then each level where the shown model has
 * levels (reasoning), the chat's marked, and the route's wording on a level it sends as another.
 * A pick keeps the menu open, as in the regular chat. Fast on a `-fast` sibling model is a model
 * pick (onModel); otherwise a speed pick (onSpeed). The switches show the speed the chat keeps
 * (shown.speed), and "Use standard speed" takes back a kept one that model does not run.
 */
function EffortOptions({ canDisable, copy, onModel, onPick, onSpeed, reasoning, shown, speeds }) {
  const value = resolveEffort(shown.effort, shown.fallback)
  const clamp = effortClamp(value, shown.wire)
  const on = thinkingOn(shown.effort, shown.fallback)
  const stay = event => event.preventDefault()
  const { fast } = speeds
  const setFast = checked => (fast.kind === 'variant' ? void onModel(checked ? fast.fastId : fast.baseId) : onSpeed(checked ? 'fast' : 'normal'))
  const toggle = (label, checked, onChange, speed) => (
    <DropdownMenuItem className="rk-effort-row" data-speed={speed} onSelect={stay}>
      {label}
      {Switch ? <Switch aria-label={label} checked={checked} className="rk-effort-switch" onCheckedChange={onChange} size="xs" /> : null}
    </DropdownMenuItem>
  )
  return (
    <>
      <div className="rk-effort-label">{copy.options}</div>
      {reasoning && canDisable !== false && toggle(copy.thinking, on, checked => onPick(checked ? value || resolveEffort('', shown.fallback) || DEFAULT_EFFORT : 'none'))}
      {speeds.reset && (
        <DropdownMenuItem
          className="rk-effort-row"
          data-speed="standard"
          onSelect={event => {
            stay(event)
            onSpeed('normal')
          }}
        >
          {copy.useStandardSpeed}
        </DropdownMenuItem>
      )}
      {fast.kind !== 'none' && toggle(copy.fast, fast.on, setFast, 'fast')}
      {speeds.ultrafast && toggle(copy.ultrafast, shown.speed === 'ultrafast', checked => onSpeed(checked ? 'ultrafast' : 'normal'), 'ultrafast')}
      {reasoning && <DropdownMenuSeparator className="rk-effort-rule" />}
      {reasoning && <div className="rk-effort-label">{copy.effort}</div>}
      {reasoning && EFFORTS.map(level => (
        <DropdownMenuItem
          aria-checked={value === level}
          className="rk-effort-row"
          data-level={level}
          key={level}
          onSelect={event => {
            stay(event)
            onPick(level)
          }}
          role="menuitemradio"
        >
          {effortRowLabel(level, clamp, copy)}
          <span className="rk-effort-check" data-on={value === level || undefined}>
            <Codicon name="check" size="0.75rem" />
          </span>
        </DropdownMenuItem>
      ))}
    </>
  )
}
