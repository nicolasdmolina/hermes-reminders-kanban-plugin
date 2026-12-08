// Snoozing a Needs you task's attention (reminders_kanban/api/attention-contract.md, "Snooze").
// Display only: it never writes the reminder, and repeating it is safe.
import { request } from './client.js'

/** POST /attention/snooze. body: { task_id, token, until } (until null for indefinitely) or
 *  { task_id, token, clear: true }. */
export const postSnooze = (scope, body) => request(scope, '/attention/snooze', { method: 'POST', body })

/** POST /attention/snooze/acknowledge { task_id }: the task's dialog was opened, so its Woke mark
 *  goes for every Desktop. Safe to repeat. */
export const postAcknowledge = (scope, taskId) => request(scope, '/attention/snooze/acknowledge', { method: 'POST', body: { task_id: taskId } })
