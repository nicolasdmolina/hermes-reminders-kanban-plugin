// The mounted usePickupOwner hook, with a real QueryClient shared across board mounts (as Desktop
// shares one), a fake host door and two fake Mac backends. Covers the RK-07 races: a finished Retry
// must not reappear as switching after the board is reopened, and a delayed action readback must not
// overwrite a newer revision either Mac reported since; a reopened board with the other Mac gone
// shows no live power for it.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { loadPlugin } from './helpers/load-plugin.js'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

const A = '11111111-1111-4111-8111-111111111111' // this Mac (the coordinator: smaller id)
const B = '22222222-2222-4222-8222-222222222222'
const Z = '33333333-3333-4333-8333-333333333333'
const macs = { [A]: { install: A, mac: 'MacBook Pro' }, [B]: { install: B, mac: 'Mac mini' }, [Z]: { install: Z, mac: 'Replacement Mac' } }
const routeOf = { local: A, mini: B }

/** Two backends with the pickup contract's status shape, and switches to hold or fail calls. */
function makeWorld({ owner = A, pending = null, enabled = true, revision = 5 } = {}) {
  const box = install => ({ peer: macs[install === A ? B : A], owner: macs[owner], enabled, revision, pending })
  const world = {
    backend: { [A]: box(A), [B]: box(B) },
    offline: new Set(),
    held: [], // calls parked until released: { match, resolve }
    holdNext: [], // predicates: the next call matching is parked
    status(install) {
      const b = world.backend[install]
      return { status: 'ok', protocol: 1, me: macs[install], ...b, ready: true, reason: null }
    },
    bump(install, change) {
      Object.assign(world.backend[install], change, { revision: world.backend[install].revision + 1 })
    },
    async answer(kind, install, method, params, reply) {
      // parkReadsAfter: n reads still answer, every later read is parked.
      const isRead = kind === 'rest' || method === 'status'
      const parkRead = isRead && world.parkReadsAfter != null && world.parkReadsAfter-- <= 0
      const at = parkRead ? -2 : world.holdNext.findIndex(match => match(kind, install, method, params))
      if (at !== -1) {
        if (at >= 0) world.holdNext.splice(at, 1)
        const snapshot = reply() // what the backend said when the call reached it
        return new Promise(resolve => world.held.push({ kind, install, method, release: () => resolve(snapshot) }))
      }
      return reply()
    },
    release(match) {
      const at = world.held.findIndex(match)
      assert.notEqual(at, -1, 'a held call to release')
      world.held.splice(at, 1)[0].release()
    }
  }
  return world
}

function makeHost(world) {
  return {
    state: { profile: { get: () => 'default' }, connectionId: { get: () => 'local' } },
    activeConnectionId: () => 'local',
    profileRoutes: async () => [
      { connectionId: 'local', mode: 'local', profile: 'default', targetProfile: 'default' },
      { connectionId: 'mini', mode: 'remote', profile: 'default', targetProfile: 'default' }
    ],
    agents: async () => ({ sources: [{ connectionId: 'local', label: 'MacBook Pro', reachable: true }, { connectionId: 'mini', label: 'Mac mini', reachable: !world.offline.has(B) }] }),
    requestProfile: async (route, method, params) => {
      const install = routeOf[route.connectionId]
      if (world.offline.has(install)) throw new Error('socket closed')
      const name = method.split('.').pop()
      return world.answer('rpc', install, name, params, () => {
        if (name === 'describe') return { capabilities: ['plugin-rpc-v1'] }
        if (name === 'status') return world.status(install)
        if (name === 'power') {
          world.bump(install, { enabled: params.enabled })
          return world.status(install)
        }
        if (name === 'switch' && params.step === 'resume') {
          const to = world.backend[install].pending?.to ?? world.backend[A].pending?.to
          for (const id of [A, B]) world.bump(id, { owner: to, pending: null })
          world.onSwitched?.()
          return { status: 'ok', next: null }
        }
        return { status: 'conflict', reason: 'unexpected' }
      })
    }
  }
}

const sdk = `
export { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
export const atom = value => { let v = value; return { get: () => v, set: next => { v = next }, listen: () => () => {} } }
export const useValue = a => a.get()
export const host = new Proxy({}, { get: (_, name) => globalThis.__rkHost[name] })
export const randomUuid = () => 'switch-' + Math.random().toString(16).slice(2)
export const gatewayActivationEpoch = () => 0
`

