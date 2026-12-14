// The task composer's one lookup (ticket 05): which box a task state gets, what Enter does with
// text and with none, and what the round button is while the box is empty. The popup, the browser
// page and the key handler all read it, so a state's behavior is written once.

/**
 * enter: the action a send carries out (Enter, Cmd/Ctrl+Enter or the round button, with text).
 * Each composer offers its actions under these names and lib/composer-keys.js pressKey calls the
 * one the mode on screen names, so this column is what runs, in every box.
 * empty: what Enter does with an empty box (null: nothing).
 * idle: the round button with an empty box ('stop' only where a Stop is on offer, else the arrow).
 * send: the arrow's label, in the host's words where the host has them (lib/host-copy.js).
 * beside: the button left of the round one while there is text and a turn runs ('steer': the
 * typed words go into that turn; null: none).
 * busy: what the round button does while a turn runs and the box holds words that turn could
 * take ('redirect': Desktop's default busy send, "Redirect the current run", ticket 09; null: it
 * does what `enter` does). Enter and Cmd/Ctrl+Enter still do `enter`, so the click is the only
 * way in, and a Queue button sits beside it. 'queue' here keeps the arrow queueing.
 */
export const COMPOSER_MODES = {
  working: { placeholder: 'Message Hermes', label: 'Message Hermes', enter: 'queue', empty: 'steer', idle: 'stop', send: 'queueMessage', beside: 'steer', busy: 'redirect' },
  // The box holds a waiting row's text. Escape cancels.
  editing: { placeholder: 'Message Hermes', label: 'Edit message', enter: 'save', empty: null, idle: 'send', send: 'save', beside: null, busy: null },
  question: { placeholder: 'Reply to Hermes', label: 'Your reply', enter: 'reply', empty: null, idle: 'send', send: 'send', beside: null, busy: null },
  result: { placeholder: 'Ask for changes', label: 'What should change', enter: 'changes', empty: null, idle: 'send', send: 'send', beside: null, busy: null }
}

// A slash command, as Desktop tells one (@hermes/shared SLASH_COMMAND_RE). Desktop never steers
// or redirects one: it is queued, and the backend does the same (typed.SLASH).
const SLASH_COMMAND = /^\/[^\s/]*(?:\s|$)/

/** Words a running turn could take, as Desktop's isSteerableText says: some text, and no slash command. */
export function steerableText(text) {
  const trimmed = String(text ?? '').trim()
  return trimmed !== '' && !SLASH_COMMAND.test(trimmed)
}

/**
 * The mode for a task as it is now, or null for no box (not started yet, stopped, failed, done,
 * paused, held on its reminder, an older occurrence).
 * input: the task's reply mode ('reply' | 'review' | null, lib/task-link.js inputMode). say: the
 * server offers a message into the chat, which it does only for a task working in its chat.
 * editing: a waiting row is open in the box.
 * Every state the backend can answer is listed in test/fixtures/link-states.json, with the box it
 * gets. A task Hermes has not started has none: typing before Hermes starts is not built (#254).
 */
export function composerMode({ input = null, say = false, editing = false } = {}) {
  if (input === 'reply') return 'question'
  if (input === 'review') return 'result'
  if (!say) return null
  return editing ? 'editing' : 'working'
}

/**
 * The round button now: 'stop' only with an empty box, in a mode that says so, where Stop is
 * offered. 'redirect' while a turn runs (running: the chat read names it) and the box holds words
 * it could take (steerable), in a mode whose row says so, unless that turn waits on the person
 * (blocked: an approval, a question or a viewer request Hermes holds it for), when Desktop
 * queues typed words (busy-submit-state.ts). Otherwise 'send', which does `enter`.
 */
export function roundButton(mode, { empty = true, canStop = false, running = false, steerable = false, blocked = false } = {}) {
  const row = COMPOSER_MODES[mode]
  if (empty) return canStop && row?.idle === 'stop' ? 'stop' : 'send'
  return row?.busy === 'redirect' && Boolean(running) && steerable && !blocked ? 'redirect' : 'send'
}

/** Desktop's Queue button, left of the round one: only while the round button does something
 *  other than queue with the words typed (Redirect). */
export const queueButton = round => round === 'redirect'

/** The Steer button, as the regular chat shows it: while a turn runs (running), with words it
 *  could take in the box (never a slash command), in a mode whose row offers it. Never while a
 *  waiting row is open in the box, or while the turn waits on the person (blocked). */
export function steerButton(mode, { empty = true, running = false, steerable = true, blocked = false } = {}) {
  return COMPOSER_MODES[mode]?.beside === 'steer' && !empty && Boolean(running) && steerable && !blocked
}
