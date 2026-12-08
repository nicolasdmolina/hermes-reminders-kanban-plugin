// Focus that fell to the page when the control holding it went away (a notice answered, a
// screen swapped out) goes to the first control still there, instead of staying lost.

/** Focuses the first enabled match (an element or a selector) when nothing has focus; true if it moved. */
export function refocus(doc, targets) {
  const active = doc.activeElement
  if (active && active !== doc.body && active.isConnected) return false
  for (const entry of targets) {
    const target = typeof entry === 'string' ? doc.querySelector(entry) : entry
    if (target?.isConnected && !target.disabled) {
      target.focus({ preventScroll: true })
      if (doc.activeElement === target) return true
    }
  }
  return false
}

// A board notice's own next step while it is there (Check again, Try again), then the header's
// Refresh, then the lists button, then the first card or list row.
export const BOARD_FOCUS = [
  '.rk-page .rk-notice-actions button:last-child',
  '.rk-page button[aria-label="Refresh"]',
  '.rk-page .rk-lists-trigger',
  '.rk-page [data-rk-card]'
]

/**
 * Whether a closing dialog should hand focus back: only while focus is still inside it or lost.
 * Radix can report the close late (after a later render), when a control focused since must keep it.
 */
export function focusLeftBehind(event, doc) {
  const active = doc.activeElement
  return !active || active === doc.body || !active.isConnected || Boolean(event.target?.contains?.(active))
}

/**
 * Where focus goes when a card's dialog closes: the card; else its row in the Snoozed group, which
 * opened the dialog; else, for a card in a folded column or collapsed section (a result accepted
 * in the dialog), its rail or header; else the first card. A card the dialog just snoozed
 * (`snoozed`) has focus follow it to the Snoozed group, as its clock does.
 */
export function dialogReturn(doc, { card, column, snoozed = false }) {
  const named = (selector, attribute, value) => (value ? [...doc.querySelectorAll(selector)].find(element => element.getAttribute(attribute) === value) : null)
  const group = column === 'Needs you' ? doc.querySelector('.rk-snoozed-toggle') : null
  return (
    named('[data-card-id]', 'data-card-id', card) ??
    (snoozed ? group : named('.rk-snoozed-title', 'data-snoozed-id', card)) ??
    named('[data-rk-column]', 'data-rk-column', column)?.querySelector('[data-rk-rail]') ??
    group ??
    doc.querySelector('[data-rk-card]')
  )
}

/** The board's one card Tab stop (or the list's row Tab stop): the card focus was last on, else
 *  the first card. Only cards with a tile or row count; a folded column's cards have none. */
export function boardTabStop(groups, lastFocused, folded = () => false) {
  const shown = groups.flatMap(group => (folded(group.name) ? [] : group.cards))
  return shown.some(card => card.id === lastFocused) ? lastFocused : shown[0]?.id
}

/** What focus is on in the board or the list, as what it stands for there: a reminder, else its
 *  column (a folded rail, a section header, Show all). Null outside the board and the list. */
export function layoutStop(element) {
  const column = element?.closest?.('[data-rk-column]')?.getAttribute('data-rk-column')
  return column ? { card: element.closest('[data-rk-card]')?.getAttribute('data-card-id') ?? null, column } : null
}

/** Where a stop lands once the other layout is on the page: the same reminder, else what stands for
 *  its column there (the folded rail or the collapsed section's header), else the page itself. */
export function layoutLanding(page, stop) {
  const named = (selector, attribute, value) => [...page.querySelectorAll(selector)].find(element => element.getAttribute(attribute) === value)
  const column = named('[data-rk-column]', 'data-rk-column', stop.column)
  return [stop.card && named('[data-rk-card]', 'data-card-id', stop.card), column?.querySelector('[data-rk-rail]'), column?.querySelector('.rk-list-head'), page].filter(Boolean)
}
