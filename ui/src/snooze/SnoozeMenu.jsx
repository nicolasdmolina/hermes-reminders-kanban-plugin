// A Needs you card's snooze menu: its preset times, or Custom… for any later date and time
// (lib/snooze.js). On a card it hangs off the clock, shown on the card's hover and focus and while
// the menu is open; in the card's dialog off a Snooze button. S opens it on a focused card.
import { Button, Codicon, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger, Input, Tip } from '@hermes/plugin-sdk'
import { useEffect, useId, useRef, useState } from 'react'

import { shortcutHint } from '../lib/keys.js'
import { cardTaskId, customStart, customUntil, localInput, snoozePresets, wakeLabel } from '../lib/snooze.js'
import { defineStyles } from '../styles.js'
import css from './snooze.css'

defineStyles(css)

/**
 * onSnooze(until): until a Date, or null for indefinitely. title: the card's title.
 * label: the trigger's words (the dialog's Snooze button); without it the trigger is the card's
 * clock, and tabStop says whether the card is the board's Tab stop.
 * after(): runs once a time is chosen, after the menu closes (the card: focus follows it to the
 * Snoozed group). asked: S asked for this menu; onAsked() once it is open.
 */
export function SnoozeMenu({ after = null, asked = false, label = null, onAsked = null, onSnooze, tabStop = false, title }) {
  const [open, setOpen] = useState(false)
  // The menu's times are read when it opens, and held while it closes.
  const [now, setNow] = useState(() => new Date())
  // Custom…'s field while it shows: { value, error }.
  const [custom, setCustom] = useState(null)
  const chosen = useRef(false)
  const byKey = useRef(false)
  const trigger = useRef(null)
  const errorId = useId()

  const show = (next, fromKey = false) => {
    if (next) {
      chosen.current = false
      byKey.current = fromKey
      setNow(new Date())
      setCustom(null)
    }
    setOpen(next)
  }
  useEffect(() => {
    if (!asked) return
    show(true, true)
    onAsked?.()
  }, [asked]) // eslint-disable-line react-hooks/exhaustive-deps

  const choose = until => {
    chosen.current = true
    onSnooze(until)
    if (after) requestAnimationFrame(after)
  }
  const submit = event => {
    event.preventDefault()
    const result = customUntil(custom.value, new Date())
    if (result.error) return setCustom({ ...custom, error: result.error })
    choose(result.until)
    setOpen(false)
  }

  const button = label ? (
    <Button className="rk-snooze-button" data-open={open ? '' : undefined} ref={trigger} size="xs" variant="ghost">
      <Codicon name="clock" size="0.8rem" />
      {label}
    </Button>
  ) : (
    <Button aria-keyshortcuts="S" aria-label={`Snooze ${title}`} className="rk-snooze-clock" data-open={open ? '' : undefined} ref={trigger} size="icon-xs" tabIndex={tabStop ? 0 : -1} variant="ghost">
      <Codicon name="clock" size="0.8rem" />
    </Button>
  )
  return (
    <DropdownMenu onOpenChange={next => show(next)} open={open}>
      {label ? (
        <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      ) : (
        <Tip label={`Snooze · ${shortcutHint('card.snooze')}`}>
          <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
        </Tip>
      )}
      <DropdownMenuContent
        align="end"
        className="rk-snooze-menu"
        onCloseAutoFocus={event => {
          if (chosen.current) return event.preventDefault()
          // Opened with S and closed without a time: back to the card, not its clock.
          const card = byKey.current && !label ? trigger.current?.closest('.rk-card-slot')?.querySelector('[data-rk-card]') : null
          if (card) {
            event.preventDefault()
            card.focus()
          }
        }}
      >
        <div className="rk-snooze-menu-label">Snooze until</div>
        {snoozePresets(now).map(preset => (
          <DropdownMenuItem className="rk-snooze-item" key={preset.id} onSelect={() => choose(preset.until)}>
            <span>{preset.label}</span>
            <span className="rk-snooze-when">{preset.until ? wakeLabel(preset.until, now) : '∞'}</span>
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {custom ? (
          // The menu reads typed letters as a jump to an item, and Tab as leaving it: the field keeps
          // its keys. Escape still closes the menu.
          <form className="rk-snooze-custom" noValidate onKeyDown={event => event.key !== 'Escape' && event.stopPropagation()} onSubmit={submit}>
            <Input
              aria-describedby={custom.error ? errorId : undefined}
              aria-invalid={custom.error ? true : undefined}
              aria-label="Snooze until date and time"
              autoFocus
              min={localInput(now)}
              onChange={event => setCustom({ value: event.target.value, error: null })}
              size="sm"
              type="datetime-local"
              value={custom.value}
            />
            <div className="rk-snooze-custom-foot">
              {custom.error && (
                <span className="rk-snooze-error" id={errorId} role="alert">
                  {custom.error}
                </span>
              )}
              <Button size="xs" type="submit">
                Snooze
              </Button>
            </div>
          </form>
        ) : (
          <DropdownMenuItem
            className="rk-snooze-item"
            onSelect={event => {
              // The menu stays open and the item becomes the field.
              event.preventDefault()
              setCustom({ value: customStart(new Date()), error: null })
            }}
          >
            Custom…
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// A card or row that was snoozed went to the Snoozed group: focus follows it there.
const focusSnoozed = () => document.querySelector('.rk-snoozed-toggle')?.focus()

/** The clock on a board card or list row, for a Needs you card this Hermes's task waits on you
 *  for (snoozes: useSnoozes), else nothing. */
export function CardSnooze({ card, snoozes, tabStop, title }) {
  const target = snoozes?.targetOf(card)
  if (!target) return null
  return (
    <SnoozeMenu
      after={focusSnoozed}
      asked={snoozes.asked === card.id}
      onAsked={snoozes.answered}
      onSnooze={until => snoozes.snooze(target, until, title)}
      tabStop={tabStop}
      title={title}
    />
  )
}

/** Woke (CONTEXT.md): the card came back from a snooze by itself; gone once its dialog is opened. */
export function WokeMark({ card, snoozes }) {
  if (!snoozes?.woke.has(cardTaskId(card))) return null
  return (
    <span className="rk-woke" title="Back from a snooze">
      <Codicon name="bell-dot" size="0.7rem" />
      Woke
    </span>
  )
}
