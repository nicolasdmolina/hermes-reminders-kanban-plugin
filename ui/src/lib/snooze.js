// Snooze: hiding a Needs you card's attention until a time (CONTEXT.md). The backend keeps the
// snoozes and derives them on every feed read (reminders_kanban/api/attention-contract.md,
// "Snooze"); this file is the client's arithmetic over that read: the menu's presets, the
// countdown, which tasks are snoozed, the header's counts and where snoozed cards sit.
// Pure: no host imports.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const ok = feed => feed?.status === 'ok' && Array.isArray(feed.tasks)

/**
 * The snooze menu at `now`, in the viewer's local time: [{ id, label, until }] soonest first, then
 * Indefinitely (until null). A preset already past is left out, and one within a minute of a preset
 * listed before it collapses into that one (on a Sunday, Next week is Tomorrow).
 */
export function snoozePresets(now) {
  const at = (days, hour) => {
    const date = new Date(now)
    date.setDate(date.getDate() + days)
    date.setHours(hour, 0, 0, 0)
    return date
  }
  const toMonday = (8 - now.getDay()) % 7 || 7
  const candidates = [
    { id: 'hour', label: 'In 1 hour', until: new Date(+now + HOUR) },
    { id: 'three-hours', label: 'In 3 hours', until: new Date(+now + 3 * HOUR) },
    { id: 'evening', label: 'This evening', until: at(0, 18) },
    { id: 'tomorrow', label: 'Tomorrow', until: at(1, 9) },
    { id: 'next-week', label: 'Next week', until: at(toMonday, 9) }
  ]
  const kept = []
  for (const preset of candidates) {
    if (preset.until <= now || kept.some(other => Math.abs(other.until - preset.until) < MINUTE)) continue
    kept.push(preset)
  }
  return [...kept.sort((a, b) => a.until - b.until), { id: 'indefinitely', label: 'Indefinitely', until: null }]
}

const pad = value => String(value).padStart(2, '0')

/** A time as a datetime-local field holds it, in local time to the minute: 2026-12-02T18:00. */
export function localInput(date) {
  const at = new Date(date)
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`
}

/** Custom…'s field when it opens: the first whole hour at least half an hour away that the field
 *  can name (while the clock turns back, a time that reads twice means its first pass while that is
 *  still ahead). */
export function customStart(now) {
  const from = Math.ceil((+now + 30 * MINUTE) / MINUTE) * MINUTE
  for (let at = from; at < from + DAY; at += MINUTE) {
    const label = localInput(at)
    if (label.endsWith(':00') && +customUntil(label, now).until === at) return label
  }
  return localInput(from)
}

// The same wall-clock time once the clock has turned back (it reads the same twice), else null.
// Date reads such a time as its first pass.
function secondPass(date) {
  const later = new Date(+date + (new Date(+date + 3 * HOUR).getTimezoneOffset() - date.getTimezoneOffset()) * MINUTE)
  return later > date && localInput(later) === localInput(date) ? later : null
}

/**
 * What Custom… snoozes until: { until } (a Date) for a time still ahead of `now`, else { error }
 * with the field's words. value: the datetime-local field's value, local time. In the hour the clock
 * turns back, a time that reads twice means the one still ahead.
 */
export function customUntil(value, now) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value ?? '')
  if (!parts) return { error: 'Pick a date and time first.' }
  const [year, month, day, hour, minute, second] = parts.slice(1).map(part => Number(part ?? 0))
  let until = new Date(year, month - 1, day, hour, minute, second)
  if (until.getMonth() !== month - 1 || until.getDate() !== day) return { error: 'Pick a date and time first.' }
  if (until <= now) until = secondPass(until) ?? until
  if (until <= now) return { error: 'Pick a time in the future.' }
  return { until }
}

/** When a snooze ends, as a menu row or toast shows it: the time today, else the weekday and time
 *  within the week, else the date and time. */
export function wakeLabel(until, now, locale = undefined) {
  const date = new Date(until)
  const time = date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' })
  if (date.toDateString() === now.toDateString()) return time
  const day = date - now < 6 * DAY ? { weekday: 'short' } : { month: 'short', day: 'numeric' }
  return `${date.toLocaleDateString(locale, day)} ${time}`
}

/** Time left on a snooze, as its row shows it: 45m, 3h, 2d, or ∞ for indefinitely. */
export function countdown(until, now) {
  if (until == null) return '∞'
  const minutes = Math.max(1, Math.round((new Date(until) - now) / MINUTE))
  if (minutes < 60) return `${minutes}m`
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)}h`
  return `${Math.round(minutes / (24 * 60))}d`
}

