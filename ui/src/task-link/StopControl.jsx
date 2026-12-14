// Stop for a task that is with Hermes. On its own it is the footer's button. Inside the task
// composer (ticket 05) it draws nothing and hands its action to the box, whose round button is
// Stop while the box is empty, like the regular Hermes chat composer's.
import { Button, Tip } from '@hermes/plugin-sdk'
import { createContext, useContext, useEffect, useRef } from 'react'

/** Set by the composer: a function that takes { busy, stop } while a Stop is on offer, else null. */
export const StopSlotContext = createContext(null)

export const STOP_TIP = 'Stop Hermes · the reminder stays open'

/** busy: the stop is on its way. primary: the dialog's main action (a paused occurrence).
 *  onStop(options): resolves to the board's word for what happened ('stopped', 'stopping',
 *  'moved', ...), or null without one. options: { conversation }, only from the popup's /stop:
 *  the chat it was typed in, so a task bound to another chat since stops nothing. The button
 *  names none. */
export function StopControl({ busy, onStop, primary = false }) {
  const slot = useContext(StopSlotContext)
  const latest = useRef(onStop)
  latest.current = onStop
  useEffect(() => {
    if (!slot) return undefined
    slot({ busy, stop: options => latest.current(options) })
    return () => slot(null)
  }, [slot, busy])
  if (slot) return null
  return (
    <Tip label={STOP_TIP}>
      <Button disabled={busy} onClick={() => void onStop()} size="xs" variant={primary ? 'default' : 'secondary'}>
        <span aria-hidden className="rk-stop-glyph" />
        <span>{busy ? 'Stopping…' : 'Stop'}</span>
      </Button>
    </Tip>
  )
}
