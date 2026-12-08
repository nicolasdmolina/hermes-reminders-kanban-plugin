// Snoozed Needs you tasks for the routed connection and profile: the attention feed's snoozes with
// this Desktop's own snoozes, wakes and opens laid over them until a read agrees (lib/snooze.js),
// the header's counts, which cards are Woke, and the snooze and wake actions. The backend owns
// every snooze, so every Desktop connected to the same Hermes sees the same ones. Contract:
// reminders_kanban/api/attention-contract.md ("Snooze").
import { atom, useValue } from '@hermes/plugin-sdk'
import { useEffect, useMemo, useState } from 'react'

import { useScope } from '../api/client.js'
import { postAcknowledge, postSnooze } from '../api/snooze.js'
import { cardTaskId, inTurn, nextWake, settlePending, snoozeRefusal, snoozeState, snoozeTarget, wakeLabel } from '../lib/snooze.js'
import { refreshAttention, useAttentionFeed } from '../questions/feed.js'

const TICK_MS = 30_000
const LONGEST_TIMER = 2 ** 31 - 1
const NONE = new Map()

// { scope, byTask }: this Desktop's snoozes, wakes and opens the feed hasn't caught up with.
const $pending = atom({ scope: null, byTask: NONE })
// Bumped by each snooze made here, so the Snoozed group opens to show where the card went.
const $snoozedHere = atom(0)
// The card whose snooze menu S asked for (ui/src/keyboard/), until its menu opens.
const $asked = atom(null)

const sameScope = (a, b) => Boolean(a && b && a[0] === b[0] && a[1] === b[1])
const taskKey = (scope, taskId) => `${scope[0]}\u0000${scope[1]}\u0000${taskId}`

// The newest snooze, wake or open this Desktop sent for each task. A snooze's Undo takes back only
// its own snooze, never one made after it.
const latest = new Map()
// The snooze Z or its toast's Undo can still take back: { scope, taskId, key }. Waking that task
// another way ends it, toast and all.
let undoable = null
// Each task's snooze and wake requests still on their way, sent one after another (inTurn).
const queues = new Map()

function setPending(scope, update) {
  const current = $pending.get()
  const byTask = update(sameScope(current.scope, scope) ? current.byTask : NONE)
  if (byTask !== current.byTask || !sameScope(current.scope, scope)) $pending.set({ scope, byTask })
}

const put = (scope, taskId, entry) => {
  latest.set(taskKey(scope, taskId), entry)
  setPending(scope, byTask => new Map(byTask).set(taskId, entry))
}
// Only this entry: a newer snooze or wake of the same task since is kept.
const drop = (scope, taskId, entry) =>
  setPending(scope, byTask => {
    if (byTask.get(taskId) !== entry) return byTask
    const next = new Map(byTask)
    next.delete(taskId)
    return next
  })

async function send(scope, taskId, entry, body) {
  put(scope, taskId, entry)
  let answer = null
  try {
    answer = await inTurn(queues, taskKey(scope, taskId), () => postSnooze(scope, { task_id: taskId, token: entry.token, ...body }))
  } catch (error) {
    if (error?.name === 'SupersededError') return null
  }
  const refusal = snoozeRefusal(answer)
  if (refusal) drop(scope, taskId, entry)
  refreshAttention()
  return { refusal }
}

/** Brings a snoozed task back to Needs you now, with no Woke mark. target: { taskId, token } of
 *  the snooze. toasts: the page's shared toast (useEditor's undoToast). */
async function wake(scope, target, toasts) {
  if (undoable && sameScope(undoable.scope, scope) && undoable.taskId === target.taskId) {
    toasts.end(undoable.key)
    undoable = null
  }
  const outcome = await send(scope, target.taskId, { token: target.token, snooze: null, at: Date.now() }, { clear: true })
  if (outcome?.refusal) toasts.say({ kind: 'error', icon: 'error', message: "Couldn't wake this task. Try again.", durationMs: 6_000 })
}

/** Snoozes a task until `until` (a Date) or indefinitely (null), then offers Undo (and Z) while
 *  its toast shows. target: { taskId, token } (snoozeTarget). title: the card's title. */
