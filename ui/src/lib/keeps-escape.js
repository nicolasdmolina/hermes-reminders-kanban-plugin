// Who an Escape pressed in the task popup belongs to. The layers Hermes draws decide first: each
// listens on the document, before any React handler, and only the topmost acts. An open tooltip
// or menu closes and marks the press taken (defaultPrevented), and the dialog under it never
// hears of it. With none of those open the dialog is asked (TaskDialog's onEscapeKeyDown), and it
// decides here, once: an IME's Escape is the IME's; one pressed where Escape means something
// smaller first (leaving a message edit, on the element that carries this attribute) is passed
// down to that element; any other closes the popup.
export const KEEPS_ESCAPE = 'data-rk-keeps-escape'

// The presses the dialog passed down. It has to mark them taken so the host leaves the popup
// open, which is also how a press a tooltip took reads: this tells the two apart.
const passed = new WeakSet()

/** An IME is composing: Escape closes its candidates and nothing else. */
const composing = event => Boolean(event?.isComposing || event?.keyCode === 229)

/** The dialog's Escape, asked only while it is the topmost layer. True: the popup stays open. */
export function keepsEscape(event) {
  if (composing(event)) return true
  if (!event?.target?.closest?.(`[${KEEPS_ESCAPE}]`)) return false
  passed.add(event)
  return true
}

/**
 * Whether an Escape that reached an element inside the popup is that element's to act on: never
 * while an IME composes, and never one a layer above already took. A press the dialog passed
 * down is the element's, and so is an untouched one (the browser page has no dialog around it).
 * event: the React key event, or the browser's.
 */
export function ownsEscape(event) {
  const native = event?.nativeEvent ?? event
  if (native?.key !== 'Escape' || composing(native)) return false
  return !native.defaultPrevented || passed.has(native)
}
