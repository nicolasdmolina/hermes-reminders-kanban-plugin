// Open task for another Mac's reminder (lib/open-elsewhere.js): switch the app to that Mac's
// Hermes and open the task's dialog there, else open its page in the browser.
import { atom, host, useValue } from '@hermes/plugin-sdk'
import { useEffect } from 'react'

import { pluginContext } from '../api/client.js'
import { arrival, pickConnection } from '../lib/open-elsewhere.js'
import { parseTaskLink } from '../lib/task-link.js'

const ROUTE = '/reminders-kanban'
const REMEMBERED = 'elsewhere-connections'

// Survives the board remounting on the new connection: { owner, link, profile, connectionId, from, fromProfile, url, at }.
const $pending = atom(null)

// A Hermes that never answers: give up, go back and use the browser.
const ARRIVAL_LIMIT_MS = 45_000

const giveUp = request => {
  remember(request.owner, null)
  Promise.resolve(host.ensureAgent(request.from, request.fromProfile)).catch(() => {})
  browser(request.url)
}

const browser = url => void pluginContext()?.os.openExternal(url)

const remembered = () => pluginContext()?.storage?.get(REMEMBERED, {}) ?? {}
const remember = (owner, connectionId) => {
  const next = { ...remembered() }
  if (connectionId) next[owner] = connectionId
  else delete next[owner]
  pluginContext()?.storage?.set(REMEMBERED, next)
}

/** Open task's click: url is the other Mac's task link, mac the Mac its claim names. */
export async function openElsewhere(url, mac) {
  const dest = parseTaskLink(url)
  const active = (typeof host.activeConnectionId === 'function' && host.activeConnectionId()) || 'local'
  let connections = []
  try {
    if (dest && typeof host.connections === 'function' && typeof host.ensureAgent === 'function') connections = await host.connections()
  } catch {
    connections = []
  }
  const target = dest && pickConnection({ connections, active, mac, owner: dest.owner, remembered: remembered() })
  if (!target) return browser(url)
  const fromProfile = host.state?.profile?.get?.() || 'default'
  const request = { owner: dest.owner, link: dest.link, profile: dest.profile, connectionId: target, from: active, fromProfile, url, at: Date.now() }
  $pending.set(request)
  setTimeout(() => {
    if ($pending.get() !== request) return
    $pending.set(null)
    giveUp(request)
  }, ARRIVAL_LIMIT_MS)
  try {
    await host.ensureAgent(target, dest.profile)
    // The arrival limit already gave up on a switch this slow: the browser is open, stay put.
    if ($pending.get() !== request) return
    // Desktop can keep the previous gateway (the connection went away mid-dial) without failing.
    if ((host.activeConnectionId() || 'local') !== target) throw new Error('switch did not land')
    host.navigate(ROUTE)
  } catch {
    if ($pending.get() !== request) return
    $pending.set(null)
    remember(dest.owner, null)
    browser(url)
  }
}

// How often the board on the target reads again while it can't yet tell whether the task is there.
const REREAD_MS = 4_000

/** On the board: once the app is on the target and has read its cards, open the task there. */
export function useOpenElsewhere({ connection, cards, readAt, reading, refresh, setOpenId }) {
  const request = useValue($pending)
  useEffect(() => {
    const next = arrival(request, connection, cards, readAt)
    if (next === 'wait') {
      // On the target with no current read yet (a cached board, a backend still starting): read
      // again until one comes back or the arrival limit runs out.
      if (!request || connection !== request.connectionId || reading || readAt >= request.at) return
      // An older read that went through: read now. None, or a failed one: after a pause.
      const timer = setTimeout(() => void refresh?.(), readAt ? 0 : REREAD_MS)
      return () => clearTimeout(timer)
    }
    $pending.set(null)
    // Not that Mac's Hermes after all: back where the person was, and the browser instead.
    if (next === 'wrong') return giveUp(request)
    remember(request.owner, request.connectionId)
    setOpenId(next.card.id)
  }, [request, connection, cards, readAt, reading])
}
