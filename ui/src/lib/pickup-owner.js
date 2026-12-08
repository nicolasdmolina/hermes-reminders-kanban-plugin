const READINESS = {
  select_lists: 'Choose lists on that board first',
  task_link_setup_required: 'Set up task links on that Mac first',
  list_unavailable: "One of that board's lists is unavailable",
  reminders_access_denied: "That Mac can't read Reminders",
  reminders_unavailable: "That Mac can't read Reminders right now",
  owner_configuration: "That Mac's Hermes can't run board tasks",
  protocol_unavailable: "That Mac's plugin is too old to hand off pickup",
  store_unavailable: "That Mac's plugin store can't be read",
  pickup_lists_unreadable: "That Mac's saved pickup lists can't be read, so it won't start tasks by itself"
}

export const readinessWords = reason => (reason ? READINESS[reason] ?? `Not ready (${reason})` : null)

// Why a registered connection can't be picked yet, and what fixes it.
const UNREACHED = {
  paired_elsewhere: 'Paired with another Mac',
  protocol_mismatch: 'Update Reminders on both Macs',
  sign_in: 'Sign in to it in Desktop',
  not_dialed: 'Not connected yet. Open it once in Desktop',
  no_profile: "Doesn't have this board's profile",
  no_plugin_rpc: 'Update Hermes there',
  not_installed: 'Add Reminders to Hermes there',
  unreachable: "Can't reach it. Open Hermes there",
  timeout: "Can't reach it. Open Hermes there"
}

const nameOf = (mac, me) => (mac?.install && mac.install === me?.install ? 'This Mac' : mac?.mac || 'the other Mac')

export function pickupOwnerView(state, { other = null, acting = false, intent = null } = {}) {
  if (!state) return { label: null, tone: 'muted', busy: true, problem: null, retry: false }
  if (state.status !== 'ok') return { label: 'Unavailable', tone: 'danger', busy: false, problem: readinessWords(state.reason) ?? state.reason ?? null, retry: false }
  if (acting && intent?.to?.install) return { label: `Switching to ${nameOf(intent.to, state.me)}…`, tone: 'pending', busy: true, problem: null, retry: false }
  const pending = state.pending ?? other?.pending ?? null
  if (pending?.to) {
    return { label: `Switching to ${nameOf(pending.to, state.me)}…`, tone: 'pending', busy: true, problem: acting ? null : "The switch hasn't finished. Retry to complete it.", retry: !acting }
  }
  if (!state.peer) return { label: 'This Mac', tone: 'ok', busy: false, problem: null, retry: false }
  if (!state.owner) return { label: 'Not chosen', tone: 'muted', busy: false, problem: null, retry: false }
  const owner = state.owner.install === state.me?.install ? state : other?.me?.install === state.owner.install ? other : null
  const notReady = owner && owner.ready === false ? readinessWords(owner.reason) : null
  return { label: nameOf(state.owner, state.me), tone: notReady ? 'attention' : 'ok', busy: false, problem: notReady, retry: false }
}

export function pickupOwnerChoices(state, pair, problem = null) {
  if (!state?.me) return []
  const owner = state.owner?.install ?? (state.peer ? null : state.me.install)
  const rows = [{ install: state.me.install, label: state.me.mac || 'This Mac', detail: 'This Mac', current: owner === state.me.install, disabled: null }]
  const other = pair?.other?.status
  if (other?.me?.install) {
    rows.push({ install: other.me.install, label: other.me.mac || 'Other Mac', detail: null, current: owner === other.me.install, disabled: null })
  } else if (state.peer?.install) {
    rows.push({ install: state.peer.install, label: state.peer.mac || 'Other Mac', detail: null, current: owner === state.peer.install, disabled: problem ?? 'Checking…' })
  } else {
    // Not paired yet: every other connection Desktop has that did not answer, or that Desktop
    // listed no route for, shown and disabled with what to do about it.
    const seen = new Set()
    for (const entry of [...(pair?.unreached ?? []).map(item => ({ ...item, connectionId: item.route.connectionId })), ...(pair?.missing ?? [])]) {
      if (seen.has(entry.connectionId)) continue
      seen.add(entry.connectionId)
      rows.push({ install: `connection:${entry.connectionId}`, label: entry.label || 'Another Mac', detail: null, current: false, disabled: UNREACHED[entry.reason] ?? UNREACHED.unreachable })
    }
  }
  return rows
}

