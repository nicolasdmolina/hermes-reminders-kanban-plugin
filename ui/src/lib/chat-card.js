// The live card a task's Hermes chat shows above its composer (#175): which task the chat is,
// its state in the board's own words, and its list. Pure: no host imports. Contracts:
// reminders_kanban/api/chat-card-contract.md (the match), attention-contract.md (the state).

import { LIST_NEUTRAL, listColorToken } from '../theme/list-color.js'
import { sourceIdOf, taskTitle } from './attention.js'
import { splitTitle } from './cards.js'
import { agentState } from './placement.js'

/**
 * The card for the open chat, or null for a chat that is no task's, or whose task the feed no
 * longer lists. match: GET /chat-task's answer. feed: GET /attention. setup: GET /setup, the
 * saved lists and cards (no Reminders read). occurrences: GET /occurrences, whose rows name the
 * reminder a repeating reminder's occurrence came from.
 * Returns { taskId, occurrenceId, title, agent, list }, where title is the board card's title,
 * agent is placement.js agentState (the card's label and dot tone on the board) and list is
 * { name, dot } or null.
 */
export function chatCard(match, feed, setup = null, occurrences = null) {
  const taskId = match?.task_id
  if (!taskId || feed?.status !== 'ok') return null
  const task = (feed.tasks ?? []).find(entry => entry.task_id === taskId)
  if (!task) return null
  const limits = Array.isArray(match.queue) ? { queue: match.queue } : null
  const source = sourceOf(task, setup, occurrences)
  return {
    taskId,
    occurrenceId: task.occurrence_id ?? null,
    title: splitTitle(String(source?.title ?? '').trim() || taskTitle(task)).text,
    agent: agentState({ ...task, status: task.state }, limits, task),
    list: listOf(source, setup)
  }
}

// The reminder the task came from. An occurrence's guard has only its state; its /occurrences row
// keeps the reminder as that occurrence was claimed, since Apple gives the next occurrence the
// same id. While the reminder is still that occurrence (same id, same due date), the same read's
// `current` reminder stands in, so a rename reads as its card. A one-off reads as the board last
// saved it, so a renamed reminder reads as its card.
function sourceOf(task, setup, occurrences) {
  const read = occurrences?.status === 'ok' ? occurrences : null
  const row = (Array.isArray(read?.tasks) ? read.tasks : []).find(entry => entry.task_id === task.task_id)
  if (row) {
    const claimed = row.source ?? row.expected ?? null
    const live = claimed?.due && Array.isArray(read.current) ? read.current.find(entry => entry.id === claimed.id && dueKey(entry.due) === dueKey(claimed.due)) : null
    return live ?? claimed
  }
  const id = sourceIdOf(task)
  const card = id ? (setup?.cards ?? []).find(entry => entry.source?.id === id) : null
  return card?.source ?? task.guard?.source ?? null
}

// A due date as Reminders sends it (date parts, a fresh object in every read), compared by value.
const dueKey = due => (due && typeof due === 'object' ? JSON.stringify(Object.keys(due).sort().map(key => [key, due[key]])) : due)

function listOf(source, setup) {
  if (!source?.calendarId) return null
  const list = (setup?.lists ?? []).find(entry => entry.id === source.calendarId)
  const name = list?.title ?? source.calendarTitle
  if (!name) return null
  return { name, dot: list ? listColorToken(list.color) : LIST_NEUTRAL }
}
