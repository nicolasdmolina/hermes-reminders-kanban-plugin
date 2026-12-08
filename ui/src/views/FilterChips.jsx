// Removable filters (ticket 161): a row under the board header with one chip per active filter
// and the search, each with its own remove button, and Clear all once there are two. Removing a
// chip goes through the board's setView, the path the View control's own options take. With
// nothing filtered the row is not rendered at all.
import { Button, Codicon } from '@hermes/plugin-sdk'
import { useEffect, useRef } from 'react'

import { clearFilters, filterChips, removeFilter, showsClearAll } from '../lib/filter-chips.js'
import { refocus } from '../lib/focus.js'
import { defineStyles } from '../styles.js'
import css from './filter-chips.css'

defineStyles(css)

export function FilterChips({ board, onClearSearch, searchText }) {
  const chips = filterChips(board.view, board.lists, searchText)
  const row = useRef(null)
  // A removed chip takes its focused button with it: focus moves to the chip that took its
  // place, else the one before it, else (the row gone) the View button.
  const refocusAt = useRef(null)
  useEffect(() => {
    const index = refocusAt.current
    if (index == null) return
    refocusAt.current = null
    const buttons = [...(row.current?.querySelectorAll('.rk-filter-chip > button') ?? [])]
    refocus(document, [buttons[index], buttons[index - 1], '.rk-page .rk-view-trigger'].filter(Boolean))
  })

  if (!chips.length) return null

  const remove = (chip, index) => {
    refocusAt.current = index
    if (chip.id === 'search') onClearSearch()
    else board.setView(current => removeFilter(current, chip.id))
  }
  const clearAll = () => {
    refocusAt.current = 0
    onClearSearch()
    board.setView(clearFilters)
  }

  return (
    <div aria-label="Filters" className="rk-filter-chips" ref={row} role="group">
      {chips.map((chip, index) => (
        <span className="rk-filter-chip" key={chip.id}>
          <span title={chip.label}>{chip.label}</span>
          <Button aria-label={chip.remove} onClick={() => remove(chip, index)} size="icon-xs" variant="ghost">
            <Codicon name="close" size="0.75rem" />
          </Button>
        </span>
      ))}
      {showsClearAll(chips) && (
        <Button className="rk-filter-clear" onClick={clearAll} size="xs" variant="ghost">
          Clear all
        </Button>
      )}
    </div>
  )
}
