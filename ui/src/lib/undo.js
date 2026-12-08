// Undo on the board (ADR 006): the newest human move, completion included, or snooze (#165), can be
// taken back while its toast shows. One at a time: a newer move or snooze replaces the older one's
// undo, and taking one back offers no undo of its own (no multi-level undo). Pure: no host imports.

/** How long a move's toast shows, and so how long Z can take the move back. */
export const UNDO_MS = 5000

// The human actions a move can take back (api/human-contract.md). Moving the card home picks the
// action (lib/moves.js): a completion goes back through the same reopen as the dialog's Reopen.
const UNDOABLE = new Set(['complete', 'progress', 'reopen'])

/**
 * The way back from a human move this board just saved: `{ cardId, to }`, where `to` is the column
 * the card came from, or null when the board can't take it back. `action` is what the move sent
 * (lib/moves.js) and `result` what the save answered. A repeating reminder's completion comes back
 * only when the save says it can (`undo`, api/human-contract.md): Apple has already put its next
 * date up, and only that exact completion is taken back, so the entry names it (`completion`).
 * Agent moves (delegating, accepting a result) have no undo.
 */
export function undoOf(card, from, action, result = null) {
  if (!card?.id || !from || !UNDOABLE.has(action)) return null
  // Nor is one Hermes has had (stopped, or finished and reopened): its delegation record bars the
  // reopen (api/human.py agent_owned), so the board couldn't take it back.
  if (action === 'complete' && (card.agent || card.finishedBefore)) return null
  if (action === 'complete' && (card.recurring || card.source?.rules?.length)) {
    // `after`: the reminder as that save left it, which the undo names, even if a read came back stale.
    return result?.undo === true && result.operation_id ? { cardId: card.id, to: from, completion: result.operation_id, after: result.current ?? null } : null
  }
  return { cardId: card.id, to: from }
}

/**
 * The page's one undo. `offer(entry)` holds it for `ms` and returns its key; `close(key)` ends it
 * early (its toast went away, or what it would undo was undone another way) and says whether it was
 * still held; `clear()` ends whichever is held (a newer move with no undo took its toast's place);
 * `take()` hands it over once, while it is still open, and null after.
 */
export function createUndo({ now = () => Date.now(), ms = UNDO_MS } = {}) {
  let held = null
  let keys = 0
  return {
    offer(entry) {
      held = { ...entry, key: ++keys, until: now() + ms }
      return held.key
    },
    close(key) {
      if (held?.key !== key) return false
      held = null
      return true
    },
    clear() {
      held = null
    },
    take() {
      const entry = held && now() < held.until ? held : null
      held = null
      return entry
    }
  }
}
