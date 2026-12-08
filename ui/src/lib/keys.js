// The Reminders page's keyboard in one table: the keys each command answers to, its words in the
// `?` list and in tooltips, and when it applies. The page dispatches from it (ui/src/keyboard/), so
// the keys, the list and the tooltips cannot disagree. Add a command here and give it a runner there.
//
// A key is a KeyboardEvent.key name (letters in lower case), with `Alt+` in front for Option,
// `Control+` for Control or `Meta+` for Command. `by` marks a key that something else on the page already handles (the
// dialog's own Escape, the search box's keys, the spotlight's Escape, the reminder form's save): it
// is listed, and the page leaves the key to its owner.

/**
 * A command's `when(ctx, combo)` says whether it applies, from what the page knows when a key goes
 * down, and which of its keys was pressed:
 * - `on`: what has focus. 'card' (a board card or a list row), 'rail' (the folded Done column, or a
 *   list section's header), 'page' (the page itself, after a click on empty space), or 'control'
 *   (any other control on the page).
 * - `typing`: focus is in an input, textarea, select or contenteditable.
 * - `overlay`: a dialog or menu is open.
 * - `editor`: the board can move cards (it is not read-only).
 */
// Letters also work from the page's other controls (a header button) and jump into the board; arrow
// keys there keep the control's own meaning (a segmented control, a menu trigger).
const walks = (ctx, combo) => ctx.on === 'card' || ctx.on === 'rail' || ctx.on === 'page' || (ctx.on === 'control' && isLetter(combo))

export const COMMANDS = [
  { id: 'focus.down', keys: ['j', 'ArrowDown'], label: 'Next card', when: walks },
  { id: 'focus.up', keys: ['k', 'ArrowUp'], label: 'Previous card', when: walks },
  { id: 'focus.left', keys: ['h', 'ArrowLeft'], label: 'Column to the left, or the section above', when: walks },
  { id: 'focus.right', keys: ['l', 'ArrowRight'], label: 'Column to the right, or the section below', when: walks },
  { id: 'card.open', keys: ['Enter'], label: 'Open the card', when: ctx => ctx.on === 'card' },
  { id: 'card.close', keys: ['Escape'], label: 'Close the card and go back to it', when: ctx => ctx.overlay, by: 'dialog' },
  { id: 'card.moveLeft', keys: ['Alt+ArrowLeft'], label: 'Move the card back', when: ctx => ctx.on === 'card' && ctx.editor },
  { id: 'card.moveRight', keys: ['Alt+ArrowRight'], label: 'Move the card forward', when: ctx => ctx.on === 'card' && ctx.editor },
  { id: 'card.complete', keys: ['e'], label: 'Mark the card done', when: ctx => ctx.on === 'card' && ctx.editor },
  // Only a Needs you card can be snoozed; on any other card the page leaves S alone.
  { id: 'card.snooze', keys: ['s'], label: 'Snooze the card', when: ctx => ctx.on === 'card' },
  { id: 'undo', keys: ['z'], label: 'Undo the last move or snooze', when: (ctx, combo) => ctx.editor && walks(ctx, combo) },
  { id: 'card.create', keys: ['c'], label: 'New reminder in this column', when: (ctx, combo) => ctx.editor && walks(ctx, combo) },
  { id: 'layout.toggle', keys: ['v'], label: 'Switch between board and list', when: walks },
  { id: 'search.focus', keys: ['/'], label: 'Find reminders', when: () => true, by: 'search' },
  { id: 'search.clear', keys: ['Escape'], label: 'Clear the search and go back to the board', when: ctx => ctx.typing, by: 'search' },
  { id: 'spotlight.clear', keys: ['Escape'], label: 'Clear the list spotlight', when: () => true, by: 'spotlight' },
  { id: 'form.save', keys: ['Meta+Enter', 'Control+Enter'], label: 'Save the reminder form', when: ctx => ctx.overlay, by: 'form' },
  { id: 'shortcuts.open', keys: ['?'], label: 'Keyboard shortcuts', when: () => true }
]

const MODIFIERS = { 'Alt+': 'alt', 'Control+': 'ctrl', 'Meta+': 'meta' }

const parse = combo => {
  const prefix = Object.keys(MODIFIERS).find(name => combo.startsWith(name))
  return { mod: prefix ? MODIFIERS[prefix] : null, key: prefix ? combo.slice(prefix.length) : combo }
}