/**
 * Registered connections Desktop gave this board no route for (host.profileRoutes lists only
 * sources whose profiles it could enumerate), with why, from host.agents(): [{ connectionId, label,
 * reason }]. sources: roster.sources; routes: every route; target: this board's targetProfile;
 * active: this window's connection. Never invents a route: these rows are shown, never asked.
 */
export function missingConnections({ sources, routes, target, active }) {
  const out = []
  for (const source of sources ?? []) {
    if (!source?.connectionId || source.connectionId === active) continue
    const own = (routes ?? []).filter(route => route.connectionId === source.connectionId)
    if (own.some(route => route.targetProfile === target)) continue
    // Desktop lists a connect-on-demand source without dialing it, so it has no route until opened.
    const reason = source.needsSignIn ? 'sign_in' : source.error === 'connect-on-demand' ? 'not_dialed' : source.reachable === false || !own.length ? 'unreachable' : 'no_profile'
    out.push({ connectionId: source.connectionId, label: source.label || null, reason, detail: source.error ?? null })
  }
  return out
}

/**
 * One route per (connection, backend profile): Desktop can list several local profile names on one
 * connection that reach the same backend profile (an SSH source's `default` and a named profile
 * both mapped to targetProfile `research`). Those are one Mac, so one route is kept: on the active
 * connection the route of this board's own profile, else the one whose profile is the target, else
 * the first by profile name. Routes on distinct connections are never merged here; if two answer as
 * the same Mac, pairing refuses that as ambiguous.
 */
