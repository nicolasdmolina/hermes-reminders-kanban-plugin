// A paired edit uses the revision returned by the selected Mac's settings read.
import { useQueryClient } from '@hermes/plugin-sdk'
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef } from 'react'

import { hasAgentSettings, pickupRequest, settingsKey } from '../api/agent-settings.js'
import { isRouted, queryKey } from '../api/client.js'
import { reasonOf } from '../lib/pickup-switch.js'
import { createSettingsQueue } from '../lib/settings-queue.js'
import { SupersededError } from '../lib/state.js'
import { reasoningPatch } from './useAgentSettings.js'

const changedOwner = new Set(['wrong_install', 'wrong_profile', 'not_paired', 'switch_pending', 'pickup_on_other_mac', 'stale_revision'])
const unavailable = mac => `Can't reach ${mac}. Open Hermes on that Mac to edit its settings.`
const updatePlugin = mac => `Update Reminders Kanban on ${mac} to edit its settings here.`

function readProblem(mac, answer) {
  if (changedOwner.has(answer?.reason)) return 'The pickup Mac changed. Checking its settings…'
  if (answer?.reason === 'unreadable') return `Hermes couldn't read the saved settings on ${mac}.`
  if (answer?.reason === 'invalid_request' || answer?.reason === 'protocol_unavailable') return updatePlugin(mac)
  return `Couldn't read pickup settings on ${mac}.`
}

function transportProblem(mac, error) {
  const kind = reasonOf(error)
  return kind === 'not_installed' || kind === 'no_plugin_rpc' ? updatePlugin(mac) : unavailable(mac)
}

function selection(owner, shared) {
  if (shared.switching) return { notice: 'Settings will be available when the switch finishes.' }
  const state = owner.state
  if (!owner.supported) return { notice: 'Update Reminders Kanban on this Mac to see which Mac picks up.' }
  if (owner.error || !state) {
    return { notice: owner.loading ? 'Checking which Mac picks up…' : "Couldn't confirm which Mac picks up." }
  }
  if (!owner.paired) return { standalone: true }

  const install = state.owner?.install
  if (!install) return { notice: 'Choose a pickup Mac to edit its settings.' }
  const local = install === state.me.install
  const mac = state.owner.mac || 'the pickup Mac'
  const entry = owner.pair?.byInstall?.[install]
  const status = local ? state : owner.otherStatus
  const activeOwner = local && owner.discoveryFailed && !owner.pairProblem
  if ((!entry && !activeOwner) || shared.unconfirmed || status?.me?.install !== install || status.owner?.install !== install ||
      (!local && status.peer?.install !== state.me.install) || !Number.isSafeInteger(status.revision)) {
    return { notice: owner.pairProblem ?? (owner.asking ? `Connecting to ${mac}…` : unavailable(mac)) }
  }
  return { target: { boardInstall: state.me.install, boardRevision: state.revision, peerInstall: state.peer.install, install, mac, local, route: entry?.route ?? null, revision: status.revision } }
}

function confirmedLimits(limits) {
  return Number.isSafeInteger(limits?.board_maximum) && limits.board_maximum > 0 &&
    Number.isSafeInteger(limits.effective_limit) && Number.isSafeInteger(limits.running) ? limits : null
}

