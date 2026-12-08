import assert from 'node:assert/strict'
import { test } from 'node:test'

import { problemText } from '../src/lib/delegation-outcomes.js'
import { absorb, compareSeen, EMPTY_LEDGER, ledgerFor, missingConnections, newerStatus, pickupOwnerChoices, pickupOwnerView, PEER_STALE_MS, readinessWords, refetchOnOpen, rememberSelected, REOPEN_REFETCH_MS, routeCandidates, selectedMac, sharedSwitchState, switchingTarget } from '../src/lib/pickup-owner.js'
import { actOnFreshPair, confirm, pairMacs, problemWords, runSwitch, setPower, SwitchProblem, withDeadline } from '../src/lib/pickup-switch.js'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const book = { install: A, mac: 'MacBook Pro' }
const mini = { install: B, mac: 'Mac mini' }
const status = (me, extra = {}) => ({ status: 'ok', protocol: 1, me, peer: me === book ? mini : book, owner: book, enabled: true, revision: 3, pending: null, ready: true, reason: null, ...extra })

test('the row names the confirmed owner, and a pending switch from either Mac', () => {
  assert.equal(pickupOwnerView(null).busy, true)
  assert.equal(pickupOwnerView(status(book)).label, 'This Mac')
  assert.equal(pickupOwnerView(status(book, { owner: mini })).label, 'Mac mini')
  assert.equal(pickupOwnerView(status(book, { peer: null, owner: null })).label, 'This Mac')
  const theirs = pickupOwnerView(status(book), { other: status(mini, { pending: { id: 'x', to: mini } }) })
  assert.deepEqual([theirs.label, theirs.retry], ['Switching to Mac mini…', true])
  assert.equal(pickupOwnerView(status(book, { pending: { id: 'x', to: mini } }), { acting: true }).retry, false)
  const notReady = pickupOwnerView(status(book, { owner: mini }), { other: status(mini, { ready: false, reason: 'task_link_setup_required' }) })
  assert.match(notReady.problem, /task links/)
})

test('choices use each Mac\'s own name; an unreachable peer is disabled with the reason', () => {
  const pair = { other: { status: status(mini) } }
  assert.deepEqual(pickupOwnerChoices(status(book), pair).map(c => [c.label, c.current, c.disabled]), [['MacBook Pro', true, null], ['Mac mini', false, null]])
  assert.equal(pickupOwnerChoices(status(book), null, "Mac mini can't be reached.")[1].disabled, "Mac mini can't be reached.")
})

function macs(script) {
  const routes = [{ connectionId: 'local', profile: 'default', targetProfile: 'default' }, { connectionId: 'mini', profile: 'default', targetProfile: 'default' }]
  const owner = { local: book, mini }
  const calls = []
  const ask = async (route, method, params) => {
    calls.push([owner[route.connectionId].mac, method.split('.').pop(), params])
    return script(owner[route.connectionId], method.split('.').pop(), params)
  }
  return { routes, ask, calls }
}

test('a first-pair offer belongs only to the Mac named by its coordinator', async () => {
  const replacement = { install: '33333333-3333-4333-8333-333333333333', mac: 'Replacement' }
  const local = status(mini, { peer: null, owner: null })
  let partner = replacement
  const world = macs(me => me === mini ? local : status(book, { peer: partner, owner: null, pending: { id: 'offered', to: book } }))
  const discover = () => pairMacs({ local, routes: world.routes, ask: world.ask })
  const foreign = await discover()
  assert.equal(foreign.other, null)
  assert.equal(foreign.byInstall[A], undefined)
  assert.equal(pickupOwnerChoices(local, foreign)[1].disabled, 'Paired with another Mac')
  await assert.rejects(runSwitch({ pair: foreign, resume: 'offered', ask: world.ask }), { code: 'paired_elsewhere' })
  assert.ok(world.calls.every(([, method]) => method === 'status'))

  partner = mini
  const own = await discover()
  assert.equal(own.other.status.pending.id, 'offered')
  assert.equal(pickupOwnerView(local, { other: own.other.status }).retry, true)
})

