// Quick replies (#155, #171): the answers Hermes offers with a question (its Choices), shown as a
// numbered picker like the question picker in T3 Code and Claude Code. A pick is sent at once as an
// ordinary reply; the last row, "Type your own", opens the reply box.

const FEWEST = 2
const MOST = 6

/** The choices offered with the question on screen, from its GET /attention entry; null when it
 *  offers none (or anything the picker can't show), so the reply box shows as before. */
export function offeredChoices(entry) {
  const attention = entry?.attention
  const choices = attention?.kind === 'question' ? attention.payload?.choices : null
  if (!Array.isArray(choices) || choices.length < FEWEST || choices.length > MOST) return null
  if (!choices.every(choice => typeof choice === 'string' && choice.trim())) return null
  return choices
}

/**
 * The picker on screen.
 * choices: offeredChoices(). typing: "Type your own" was chosen. draft: the reply box's saved text.
 * attached: the reply box holds files, so it stays open with them.
 * replay: the text of a submission for this question whose answer never arrived (it can only be
 * sent again exactly, under the same key). picked: the choice last picked for this question.
 * sending: a send is in flight. sent: the pick went through. failed: the last send failed.
 * ready: replies can be sent for this question now.
 * Returns null for a question without choices; otherwise each row (number, text, picked, enabled,
 * retry) and the "Type your own" row (number, open: the reply box shows in its place, enabled).
 */
export function quickPicker({ choices, typing = false, draft = '', attached = false, replay = null, picked = null, sending = false, sent = false, failed = false, ready = true }) {
  if (!choices) return null
  const chosen = replay ?? picked
  const typedReplay = replay != null && !choices.includes(replay)
  const still = ready && !sending && !sent
  const rows = choices.map((text, index) => {
    const mine = text === chosen
    return {
      number: index + 1,
      text,
      picked: mine,
      // An unanswered pick can only be sent again as it was: no other row may take its key.
      enabled: still && (replay == null || mine),
      retry: mine && still && (replay != null || failed)
    }
  })
  const open = typing || Boolean(String(draft ?? '').trim()) || attached || typedReplay
  return { rows, own: { number: choices.length + 1, open, enabled: still && (replay == null || typedReplay) } }
}

/**
 * What a key press in the task's dialog does to the picker: { pick: index } sends that row,
 * { own: true } opens "Type your own", null does nothing. Only a row's own number counts, and
 * never while typing in a field or with a modifier held: Enter alone picks nothing.
 */
export function quickKey(picker, { key, typing = false, modified = false, repeat = false }) {
  if (!picker || typing || modified || repeat || !/^[1-9]$/.test(key ?? '')) return null
  const number = Number(key)
  const row = picker.rows.find(entry => entry.number === number)
  if (row) return row.enabled ? { pick: number - 1 } : null
  return number === picker.own.number && picker.own.enabled ? { own: true } : null
}