export function routeCandidates(routes, { active, profile, target }) {
  const groups = new Map()
  for (const route of routes ?? []) {
    if (route?.targetProfile !== target) continue
    const key = `${route.connectionId}\u0000${route.targetProfile}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(route)
  }
  return [...groups.values()].map(group => {
    const sorted = [...group].sort((a, b) => (a.profile < b.profile ? -1 : a.profile > b.profile ? 1 : 0))
    return (group[0].connectionId === active && group.find(route => route.profile === profile)) || group.find(route => route.profile === target) || sorted[0]
  })
}

/** The pickup switch while paired: always the selected Mac's last confirmed value. While a power
 *  change is out it stays there, busy and disabled, until the selected Mac reads back (never shown
 *  as the requested value before it confirmed). selected: that Mac's status, or null if unknown. */
export function sharedSwitchState({ acting = null, selected = null, switching = false, unconfirmed = false }) {
  const busy = acting === 'power'
  // unconfirmed: the selected Mac's answer is too old to act on (it may be gone). The switch keeps
  // showing what it last confirmed, but nothing can be sent until it answers again.
  return { busy, checked: Boolean(selected?.enabled), disabled: !selected || Boolean(acting) || Boolean(switching) || Boolean(unconfirmed) }
}

// How old the other Mac's last answer may be before it is not trusted for its pickup power, and
// how old before opening Agent asks again.
export const PEER_STALE_MS = 45_000
export const REOPEN_REFETCH_MS = 5_000

/** The selected Mac's status: { selected, unconfirmed }. This Mac's own status is always current
 *  (its backend answers this page). For another Mac the newest of two answers wins, each timed by
 *  when it was asked: the last discovery read (`other`, begun at `otherAt`) and the last value this
 *  page knows for that Mac (`lastKnown`: { status, at }, from a confirmed action's own readback or
 *  an earlier read). So a read that began before an action confirmed never undoes it. The value is
 *  usable while fresh and the Mac still answers; otherwise it is kept for display only, marked
 *  unconfirmed. With no trustworthy value at all, selected is null: the panel says Checking or
 *  Unavailable instead of drawing a switch it does not know. */
export function selectedMac({ state, other, otherAt = 0, lastKnown = null, now = Date.now() }) {
  const install = state?.owner?.install
  if (!install) return { selected: null, unconfirmed: false }
  if (install === state.me?.install) return { selected: state, unconfirmed: false }
  const read = other?.me?.install === install ? { status: other, at: otherAt } : null
  const known = lastKnown?.status?.me?.install === install ? lastKnown : null
  const best = read && (!known || compareSeen(read, known) >= 0) ? read : known
  if (!best) return { selected: null, unconfirmed: true }
  // A Mac that stopped answering (no current read of it) is never acted on, whatever it last said.
  return { selected: best.status, unconfirmed: !read || now - best.at > PEER_STALE_MS }
}

/** The last value worth keeping for the selected Mac: the newer of what this page already knows and
 *  a discovery read (by when each was asked); dropped when another Mac is selected. */
export function rememberSelected(lastKnown, { state, other, otherAt }) {
  const install = state?.owner?.install
  if (!install || install === state.me?.install) return null
  const known = lastKnown?.status?.me?.install === install ? lastKnown : null
  if (other?.me?.install === install && (!known || compareSeen({ status: other, at: otherAt }, known) >= 0)) return { status: other, at: otherAt }
  return known
}

/** Whether opening Agent should ask the other Mac again: its answer is older than a few seconds
 *  (a quick close and reopen does not ask twice). */
export const refetchOnOpen = ({ updatedAt = 0, now = Date.now() }) => now - updatedAt > REOPEN_REFETCH_MS

/** Which of two sightings of one Mac ({ status, at }) is newer: the backend's own revision first
 *  (monotonic per install), the time it was asked or confirmed only when revisions are equal or
 *  missing. > 0 when `a` is newer. */
export function compareSeen(a, b) {
  const ra = a?.status?.revision
  const rb = b?.status?.revision
  if (Number.isInteger(ra) && Number.isInteger(rb) && ra !== rb) return ra - rb
  return (a?.at ?? 0) - (b?.at ?? 0)
}

/** The newer of a read and a confirmed value ({ status, at }), or whichever exists (compareSeen).
 *  A read of an older revision never undoes a confirmed newer one, and the reverse; ties go to the
 *  read. */
export function newerStatus(read, known) {
  if (!known?.status) return read?.status ? read : null
  if (!read?.status) return known
  return compareSeen(read, known) >= 0 ? read : known
}

/** The board's record of what each Mac last said about pickup, per board scope (kept in the same
 *  query client as discovery, so it outlives the popover and the board's own mount): { me, installs:
 *  { [install]: { status, at } } }. Every status seen goes in through `absorb`: a local read, a
 *  discovery read, an action's own readback. An entry only moves forward (compareSeen), so a delayed
 *  readback never overwrites a newer read, and a stale read never revives a finished switch. It
 *  feeds what pending and owner views say; never power or reachability, which stay discovery's. */
export const EMPTY_LEDGER = Object.freeze({ me: null, installs: Object.freeze({}) })

/** The ledger for this Mac's install: one kept for another install (a different backend answered
 *  this scope) starts over, so no unrelated Mac's authority carries across. */
export function ledgerFor(ledger, me) {
  if (!me) return ledger ?? EMPTY_LEDGER
  return ledger?.me === me ? ledger : { me, installs: {} }
}

/** `status` (a pickup status answer) seen at `at`, kept only if it is newer than what the ledger has
 *  for that install. `local`: this Mac's own answer, which also names the ledger's install. */
export function absorb(ledger, status, at, { local = false } = {}) {
  if (status?.status !== 'ok' || !status.me?.install) return ledger ?? EMPTY_LEDGER
  const base = local ? ledgerFor(ledger, status.me.install) : ledger ?? EMPTY_LEDGER
  const id = status.me.install
  const seen = { status, at }
  const prev = base.installs[id]
  if (prev && compareSeen(prev, seen) > 0) return base
  return { ...base, installs: { ...base.installs, [id]: seen } }
}

/** The Mac a switch is on its way to, for the header: the one this page started (from the click),
 *  else one either Mac reports pending. `state` and `other` are the newest known statuses
 *  (newerStatus), so a stale read never shows a switch that already finished. */
export const switchingTarget = ({ intent = null, state = null, other = null }) => intent?.to ?? state?.pending?.to ?? other?.pending?.to ?? null
