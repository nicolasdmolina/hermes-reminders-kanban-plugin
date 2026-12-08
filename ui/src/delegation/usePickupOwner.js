// Which Mac picks up (docs/adr/005-agent-settings.md). This Mac's GET /pickup-owner, and the paired
// Mac asked over its own gateway without switching to it: host.profileRoutes() (credential-free
// routes, same targetProfile as the active backend) → host.requestProfile(route, 'plugin.
// reminders-kanban.pickup.*'). No URL or credential passes through the plugin.
import { atom, host, randomUuid, useQuery, useQueryClient } from '@hermes/plugin-sdk'
import { useEffect, useMemo, useRef, useState } from 'react'

import { isRouted, queryKey, request } from '../api/client.js'
import { actOnFreshPair, pairMacs, problemWords, runSwitch, setPower, SwitchProblem, withDeadline } from '../lib/pickup-switch.js'
import { absorb, EMPTY_LEDGER, missingConnections, newerStatus, refetchOnOpen, rememberSelected, routeCandidates, selectedMac } from '../lib/pickup-owner.js'
import { classifyError } from '../lib/state.js'

// Desktop starts its RPC timeout only after dialing. Bound discovery before it opens a connection.
const ASK_MS = 10_000
const PREFLIGHT_MS = 60_000
const ROSTER_MS = 15_000
const DISCOVERY_MS = 30_000
const MUTATE_MS = 90_000
const ask = (route, method, params) => withDeadline(host.requestProfile(route, method, params, ASK_MS), ASK_MS)
const probe = (route, method, params) => withDeadline(host.requestProfile(route, method, params, MUTATE_MS), PREFLIGHT_MS)
const mutate = (route, method, params) => host.requestProfile(route, method, params, MUTATE_MS)
const discoverable = () => typeof host.profileRoutes === 'function' && typeof host.requestProfile === 'function'

/** The selected Mac when it is not this one: { mac, install, connectionId, profile }. Read by the
 *  task dialog, so Delegate there can offer that Mac's board instead of a refusal. */
export const $selectedElsewhere = atom(null)

/** The board's routes: { all, board (same targetProfile as the active backend), target, active }.
 *  host.profileRoutes lists only sources whose profiles Desktop could enumerate. */
async function boardRoutes(scope) {
  const active = (typeof host.activeConnectionId === 'function' && host.activeConnectionId()) || 'local'
  const all = await withDeadline(host.profileRoutes(), ROSTER_MS)
  const mine = all.find(route => route.connectionId === active && route.profile === scope[1]) ?? all.find(route => route.connectionId === active)
  const target = mine?.targetProfile ?? scope[1]
  return { all, board: routeCandidates(all, { active, profile: scope[1], target }), target, active }
}

/** Every registered connection with whether Desktop could reach it (host.agents(): labels and
 *  reachability only, no endpoints); the plain connection list on a build without it. */
async function registeredSources() {
  if (typeof host.agents === 'function') {
    try {
      const roster = await withDeadline(host.agents(), ROSTER_MS)
      if (Array.isArray(roster?.sources)) return roster.sources
    } catch {
      // fall through to the plain list
    }
  }
  if (typeof host.connections !== 'function') return null
  try {
    return (await withDeadline(host.connections(), ROSTER_MS)).map(connection => ({ connectionId: connection.id, label: connection.label || connection.host || null }))
  } catch {
    return null
  }
}

// A failed inventory cannot clear a known duplicate. A successful scan clears it once its
// conflicting connections have answered separately or disappeared from this board.
function keepIdentityConflict(previous, next) {
  if (!previous?.conflicts && !next.problem?.identities) return next
  const identities = new Map(Object.entries(previous?.conflicts ?? {}))
  for (const connection of identities.keys()) {
    if (next.otherProfiles?.includes(connection) || (next.registered && !next.registered.includes(connection))) identities.delete(connection)
  }
  for (const [connection, install] of Object.entries(next.identities ?? next.problem?.identities ?? {})) identities.set(connection, install)
  const counts = new Map()
  for (const install of identities.values()) counts.set(install, (counts.get(install) ?? 0) + 1)
  const conflicts = [...identities].filter(([, install]) => counts.get(install) > 1)
  if (!conflicts.length) return next
  const problem = next.problem?.code === 'ambiguous' ? next.problem : previous.problem
  return { discovery: next.discovery, discoveryFailed: next.discoveryFailed, problem, conflicts: Object.fromEntries(conflicts) }
}

