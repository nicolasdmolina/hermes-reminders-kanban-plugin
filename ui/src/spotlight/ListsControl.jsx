// The header's lists control, which is also the board's legend: Choose lists, then each selected
// list with its color dot. With two or more lists, each one is a toggle that spotlights its cards.
import { Button, Codicon, Tip } from '@hermes/plugin-sdk'

import { defineStyles } from '../styles.js'
import { ListDot } from '../theme/ListDot.jsx'
import css from './spotlight.css'

defineStyles(css)

/** lists: [{ id, title, dot }] in selection order; spotlight: the spotlit list id or null. */
export function ListsControl({ disabled, lists, onChoose, onSpotlight, spotlight }) {
  if (lists.length < 2) {
    const only = lists[0]
    return (
      <Tip label="Choose lists">
        <Button aria-label={`Choose lists: ${only?.title ?? 'none chosen'}`} className="rk-lists-trigger" disabled={disabled} onClick={onChoose} size="sm" variant="ghost">
          <Codicon name="list-unordered" size="0.8rem" />
          {only && <ListDot token={only.dot} />}
          <span>{only?.title ?? 'Choose lists'}</span>
        </Button>
      </Tip>
    )
  }
  return (
    <div aria-label="Lists" className="rk-legend" role="group">
      <Tip label="Choose lists">
        <Button aria-label="Choose lists" className="rk-lists-trigger" disabled={disabled} onClick={onChoose} size="icon-xs" variant="ghost">
          <Codicon name="list-unordered" size="0.8rem" />
        </Button>
      </Tip>
      <div className="rk-legend-lists">
        {lists.map(list => {
          const on = spotlight === list.id
          return (
            <Tip key={list.id} label={on ? 'Clear spotlight' : `Spotlight ${list.title}`}>
              <Button aria-label={`Spotlight ${list.title}`} aria-pressed={on} className="rk-list-toggle" onClick={() => onSpotlight(list.id)} size="sm" variant="ghost">
                <ListDot token={list.dot} />
                <span>{list.title}</span>
              </Button>
            </Tip>
          )
        })}
      </div>
    </div>
  )
}