const dom = new JSDOM('<div id="root"></div>')
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
// client.js reads the host's scope atoms when it loads; each test then installs its own world.
globalThis.__rkHost = makeHost(makeWorld())
const hook = await loadPlugin(`
  export { usePickupOwner } from './src/delegation/usePickupOwner.js'
  export { bindClient } from './src/api/client.js'
  export { pickupOwnerView, switchingTarget } from './src/lib/pickup-owner.js'
`, sdk)
const flush = async (rounds = 8) => {
  for (let i = 0; i < rounds; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 5)))
}
const until = async (check, label, tries = 200) => {
  for (let i = 0; i < tries; i++) {
    if (check()) return
    await flush(1)
  }
  assert.fail(`never: ${label}`)
}

/** A board mount: the hook, and the header and row words derived from it the way Pickup.jsx and
 *  AgentSettings.jsx do (switchingTarget, pickupOwnerView over owner.state and owner.otherStatus). */
function mount(client, world) {
  const seen = { owner: null }
  function Probe() {
    seen.owner = hook.usePickupOwner(['local', 'default'], true)
    return null
  }
  const root = createRoot(document.createElement('div'))
  const view = () => {
    const owner = seen.owner
    return {
      switching: hook.switchingTarget({ intent: owner.intent, state: owner.state, other: owner.otherStatus })?.install ?? null,
      row: owner.state ? hook.pickupOwnerView(owner.state, { other: owner.otherStatus, acting: Boolean(owner.acting), intent: owner.intent }) : null,
      selected: owner.selection?.selected ?? null
    }
  }
  return {
    seen,
    view,
    render: () => act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Probe)))),
    unmount: () => act(async () => root.unmount())
  }
}

function setup(state) {
  const world = makeWorld(state)
  globalThis.__rkHost = makeHost(world)
  hook.bindClient({ rest: async path => world.answer('rest', routeOf.local, path, {}, () => world.status(routeOf.local)) })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return { world, client }
}

function replaceLocal(world) {
  world.backend[Z] = { peer: null, owner: null, revision: 0, pending: null, enabled: false }
  routeOf.local = Z
}

for (const target of [B, A]) {
  const who = target === B ? 'the Mini picks up (remote selected)' : 'this Mac picks up (Mini on standby)'
  test(`a finished Retry stays finished after the board is reopened: ${who}`, async () => {
    const { world, client } = setup({ owner: target === B ? A : B, pending: { id: 'h1', to: macs[target] } })
    const board = mount(client, world)
    await board.render()
    await until(() => board.view().row?.retry === true && board.view().switching === target, 'the interrupted switch with Retry')
    // Retry: the coordinator finishes it; both Macs read back clear. Every read after that (the
    // board's refresh) stays in flight, as on a slow network.
    // From the moment the switch is answered: its two confirm reads go through; every later read
    // (the board's refresh) stays in flight, so the board's caches keep their pre-Retry reads.
    world.onSwitched = () => {
      world.parkReadsAfter = 2
    }
    let result
    await act(async () => {
      result = board.seen.owner.resume()
    })
    await act(async () => {
      await result
    })
    await flush()
    assert.deepEqual([board.view().switching, board.view().row.retry], [null, false])
    await board.unmount()
    // Reopen the board: its cached reads are from before Retry; the new ones are still out.
    const again = mount(client, world)
    await again.render()
    await flush()
    const view = again.view()
    assert.equal(view.switching, null, 'the header does not say Pickup switching')
    assert.deepEqual([view.row.retry, view.row.busy, view.row.label], [false, false, target === B ? 'Mac mini' : 'This Mac'])
    // Power/liveness for another Mac comes only from this visit: nothing yet (Checking / Unavailable).
    if (target === B) assert.equal(view.selected, null)
    world.parkReadsAfter = null
    for (const call of [...world.held]) call.release()
    await flush()
    await again.unmount()
    client.clear()
  })
}

test('a delayed power readback never overwrites a newer revision the Mini reported since', async () => {
  const { world, client } = setup({ owner: B, enabled: true, revision: 7 })
  const board = mount(client, world)
  await board.render()
  await until(() => board.view().selected?.enabled === true, 'the Mini confirmed on')
  // Power off: the Mini applies it (revision 8) and its readback is delayed in transit.
  world.holdNext.push((kind, install, method, params) => kind === 'rpc' && install === B && method === 'status' && !params.preflight && world.backend[B].enabled === false)
  let done
  await act(async () => {
    done = board.seen.owner.power(false)
  })
  await until(() => world.held.length === 1, 'the readback in transit')
  // Meanwhile a new switch starts on the Mini (revision 9), and the board's discovery reads it.
  world.bump(B, { pending: { id: 'h2', to: macs[A] } })
  world.bump(A, { pending: { id: 'h2', to: macs[A] } })
  await act(async () => board.seen.owner.lookAgain())
  await until(() => board.view().switching === A, 'the newer pending switch')
  // The old readback (revision 8, no pending) lands last: the newer revision stands.
  world.release(call => call.install === B && call.method === 'status')
  await act(async () => {
    await done
  })
  await flush()
  assert.equal(board.view().switching, A, 'still switching: revision 9 is newer than the readback')
  assert.equal(board.view().row.retry, true)
  // That switch then finishes (revision 10): it clears.
  for (const id of [A, B]) world.bump(id, { owner: macs[A], pending: null })
  await act(async () => board.seen.owner.lookAgain())
  await until(() => board.view().switching === null, 'the finished switch clears')
  assert.equal(board.view().row.label, 'This Mac')
  await board.unmount()
  client.clear()
})

