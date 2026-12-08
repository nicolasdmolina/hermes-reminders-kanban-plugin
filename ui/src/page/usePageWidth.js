// How wide the Reminders page is (lib/layout.js `widthClass`, `rowsClass`), from the page's own box:
// the plugin can sit in a split tile, where the window's width says nothing about it.
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

import { rowsClass, widthClass } from '../lib/layout.js'

// What a remount (another profile, coming back to the page) renders first, instead of wide. Each
// page still measures its own width from scratch, so another tile's width never decides it.
let last = { width: null, rows: null }

/**
 * [ref, width, rows]: put `ref` on the page root. `width` is 'wide' or 'narrow' and `rows` 'inline'
 * or 'stacked', measured before the page first paints, or null with no page yet.
 * `beforeChange(next)` runs while the page still shows the old width.
 */
export function usePageWidth(beforeChange) {
  const [node, setNode] = useState(null)
  // A store rather than state: React renders a store's change before the frame paints, so a resize
  // never paints the old layout at the new width, not even for a frame.
  const [page] = useState(() => {
    const listeners = new Set()
    let classes = last
    return {
      read: () => classes,
      subscribe: listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      set: next => {
        classes = last = next
        for (const listener of listeners) listener()
      }
    }
  })
  const classes = useSyncExternalStore(page.subscribe, page.read)
  const current = useRef({ width: null, rows: null })
  const before = useRef(beforeChange)
  before.current = beforeChange

  useLayoutEffect(() => {
    if (!node) return
    const measure = () => {
      // The breakpoints are in rem, and the host scales its base size.
      const rem = parseFloat(getComputedStyle(node.ownerDocument.documentElement).fontSize) || 16
      const size = node.getBoundingClientRect().width / rem
      const next = { width: widthClass(size, current.current.width), rows: rowsClass(size, current.current.rows) }
      if (next.width === current.current.width && next.rows === current.current.rows) return
      if (next.width !== current.current.width) before.current?.(next.width)
      current.current = next
      page.set(next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [node, page])

  return [setNode, classes.width, classes.rows]
}
