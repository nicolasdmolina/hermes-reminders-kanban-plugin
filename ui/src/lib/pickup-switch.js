// Contract (backend owned elsewhere): GET /pickup-owner and plugin.reminders-kanban.pickup.status
// answer { status, protocol, me, peer, owner, enabled, revision, pending: { id, to } | null, ready,
// reason }. A switch is `pickup.switch` on the coordinator (the smaller install UUID), whose answer
// may name a `next` participant and opaque params, forwarded once per phase. Nothing counts as done
// until both Macs, read again, agree.

export const RPC = {
  status: 'plugin.reminders-kanban.pickup.status',
  switch: 'plugin.reminders-kanban.pickup.switch',
  power: 'plugin.reminders-kanban.pickup.power'
}
const PHASES = 6

export class SwitchProblem extends Error {
  constructor(code, detail = null, identities = null) {
    super(code)
    this.code = code
    this.detail = detail
    this.identities = identities
  }
}

const incompatible = status => status?.status === 'ok' && status.protocol !== 1
const ok = status => status?.status === 'ok' && status.protocol === 1 && status.me?.install

/**
 * The two Macs, each pinned to the one route that answered as it: { me, other, byInstall,
 * unreached, peerMissing, strangers }. local: this Mac's GET /pickup-owner. routes:
 * host.profileRoutes() with the same targetProfile as the active backend.
 *
 * - Standalone: no peer, and no other Mac answering; `unreached` lists the registered connections
 *   that did not answer as a Mac with the plugin ({ route, reason }), so the menu can show them.
 * - Paired, the standby offline: other null and `peerMissing` says why. The selected Mac can still
 *   pause and resume pickup; nothing can switch until the peer answers again.
 * - Refuses (throws) when one identity answers on two routes: nothing about the pair is certain.
 *   A Mac that is neither this one nor its known peer (`strangers`) is never treated as the peer.
 */
export async function pairMacs({ local, routes, ask }) {
  if (incompatible(local)) throw new SwitchProblem('protocol_mismatch')
  if (!ok(local)) throw new SwitchProblem('local_unavailable')
  const answers = await Promise.all((routes ?? []).map(async route => {
    try {
      const status = await ask(route, RPC.status, {})
      if (incompatible(status)) return { route, status: null, reason: 'protocol_mismatch' }
      return ok(status) ? { route, status } : { route, status: null, reason: status?.reason ?? 'not_installed' }
    } catch (error) {
      let reason = reasonOf(error)
      if (reason === 'not_installed') {
        // An older gateway has no plugin methods at all: say so rather than "not installed".
        const described = await ask(route, 'runtime.describe', {}).catch(() => null)
        if (described && !(described.capabilities ?? []).includes('plugin-rpc-v1')) reason = 'no_plugin_rpc'
      }
      return { route, status: null, reason }
    }
  }))
  const byInstall = {}
  const identities = Object.create(null)
  let duplicate = null
  for (const answer of answers) {
    if (!answer.status) continue
    const id = answer.status.me.install
    identities[answer.route.connectionId] = id
    if (byInstall[id]) duplicate ??= answer.status.me
    byInstall[id] = answer
  }
  if (duplicate) throw new SwitchProblem('ambiguous', duplicate.mac, identities)
  const me = byInstall[local.me.install]
  if (!me) throw new SwitchProblem('local_unavailable', null, identities)
  const others = Object.values(byInstall).filter(entry => entry !== me)
  const unreached = answers.filter(answer => !answer.status)
  let other = null
  let peerMissing = null
  let strangers = []
  if (local.peer?.install) {
    other = byInstall[local.peer.install] ?? null
    strangers = others.filter(entry => entry !== other)
    if (!other) {
      const reasons = unreached.map(answer => answer.reason)
      const reason = reasons.includes('protocol_mismatch') ? 'protocol_mismatch' : reasons.includes('no_plugin_rpc') ? 'peer_too_old' : 'peer_unreachable'
      peerMissing = new SwitchProblem(reason, local.peer.mac)
    }
  } else if (others.length === 1) {
    other = others[0]
  } else if (others.length > 1) {
    throw new SwitchProblem('ambiguous', null, identities)
  }
  if (other?.status.peer && other.status.peer.install !== local.me.install) {
    const { install, mac } = other.status.me
    strangers.push(other)
    delete byInstall[install]
    unreached.push({ route: other.route, label: mac, reason: 'paired_elsewhere' })
    peerMissing = new SwitchProblem('paired_elsewhere', mac)
    other = null
  }
  return { me, other, byInstall, unreached, peerMissing, strangers, identities }
}