async function snooze(scope, target, until, title, toasts) {
  const entry = { token: target.token, snooze: { until: until ? until.toISOString() : null }, at: Date.now() }
  $snoozedHere.set($snoozedHere.get() + 1)
  const outcome = await send(scope, target.taskId, entry, { until: entry.snooze.until })
  // Woken or snoozed again while this one was on its way: that action has the last word.
  if (!outcome || latest.get(taskKey(scope, target.taskId)) !== entry) return
  if (outcome.refusal) {
    toasts.say({ kind: 'warning', icon: 'warning', message: outcome.refusal, durationMs: 6_000 })
    return
  }
  const said = { icon: 'clock', title: until ? `Snoozed until ${wakeLabel(until, new Date())}` : 'Snoozed until you wake it', message: title }
  const key = toasts.offer(said, () => {
    if (latest.get(taskKey(scope, target.taskId)) === entry) void wake(scope, target, toasts)
  })
  undoable = { scope, taskId: target.taskId, key }
}

/** The task's dialog was opened: its Woke mark goes here at once, and for every Desktop once the
 *  backend clears it. */
async function acknowledge(scope, taskId, token) {
  const entry = { token, snooze: null, opened: true, at: Date.now() }
  put(scope, taskId, entry)
  let answer = null
  try {
    answer = await postAcknowledge(scope, taskId)
  } catch (error) {
    if (error?.name === 'SupersededError') return
  }
  if (answer?.status !== 'ok') drop(scope, taskId, entry)
  refreshAttention()
}

/**
 * { byTask, woke, needsYou, snoozed, now, snoozedHere, asked, ask(card), answered(), targetOf(card),
 * snooze(target, until, title), wakeCard(card) } for the routed scope.
 * toasts: the page's shared toast and undo (useEditor's undoToast), so a snooze's toast takes a
 * move's place and Z takes back whichever shows. opened: the task id whose dialog is open, which
 * clears its Woke mark once the read says it is woke.
 * byTask: task id → { until, token }. woke: task ids marked Woke. needsYou and snoozed: the header's
 * counts. snoozedHere: changes with each snooze made here. asked: the card id whose snooze menu S
 * asked for; ask(card) asks and says whether the card can be snoozed, answered() once its menu
 * opened. targetOf(card): what the card's clock would snooze, or null.
 * Rerenders while a timed snooze counts down, and reads the feed again as soon as one runs out.
 */
export function useSnoozes({ toasts, opened = null }) {
  const scope = useScope()
  const feed = useAttentionFeed()
  const stored = useValue($pending)
  const snoozedHere = useValue($snoozedHere)
  const asked = useValue($asked)
  const pending = sameScope(stored.scope, scope) ? stored.byTask : NONE
  const [tick, setTick] = useState(0)
  const state = useMemo(() => snoozeState(feed, pending, new Date()), [feed, pending, tick])

  // A read that agrees with this Desktop's own snooze, wake or open (or moved past it) retires it.
  useEffect(() => {
    if (feed) setPending(scope, byTask => settlePending(byTask, feed, Date.now()))
  }, [feed, scope[0], scope[1]])

  // Countdowns move on, and a snooze that runs out goes back to Needs you on a fresh read.
  const counting = state.byTask.size > 0
  useEffect(() => {
    if (!counting) return
    const timer = setInterval(() => setTick(n => n + 1), TICK_MS)
    return () => clearInterval(timer)
  }, [counting])
  const wakeAt = nextWake(state.byTask)
  useEffect(() => {
    if (wakeAt == null) return
    const timer = setTimeout(
      () => {
        setTick(n => n + 1)
        refreshAttention()
      },
      Math.min(Math.max(0, wakeAt - Date.now()) + 250, LONGEST_TIMER)
    )
    return () => clearTimeout(timer)
  }, [wakeAt])

  // Opening a Woke card's dialog (or a card that wakes while its dialog is open) clears its mark.
  // Keyed to the read alone, so a failed clear that puts the mark back here doesn't send it again.
  const openedTask = opened && Array.isArray(feed?.tasks) ? feed.tasks.find(task => task?.task_id === opened) : null
  const wokeToken = openedTask?.required_action && openedTask.snooze?.woke ? openedTask.attention_token : null
  useEffect(() => {
    if (wokeToken) void acknowledge(scope, opened, wokeToken)
  }, [opened, wokeToken])

  const targetOf = card => snoozeTarget(card, feed, state.byTask)
  return {
    ...state,
    now: new Date(),
    snoozedHere,
    asked,
    ask: card => {
      if (!targetOf(card)) return false
      $asked.set(card.id)
      return true
    },
    answered: () => $asked.set(null),
    targetOf,
    snooze: (target, until, title) => snooze(scope, target, until, title, toasts),
    wakeCard: card => {
      const taskId = cardTaskId(card)
      const entry = state.byTask.get(taskId)
      if (entry) void wake(scope, { taskId, token: entry.token }, toasts)
    }
  }
}
