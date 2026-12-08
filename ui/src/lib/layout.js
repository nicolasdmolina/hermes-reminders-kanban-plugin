// Board or list (ADR 006): two layouts of the same arranged columns. The page shows one; which one
// is decided here and nowhere else. Pure: no host imports, so node --test exercises it directly.
import { COLUMNS } from './cards.js'

export const LAYOUT_OPTIONS = Object.freeze([
  { id: 'board', label: 'Board' },
  { id: 'list', label: 'List' }
])

export const LAYOUTS = Object.freeze(LAYOUT_OPTIONS.map(option => option.id))

export const isLayout = value => LAYOUTS.includes(value)

// The page is wide or narrow, and each width keeps its own pick: a wide page shows the board and a
// narrow one the list until the switch is used at that width. Crossing the breakpoint shows the
// other width's pick, so the board comes back by itself when the page widens.
export const WIDTHS = Object.freeze(['wide', 'narrow'])

export const isWidth = value => WIDTHS.includes(value)

export const DEFAULT_LAYOUTS = Object.freeze({ wide: 'board', narrow: 'list' })

// The board's columns at their narrowest, in rem as the host scales its base size (board.css). At
// 11.5rem a 1280px window with Hermes's sidebar docked still shows the board, either way it is resized.
export const BOARD_LANE = 11.5
export const BOARD_GAP = 0.5
export const BOARD_INSET = 1.25

// A page narrower than every column at its narrowest is narrow: the wide board would cut a column
// off. Done folded or not, so folding never swaps the layout. A narrow page that keeps the board
// shows as many whole columns as fit and snaps between them (board.css).
export const NARROW_WIDTH = COLUMNS.length * BOARD_LANE + (COLUMNS.length - 1) * BOARD_GAP + 2 * BOARD_INSET

// A narrow page stays narrow until it is this much wider than the breakpoint, so one resting on
// the breakpoint does not flicker between layouts.
export const NARROW_BAND = 1.5

const below = (width, wasBelow, at, band) => width < at || (wasBelow && width < at + band)

/**
 * 'narrow' or 'wide' for a page `width` rem wide that was `previous` ('narrow', 'wide' or null when
 * not measured yet). A page with no width (hidden) keeps its class.
 */
export function widthClass(width, previous = null, { narrow = NARROW_WIDTH, band = NARROW_BAND } = {}) {
  if (!(width > 0)) return isWidth(previous) ? previous : 'wide'
  return below(width, previous === 'narrow', narrow, band) ? 'narrow' : 'wide'
}

// List rows put their details under the title below this width (list.css). Rows have their own
// breakpoint and the same band, so a page resting on it does not rearrange them back and forth.
export const STACKED_ROWS_WIDTH = 36

export const ROWS = Object.freeze(['inline', 'stacked'])

/** 'stacked' or 'inline' for the list rows of a page `width` rem wide, as `widthClass` decides the page's. */
export function rowsClass(width, previous = null) {
  if (!(width > 0)) return ROWS.includes(previous) ? previous : 'inline'
  return below(width, previous === 'stacked', STACKED_ROWS_WIDTH, NARROW_BAND) ? 'stacked' : 'inline'
}

/** The layout on screen: the pick saved for this width (lib/preferences.js), else its default. */
export function shownLayout(preferences, width = 'wide') {
  const at = isWidth(width) ? width : 'wide'
  const pick = preferences?.layouts?.[at]
  return isLayout(pick) ? pick : DEFAULT_LAYOUTS[at]
}

// What needs the person comes first, then work in flight, then what waits, then what is done.
export const LIST_ORDER = Object.freeze(['Needs you', 'In progress', 'Ready for Agent', 'To do', 'Done'])

/**
 * The board's columns as list sections: the same column objects, cards and order inside each,
 * in LIST_ORDER. A column the order does not name keeps its place after the named ones.
 */
export function listSections(groups) {
  const rank = name => {
    const at = LIST_ORDER.indexOf(name)
    return at === -1 ? LIST_ORDER.length : at
  }
  return (groups ?? []).map((group, index) => ({ group, index })).sort((a, b) => rank(a.group.name) - rank(b.group.name) || a.index - b.index).map(entry => entry.group)
}

/**
 * The count a column or section header shows, the same in both layouts. Needs you counts every
 * waiting card, whatever the View or the search hides. Done shows its window total (older
 * completions included) unless a search is in: its older completions were never loaded to search.
 * Every other column counts the cards it shows.
 * `arranged` is the View's answer (lib/views.js `arrangeBoard`), or null before the first one.
 */
export function columnCount(group, arranged, searching = false) {
  if (group.name === 'Needs you') return arranged ? arranged.needsYou.total : group.cards.length + (group.hidden ?? 0)
  if (group.name === 'Done' && arranged?.done && !searching) return arranged.done.total
  return group.cards.length
}
