// The Snoozed group at the foot of Needs you: closed until this Desktop snoozes a card, then one row
// per snoozed card with its countdown and Wake.
import { Button, Codicon, DisclosureCaret } from '@hermes/plugin-sdk'
import { useEffect, useId, useState } from 'react'

import { splitTitle } from '../lib/cards.js'
import { countdown, wakeLabel } from '../lib/snooze.js'
import { dimmed } from '../lib/spotlight.js'
import { defineStyles } from '../styles.js'
import css from './snooze.css'

defineStyles(css)

// The last snooze made here that the group has opened for. It outlives the group, which unmounts
// with the board, so coming back to the board doesn't open it again for an old snooze.
let shown = 0

/**
 * entries: [{ card, until }] (splitSnoozed). snoozedHere: changes with each snooze made here, which
 * opens the group. onOpen(cardId): the card's dialog. onWake(card): back to Needs you now.
 * spotlight: the spotlit list id, which dims the other lists' rows as it dims their cards.
 */
export function SnoozedGroup({ entries, now, onOpen, onWake, snoozedHere, spotlight }) {
  const id = useId()
  const [open, setOpen] = useState(() => snoozedHere !== shown)
  useEffect(() => {
    if (shown === snoozedHere) return
    shown = snoozedHere
    setOpen(true)
  }, [snoozedHere])

  const wake = card => {
    onWake(card)
    // Focus goes with the card back to Needs you (or stays on the group if a view hides it).
    requestAnimationFrame(() => (document.querySelector(`[data-card-id="${CSS.escape(card.id)}"]`) ?? document.querySelector('.rk-snoozed-toggle'))?.focus())
  }

  // Mounted for the whole board, so a search that matches no snoozed card keeps open or closed.
  if (!entries.length) return null

  return (
    <div className="rk-snoozed">
      <button aria-controls={id} aria-expanded={open} className="rk-snoozed-toggle" onClick={() => setOpen(!open)} type="button">
        <DisclosureCaret open={open} size="0.7rem" />
        <span>Snoozed</span>
        <span className="rk-column-count">{entries.length}</span>
      </button>
      {open && (
        <ul className="rk-snoozed-list" id={id}>
          {entries.map(({ card, until }) => {
            const title = splitTitle(card.source.title).text
            const when = until == null ? 'Snoozed indefinitely' : `Snoozed until ${wakeLabel(until, now)}`
            return (
              <li className="rk-snoozed-row" data-dimmed={dimmed(card, spotlight) || undefined} key={card.id}>
                <button className="rk-snoozed-title" data-snoozed-id={card.id} dir="auto" onClick={() => onOpen(card.id)} title={title} type="button">
                  {title}
                </button>
                <span className="rk-snoozed-left" title={when}>
                  <span className="rk-sr">{when}</span>
                  <Codicon aria-hidden name="clock" size="0.7rem" />
                  <span aria-hidden>{countdown(until, now)}</span>
                </span>
                <Button aria-label={`Wake ${title}`} className="rk-snoozed-wake" onClick={() => wake(card)} size="xs" variant="ghost">
                  Wake
                </Button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