/**
 * Which tasks are snoozed or woke now, and the header's counts: { byTask, woke, needsYou, snoozed }.
 * byTask maps task id to { until, token }; woke is the set of task ids whose snooze ended by itself
 * (Woke in CONTEXT.md) and whose dialog nobody has opened since. feed: GET /attention. pending:
 * this client's own snoozes, wakes and opens the feed hasn't caught up with, by task id, as
 * { token, snooze, opened } (snooze null for a wake or an open); one made for an older token no
 * longer applies. An open only takes the Woke mark away: a snooze still running in the read (another
 * Desktop's, made since) stands. A snooze whose time has passed here is back in Needs you at once, and Woke once a read
 * says so (this Mac's clock may run ahead of the backend's). needsYou is
 * the backend's unfiltered needs_you_count moved by what this client knows that the read doesn't
 * yet.
 */
export function snoozeState(feed, pending, now) {
  const byTask = new Map()
  const woke = new Set()
  if (!ok(feed)) return { byTask, woke, needsYou: 0, snoozed: 0 }
  let needsYou = Number.isInteger(feed.needs_you_count) ? feed.needs_you_count : 0
  for (const task of feed.tasks) {
    const token = task?.attention_token
    const counted = Boolean(task?.required_action && task.snooze && !task.snooze.woke)
    let snooze = null
    if (token && task.required_action) {
      const own = pending?.get(task.task_id)
      const mine = own?.token === token ? own : null
      const chosen = !mine ? task.snooze : mine.opened ? (task.snooze?.woke ? null : task.snooze) : mine.snooze
      if (chosen && !chosen.woke && (chosen.until == null || new Date(chosen.until) > now)) snooze = chosen
      else if (chosen?.woke) woke.add(task.task_id)
    }
    if (snooze) byTask.set(task.task_id, { until: snooze.until ?? null, token })
    if (counted && !snooze) needsYou += 1
    if (!counted && snooze) needsYou -= 1
  }
  return { byTask, woke, needsYou: Math.max(0, needsYou), snoozed: byTask.size }
}

// The backend keeps whole seconds; null until is indefinitely, which is not the same as no snooze.
const sameSnooze = (a, b) => {
  const key = snooze => (!snooze ? 'none' : snooze.until == null ? 'indefinitely' : Math.floor(new Date(snooze.until) / 1000))
  return key(a) === key(b)
}

/** This client's pending snoozes, wakes and opens that a read has not yet agreed with (and are
 *  younger than `maxAge` ms). The rest are dropped, so a later change from another Desktop shows. An
 *  open is agreed once the read no longer marks the task Woke. */
export function settlePending(pending, feed, now, maxAge = 30_000) {
  if (!pending?.size || !ok(feed)) return pending
  const tasks = new Map(feed.tasks.map(task => [task.task_id, task]))
  const kept = new Map()
  for (const [taskId, own] of pending) {
    const task = tasks.get(taskId)
    const agreed = !task || task.attention_token !== own.token || (own.opened ? !task.snooze?.woke : sameSnooze(task.snooze, own.snooze))
    if (!agreed && now - own.at < maxAge) kept.set(taskId, own)
  }
  return kept.size === pending.size ? pending : kept
}

/** When the soonest timed snooze ends, in milliseconds since the epoch, or null when none is timed. */
export function nextWake(byTask) {
  const times = [...byTask.values()].filter(entry => entry.until != null).map(entry => +new Date(entry.until))
  return times.length ? Math.min(...times) : null
}

