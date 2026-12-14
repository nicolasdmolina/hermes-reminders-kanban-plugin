// What a key press in the task composer does (ticket 05): the regular Hermes chat composer's set
// (apps/desktop/src/app/chat/composer/index.tsx), read as one pure decision so it is tested without
// a browser. ChatSay.jsx carries the answer out.
import { COMPOSER_MODES } from './composer-mode.js'

/**
 * The action for a key press, or null to leave the key to the box (a new line, the caret).
 * - { do: 'submit' }: Enter, or Cmd/Ctrl+Enter, with text, or with files or pictures in the box.
 * - { do: 'steer', row }: Enter on an empty box while Hermes works, for the first waiting row
 *   Hermes would take into the running turn.
 * - { do: 'edit', row }: Up on an empty box opens the newest waiting row; Up and Down walk the
 *   rows while the one in the box is unchanged.
 * - { do: 'recall', index }: with no waiting rows, Up and Down walk the messages sent earlier
 *   (index into `history`, null: back to the empty box).
 * - { do: 'cancel' }: Down past the newest row ends an edit.
 * - { do: 'nothing' }: the key is taken and does nothing (Enter on an empty box, or Enter still
 *   held down from the press before).
 *
 * Words typed while Hermes works (ticket 06): Enter and Cmd/Ctrl+Enter both queue them, as the
 * round button does, and the Steer button beside it (ChatSay.jsx) has no key. The host steers a
 * typed draft on Enter and queues it on Cmd/Ctrl+Enter; here a steered result has to be retried
 * (docs/adr/004-real-agent-chats.md), so steering typed words is always its own press.
 *
 * event: the key event ({ key, shiftKey, altKey, metaKey, ctrlKey, repeat, keyCode, nativeEvent }).
 * mode: the composer mode. text: the box. rows: what waits, oldest first ({ id, text, can }).
 * editing: the row open in the box ({ id, text }) or null. history: the person's earlier messages,
 * oldest first. browsing: the index of the one in the box, or null. coarse: a touch keyboard, where
 * Return adds a line (it has no Shift+Return) and the button sends. attached: the draft has files
 * or pictures (ticket 07): it sends without words, and the arrows never replace it.
 */
export function keyAction(event, { mode, text = '', rows = [], editing = null, history = [], browsing = null, coarse = false, attached = false } = {}) {
  // Enter that confirms an IME composition is never a send, and its arrows pick a candidate.
  if (event.nativeEvent?.isComposing || event.isComposing || event.keyCode === 229) return null
  // Escape is never the box's own: the composer has one handler for it (ChatSay.jsx onEscape),
  // asked after the layers above (lib/keeps-escape.js).
  if (event.key === 'Escape') return null
  const chord = Boolean(event.metaKey || event.ctrlKey)
  if (event.key === 'Enter') {
    if (event.shiftKey || event.altKey || (coarse && !chord)) return null
    // A key held down is one press. Its repeats find the box the first press just emptied, and
    // would steer a message that waits.
    if (event.repeat) return { do: 'nothing' }
    if (text.trim() || (attached && !editing)) return { do: 'submit' }
    const first = !chord && COMPOSER_MODES[mode]?.empty === 'steer' ? rows.find(row => row.can.includes('steer')) : null
    return first ? { do: 'steer', row: first } : { do: 'nothing' }
  }
  if ((event.key !== 'ArrowUp' && event.key !== 'ArrowDown') || event.shiftKey || event.altKey || chord) return null
  const up = event.key === 'ArrowUp'
  if (editing) {
    // Once the text was changed, the arrows move the caret through it.
    if (text !== editing.text) return null
    const editable = rows.filter(row => row.can.includes('edit'))
    const at = editable.findIndex(row => row.id === editing.id)
    if (at === -1) return null
    if (up) return at > 0 ? { do: 'edit', row: editable[at - 1] } : { do: 'nothing' }
    return at < editable.length - 1 ? { do: 'edit', row: editable[at + 1] } : { do: 'cancel' }
  }
  if (browsing !== null && text === history[browsing]) {
    if (up) return browsing > 0 ? { do: 'recall', index: browsing - 1 } : { do: 'nothing' }
    return { do: 'recall', index: browsing < history.length - 1 ? browsing + 1 : null }
  }
  // A typed draft is never replaced, nor one with files.
  if (!up || text !== '' || attached || !COMPOSER_MODES[mode] || mode === 'question' || mode === 'result') return null
  const editable = rows.filter(row => row.can.includes('edit'))
  if (editable.length) return { do: 'edit', row: editable.at(-1) }
  return history.length ? { do: 'recall', index: history.length - 1 } : null
}

/**
 * Carries a key press out, for every composer: the decision above, then the action it names.
 * Returns whether the key was taken (the box does not get it).
 * A submit is the action the mode's row names under `enter` in the table (lib/composer-mode.js):
 * hold, queue, save, reply or changes. The other decisions go by their own names (steer, edit,
 * cancel, recall) with the decision as their argument. actions: what this composer can do, by
 * those names. It must have the one its modes name, so a mode added to the table without its
 * action fails loudly, never as a dead key.
 * state: keyAction's second argument.
 */
export function pressKey(event, state, actions) {
  const action = keyAction(event, state)
  if (!action) return false
  event.preventDefault()
  if (action.do === 'submit') actions[COMPOSER_MODES[state.mode].enter]()
  else if (action.do !== 'nothing') actions[action.do](action)
  return true
}

/**
 * The messages this person sent in the task's chat, oldest first, for Up to bring back: the
 * chat's own prompts ({ kind: 'user', text }), one after another never twice. The first prompt of
 * a chat shown whole is the reminder itself, not something typed, so it is left out. limit: the
 * longest text the box takes.
 */
export function sentBefore(chat, limit = Infinity) {
  const said = (chat?.entries ?? []).filter(entry => entry.kind === 'user' && typeof entry.text === 'string' && entry.text.trim())
  return (chat?.truncated ? said : said.slice(1))
    .map(entry => entry.text)
    .filter((text, at, all) => text.length <= limit && text !== all[at - 1])
}