// A queue and its callbacks belong to one settings read's ownership generation. Returning
// to the same Mac after a handoff never revives an earlier read, menu, or queued write.
function pickupSession(scope, target, client, refreshOwner, render) {
  let active = false
  let readNumber = 0
  let snapshot = null
  let editor = null
  let notice = null
  const current = () => active && isRouted(scope)
  const disable = message => {
    ++readNumber
    snapshot = null
    editor = null
    notice = message
    render()
  }

  async function read() {
    if (!current()) return
    const mine = ++readNumber
    const previous = editor
    const mark = previous?.queue.mark() ?? 0
    try {
      const answer = await pickupRequest(target, 'settings')
      if (!current() || mine !== readNumber) return
      if (answer?.status !== 'ok') {
        disable(readProblem(target.mac, answer))
        if (changedOwner.has(answer?.reason)) void refreshOwner()
        return
      }
      if (!Number.isSafeInteger(answer.revision) || !hasAgentSettings(answer.settings)) {
        return disable(updatePlugin(target.mac))
      }
      if (answer.revision < Math.max(target.revision, editor?.revision ?? 0)) {
        disable(readProblem(target.mac, { reason: 'stale_revision' }))
        void refreshOwner()
        return
      }
      if (editor?.revision !== answer.revision) editor = editing(answer.revision)
      const lists = Array.isArray(answer.lists) && answer.lists.every(list => typeof list?.id === 'string' && typeof list.title === 'string') ? answer.lists : null
      snapshot = { lists, limits: confirmedLimits(answer.limits), ready_count: lists && Number.isSafeInteger(answer.ready_count) ? answer.ready_count : null }
      notice = null
      editor.queue.ack({ status: 'ok', ...answer.settings }, editor === previous ? mark : 0)
    } catch (error) {
      if (current() && mine === readNumber) disable(transportProblem(target.mac, error))
    }
  }

  function editing(revision) {
    const valid = () => current() && editor?.queue === queue
    const check = () => {
      if (!valid()) throw new SupersededError()
    }
    const call = async (method, params) => {
      check()
      let answer
      try {
        answer = await pickupRequest(target, method, params)
      } catch (error) {
        check()
        disable(transportProblem(target.mac, error))
        throw error
      }
      // Even a late acknowledgement of a save here can change this board's card badges.
      // Invalidate its read, which never imports another Mac's settings into the board.
      if (target.local && answer?.status === 'ok' && method !== 'efforts') {
        const key = method === 'maximum' ? 'delegation' : 'agent-settings'
        void client.invalidateQueries({ queryKey: queryKey(scope, key), exact: true })
      }
      check()
      const effortsRead = method === 'efforts' && answer?.status === 'ok'
      if (effortsRead && !Number.isSafeInteger(answer.revision)) {
        disable(updatePlugin(target.mac))
        throw new SupersededError()
      }
      if (changedOwner.has(answer?.reason) || (effortsRead && answer.revision !== revision)) {
        disable('The pickup Mac changed. Checking its settings…')
        void refreshOwner()
        void read()
        throw new SupersededError()
      }
      if (answer?.status === 'unavailable' || answer?.status === 'setup_required' ||
          answer?.reason === 'invalid_request' || answer?.reason === 'protocol_unavailable' || answer?.reason === 'unreadable') {
        disable(readProblem(target.mac, answer))
        throw new SupersededError()
      }
      return answer
    }
    const device = { ...target, revision, check, efforts: model => call('efforts', { provider: model.provider, model: model.model }) }
    const queue = createSettingsQueue({
      post: async patch => {
        const answer = await call('save_settings', { revision, patch })
        check()
        if (answer?.status === 'ok' && !hasAgentSettings(answer)) {
          disable(updatePlugin(target.mac))
          throw new SupersededError()
        }
        if (answer?.status === 'ok' && 'pickup_lists' in patch) {
          // Count is computed by the selected board. A read from before this save is now old.
          snapshot = { ...snapshot, ready_count: null }
          void read()
        }
        return answer
      },
      onChange: () => { if (valid()) render() }
    })
    const problems = {}
    const submit = async (patch, build) => {
      if (!valid()) return { superseded: true }
      const fields = Object.keys(patch)
      for (const key of fields) delete problems[key]
      const result = await queue.submit({ optimistic: patch, build })
      if (!valid()) return { superseded: true }
      if (!result.ok) {
        const listsChanged = result.problem?.reason === 'pickup_lists_changed'
        for (const key of fields) problems[key] = listsChanged ? 'The board lists changed. Choose from the updated lists.' : `Couldn't save on ${target.mac}.`
        if (listsChanged) void read()
        render()
      }
      return result
    }
    let maximumPending = false
    return {
      revision, device, queue, problems,
      get maximumPending() { return maximumPending },
      save: patch => submit(patch),
      chooseModel: model => submit({ model }, ({ acked }) => reasoningPatch(client, scope, device, model, acked)),
      async setMaximum(maximum) {
        if (!valid() || maximumPending) return { superseded: true }
        maximumPending = true
        render()
        try {
          const answer = await call('maximum', { revision, maximum })
          check()
          if (answer?.status !== 'ok') return { problem: `Couldn't save on ${target.mac}.` }
          // A read already in flight can still carry the old limit.
          ++readNumber
          snapshot = { ...snapshot, limits: confirmedLimits(answer.limits) }
          void read()
          return { ok: true }
        } catch {
          return { superseded: true }
        } finally {
          maximumPending = false
          if (valid()) render()
        }
      }
    }
  }

  return {
    start() { active = true },
    stop() { active = false; ++readNumber },
    read,
    view() {
      if (!editor) return { notice: notice ?? `Reading settings on ${target.mac}…` }
      return {
        device: editor.device, settings: editor.queue.view(), save: editor.save, chooseModel: editor.chooseModel,
        saving: Object.fromEntries(['pickup_lists', 'model', 'reasoning'].map(field => [field, editor.queue.saving(field)])),
        problems: editor.problems, limits: snapshot.limits, setMaximum: editor.setMaximum, maximumPending: editor.maximumPending,
        lists: snapshot.lists, ready: snapshot.ready_count
      }
    }
  }
}

export function usePickupSettings(scope, owner, shared, open, board) {
  const client = useQueryClient()
  const [, render] = useReducer(n => n + 1, 0)
  const choice = selection(owner, shared)
  const target = choice.target
  const id = JSON.stringify(target ? settingsKey(scope, target) : [...scope, owner.state?.me?.install, owner.state?.revision, Boolean(choice.standalone)])
  const standalone = useMemo(() => choice.standalone ? {} : null, [id])
  const liveStandalone = useRef(null)
  const session = useMemo(() => target ? pickupSession(scope, target, client, owner.refresh, render) : null, [client, id])
  useLayoutEffect(() => {
    session?.start()
    liveStandalone.current = standalone
    return () => {
      session?.stop()
      liveStandalone.current = null
    }
  }, [session, standalone])
  useEffect(() => {
    if (!session || !open) return
    void session.read()
    const timer = setInterval(session.read, 30_000)
    return () => clearInterval(timer)
  }, [session, open])
  if (standalone) {
    const ownership = { install: owner.state.me.install, revision: owner.state.revision }
    const current = () => liveStandalone.current === standalone && isRouted(scope)
    const check = () => {
      if (!current()) throw new SupersededError()
    }
    return {
      ...board.agent, id, lists: board.lists, ready: board.ready, limits: board.limits,
      save: patch => board.agent.save(patch, check, ownership),
      chooseModel: model => board.agent.chooseModel(model, check, ownership),
      setMaximum: maximum => current() ? board.setMaximum(maximum, ownership) : Promise.resolve({ superseded: true })
    }
  }
  return session ? { ...session.view(), id } : choice
}