test('reopened with the Mini gone: no live power for it, while what was confirmed still stands', async () => {
  const { world, client } = setup({ owner: B, enabled: true, revision: 3 })
  const first = mount(client, world)
  await first.render()
  await until(() => first.view().selected?.enabled === true, 'the Mini confirmed on')
  await first.unmount()
  world.offline.add(B)
  const again = mount(client, world)
  await again.render()
  await until(() => again.seen.owner.pair === null || again.seen.owner.pair?.peerMissing, 'the Mini found missing')
  await flush()
  const view = again.view()
  assert.equal(view.selected, null, 'no fabricated switch state: Checking, then Unavailable')
  assert.equal(view.row.label, 'Mac mini')
  assert.equal(view.switching, null)
  await again.unmount()
  client.clear()
})

test('a different backend answering this board starts its record over', async () => {
  const { world, client } = setup({ owner: A, pending: { id: 'h9', to: macs[B] } })
  const first = mount(client, world)
  await first.render()
  await until(() => first.view().switching === B, 'a pending switch recorded')
  await first.unmount()
  // Another install now answers this scope (a reinstall): nothing from the old record carries over.
  replaceLocal(world)
  world.offline.add(B)
  await client.invalidateQueries() // the reconnect rereads everything
  const again = mount(client, world)
  await again.render()
  await until(() => again.seen.owner.state?.me?.install === Z, 'the new install read')
  await flush()
  assert.equal(again.view().switching, null)
  assert.equal(again.view().row.label, 'This Mac')
  await again.unmount()
  routeOf.local = A
  client.clear()
})

test('an open board drops the old pair as soon as a replacement install answers', async () => {
  const { world, client } = setup({ owner: A })
  world.bump(B, { pending: { id: 'old-pair', to: macs[B] } })
  const board = mount(client, world)
  let releaseRoster
  const routes = await globalThis.__rkHost.profileRoutes()
  const roster = new Promise(resolve => { releaseRoster = () => resolve(routes) })
  try {
    await board.render()
    await until(() => board.view().row?.retry, 'Retry for the original pair')
    world.holdNext.push((kind, install, method) => kind === 'rpc' && install === B && method === 'status')
    await act(async () => board.seen.owner.lookAgain())
    await until(() => world.held.length === 1, 'old peer answer in flight')

    replaceLocal(world)
    globalThis.__rkHost.profileRoutes = () => roster
    await act(async () => client.refetchQueries({ queryKey: ['reminders-kanban', 'local', 'default', 'pickup-owner'], exact: true }))
    await until(() => board.seen.owner.state?.me.install === Z, 'replacement answered on the same connection')
    const standalone = () => {
      assert.equal(board.view().switching, null)
      assert.equal(board.view().row.retry, false)
      assert.equal(board.view().row.label, 'This Mac')
    }
    standalone()
    assert.equal(board.seen.owner.pair, null)
    await act(async () => world.release(call => call.install === B))
    await flush()
    standalone()

    await act(async () => { releaseRoster(); board.seen.owner.lookAgain() })
    await until(() => board.seen.owner.pair?.me.status.me.install === Z, 'fresh discovery for the replacement')
    standalone()
    assert.equal(board.seen.owner.pair.other, null, 'the previous participant is still paired to the old installation')
  } finally {
    releaseRoster()
    for (const call of world.held.splice(0)) call.release()
    await board.unmount()
    routeOf.local = A
    client.clear()
  }
})

test('an action from the old board stops if its first read reaches a replacement', async () => {
  const { world, client } = setup({ owner: A })
  const board = mount(client, world)
  try {
    await board.render()
    await until(() => board.seen.owner.pair?.other, 'original pair discovered')
    replaceLocal(world)
    let action
    await act(async () => { action = await board.seen.owner.power(false) })
    assert.deepEqual(action, { superseded: true })
    await until(() => board.seen.owner.state.me.install === Z, 'replacement status after the action')
    assert.equal(world.backend[Z].revision, 0)
    assert.equal(world.backend[A].enabled, true)
    assert.equal(board.seen.owner.problem, null)
  } finally {
    await board.unmount()
    routeOf.local = A
    client.clear()
  }
})