/** `promise`, or a rejection once `ms` pass: for reads only. Desktop's own dial to a Mac that went
 *  away can wait minutes before failing, longer than any request deadline it is given; a read that
 *  gives up here is simply abandoned (its late answer is ignored). Never used for a call that can
 *  change anything: an abandoned write could still land after the person was told it failed. */
export function withDeadline(promise, ms) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

export function reasonOf(error) {
  const text = String(error?.message ?? error)
  if (/-32601|method not found|not loaded/i.test(text)) return 'not_installed'
  if (/plugin-rpc|unknown method/i.test(text)) return 'no_plugin_rpc'
  if (/timed? ?out|timeout/i.test(text)) return 'timeout'
  return 'unreachable'
}

const coordinatorOf = pair => [pair.me, pair.other].filter(Boolean).map(entry => entry.status.me.install).sort()[0]

/**
 * Runs a switch (or resumes one) through to both Macs agreeing. `still()` is false once the page
 * moved to another scope or a newer attempt started: the run stops there, reporting nothing.
 * Returns { owner } on confirmed success; throws SwitchProblem otherwise.
 */
export async function runSwitch({ pair, to, resume = null, id, ask, mutate = ask, probe = mutate, still = () => true }) {
  if (!pair.other) throw pair.peerMissing ?? new SwitchProblem('standalone')
  const coordinator = coordinatorOf(pair)
  const entry = install => pair.byInstall[install]
  const coord = entry(coordinator)
  const peer = coordinator === pair.me.status.me.install ? pair.other : pair.me
  let params
  if (resume) {
    params = { step: 'resume', at: coordinator, id: resume }
  } else {
    if (!entry(to)) throw new SwitchProblem('peer_unreachable')
    // Both Macs, asked again right before begin on their pinned routes: the follower's proof goes
    // to the coordinator, and the revisions are these fresh ones.
    const preflight = async item => {
      let status
      try {
        status = await probe(item.route, RPC.status, { preflight: true })
      } catch {
        throw new SwitchProblem('peer_unreachable', item.status.me.mac)
      }
      if (incompatible(status)) throw new SwitchProblem('protocol_mismatch', item.status.me.mac)
      if (!ok(status) || status.me.install !== item.status.me.install) throw new SwitchProblem('identity_mismatch')
      if (status.pending) throw new SwitchProblem('pending', item.status.me.mac)
      return status
    }
    const [coordNow, peerNow] = await Promise.all([preflight(coord), preflight(peer)])
    if (!still()) throw new SwitchProblem('superseded')
    const ownerNow = coordNow.owner?.install
    const selected = ownerNow ? (ownerNow === coordinator ? coordNow : ownerNow === peerNow.me.install ? peerNow : null) : null
    const enabled = selected ? Boolean(selected.enabled) : Boolean(coordNow.enabled || peerNow.enabled)
    params = { step: 'begin', at: coordinator, peer: peerNow.me, to, id, revision: coordNow.revision, peer_revision: peerNow.revision, peer_proof: peerNow.proof, enabled }
  }
  let target = coord
  for (let phase = 0; phase < PHASES; phase++) {
    let answer
    try {
      answer = await mutate(target.route, RPC.switch, params)
    } catch {
      // The call may have landed: only the journals, read again, can say what happened.
      throw new SwitchProblem('unconfirmed', target.status.me.mac)
    }
    if (!still()) throw new SwitchProblem('superseded')
    if (answer?.status !== 'ok') throw new SwitchProblem(phase === 0 && !resume ? answer?.reason ?? 'refused' : 'unconfirmed', target.status.me.mac)
    if (!answer.next) return confirm({ pair, to: resume ? null : to, ask, still })
    const next = entry(answer.next.install)
    if (!next) throw new SwitchProblem('unconfirmed')
    target = next
    params = answer.next.params
  }
  throw new SwitchProblem('unconfirmed')
}