/** The header chip's words: "2 need you · 1 snoozed", "1 needs you", "1 snoozed", or "". */
export function attentionLabel(needsYou, snoozed) {
  const parts = []
  if (needsYou) parts.push(`${needsYou} need${needsYou === 1 ? 's' : ''} you`)
  if (snoozed) parts.push(`${snoozed} snoozed`)
  return parts.join(' · ')
}

/** The task this Hermes runs for a board card (never the Other Mac's): its task id, or null. */
export const cardTaskId = card => (card?.owner === 'agent' && !card.elsewhere ? (card.agent?.row?.task_id ?? null) : null)

/** What snoozing this card would snooze: { taskId, token } for a Needs you card whose task waits on
 *  you in this read and isn't snoozed already, else null. byTask: snoozeState's. */
export function snoozeTarget(card, feed, byTask) {
  const taskId = card?.column === 'Needs you' ? cardTaskId(card) : null
  if (!taskId || !ok(feed) || byTask?.has(taskId)) return null
  const task = feed.tasks.find(entry => entry?.task_id === taskId)
  return task?.required_action && task.attention_token ? { taskId, token: task.attention_token } : null
}

/**
 * Needs you without its snoozed cards, which wait in their own group at its foot.
 * groups: the View's columns as [{ name, cards }], before the title search. needsYou: the view's { total, hidden } (null
 * without a view answer). cards: every card on the board, shown or hidden by the view.
 * snoozedOf(card): its snooze { until } or null.
 * Returns { groups, snoozed: [{ card, until }] (soonest first, indefinite last), needsYou }, with
 * Needs you's total and hidden count less every snoozed card, shown or hidden.
 */
export function splitSnoozed(groups, needsYou, cards, snoozedOf) {
  const snoozed = []
  const shown = new Set()
  const next = groups.map(group => {
    if (group.name !== 'Needs you') return group
    const awake = []
    for (const card of group.cards) {
      shown.add(card.id)
      const snooze = snoozedOf(card)
      if (snooze) snoozed.push({ card, until: snooze.until ?? null })
      else awake.push(card)
    }
    return awake.length === group.cards.length ? group : { ...group, cards: awake }
  })
  const hiddenSnoozed = (cards ?? []).filter(card => card.column === 'Needs you' && !shown.has(card.id) && snoozedOf(card)).length
  if (!snoozed.length && !hiddenSnoozed) return { groups, snoozed, needsYou }
  const order = entry => (entry.until == null ? Infinity : +new Date(entry.until))
  snoozed.sort((a, b) => order(a) - order(b))
  const counts = needsYou && {
    ...needsYou,
    total: Math.max(0, needsYou.total - snoozed.length - hiddenSnoozed),
    hidden: Math.max(0, needsYou.hidden - hiddenSnoozed)
  }
  return { groups: next, snoozed, needsYou: counts }
}

/**
 * What a POST /attention/snooze answer means for the person: null when it worked, else the toast's
 * words. A token that moved on (a new question, result or failure since the read) is not snoozed.
 */
export function snoozeRefusal(answer) {
  if (answer?.status === 'ok') return null
  if (answer?.status === 'conflict' && answer.reason === 'attention_changed') return 'This task changed, so it needs you again.'
  if (answer?.reason === 'snooze_in_past') return 'That time has already passed.'
  return "Couldn't snooze this task. Try again."
}

/**
 * Runs `send()` once every request queued before it under `key` has settled, and returns its
 * answer. queues: a Map kept by the caller. A task's snoozes and wakes reach the backend in the
 * order they were made, so a slow Wake can't land after the snooze that followed it and clear it.
 */
export function inTurn(queues, key, send) {
  const turn = (queues.get(key) ?? Promise.resolve()).then(send)
  const settled = turn.then(() => {}, () => {})
  queues.set(key, settled)
  void settled.then(() => queues.get(key) === settled && queues.delete(key))
  return turn
}