export function usePickupOwner(scope, open) {
  const client = useQueryClient()
  const key = queryKey(scope, 'pickup-owner')
  const ledgerKey = queryKey(scope, 'pickup-ledger')
  // The ledger, shared by every mount of this board (it outlives the popover and the board itself).
  const ledgerQuery = useQuery({ queryKey: ledgerKey, queryFn: () => client.getQueryData(ledgerKey) ?? EMPTY_LEDGER, initialData: EMPTY_LEDGER, enabled: false, staleTime: Infinity, gcTime: 30 * 60_000 })
  const local = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const startedAt = Date.now()
      const read = await request(scope, '/pickup-owner')
      if (!signal.aborted && read?.status === 'ok') {
        client.setQueryData(ledgerKey, current => absorb(current, read, startedAt, { local: true }))
      }
      return read && typeof read === 'object' ? { ...read, startedAt } : read
    },
    enabled: () => isRouted(scope),
    retry: 1,
    staleTime: 10_000,
    refetchInterval: current => ((current?.state ? current.state.data : current)?.pending ? 3000 : 30_000)
  })
  // This Mac's status is the newest of every answer seen for it (its GETs and actions' readbacks),
  // so a read that began before Retry confirmed, or one cached from an earlier visit, never brings
  // back a switch that already finished; a later operation (a higher revision) still shows.
  const read = local.data?.status === 'ok' ? local.data : null
  const install = read?.me?.install
  const ledger = read && ledgerQuery.data?.me === read.me?.install ? ledgerQuery.data : null
  const state = read ? newerStatus({ status: read, at: read.startedAt ?? 0 }, ledger?.installs[read.me.install] ?? null).status : null
  const missing = local.isError && classifyError(local.error).kind === 'backend_missing'
  const paired = Boolean(state?.peer?.install)
  const pairKey = queryKey(scope, install, state?.peer?.install, 'pickup-pair')
  const visit = useMemo(() => ({ since: Date.now(), lastKnown: null }), [install])
  // Only the local GET can bind this scope to a different installation.
  const record = (status, at) => {
    if (status?.status === 'ok' && isRouted(scope)) {
      client.setQueryData(ledgerKey, current => current?.me === install ? absorb(current, status, at) : current)
    }
  }
  const pair = useQuery({
    queryKey: pairKey,
    structuralSharing: keepIdentityConflict,
    // Never throws and never hangs: a failed or slow look replaces the last answer (so an old answer
    // is never kept as if current), with what is known about why.
    queryFn: () =>
      withDeadline(discover(), DISCOVERY_MS).catch(error =>
        error instanceof SwitchProblem ? { discovery: true, problem: error } : { discovery: true, problem: new SwitchProblem('peer_unreachable', state?.peer?.mac) }
      ),
    enabled: () => Boolean(state) && (open || paired) && isRouted(scope),
    retry: false,
    staleTime: 15_000,
    refetchInterval: paired ? 30_000 : false
  })
  async function discover() {
    // When this read began: a value confirmed by an action after that time wins over it.
    const startedAt = Date.now()
    if (!discoverable()) return { discovery: false }
    const roster = withDeadline(registeredSources(), ROSTER_MS).catch(() => null)
    let routes
    try {
      routes = await boardRoutes(scope)
    } catch {
      // Desktop could not list its connections: say so, and let the person look again.
      return { discovery: true, discoveryFailed: true }
    }
    const [found, sources] = await Promise.all([
      pairMacs({ local: state, routes: routes.board, ask }).catch(error => {
        if (error instanceof SwitchProblem) return { problem: error }
        throw error
      }),
      roster
    ])
    const missing = missingConnections({ sources, routes: routes.all, target: routes.target, active: routes.active })
    const reachable = new Set((sources ?? []).filter(source => source.reachable === true).map(source => source.connectionId))
    const inventory = {
      registered: sources && [...new Set([...sources, ...routes.all].map(entry => entry.connectionId))],
      otherProfiles: missing.filter(entry => entry.reason === 'no_profile' && reachable.has(entry.connectionId)).map(entry => entry.connectionId)
    }
    if (found.problem) return { discovery: true, ...inventory, problem: found.problem }
    record(found.me?.status, startedAt)
    record(found.other?.status, startedAt)
    // Registered connections that did not answer as a Mac with the plugin, or that Desktop
    // listed no route for, by their own names. A missing route is shown, never made up.
    const names = Object.fromEntries((sources ?? []).map(source => [source.connectionId, source.label]))
    const unreached = found.unreached.map(entry => ({ ...entry, label: entry.label ?? names[entry.route.connectionId] ?? null }))
    return { discovery: true, ...found, ...inventory, unreached, missing, startedAt }
  }
  // Opening Agent asks the other Mac again unless it answered moments ago, cancelling a look that
  // may still be stuck on a Mac that went away.
  // A board (re)mounted with a discovery from an earlier visit asks again too: only this visit's
  // reading counts for the other Mac's power.
  useEffect(() => {
    const earlier = pair.data && (pair.data.startedAt ?? 0) < visit.since
    if (open && paired && (earlier || refetchOnOpen({ updatedAt: pair.dataUpdatedAt }))) void pair.refetch({ cancelRefetch: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, paired, visit])
  // The selected Mac's last answer, kept for display when it stops answering (this hook is per
  // board scope, so a scope change starts empty; another selected Mac drops it).
  const pairAt = pair.data?.other ? pair.data.startedAt ?? pair.dataUpdatedAt : 0
  // For power and liveness, only this visit's discovery read of the other Mac counts.
  const pairOther = pairAt >= visit.since ? pair.data?.other?.status ?? null : null
  visit.lastKnown = rememberSelected(visit.lastKnown, { state, other: pairOther, otherAt: pairAt })
  // The other Mac as the views show its owner and pending switch: its newest answer in the ledger
  // (selected or standby alike). Reachability, identity and power stay discovery's.
  const peerInstall = state?.peer?.install ?? pair.data?.other?.status?.me?.install ?? null
  const otherStatus = (peerInstall && ledger?.installs[peerInstall]?.status) || pairOther
  // The other Mac's answer ages even when nothing re-renders: look at the clock now and then.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!paired) return undefined
    const timer = setInterval(() => setNow(Date.now()), 5_000)
    return () => clearInterval(timer)
  }, [paired])
  const [action, setAction] = useState(null)
  const currentAction = action?.visit === visit ? action : null
  const attempt = useRef(0)

  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: key, exact: true }), client.invalidateQueries({ queryKey: pairKey, exact: true })])

  const guarded = async (kind, run, target = null) => {
    const mine = ++attempt.current
    const still = () => attempt.current === mine && isRouted(scope) && client.getQueryData(key)?.me?.install === install
    setAction({ visit, kind, intent: target ? { attempt: mine, to: target } : null })
    let sent = false
    let problem = null
    try {
      const fresh = await request(scope, '/pickup-owner')
      if (!still()) return { superseded: true }
      if (fresh?.status !== 'ok') throw new SwitchProblem('local_unavailable')
      if (fresh.me?.install !== install) return { superseded: true }
      // Full discovery, duplicate check included, for every action; a silent standby only costs its
      // bounded read and never blocks this Mac's own power.
      const routes = await boardRoutes(scope)
      return { ok: true, result: await actOnFreshPair({ local: fresh, routes: routes.board, ask, still, run: (current, alive) => ((sent = true), run(current, alive)) }) }
    } catch (error) {
      const issue = error instanceof SwitchProblem ? error : new SwitchProblem(!sent ? 'local_unavailable' : kind === 'power' ? 'power_unconfirmed' : 'unconfirmed')
      if (issue.code !== 'superseded' && still()) problem = problemWords(issue, ownerName(state))
      return { problem: issue }
    } finally {
      if (attempt.current === mine) setAction(problem ? { visit, problem } : null)
      void refresh()
    }
  }

  const keepConfirmed = (...statuses) => {
    const at = Date.now()
    for (const status of statuses) {
      if (status?.status !== 'ok' || !status.me?.install) continue
      record(status, at)
      if (status.me.install !== install) {
        const known = visit.lastKnown?.status?.me?.install === status.me.install ? visit.lastKnown : null
        visit.lastKnown = newerStatus({ status, at }, known)
      }
    }
    setNow(at)
  }

  const confirmSwitch = async (current, still, options) => {
    const result = await runSwitch({ pair: current, ...options, ask, mutate, probe, still })
    if (still()) keepConfirmed(result.me, result.other)
    return result
  }

  /** { install, mac } for a Mac in the menu, by the name its own backend reported. */
  const macNamed = install => {
    const known = [state?.me, state?.peer, pair.data?.other?.status?.me].find(mac => mac?.install === install)
    return { install, mac: known?.mac ?? null }
  }

  const ownerName = current => (current?.owner?.install === current?.me?.install ? 'this Mac' : current?.owner?.mac ?? null)

  return {
    supported: !missing,
    loading: local.isPending,
    refresh,
    state,
    error: local.isError && !missing ? classifyError(local.error) : null,
    paired,
    discovery: pair.data?.discovery ?? (discoverable() ? null : false),
    pair: pair.data?.me ? pair.data : null,
    // The other Mac's status for pending/switching views (newest of read and confirmed readback).
    otherStatus,
    // The selected Mac's status, and whether it is too old to act on (lib/pickup-owner selectedMac).
    selection: selectedMac({ state, other: pairOther, otherAt: pairAt, lastKnown: visit.lastKnown, now: Math.max(now, pair.dataUpdatedAt) }),
    pairProblem: pair.data?.problem ? problemWords(pair.data.problem, ownerName(state)) : pair.data?.peerMissing ? problemWords(pair.data.peerMissing, ownerName(state)) : pair.isError ? problemWords(new SwitchProblem('peer_unreachable', state?.peer?.mac), ownerName(state)) : null,
    asking: pair.isFetching,
    discoveryFailed: Boolean(pair.data?.discoveryFailed),
    /** Look for the other Mac again (after opening Hermes there, signing in, …). */
    lookAgain: () => void pair.refetch(),
    acting: currentAction?.kind ?? null,
    intent: currentAction?.intent ?? null,
    problem: currentAction?.problem ?? null,
    choose: to => guarded('switch', (current, still) => confirmSwitch(current, still, { to, id: randomUuid() }), macNamed(to)),
    resume: () =>
      guarded('resume', (current, still) => {
        const coordinator = [current.me, current.other].filter(Boolean).sort((a, b) => (a.status.me.install < b.status.me.install ? -1 : 1))[0]
        const id = coordinator?.status.pending?.id
        if (!id) throw new SwitchProblem('unconfirmed')
        return confirmSwitch(current, still, { resume: id })
      }),
    power: enabled => guarded('power', async (current, still) => {
      const status = await setPower({ pair: current, enabled, ask, mutate, still })
      if (still()) keepConfirmed(status)
      return status
    })
  }
}

export function elsewhereOf(owner) {
  const install = owner.state?.owner?.install
  if (!install || install === owner.state?.me?.install) return null
  const entry = owner.pair?.byInstall?.[install]
  return { install, mac: owner.state.owner.mac, connectionId: entry?.route.connectionId ?? null, profile: entry?.route.profile ?? null }
}

export async function openSelected(elsewhere) {
  if (!elsewhere?.connectionId || typeof host.ensureAgent !== 'function') return false
  try {
    await host.ensureAgent(elsewhere.connectionId, elsewhere.profile ?? 'default')
    // ensureAgent only switches the gateway; it lands on the board only once we navigate there
    // (as openElsewhere does), and only if the switch really landed on that connection.
    if (((typeof host.activeConnectionId === 'function' && host.activeConnectionId()) || 'local') !== elsewhere.connectionId) throw new Error('switch did not land')
    if (typeof host.navigate === 'function') host.navigate('/reminders-kanban')
    return true
  } catch {
    return false
  }
}