/** Both Macs read again: success only when both name the same owner (`to`, if given) and nothing
 *  is pending. A timeout or a missing answer is never success. */
export async function confirm({ pair, to, ask, still = () => true }) {
  const read = async entry => {
    const status = await ask(entry.route, RPC.status, {}).catch(() => null)
    if (!ok(status) || status.me.install !== entry.status.me.install) throw new SwitchProblem('unconfirmed')
    return status
  }
  const [mine, theirs] = await Promise.all([read(pair.me), read(pair.other)])
  if (!still()) throw new SwitchProblem('superseded')
  const owner = mine.owner?.install
  if (mine.pending || theirs.pending || !owner || owner !== theirs.owner?.install || (to && owner !== to)) throw new SwitchProblem('unconfirmed')
  return { owner: mine.owner, me: mine, other: theirs }
}

/** Pickup on or off, sent to the selected Mac's backend; confirmed by reading it again. */
export async function setPower({ pair, enabled, ask, mutate = ask, still = () => true }) {
  const install = pair.me.status.owner?.install
  const selected = install ? pair.byInstall[install] : null
  if (!selected) throw new SwitchProblem('peer_unreachable', pair.me.status.owner?.mac)
  let answer
  try {
    answer = await mutate(selected.route, RPC.power, { at: install, revision: selected.status.revision, enabled })
  } catch {
    throw new SwitchProblem('power_unconfirmed', selected.status.me.mac)
  }
  if (!still()) throw new SwitchProblem('superseded')
  if (answer?.status !== 'ok') throw new SwitchProblem(answer?.reason ?? 'refused', selected.status.me.mac)
  const status = await ask(selected.route, RPC.status, {}).catch(() => null)
  if (!ok(status) || status.me.install !== install || Boolean(status.enabled) !== enabled) throw new SwitchProblem('power_unconfirmed', selected.status.me.mac)
  return status
}

export function problemWords(problem, owner) {
  const who = problem?.detail || 'The other Mac'
  const stays = owner ? ` Pickup stays on ${owner}.` : ''
  switch (problem?.code) {
    case 'paired_elsewhere':
      return `${who} is paired with another Mac.`
    case 'peer_unreachable':
      return `${who} can't be reached. Open Hermes on it, then try again.${stays}`
    case 'power_unconfirmed':
      return `${who} didn't confirm the change. Open Agent again to check.`
    case 'peer_too_old':
      return `${who}'s Hermes is too old to hand off pickup. Update Hermes there.${stays}`
    case 'protocol_mismatch':
      return `Update Reminders on both Macs to switch pickup.${stays}`
    case 'ambiguous':
      return `Desktop has at least two connections to the same Mac. Keep one in Settings.${stays}`
    case 'identity_mismatch':
      return `A Mac answered as a different Hermes than before. Nothing changed.${stays}`
    case 'pending':
    case 'interrupted':
    case 'timeout':
    case 'unconfirmed':
      return "The switch isn't confirmed yet. Retry to finish it."
    case 'local_unavailable':
      return "This Mac's Hermes didn't answer."
    case 'superseded':
      return null
    default:
      return `${who} said no (${problem?.code ?? 'refused'}).${stays}`
  }
}

/**
 * The pairing every action (switch, resume, power) runs through, read fresh just before it: the
 * same full discovery and duplicate check as the panel (one identity answering on two distinct
 * connections refuses as ambiguous), with bounded reads. Then `run(pair, still)`.
 */
export async function actOnFreshPair({ local, routes, ask, run, still = () => true }) {
  const pair = await pairMacs({ local, routes, ask })
  if (!still()) throw new SwitchProblem('superseded')
  return run(pair, still)
}
