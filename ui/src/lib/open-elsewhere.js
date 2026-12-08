// Open task on Desktop for a reminder another Mac's Hermes has (docs/adr/003-two-macs.md): the app
// switches to that Mac's Hermes, when it is one of its connections, and opens the task's dialog
// there. The browser page is for a phone, or a Mac the app has no connection to. Pure: no host imports.
import { cardDest } from './task-link.js'

const words = text =>
  String(text ?? '')
    .toLowerCase()
    .replace(/\.local$/, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .join('-')

/**
 * The connection serving the Hermes that owns `owner`'s tasks, or null for the browser.
 * connections: the app's registered connections ({ id, label, host? }); active: the one the app is
 * on now; mac: the Mac named in the claim; remembered: { [owner]: connection id } confirmed before.
 * Order: a connection confirmed for this owner, then one named like the Mac, then the only other.
 */
export function pickConnection({ connections, active, mac, owner, remembered = {} }) {
  const others = (connections ?? []).filter(connection => connection?.id && connection.id !== active)
  const known = remembered[owner]
  if (known && others.some(connection => connection.id === known)) return known
  const name = words(mac)
  if (name) {
    const named = others.filter(connection => [connection.label, connection.host].some(text => words(text) === name))
    if (named.length === 1) return named[0].id
  }
  return others.length === 1 ? others[0].id : null
}

/**
 * What the board should do with a pending open once it has read `cards` on `connection`:
 * 'wait' (not on the target yet, or still reading), { card } (that Hermes has the task: open it),
 * or 'wrong' (the switch landed on a Hermes that only sees another Mac's claim: go back and use
 * the browser). readAt is when the board last finished a read; only a read finished after the
 * switch (request.at) can say 'wrong', since a cached board can be from hours before.
 */
export function arrival(request, connection, cards, readAt) {
  if (!request || connection !== request.connectionId || !cards) return 'wait'
  const card = cards.find(entry => {
    if (entry.linkCopy) return false
    const dest = cardDest(entry, request.profile)
    return dest?.owner === request.owner && dest.link === request.link
  })
  if (card && card.claim !== 'foreign') return { card }
  return readAt >= request.at ? 'wrong' : 'wait'
}