function isLetter(key) {
  return key.length === 1 && key.toLowerCase() !== key.toUpperCase()
}

/** Whether an event is this key: Option, Control and Command exactly as written. Shift counts for
 *  letters (Shift+J is not J); a symbol such as `?` needs Shift to be typed at all. */
export function matchesKey(event, combo) {
  const { mod, key } = parse(combo)
  if (Boolean(event.altKey) !== (mod === 'alt') || Boolean(event.ctrlKey) !== (mod === 'ctrl') || Boolean(event.metaKey) !== (mod === 'meta')) return false
  if (isLetter(key)) return !event.shiftKey && String(event.key).toLowerCase() === key
  return event.key === key
}

/**
 * The command a key down asks for, or null. Nothing fires while an IME composes. While the person
 * types in a field, or while a dialog or menu is open, only Escape is considered: every other key
 * belongs to the field or the menu.
 */
export function resolveKey(event, ctx) {
  if (event.isComposing || event.key === 'Process') return null
  const guarded = ctx.typing || ctx.overlay
  for (const command of COMMANDS) {
    const combo = command.keys.find(candidate => matchesKey(event, candidate))
    if (!combo || (guarded && combo !== 'Escape')) continue
    if (command.when(ctx, combo)) return command
  }
  return null
}

export const commandById = id => COMMANDS.find(command => command.id === id) ?? null

/** Whether an event is one of a command's keys: for the control that owns a `by` key. */
export const isCommand = (event, id) => commandById(id)?.keys.some(combo => matchesKey(event, combo)) ?? false

