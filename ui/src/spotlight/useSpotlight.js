// The page's spotlight (lib/spotlight.js) and the Esc that clears it.
import { useEffect, useReducer } from 'react'

import { spotlight } from '../lib/spotlight.js'

/** lists: the board's selected list ids. Returns { listId, toggle(listId) }. */
export function useSpotlight(lists) {
  const [stored, dispatch] = useReducer(spotlight, null)
  const listId = spotlight(stored, { type: 'lists', lists })
  // A deselected list ends its spotlight for good, not until it is picked again.
  if (listId !== stored) dispatch({ type: 'lists', lists })

  useEffect(() => {
    if (!listId) return
    // An open dialog or menu takes Esc first (Radix marks it handled), and so does a field. A tooltip
    // marks it handled too, but it is only a label: the Esc that closes it also ends the spotlight.
    let tooltip = false
    const onCapture = event => {
      if (event.key === 'Escape') tooltip = document.querySelector('[role="tooltip"]') != null
    }
    const onKeyDown = event => {
      if (event.key !== 'Escape' || (event.defaultPrevented && !tooltip) || event.isComposing) return
      const target = event.target
      if (target !== document.body && !target.closest?.('.rk-page')) return
      if (target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
      event.preventDefault()
      dispatch({ type: 'clear' })
    }
    window.addEventListener('keydown', onCapture, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onCapture, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [listId])

  return { listId, toggle: id => dispatch({ type: 'toggle', listId: id, lists }) }
}
