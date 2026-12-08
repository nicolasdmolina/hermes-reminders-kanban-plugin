// Spotlight (ticket 170): one selected list's cards stay as they are and every other card dims.
// It is transient page state, never saved, and changes no count, filter, attention or order.

/**
 * The spotlit list id after `action`, or null.
 *   { type: 'toggle', listId, lists }  a list clicked in the header: spotlight it, or clear it if it was on
 *   { type: 'clear' }                  Esc
 *   { type: 'lists', lists }           the selected lists changed
 * `lists` is the board's selected list ids. A spotlight needs two of them, one being its own.
 */
export function spotlight(current, action) {
  const kept = id => (id != null && (action.lists?.length ?? 0) > 1 && action.lists.includes(id) ? id : null)
  switch (action.type) {
    case 'toggle':
      return action.listId === current ? null : kept(action.listId)
    case 'clear':
      return null
    case 'lists':
      return kept(current)
    default:
      return current
  }
}

/** Whether `card` dims under the spotlight on `listId`: every card outside that list does. */
export function dimmed(card, listId) {
  return listId != null && card?.source?.calendarId !== listId
}
