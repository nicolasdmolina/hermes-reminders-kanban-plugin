// Title search (ADR 006): narrows the columns the View arranged to cards whose visible title
// holds the typed text. Page state only: the text is never saved and never sent to the backend.
// Pure: no host imports, so node --test exercises it directly. Contract: ui/src/views/README.md.
import { splitTitle } from './cards.js'

const query = text => (typeof text === 'string' ? text.trim().toLowerCase() : '')

/** True when the text narrows anything: whitespace alone is no search. */
export const isSearching = text => query(text) !== ''

/** Whether a card's title as the board shows it (title label stripped) contains the text, ignoring case. */
export const titleMatches = (card, text) => splitTitle(card?.source?.title).text.toLowerCase().includes(query(text))

/**
 * Narrows each column to the cards whose visible title contains `text`.
 *
 * `groups` are the View's columns in display order (`arrangeBoard(...).groups`). Each returned
 * column carries `hidden`, how many of its cards the search took out. `hiddenAttention` is that
 * count for Needs you: the column keeps its unfiltered count and offers to show them. With no
 * search the columns come back as they were, every `hidden` at 0.
 */
export function searchColumns(groups, text) {
  const searching = isSearching(text)
  const columns = (groups ?? []).map(group => {
    const cards = searching ? group.cards.filter(card => titleMatches(card, text)) : group.cards
    return { ...group, cards, hidden: group.cards.length - cards.length }
  })
  return { groups: columns, hiddenAttention: columns.find(group => group.name === 'Needs you')?.hidden ?? 0 }
}

/**
 * Whether a keydown should move focus to the search box: a bare `/` while focus is not in a text
 * field. Shift is allowed, since some layouts type `/` with it. Takes the event, or any object
 * with its `key`, modifier flags and `target`.
 */
export function focusesSearch(event) {
  if (event?.key !== '/' || event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.defaultPrevented) return false
  const target = event.target
  if (target?.isContentEditable) return false
  return !['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName)
}

// A tooltip opens in the same popper wrapper as a menu, but it is only a label: one showing under
// the pointer must not take `/` away from the search box.
const OVERLAY = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-radix-popper-content-wrapper]:not(:has([role="tooltip"]))'

/** Whether a dialog, menu or popover is open: it keeps the keyboard, so `/` doesn't reach past it. */
export const overlayOpen = doc => Boolean(doc?.querySelector(OVERLAY))