test('a switch: preflight both, begin on the coordinator, relay every hop once, then both agree', async () => {
  let done = false
  const hops = [B, A, B, A]
  const world = macs((me, method, params) => {
    if (method === 'status') return { ...status(me, done ? { owner: mini } : {}), ...(params.preflight ? { proof: `proof-${me.mac}` } : {}) }
    if (params.step === 'begin' || params.step === 'apply' || params.step === 'finish') {
      const next = hops.shift()
      if (!next) {
        done = true
        return { status: 'ok', next: null }
      }
      return { status: 'ok', next: { install: next, params: { step: hops.length % 2 ? 'apply' : 'finish', at: next, receipt: 'r' } } }
    }
  })
  const pair = await pairMacs({ local: status(book), routes: world.routes, ask: world.ask })
  const result = await runSwitch({ pair, to: B, id: 'switch-1', ask: world.ask })
  assert.equal(result.owner.install, B)
  const begin = world.calls.find(call => call[2].step === 'begin')
  assert.equal(begin[0], 'MacBook Pro')
  assert.deepEqual([begin[2].peer, begin[2].peer_proof, begin[2].revision, begin[2].enabled], [mini, 'proof-Mac mini', 3, true])
  assert.equal(world.calls.filter(call => call[1] === 'switch').length, 5)
})

