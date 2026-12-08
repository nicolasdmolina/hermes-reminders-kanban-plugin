// Partial result (#155, #173): what Hermes said in a run that ended before finishing is not the
// answer. A display rule over what the dialog already reads, the task's newest attempt and its
// Hermes chat (reminders_kanban/api/task-chat-contract.md). Pure: no host imports.
import { turnsOf } from './turn-fold.js'

// The outcomes the board counts as a failed attempt (chat_preview FAILED). A turn Hermes ended
// when it restarted ("Hermes ended the turn (interrupted).") is one of them. A stop the person
// made is not: the chat already says "You stopped", and Run again is the way on.
const FAILED = new Set(['failed', 'crashed', 'timed_out'])

// Hermes' own failed-turn notice ("Gateway shutting down: …") is not something the agent said.
const output = entry => ((entry.kind === 'assistant' && !entry.failedTurn) || (entry.kind === 'handback' && !entry.ask)) && Boolean(String(entry.text ?? '').trim())
// The chat ends a cut turn with the failed run's reason (error) or Hermes' interrupted marker
// (stopped); foldRows never folds such a turn, so the labeled message stays on screen.
const cut = entry => entry.kind === 'error' || entry.kind === 'stopped'

/**
 * The id of the chat entry to label Partial result, or null.
 * attempts: the task view's attempts, newest first. entries: the chat's entries, oldest first.
 * running: Hermes runs a prompt in the chat now.
 * It is the last thing Hermes said (not a question) after the chat's last prompt, when the task's
 * newest attempt failed and that turn ended cut short.
 */
export function partialResultId(attempts, entries, { running = false } = {}) {
  if (running || !FAILED.has(attempts?.[0]?.outcome)) return null
  const turn = turnsOf(entries).at(-1)
  if (!turn?.entries.some(cut)) return null
  return turn.entries.findLast(output)?.id ?? null
}
