// Display preferences, saved per Desktop client as one record in the host's plugin storage
// (api/preferences.js holds the door). They change what this client shows, never a reminder or
// a task. A later preference adds a field, its default and its actions here.
//   doneFolded     the board's Done column folded into a rail
//   layouts        'board' or 'list' for a wide page and for a narrow one (lib/layout.js decides
//                  what shows); a record from before widths had one pick, which was the wide one
//   listCollapsed  the list's collapsed sections; the board's fold does not reach the list
import { COLUMNS } from './cards.js'
import { DEFAULT_LAYOUTS, isLayout, isWidth, WIDTHS } from './layout.js'

export const PREFERENCES_KEY = 'display-preferences'

export const DEFAULT_PREFERENCES = Object.freeze({ doneFolded: false, layouts: DEFAULT_LAYOUTS, listCollapsed: Object.freeze(['Done']) })

// Only Done folds: Needs you, and every other column, always shows its cards.
export const FOLDABLE_COLUMN = 'Done'

// Collapsed sections in column order, each once, so a record compares and saves the same way.
const sections = names => COLUMNS.filter(name => names.includes(name))

/** The stored record as the current shape: a missing or malformed field reads as its default. */
export function readPreferences(stored) {
  return {
    doneFolded: typeof stored?.doneFolded === 'boolean' ? stored.doneFolded : DEFAULT_PREFERENCES.doneFolded,
    layouts: readLayouts(stored),
    listCollapsed: Array.isArray(stored?.listCollapsed) ? sections(stored.listCollapsed) : DEFAULT_PREFERENCES.listCollapsed
  }
}

function readLayouts(stored) {
  const saved = stored?.layouts ?? { wide: stored?.layout }
  return Object.fromEntries(WIDTHS.map(width => [width, isLayout(saved?.[width]) ? saved[width] : DEFAULT_LAYOUTS[width]]))
}

/** Returns the same object when nothing changes, so callers can skip the save. */
export function preferencesReducer(state, action) {
  switch (action?.type) {
    case 'fold':
      return action.column === FOLDABLE_COLUMN && !state.doneFolded ? { ...state, doneFolded: true } : state
    case 'unfold':
      return action.column === FOLDABLE_COLUMN && state.doneFolded ? { ...state, doneFolded: false } : state
    // The switch sets the pick for the width it was used at, never the other one.
    case 'layout':
      return isLayout(action.layout) && isWidth(action.width) && action.layout !== state.layouts?.[action.width]
        ? { ...state, layouts: { ...state.layouts, [action.width]: action.layout } }
        : state
    case 'collapse':
      return COLUMNS.includes(action.section) && !state.listCollapsed.includes(action.section)
        ? { ...state, listCollapsed: sections([...state.listCollapsed, action.section]) }
        : state
    case 'expand':
      return state.listCollapsed.includes(action.section) ? { ...state, listCollapsed: state.listCollapsed.filter(name => name !== action.section) } : state
    default:
      return state
  }
}

export const canFold = column => column === FOLDABLE_COLUMN

export const isFolded = (preferences, column) => canFold(column) && Boolean(preferences?.doneFolded)

/** Whether a list section shows only its header. Every section can collapse; Done starts collapsed. */
export const isCollapsed = (preferences, section) => (preferences?.listCollapsed ?? DEFAULT_PREFERENCES.listCollapsed).includes(section)
