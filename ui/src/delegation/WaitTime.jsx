// How long a Needs you task has waited (#157), on its board card and its header menu row. Every
// label on screen reads one shared clock, which runs only while a label is mounted and the window
// is visible.
import { formatAgo, useI18n } from '@hermes/plugin-sdk'
import { useSyncExternalStore } from 'react'

import { waitLabel } from '../lib/waiting.js'

// Labels count minutes or more (waitLabel), so each is at most this far behind.
const TICK_MS = 15_000
const listeners = new Set()
let now = Date.now()
let timer = null

const tick = () => {
  now = Date.now()
  for (const listener of listeners) listener()
}

const sync = () => {
  const run = listeners.size > 0 && document.visibilityState !== 'hidden'
  if (run && !timer) {
    tick()
    timer = setInterval(tick, TICK_MS)
  } else if (!run && timer) {
    clearInterval(timer)
    timer = null
  }
}

function subscribe(listener) {
  listeners.add(listener)
  if (listeners.size === 1) document.addEventListener('visibilitychange', sync)
  sync()
  return () => {
    listeners.delete(listener)
    if (!listeners.size) document.removeEventListener('visibilitychange', sync)
    sync()
  }
}

// While stopped the clock holds its last tick; a first label reads the time on the tick grid,
// so two reads in one render agree.
const read = () => (timer ? now : Math.floor(Date.now() / TICK_MS) * TICK_MS)

/** since: epoch ms (agent.waitingSince, a menu entry's since). Nothing when it is unknown, and
 *  then it does not hold the clock. */
export function WaitTime({ className, since }) {
  return Number.isFinite(since) ? <Label className={className} since={since} /> : null
}

function Label({ className, since }) {
  const at = useSyncExternalStore(subscribe, read)
  const { t } = useI18n()
  return (
    <time className={className} dateTime={new Date(since).toISOString()}>
      {waitLabel(since, at, formatAgo, t.agents)}
    </time>
  )
}