const CAPS = { ArrowDown: '↓', ArrowUp: '↑', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc', Enter: 'Enter' }
const MOD_CAPS = { alt: '⌥', ctrl: '⌃', meta: '⌘' }

/** One key as the caps on its keyboard: `Alt+ArrowLeft` is ⌥ then ←. */
export function keyCaps(combo) {
  const { mod, key } = parse(combo)
  return [...(mod ? [MOD_CAPS[mod]] : []), CAPS[key] ?? (isLetter(key) ? key.toUpperCase() : key)]
}

/** A command's first key as tooltips write it: `⌥→`. */
export function shortcutHint(id) {
  const combo = commandById(id)?.keys[0]
  return combo ? keyCaps(combo).join('') : ''
}

/** A command's keys for `aria-keyshortcuts`: `Alt+ArrowRight`. */
export function ariaShortcut(id) {
  return commandById(id)?.keys.join(' ') ?? ''
}

const SPOKEN = { ArrowDown: 'down', ArrowUp: 'up', ArrowLeft: 'left', ArrowRight: 'right', Escape: 'escape esc', Enter: 'enter return' }
const MOD_SPOKEN = { alt: 'option alt', ctrl: 'control ctrl', meta: 'command cmd' }

const searchText = command =>
  [
    command.label,
    ...command.keys.flatMap(combo => {
      const { mod, key } = parse(combo)
      return [key, SPOKEN[key] ?? '', MOD_SPOKEN[mod] ?? '', keyCaps(combo).join('')]
    })
  ]
    .join(' ')
    .toLowerCase()

/** The `?` list: every command in table order, each with its keys as caps, narrowed by what was
 *  typed into its search box (a word of the label, a key's name or its symbol; `Option+Right`
 *  reads as two words). */
export function shortcutRows(query = '') {
  const words = query.trim().toLowerCase().split(/[\s+]+/).filter(Boolean)
  return COMMANDS
    .filter(command => words.every(word => searchText(command).includes(word)))
    .map(command => ({ id: command.id, label: command.label, keys: command.keys.map(keyCaps) }))
}

/**
 * Where focus goes next on a board of columns.
 * - `layout`: one entry per column in order, `{ size, folded }`: how many cards it shows (a
 *   folded column: the count on its rail), and whether it is folded into a rail (its cards then
 *   have no tiles; the rail stands for them).
 * - `from`: `{ col, row }` on a card, `{ col, rail: true }` on a rail, or null when focus is not on
 *   the board (the first column with cards takes it).
 * - `direction`: 'up' | 'down' | 'left' | 'right'.
 * Returns the next stop in the same shape, or null to stay put. Up and down stay in the column and
 * stop at its ends. Left and right skip every column with no cards, keeping the row where they can;
 * a folded column with cards is one stop, its rail.
 */
export function nextFocus(layout, from, direction) {
  const stopIn = (col, row) => {
    const column = layout[col]
    if (!column?.size) return null
    return column.folded ? { col, rail: true } : { col, row: Math.min(row, column.size - 1) }
  }
  if (!from) {
    for (let col = 0; col < layout.length; col++) {
      const stop = stopIn(col, 0)
      if (stop) return stop
    }
    return null
  }
  if (direction === 'up' || direction === 'down') {
    if (from.rail) return null
    const row = from.row + (direction === 'down' ? 1 : -1)
    return row >= 0 && row < (layout[from.col]?.size ?? 0) ? { col: from.col, row } : null
  }
  const step = direction === 'right' ? 1 : -1
  for (let col = from.col + step; col >= 0 && col < layout.length; col += step) {
    const stop = stopIn(col, from.rail ? 0 : from.row)
    if (stop) return stop
  }
  return null
}

/**
 * Where focus goes next in the list: the board's columns as sections, one under the other.
 * `layout` and the stops are `nextFocus`'s, with `col` the section and a collapsed section as
 * `folded` (its header is its one stop). `from` may also be `{ col, head: true }`, an open
 * section's header, which sits just above that section's first row; a collapsed header with
 * nothing under it is no stop but walks the same way. Down and up walk every row in order, across
 * sections, and stop at the ends. Right and left go to the first stop of the next or previous
 * section with any. Sections with no rows are skipped.
 */
export function nextListFocus(layout, from, direction) {
  const stopsIn = col => {
    const section = layout[col]
    if (!section?.size) return []
    return section.folded ? [{ col, rail: true }] : Array.from({ length: section.size }, (_, row) => ({ col, row }))
  }
  const stops = layout.flatMap((_, col) => stopsIn(col))
  if (!from) return stops[0] ?? null
  if (direction === 'up' || direction === 'down') {
    const at = from.head ? -1 : stops.findIndex(stop => stop.col === from.col && (from.rail ? stop.rail : stop.row === from.row))
    if (at !== -1) return stops[at + (direction === 'down' ? 1 : -1)] ?? null
    return (direction === 'down' ? stops.find(stop => stop.col > from.col || (from.head && stop.col === from.col)) : stops.findLast(stop => stop.col < from.col)) ?? null
  }
  const step = direction === 'right' ? 1 : -1
  for (let col = from.col + step; col >= 0 && col < layout.length; col += step) {
    const first = stopsIn(col)[0]
    if (first) return first
  }
  return null
}

/**
 * Where focus goes when the card at `from` leaves its column (marked done from the keyboard), as a
 * stop on the board as it is before the card goes: the card below it (which moves up into its
 * place), else the one above, else the nearest column with cards to the right, then to the left.
 * Null when no other stop is left. Given the layout's own walk (`next`, the list's
 * `nextListFocus`), where rows run on across sections: the row below, else the one above.
 */
export function leaveFocus(layout, from, next = null) {
  if (!from || from.rail || from.head) return null
  if (next) return next(layout, from, 'down') ?? next(layout, from, 'up')
  const size = layout[from.col]?.size ?? 0
  if (from.row + 1 < size) return { col: from.col, row: from.row + 1 }
  if (from.row > 0) return { col: from.col, row: from.row - 1 }
  return nextFocus(layout, from, 'right') ?? nextFocus(layout, from, 'left')
}

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]'
// Tooltips are popper content too, but they open on focus and own no keys.
const OVERLAY = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]'

/** The context for `resolveKey` from where a key went down inside the page `root`. */
export function keyContext(target, root, { editor = false } = {}) {
  const el = target?.closest ? target : null
  const doc = root?.ownerDocument
  const open = [...(doc?.querySelectorAll(OVERLAY) ?? [])].some(node => node.getAttribute('data-state') !== 'closed')
  return {
    on: el?.closest('[data-rk-card]') ? 'card' : el?.closest('[data-rk-rail], [data-rk-head]') ? 'rail' : el === root ? 'page' : 'control',
    typing: Boolean(el && (el.isContentEditable || el.closest(EDITABLE))),
    overlay: Boolean(el?.closest(OVERLAY)) || open,
    editor
  }
}
