// Removable filters (ticket 161): one chip per filter the View has on, read from the same view
// state the View control edits, plus one for the title search. Sort only orders cards, so it never
// makes a chip: a chip means some cards are hidden. The Done window is its own toggle in Done's
// header, so it gets no chip either.
// Pure: no host imports, so node --test exercises it directly. Contract: ui/src/views/README.md.
import { isSearching } from './search.js'
import { DEFAULT_VIEW, OWNERS, REPEATS } from './views.js'

const optionLabel = (options, id) => options.find(option => option.id === id)?.label ?? id

/** A narrowed list selection, named: one or two lists by name, more than two by count. */
function listsLabel(listIds, lists) {
  const names = (lists ?? []).filter(list => listIds.includes(list.id)).map(list => list.title)
  if (names.length === 0) return 'Lists: None'
  if (names.length === 1) return `List: ${names[0]}`
  if (names.length === 2) return `Lists: ${names.join(', ')}`
  return `Lists: ${names.length}`
}

/**
 * The chips for this view and search, in the View panel's order, search last.
 * `lists` are the integrated lists as `{ id, title }`. Each chip is `{ id, label, remove }`:
 * `remove` is its remove button's accessible name.
 */
export function filterChips(view, lists, searchText) {
  const chips = []
  if (view.owner !== DEFAULT_VIEW.owner) chips.push({ id: 'owner', label: `Owner: ${optionLabel(OWNERS, view.owner)}`, remove: 'Remove the Owner filter' })
  if (view.repeats !== DEFAULT_VIEW.repeats) chips.push({ id: 'repeats', label: `Repeats: ${optionLabel(REPEATS, view.repeats)}`, remove: 'Remove the Repeats filter' })
  if (view.listIds != null) chips.push({ id: 'lists', label: listsLabel(view.listIds, lists), remove: 'Remove the Lists filter' })
  if (isSearching(searchText)) chips.push({ id: 'search', label: `Search: ${searchText.trim()}`, remove: 'Clear the search' })
  return chips
}

/** Clear all is worth a button only once there is more than one chip to clear. */
export const showsClearAll = chips => chips.length > 1

const FIELDS = { owner: 'owner', repeats: 'repeats', lists: 'listIds' }

/** The view with one chip's filter back at its default. The search chip leaves the view alone. */
export function removeFilter(view, id) {
  const field = FIELDS[id]
  return field ? { ...view, [field]: DEFAULT_VIEW[field] } : view
}

/** Every filter back at its default. Sort and the Done window stay as they are. */
export const clearFilters = view => ({ ...view, owner: DEFAULT_VIEW.owner, repeats: DEFAULT_VIEW.repeats, listIds: DEFAULT_VIEW.listIds })