test('a timeout, a stranger, or a mismatch is never success', async () => {
  const world = macs((me, method, params) => {
    if (method === 'status') return status(me, params.preflight ? { proof: 'p' } : {})
    throw new Error('Request timed out')
  })
  const pair = await pairMacs({ local: status(book), routes: world.routes, ask: world.ask })
  await assert.rejects(runSwitch({ pair, to: B, id: 'x', ask: world.ask }), error => error.code === 'unconfirmed' && !/stays/.test(problemWords(error, 'this Mac')))
  await assert.rejects(confirm({ pair, to: B, ask: world.ask }), error => error.code === 'unconfirmed')
  const silent = macs((me, method) => (me === mini ? Promise.reject(new Error('socket closed')) : status(me)))
  assert.equal((await pairMacs({ local: status(book), routes: silent.routes, ask: silent.ask })).peerMissing.code, 'peer_unreachable')
  const twice = macs(() => status(book))
  await assert.rejects(pairMacs({ local: status(book), routes: twice.routes, ask: twice.ask }), error => error.code === 'ambiguous')
  assert.match(problemWords(new SwitchProblem('peer_unreachable', 'Mac mini'), 'this Mac'), /Mac mini can't be reached\. Open Hermes on it, then try again\. Pickup stays on this Mac\./)
})

test('pickup power goes to the selected Mac and is confirmed by reading it again', async () => {
  let enabled = true
  const world = macs((me, method, params) => {
    if (method === 'power') {
      enabled = params.enabled
      return status(me, { owner: mini, enabled })
    }
    return status(me, { owner: mini, enabled: me === mini ? enabled : false })
  })
  const pair = await pairMacs({ local: status(book, { owner: mini }), routes: world.routes, ask: world.ask })
  const after = await setPower({ pair, enabled: false, ask: world.ask })
  assert.equal(after.enabled, false)
  assert.deepEqual(world.calls.find(call => call[1] === 'power'), ['Mac mini', 'power', { at: B, revision: 3, enabled: false }])
})

test('a different handoff version is unavailable at discovery and before a switch', async () => {
  let version = 2
  const world = macs(me => status(me, me === mini ? { protocol: version } : {}))
  const unpaired = status(book, { owner: null, peer: null })
  const discover = local => pairMacs({ local, routes: world.routes, ask: world.ask })
  const first = await discover(unpaired)
  assert.equal(first.other, null)
  assert.match(pickupOwnerChoices(unpaired, first)[1].disabled, /update Reminders/i)
  const paired = await discover(status(book))
  await assert.rejects(runSwitch({ pair: paired, to: B, id: 'x', ask: world.ask }), error => error.code === 'protocol_mismatch')
  version = 1
  const ready = await discover(status(book))
  version = 2
  await assert.rejects(runSwitch({ pair: ready, to: B, id: 'x', ask: world.ask }), error => error.code === 'protocol_mismatch')
  assert.ok(world.calls.every(([, method]) => method === 'status'))
})

test('unreadable pickup lists read in plain words', () => {
  assert.match(problemText({ status: 'attention', reason: 'pickup_lists_unreadable' }), /can't be read, so pickup won't start tasks by itself/)
  assert.match(readinessWords('pickup_lists_unreadable'), /can't be read, so it won't start tasks by itself/)
})

test('paired with the standby offline: the selected Mac still pauses, nothing can switch', async () => {
  let enabled = true
  const world = macs((me, method, params) => {
    if (me === mini) throw new Error('socket closed')
    if (method === 'power') {
      enabled = params.enabled
      return status(me, { enabled })
    }
    return status(me, { enabled })
  })
  const pair = await pairMacs({ local: status(book), routes: world.routes, ask: world.ask })
  assert.equal(pair.other, null)
  assert.equal(pair.peerMissing.code, 'peer_unreachable')
  assert.match(problemWords(pair.peerMissing, 'this Mac'), /Mac mini can't be reached\. Open Hermes on it/)
  const after = await setPower({ pair, enabled: false, ask: world.ask })
  assert.equal(after.enabled, false)
  await assert.rejects(runSwitch({ pair, to: B, id: 'x', ask: world.ask }), error => error.code === 'peer_unreachable')
  assert.equal(world.calls.filter(call => call[1] === 'switch').length, 0)
  // The row names the owner and says why switching waits; Mac mini stays listed, disabled.
  const choices = pickupOwnerChoices(status(book), pair, problemWords(pair.peerMissing, 'this Mac'))
  assert.deepEqual(choices.map(c => [c.label, Boolean(c.disabled)]), [['MacBook Pro', false], ['Mac mini', true]])
})

test('paired with the selected Mac offline: no power and no switch from here', async () => {
  const world = macs((me, method) => {
    if (me === mini) throw new Error('socket closed')
    return status(me, { owner: mini })
  })
  const pair = await pairMacs({ local: status(book, { owner: mini }), routes: world.routes, ask: world.ask })
  await assert.rejects(setPower({ pair, enabled: false, ask: world.ask }), error => error.code === 'peer_unreachable')
  assert.equal(world.calls.filter(call => call[1] === 'power').length, 0)
})

test('first pairing: an unreachable or older connection is listed, disabled, with what to do', async () => {
  const world = macs((me, method) => {
    if (me === mini && method === 'describe') return { capabilities: ['durable-admission-v1'] }
    if (me === mini) throw new Error('-32601 method not found')
    return status(me, { peer: null, owner: null })
  })
  const local = status(book, { peer: null, owner: null })
  const pair = await pairMacs({ local, routes: world.routes, ask: world.ask })
  assert.equal(pair.other, null)
  assert.deepEqual(pair.unreached.map(entry => entry.reason), ['no_plugin_rpc'])
  const choices = pickupOwnerChoices(local, { ...pair, unreached: pair.unreached.map(entry => ({ ...entry, label: 'Studio' })) })
  assert.deepEqual(choices.map(c => [c.label, c.current, c.disabled]), [['MacBook Pro', true, null], ['Studio', false, 'Update Hermes there']])
  const offline = macs((me, method) => (me === mini ? Promise.reject(new Error('socket closed')) : local))
  const lone = await pairMacs({ local, routes: offline.routes, ask: offline.ask })
  assert.equal(pickupOwnerChoices(local, lone)[1].disabled, "Can't reach it. Open Hermes there")
})

test('a registered connection Desktop listed no route for is shown with why, never asked', () => {
  const sources = [
    { connectionId: 'local', label: 'MacBook Pro', reachable: true },
    { connectionId: 'mini', label: 'Mac mini', reachable: false, error: 'roster enumeration timed out' },
    { connectionId: 'cloud', label: 'Cloud', reachable: true, needsSignIn: true },
    { connectionId: 'lab', label: 'Lab', reachable: true },
    { connectionId: 'studio', label: 'Studio', reachable: false, error: 'connect-on-demand' }
  ]
  const routes = [
    { connectionId: 'local', profile: 'default', targetProfile: 'default' },
    { connectionId: 'lab', profile: 'work', targetProfile: 'work' }
  ]
  const missing = missingConnections({ sources, routes, target: 'default', active: 'local' })
  assert.deepEqual(missing.map(m => [m.label, m.reason]), [['Mac mini', 'unreachable'], ['Cloud', 'sign_in'], ['Lab', 'no_profile'], ['Studio', 'not_dialed']])
  const local = status(book, { peer: null, owner: null })
  const choices = pickupOwnerChoices(local, { unreached: [], missing })
  assert.deepEqual(choices.map(c => [c.label, c.disabled]), [
    ['MacBook Pro', null],
    ['Mac mini', "Can't reach it. Open Hermes there"],
    ['Cloud', 'Sign in to it in Desktop'],
    ['Lab', "Doesn't have this board's profile"],
    ['Studio', 'Not connected yet. Open it once in Desktop']
  ])
  // One Mac alone: nothing extra.
  assert.deepEqual(missingConnections({ sources: sources.slice(0, 1), routes, target: 'default', active: 'local' }), [])
  assert.equal(pickupOwnerChoices(local, { unreached: [], missing: [] }).length, 1)
})

test('aliases of one connection and backend profile are one Mac; distinct connections stay distinct', async () => {
  const ssh = [
    { connectionId: 'mini', mode: 'remote', profile: 'default', targetProfile: 'research' },
    { connectionId: 'mini', mode: 'remote', profile: 'research', targetProfile: 'research' },
    { connectionId: 'local', mode: 'local', profile: 'research', targetProfile: 'research' },
    { connectionId: 'local', mode: 'local', profile: 'other', targetProfile: 'other' }
  ]
  const picked = routeCandidates(ssh, { active: 'local', profile: 'research', target: 'research' })
  assert.deepEqual(picked.map(r => `${r.connectionId}/${r.profile}`), ['mini/research', 'local/research'])
  // On the active connection its own scoped route wins, even when another alias sorts first.
  const active = routeCandidates(
    [
      { connectionId: 'mini', profile: 'alpha', targetProfile: 'research' },
      { connectionId: 'mini', profile: 'zed', targetProfile: 'research' }
    ],
    { active: 'mini', profile: 'zed', target: 'research' }
  )
  assert.deepEqual(active.map(r => r.profile), ['zed'])
  // Neither alias is the target or the active one: the first by name, deterministically.
  const neither = routeCandidates(
    [
      { connectionId: 'mini', profile: 'b', targetProfile: 'research' },
      { connectionId: 'mini', profile: 'a', targetProfile: 'research' }
    ],
    { active: 'local', profile: 'research', target: 'research' }
  )
  assert.deepEqual(neither.map(r => r.profile), ['a'])
  // Two aliases on one connection answering as the same Mac no longer read as ambiguous…
  const answers = { mini: mini, local: book }
  const ask = async route => status(answers[route.connectionId])
  const pair = await pairMacs({ local: status(book), routes: picked, ask })
  assert.equal(pair.other.status.me.install, B)
  // …but the same Mac answering on two distinct connections is still refused.
  const twoConnections = [
    { connectionId: 'local', profile: 'research', targetProfile: 'research' },
    { connectionId: 'mini', profile: 'research', targetProfile: 'research' },
    { connectionId: 'mini-tailnet', profile: 'research', targetProfile: 'research' }
  ]
  const twice = async route => status(route.connectionId === 'local' ? book : mini)
  await assert.rejects(pairMacs({ local: status(book), routes: routeCandidates(twoConnections, { active: 'local', profile: 'research', target: 'research' }), ask: twice }), error => error.code === 'ambiguous')
})

test('the paired pickup switch shows only the confirmed value while a power change is out', () => {
  const on = { enabled: true }
  assert.deepEqual(sharedSwitchState({ selected: on }), { busy: false, checked: true, disabled: false })
  // Turning it off: still on, busy and disabled, until the selected Mac reads back.
  assert.deepEqual(sharedSwitchState({ acting: 'power', selected: on }), { busy: true, checked: true, disabled: true })
  assert.deepEqual(sharedSwitchState({ selected: { enabled: false } }), { busy: false, checked: false, disabled: false })
  assert.equal(sharedSwitchState({ selected: null }).disabled, true)
  assert.equal(sharedSwitchState({ selected: on, switching: true }).disabled, true)
  assert.equal(sharedSwitchState({ acting: 'switch', selected: on }).busy, false)
})

test('a switch this page started names its target from the click until both Macs confirm', () => {
  const longName = { install: B, mac: 'Nicolas’s Mac mini in the upstairs office' }
  const intent = { attempt: 2, to: longName }
  const mid = pickupOwnerView(status(book), { other: status(mini), acting: true, intent })
  assert.deepEqual([mid.label, mid.busy, mid.tone, mid.retry], ['Switching to Nicolas’s Mac mini in the upstairs office…', true, 'pending', false])
  // Ownership is still the confirmed one underneath: the menu marks this Mac current.
  assert.equal(pickupOwnerChoices(status(book), { other: { status: status(mini) } }).find(c => c.current).label, 'MacBook Pro')
  // A stale attempt (the hook no longer acting) never shows progress.
  assert.equal(pickupOwnerView(status(book), { other: status(mini), acting: false, intent }).label, 'This Mac')
  // Both Macs confirmed: the new owner, by name.
  assert.equal(pickupOwnerView(status(book, { owner: mini }), { other: status(mini, { owner: mini }) }).label, 'Mac mini')
  // A failed attempt with a switch left pending falls back to Retry, not progress.
  const left = pickupOwnerView(status(book, { pending: { id: 'x', to: mini } }), { acting: false, intent: null })
  assert.deepEqual([left.label, left.retry], ['Switching to Mac mini…', true])
})

test('a dead dial is bounded: the peer reads as unreachable in time, and a late answer changes nothing', async () => {
  let late
  const never = new Promise(resolve => (late = resolve)) // Desktop still redialing the Mini
  const world = macs((me, method) => (me === mini ? never : status(me)))
  const bounded = (route, method, params) => withDeadline(world.ask(route, method, params), 20)
  const started = Date.now()
  const pair = await pairMacs({ local: status(book), routes: world.routes, ask: bounded })
  assert.ok(Date.now() - started < 1000)
  assert.equal(pair.peerMissing.code, 'peer_unreachable')
  late(status(mini)) // the dial finally lands: nothing listens
  await new Promise(r => setTimeout(r, 0))
  assert.equal(pair.other, null)
})

test('a dead preflight never starts a switch, even when its answer arrives late', async () => {
  let late
  const switches = []
  const world = macs((me, method, params) => {
    if (method === 'switch') switches.push(params)
    if (method === 'status' && params.preflight && me === mini) return new Promise(resolve => (late = resolve))
    return status(me, params.preflight ? { proof: 'p' } : {})
  })
  const pair = await pairMacs({ local: status(book), routes: world.routes, ask: world.ask })
  const probe = (route, method, params) => withDeadline(world.ask(route, method, params), 20)
  await assert.rejects(runSwitch({ pair, to: B, id: 'x', ask: world.ask, probe }), error => error.code === 'peer_unreachable' && /stays on this Mac/.test(problemWords(error, 'this Mac')))
  late(status(mini, { proof: 'p' }))
  await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(switches, [])
})

test('another Mac’s old answer is not acted on; this Mac’s own power stays usable', () => {
  const now = 1_000_000
  // The Mini picks up and answered just now: its power is usable.
  const fresh = selectedMac({ state: status(book, { owner: mini }), other: status(mini, { owner: mini, enabled: true }), otherAt: now - 1000, now })
  assert.deepEqual([fresh.selected.enabled, fresh.unconfirmed], [true, false])
  assert.deepEqual(sharedSwitchState({ selected: fresh.selected, unconfirmed: fresh.unconfirmed }), { busy: false, checked: true, disabled: false })
  // Its last answer is old (it may be gone): still shown as on, but nothing can be sent.
  const old = selectedMac({ state: status(book, { owner: mini }), other: status(mini, { owner: mini, enabled: true }), otherAt: now - PEER_STALE_MS - 1, now })
  assert.deepEqual(sharedSwitchState({ selected: old.selected, unconfirmed: old.unconfirmed }), { busy: false, checked: true, disabled: true })
  // The Mini stopped answering altogether: no remote power at all.
  assert.deepEqual(selectedMac({ state: status(book, { owner: mini }), other: null, now }), { selected: null, unconfirmed: true })
  // This Mac picks up and the Mini is offline: this Mac's own power is current and usable.
  const local = selectedMac({ state: status(book, { enabled: false }), other: null, otherAt: 0, now })
  assert.deepEqual([local.selected.me.install, local.unconfirmed], [A, false])
  assert.equal(sharedSwitchState({ selected: local.selected, unconfirmed: local.unconfirmed }).disabled, false)
})

test('reopening Agent asks again only when the last answer is more than a few seconds old', () => {
  assert.equal(refetchOnOpen({ updatedAt: 100_000, now: 100_000 + REOPEN_REFETCH_MS + 1 }), true)
  assert.equal(refetchOnOpen({ updatedAt: 100_000, now: 101_000 }), false) // a quick close and reopen
  assert.equal(refetchOnOpen({ updatedAt: 0, now: 100_000 }), true)
})

test('a power click runs the full duplicate check: one Mac on two connections refuses, nothing sent', async () => {
  const routes = [
    { connectionId: 'local', profile: 'default', targetProfile: 'default' },
    { connectionId: 'mini', profile: 'default', targetProfile: 'default' },
    { connectionId: 'local-alias', profile: 'default', targetProfile: 'default' }
  ]
  const calls = []
  const ask = async (route, method, params) => {
    calls.push([route.connectionId, method.split('.').pop()])
    return status(route.connectionId === 'mini' ? mini : book)
  }
  const power = (pair, still) => setPower({ pair, enabled: false, ask, still })
  await assert.rejects(actOnFreshPair({ local: status(book), routes, ask, run: power }), error => error.code === 'ambiguous')
  assert.equal(calls.filter(call => call[1] === 'power').length, 0)
})

test('this Mac picking up keeps working power with a silent standby, after one bounded read', async () => {
  let enabled = true
  const routes = [
    { connectionId: 'local', profile: 'default', targetProfile: 'default' },
    { connectionId: 'mini', profile: 'default', targetProfile: 'default' }
  ]
  const raw = async (route, method, params) => {
    if (route.connectionId === 'mini') return new Promise(() => {}) // never answers
    if (method.endsWith('power')) enabled = params.enabled
    return status(book, { enabled })
  }
  const ask = (route, method, params) => withDeadline(raw(route, method, params), 20)
  const after = await actOnFreshPair({ local: status(book), routes, ask, run: (pair, still) => setPower({ pair, enabled: false, ask, still }) })
  assert.equal(after.enabled, false)
})

test('warm on, then the Mini goes silent: its last on stays shown, disabled; cold: nothing made up', () => {
  const now = 2_000_000
  const local = status(book, { owner: mini })
  // Warm: the Mini answered on.
  let last = rememberSelected(null, { state: local, other: status(mini, { owner: mini, enabled: true }), otherAt: now - 1000 })
  assert.equal(last.status.enabled, true)
  // It stops answering (peerMissing: no `other`): the last on is kept for display, unconfirmed.
  last = rememberSelected(last, { state: local, other: null, otherAt: 0 })
  const warm = selectedMac({ state: local, other: null, lastKnown: last, now })
  assert.deepEqual([warm.selected.enabled, warm.unconfirmed], [true, true])
  assert.deepEqual(sharedSwitchState({ selected: warm.selected, unconfirmed: warm.unconfirmed }), { busy: false, checked: true, disabled: true })
  // Cold: opened with the Mini already silent and nothing seen from it: no switch state at all.
  assert.deepEqual(selectedMac({ state: local, other: null, lastKnown: null, now }), { selected: null, unconfirmed: true })
  // The owner changes back to this Mac: the remembered Mini answer is dropped, this Mac is current.
  const mine = status(book, { owner: book })
  assert.equal(rememberSelected(last, { state: mine, other: null, otherAt: 0 }), null)
  assert.deepEqual(selectedMac({ state: mine, other: null, lastKnown: last, now }).unconfirmed, false)
  // A different Mac is selected: an answer remembered from the Mini is never shown for it.
  const studio = { install: '33333333-3333-4333-8333-333333333333', mac: 'Studio' }
  const toStudio = status(book, { owner: studio })
  assert.equal(rememberSelected(last, { state: toStudio, other: null, otherAt: 0 }), null)
  assert.equal(selectedMac({ state: toStudio, other: null, lastKnown: last, now }).selected, null)
})

test('an action’s confirmed readback wins over an older read, and survives the Mac going silent', () => {
  const local = status(book, { owner: mini })
  const T1 = 1_000_000 // a discovery read begins: the Mini is on
  const T2 = T1 + 2_000 // the power action confirms off by reading the Mini back
  const read = { other: status(mini, { owner: mini, enabled: true }), otherAt: T1 }
  let known = { status: status(mini, { owner: mini, enabled: false }), at: T2 }
  // The older read lands after the confirmation: off stands, and is usable while fresh.
  known = rememberSelected(known, { state: local, ...read })
  const now = T2 + 1_000
  assert.deepEqual([selectedMac({ state: local, ...read, lastKnown: known, now }).selected.enabled, selectedMac({ state: local, ...read, lastKnown: known, now }).unconfirmed], [false, false])
  // The Mini disconnects before any new read: still off, shown, not actionable.
  known = rememberSelected(known, { state: local, other: null, otherAt: 0 })
  const silent = selectedMac({ state: local, other: null, lastKnown: known, now })
  assert.deepEqual([silent.selected.enabled, silent.unconfirmed], [false, true])
  assert.deepEqual(sharedSwitchState({ selected: silent.selected, unconfirmed: silent.unconfirmed }), { busy: false, checked: false, disabled: true })
  // A read that began after the confirmation is newer: it wins (someone turned it on there since).
  const later = { other: status(mini, { owner: mini, enabled: true }), otherAt: T2 + 5_000 }
  assert.equal(selectedMac({ state: local, ...later, lastKnown: known, now: T2 + 6_000 }).selected.enabled, true)
  // Owner or scope moves on: nothing from the Mini is carried over.
  assert.equal(rememberSelected(known, { state: status(book, { owner: book }), other: null, otherAt: 0 }), null)
})

test('Retry that finishes a switch clears it in the header and the row, despite stale pending reads', () => {
  const pending = { id: 'h1', to: mini }
  // Before: interrupted, both Macs report the switch pending (reads begun at T0).
  const T0 = 1_000, T1 = 5_000 // T1: Retry's own readback of both Macs, clear, Mini the owner
  const staleLocal = { status: status(book, { pending }), at: T0 }
  const staleOther = { status: status(mini, { pending }), at: T0 }
  assert.equal(switchingTarget({ state: staleLocal.status, other: staleOther.status }).install, B)
  assert.equal(pickupOwnerView(staleLocal.status, { other: staleOther.status }).retry, true)
  const confirmedLocal = { status: status(book, { owner: mini }), at: T1 }
  const confirmedOther = { status: status(mini, { owner: mini }), at: T1 }
  // Old in-flight reads (begun before Retry confirmed) land afterwards: they never win.
  const state = newerStatus(staleLocal, confirmedLocal).status
  const other = newerStatus(staleOther, confirmedOther).status
  assert.equal(switchingTarget({ state, other }), null) // header: not "Pickup switching"
  const row = pickupOwnerView(state, { other })
  assert.deepEqual([row.label, row.retry, row.busy], ['Mac mini', false, false]) // row: the new owner, no Retry
  // The standby side alone (this Mac is the new owner, the Mini's read is stale): clear too.
  const mineOwner = newerStatus(staleLocal, { status: status(book, { owner: book }), at: T1 }).status
  const standby = newerStatus(staleOther, { status: status(mini, { owner: book }), at: T1 }).status
  assert.equal(switchingTarget({ state: mineOwner, other: standby }), null)
  assert.equal(pickupOwnerView(mineOwner, { other: standby }).label, 'This Mac')
  // A genuinely later switch (read begun after T1) shows again, with Retry.
  const later = { status: status(mini, { owner: mini, pending: { id: 'h2', to: book } }), at: T1 + 1 }
  const otherNow = newerStatus(later, confirmedOther).status
  assert.equal(switchingTarget({ state, other: otherNow }).install, A)
  assert.equal(pickupOwnerView(state, { other: otherNow }).retry, true)
})

test('the ledger only moves forward per install: revision first, time only on a tie; a new install starts over', () => {
  const at = (install, revision, extra = {}) => status(install === A ? book : mini, { revision, ...extra })
  let ledger = absorb(EMPTY_LEDGER, at(A, 5, { pending: { id: 'h', to: mini } }), 100, { local: true })
  ledger = absorb(ledger, at(B, 5, { pending: { id: 'h', to: mini } }), 100)
  ledger = absorb(ledger, at(B, 6), 50) // older clock, newer revision: wins
  assert.equal(ledger.installs[B].status.pending, null)
  ledger = absorb(ledger, at(B, 5, { pending: { id: 'h', to: mini } }), 900) // newer clock, older revision: ignored
  assert.equal(ledger.installs[B].status.revision, 6)
  ledger = absorb(ledger, at(B, 6, { enabled: false }), 60) // same revision: the later sighting
  assert.equal(ledger.installs[B].status.enabled, false)
  assert.equal(compareSeen({ status: { revision: 2 }, at: 1 }, { status: { revision: 1 }, at: 9 }) > 0, true)
  // Another install answers this board as "this Mac": nothing carries over.
  const Z = { install: '33333333-3333-4333-8333-333333333333', mac: 'MacBook Pro' }
  const fresh = absorb(ledger, status(Z, { peer: null, revision: 1 }), 1000, { local: true })
  assert.deepEqual(Object.keys(fresh.installs), [Z.install])
  assert.equal(ledgerFor(fresh, Z.install), fresh)
})
