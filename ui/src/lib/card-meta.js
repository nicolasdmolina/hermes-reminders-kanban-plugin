// What a reminder's tile says about it, read once for the board's card and the list's row, so the
// two layouts never disagree. Pure: no host imports.
import { completedLabel, dueInfo } from './cards.js'
import { doneOccurrenceLabel, occurrenceDateLabel, repeatLabel } from './occurrences.js'

/**
 * `{ done, agent, running, status, due, completed, doneOccurrence }`:
 * - `status`: the agent state to show (lib/placement.js `agentState`, with its queue label), or the
 *   task link's copy, or null.
 * - `due`: `{ text, overdue }` for the due date (an occurrence's own date, else the due date and
 *   the repeat rule), or null.
 * - `completed`, `doneOccurrence`: a done card's completion day and occurrence date, or null.
 * - `waiting`: `{ text, since }` for an agent card in Needs you (lib/waiting.js `waitingOn`): what it
 *   waits on and since when in epoch ms, each null when unknown. Null anywhere else.
 */
export function cardMeta(card, now = new Date()) {
  // A reminder you finished yourself after stopping Hermes is done like any other.
  const done = card.column === 'Done' && Boolean(card.source?.completed || card.agent?.status !== 'stopped')
  const due = dueInfo(card.source?.due, now)
  const repeat = repeatLabel(card)
  const dated = occurrenceDateLabel(card)
  const asks = !done && card.column === 'Needs you' ? card.agent : null
  return {
    done,
    agent: card.owner === 'agent',
    running: !done && card.agent?.tone === 'running' && !card.agent.waiting,
    // A stopped reminder you started yourself is plain work in progress: no "Stopped" beside it.
    status: (card.agent?.status === 'stopped' && (card.column === 'In progress' || done) ? card.linkCopy : (card.agent ?? card.linkCopy)) ?? null,
    due: due || repeat ? { text: dated ?? [due?.near, repeat].filter(Boolean).join(' · '), overdue: Boolean(dated ? card.occurrence.entry.overdue : due?.overdue) } : null,
    completed: completedLabel(card.source?.completedAt, now),
    doneOccurrence: doneOccurrenceLabel(card),
    waiting: asks ? { text: asks.waitingText ?? null, since: asks.waitingSince ?? null } : null
  }
}
