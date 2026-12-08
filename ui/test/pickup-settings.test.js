// The actual Pickup popover and ownership/settings hooks, with Desktop's two route descriptors.
// Both Macs expose the same backend profile but have different lists, limits, models and efforts.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { loadPlugin } from './helpers/load-plugin.js'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const scope = ['book', 'work']
const routes = {
  [A]: { connectionId: 'book', mode: 'local', profile: 'work', targetProfile: 'work' },
  [B]: { connectionId: 'mini', mode: 'remote', profile: 'mini-alias', targetProfile: 'work' }
}
const macs = { [A]: { install: A, mac: 'MacBook Pro' }, [B]: { install: B, mac: 'Mac mini' } }
const clone = structuredClone

function machine(id, slug, maximum, ready, efforts) {
  return {
    id, revision: maximum, limits: { board_maximum: maximum, effective_limit: maximum, running: 0 }, ready, efforts,
    lists: ['Home', 'Work'].map(name => ({ id: slug + name, title: slug + ' ' + name })),
    settings: { model: { provider: slug, model: slug + '-first' }, reasoning: efforts[0], pickup_lists: null },
    models: { model: slug + '-first', provider: slug, providers: [{ slug, models: [slug + '-first', slug + '-next'] }] }
  }
}

function world({ selected = A, paired = true } = {}) {
  return {
    selected, paired, pending: null, calls: [], offline: new Set(),
    macs: { [A]: machine(A, 'book', 2, 1, ['low', 'medium']), [B]: machine(B, 'mini', 7, 5, ['high', 'max']) },
    status(id) {
      return { status: 'ok', protocol: 1, me: macs[id], peer: this.paired ? macs[id === A ? B : A] : null,
        owner: this.paired ? macs[this.selected] : null, enabled: false, ready: true,
        revision: this.macs[id].revision, pending: this.pending }
    },
    select(id) {
      this.selected = id
      this.pending = null
      for (const mac of Object.values(this.macs)) mac.revision++
    },
    // Each held response is a snapshot from the instant the real backend would answer.
    hold(id, method) {
      let release
      const wait = new Promise(resolve => { release = resolve })
      const hold = { id, method, reached: false, release, wait }
      this.holds.push(hold)
      return hold
    },
    holds: [],
    async rpc(route, method, params) {
      const id = Object.keys(routes).find(key => routes[key].connectionId === route.connectionId)
      const mac = this.macs[id]
      assert.deepEqual(route, routes[id])
      this.calls.push({ id, method, params: clone(params) })
      if (this.offline.has(id)) throw Error('socket closed')
      if (this.oldMethod === method) throw Error('Method not found (-32601)')
      const name = method.replace('plugin.reminders-kanban.pickup.', '')
      let answer
      if (name === 'model.options') {
        assert.equal(params.profile, route.targetProfile)
        answer = mac.models
      } else if (name === 'status') {
        answer = this.status(id)
      } else if (name === 'switch') {
        assert.equal(params.step, 'begin')
        this.select(params.to)
        answer = { status: 'ok' }
      } else {
        assert.equal(params.at, id, 'the route and installation match')
        if (this.selected !== id || this.pending) return { status: 'conflict', reason: 'pickup_on_other_mac' }
        const revision = mac.readRevision ?? mac.revision
        if (name === 'settings') {
          answer = { status: 'ok', revision, settings: mac.settings, lists: mac.lists, limits: mac.limits, ready_count: mac.ready }
        } else if (name === 'efforts') {
          answer = { status: 'ok', revision, efforts: mac.efforts }
        } else {
          if (params.revision !== revision) return { status: 'conflict', reason: 'stale_revision' }
          if (name === 'maximum') {
            mac.limits = { ...mac.limits, board_maximum: params.maximum }
            answer = { status: 'ok', limits: mac.limits }
          } else {
            assert.equal(name, 'save_settings')
            Object.assign(mac.settings, params.patch)
            if ('pickup_lists' in params.patch) mac.ready = params.patch.pickup_lists?.length ?? 5
            answer = { status: 'ok', ...mac.settings }
          }
        }
      }
      const snapshot = clone(answer)
      const hold = this.holds.find(h => !h.reached && h.id === id && h.method === name)
      if (hold) { hold.reached = true; await hold.wait }
      return snapshot
    }
  }
}

function host(w) {
  function inventory() {
    const registered = Object.values(routes)
    if (w.duplicate) registered.push({ ...routes[A], connectionId: 'second-book' })
    if (w.thirdDuplicate) registered.push({ ...routes[A], connectionId: 'third-book' })
    return registered
  }
  return {
    state: { connectionId: { get: () => scope[0] }, profile: { get: () => scope[1] } },
    activeConnectionId: () => scope[0],
    rememberCustomModel: model => w.calls.push({ customModel: model }),
    profileRoutes: async () => {
      if (w.routeError) throw Error('Cannot enumerate connections')
      return inventory().filter(route => !(w.omitDuplicate && route.connectionId === 'second-book'))
    },
    agents: async () => {
      if (w.registryError) throw Error('Cannot read the roster')
      return { sources: inventory() }
    },
    connections: async () => {
      if (w.registryError) throw Error('Cannot read registered connections')
      return inventory().map(route => ({ id: route.connectionId }))
    },
    requestProfile: async (route, ...args) => {
      if (route.connectionId === 'third-book') {
        if (w.thirdOffline) throw Error('socket closed')
        return w.rpc(routes[A], ...args)
      }
      if (route.connectionId !== 'second-book') return w.rpc(route, ...args)
      if (w.duplicateOffline) throw Error('socket closed')
      if (w.secondIdentity) return { ...w.status(A), me: w.secondIdentity }
      return w.rpc(routes[A], ...args)
    },
    request: async (method, params) => {
      w.calls.push({ local: true, method, params })
      if (method.startsWith('plugin.reminders-kanban.pickup.')) return w.rpc(routes[A], method, params)
      assert.equal(method, 'model.options')
      if (w.catalogError) throw Error('catalog unavailable')
      return w.macs[A].models
    }
  }
}

const dom = new JSDOM('<body></body>')
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.pickupHost = host(world())
const product = await loadPlugin(`
  export { PickupControl } from './src/delegation/Pickup.jsx'
  export { useAgentSettings } from './src/delegation/useAgentSettings.js'
  export { bindClient } from './src/api/client.js'
`, await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8'))

async function until(check, message) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return
    await act(() => new Promise(resolve => setTimeout(resolve, 5)))
  }
  assert.fail(message)
}

async function mount(t, w) {
  globalThis.pickupHost = host(w)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const mac = w.macs[A]
  const dispose = product.bindClient({ rest: async (path, options) => {
    w.calls.push({ local: true, path, options })
    if (path === '/pickup-owner') return clone(w.status(A))
    if (path === '/agent-settings') {
      if (options?.method === 'POST') {
        const { ownership, ...patch } = options.body
        assert.deepEqual(ownership, { install: A, revision: mac.revision })
        Object.assign(mac.settings, patch)
        const hold = w.holds.find(h => !h.reached && h.method === 'local-save')
        if (hold) { hold.reached = true; await hold.wait }
      }
      return { status: 'ok', ...clone(mac.settings) }
    }
    if (path.startsWith('/agent-settings/efforts?')) return { status: 'ok', efforts: mac.efforts }
    assert.fail(path)
  } })
  const delegation = {
    data: { status: 'ok', pickup_enabled: false, task_links: { status: 'local' } },
    limits: mac.limits, eligible: [], reread: async () => {},
    setMaximum: async (maximum, ownership) => { w.calls.push({ local: true, maximum, ownership }); return { ok: true } }
  }
  const node = document.createElement('main')
  const root = createRoot(node)
  function Board() {
    const agent = product.useAgentSettings(scope)
    return createElement('div', null,
      createElement(product.PickupControl, { agent, scope, delegation, fallbackReady: 1, lists: mac.lists }),
      createElement('output', { 'data-board-reasoning': true }, agent.settings?.reasoning))
  }
  await act(() => root.render(createElement(QueryClientProvider, { client }, createElement(Board))))
  t.after(async () => {
    await act(() => root.unmount())
    for (const hold of w.holds) hold.release()
    client.clear()
    dispose()
  })
  const row = label => [...node.querySelectorAll('dt')].find(el => el.textContent === label)?.nextElementSibling
  const value = label => row(label)?.textContent
  const click = async button => { assert.ok(button && !button.disabled, 'control is enabled'); await act(async () => button.click()) }
  const button = name => [...node.querySelectorAll('button')].find(el => el.textContent === name)
  const open = label => click(row(label)?.querySelector('button:not(:disabled)'))
  const item = name => click(button(name))
  const pick = async id => { await open('Picks up on'); await item(macs[id].mac + (id === A ? 'This Mac' : '')) }
  const refresh = () => act(() => client.invalidateQueries({ predicate: q => q.queryKey.includes('pickup-owner') || q.queryKey.includes('pickup-pair') }))
  const locked = () => ['Tasks at once', 'Pickup lists', 'Model', 'Reasoning'].every(label => row(label)?.querySelector('button:disabled') && !row(label).querySelector('button:enabled'))
  await click(node.querySelector('.rk-pickup-trigger'))
  return { node, row, value, open, click, item, button, pick, refresh, locked, client }
}

test('the four rows edit the selected Mac, including a native menu on its own profile', async t => {
  const w = world()
  const ui = await mount(t, w)
  await until(() => ui.value('Reasoning') === 'low', 'MacBook settings')
  assert.equal(ui.value('Tasks at once'), '2')
  await ui.pick(B)
  await until(() => ui.value('Reasoning') === 'high', 'Mini settings after a paused handoff')
  assert.equal(ui.value('Tasks at once'), '7')
  assert.equal(ui.value('Ready to start'), '5')
  assert.match(ui.value('Task links'), /This Mac only/)
  assert.equal(ui.node.querySelector('[data-board-reasoning]').textContent, 'low')
  await ui.open('Pickup lists')
  assert.equal(ui.button('book Home'), undefined)
  await ui.item('mini Home')
  await until(() => ui.value('Ready to start') === '1', 'the Mini recounts Ready after saving lists')
  await ui.open('Pickup lists')
  await ui.open('Model')
  await until(() => ui.button('mini-next'), 'native picker fetched Mini models')
  assert.equal(ui.node.querySelector('[data-menu-owner]').dataset.menuOwner, 'mini')
  assert.equal(ui.node.querySelector('[data-menu-profile]').dataset.menuProfile, 'mini-alias')
  assert.equal(ui.button('book-next'), undefined)
  await ui.item('mini-next')
  await until(() => ui.value('Model') === 'mini-next', 'Mini saved the model')
  await ui.open('Reasoning')
  assert.equal(ui.button('medium'), undefined)
  await ui.item('max')
  await ui.click(ui.row('Tasks at once').querySelector('[aria-label="More tasks at once"]'))
  await until(() => ui.value('Tasks at once') === '8' && w.macs[B].settings.reasoning === 'max', 'Mini saved both changes')
  assert.deepEqual(w.macs[B].settings, { pickup_lists: ['miniWork'], model: { provider: 'mini', model: 'mini-next' }, reasoning: 'max' })

  await ui.pick(A)
  await until(() => ui.value('Reasoning') === 'low', 'the MacBook kept its reasoning')
  assert.equal(ui.value('Model'), 'book-first')
  assert.equal(ui.value('Pickup lists'), 'Same as board')
  assert.equal(ui.value('Tasks at once'), '2')
  await ui.open('Reasoning')
  await ui.item('medium')
  await until(() => ui.node.querySelector('[data-board-reasoning]').textContent === 'medium', 'MacBook edits refresh the open board')
  assert.equal(w.macs[A].settings.reasoning, 'medium')
  assert.equal(w.calls.some(call => call.local && (call.options?.method === 'POST' || call.maximum || call.method === 'model.options')), false)
})

test('an offline selected Mac and an older plugin keep four disabled rows; a healthy owner can edit with standby offline', async t => {
  const w = world({ selected: B })
  w.offline.add(B)
  const ui = await mount(t, w)
  await until(() => ui.locked() && /reach/i.test(ui.node.querySelector('.rk-pickup-notice')?.textContent), 'offline explanation')
  assert.doesNotMatch(ui.value('Model'), /book-first|Hermes default/)
  assert.match(ui.value('Task links'), /This Mac only/)
  w.offline.clear()
  w.oldMethod = 'plugin.reminders-kanban.pickup.settings'
  await ui.refresh()
  await until(() => ui.locked() && /Update Reminders Kanban on Mac mini/.test(ui.node.textContent), 'old plugin explanation')
  w.oldMethod = null
  w.select(A)
  w.offline.add(B)
  await ui.refresh()
  await until(() => ui.value('Reasoning') === 'low', 'healthy local owner with offline standby')
  await ui.open('Reasoning')
  await ui.item('medium')
  assert.equal(w.macs[A].settings.reasoning, 'medium')
  assert.equal(w.calls.some(call => call.local && call.options?.method === 'POST'), false)
})

test('a pending handoff and a late settings read cannot show the previous visit to the Mini', async t => {
  const w = world({ selected: B })
  const old = w.hold(B, 'settings')
  const ui = await mount(t, w)
  await until(() => old.reached && ui.locked(), 'first Mini read is still in transit')
  w.pending = { id: 'external', to: macs[A] }
  await ui.refresh()
  await until(() => ui.locked() && /switch finishes/.test(ui.node.textContent), 'disabled through handoff')
  w.select(A)
  await ui.refresh()
  await until(() => ui.value('Reasoning') === 'low', 'MacBook settings are available')
  w.select(B)
  w.macs[B].limits = { board_maximum: 4, effective_limit: 4, running: 1 }
  w.macs[B].settings.reasoning = 'max'
  await ui.refresh()
  await until(() => ui.value('Tasks at once') === '4' && ui.value('Reasoning') === 'max', 'new Mini read')
  await act(async () => old.release())
  assert.equal(ui.value('Tasks at once'), '4')
  assert.equal(ui.value('Reasoning'), 'max')
})

test('an old save response and a queued edit do not replay when pickup returns to the Mini', async t => {
  const w = world({ selected: B })
  const ui = await mount(t, w)
  await until(() => ui.value('Reasoning') === 'high', 'Mini settings loaded')
  const oldSave = w.hold(B, 'save_settings')
  const oldMaximum = w.hold(B, 'maximum')
  await ui.open('Reasoning')
  await ui.item('max')
  await until(() => oldSave.reached, 'save response parked')
  await ui.click(ui.row('Tasks at once').querySelector('[aria-label="More tasks at once"]'))
  await until(() => oldMaximum.reached, 'maximum response parked')
  await ui.open('Pickup lists')
  await ui.item('mini Work')
  // The list patch is behind the depth write in this generation's queue.
  assert.equal(w.macs[B].settings.pickup_lists, null)
  await ui.pick(A)
  await until(() => ui.value('Reasoning') === 'low' && ui.value('Tasks at once') === '2', 'late Mini saves do not appear on MacBook')
  w.macs[B].settings.reasoning = 'high'
  w.macs[B].limits.board_maximum = 6
  await ui.pick(B)
  await until(() => ui.value('Reasoning') === 'high' && ui.value('Tasks at once') === '6', 'fresh Mini generation')
  await act(async () => { oldSave.release(); oldMaximum.release() })
  assert.equal(ui.value('Reasoning'), 'high')
  assert.equal(ui.value('Tasks at once'), '6')
  assert.equal(ui.value('Pickup lists'), 'Same as board')
  assert.equal(w.calls.filter(call => call.method?.endsWith('.save_settings')).length, 1)
})

test('a refused write requires another settings read and uses the revision from that read', async t => {
  const w = world({ selected: B })
  w.macs[B].readRevision = 50 // the settings read is newer than discovery
  const ui = await mount(t, w)
  await until(() => ui.value('Reasoning') === 'high', 'Mini settings read')
  w.macs[B].readRevision++
  const nextRead = w.hold(B, 'settings')
  await ui.open('Reasoning')
  await ui.item('max')
  await until(() => nextRead.reached && ui.locked(), 'a stale save locks every row until a fresh read')
  assert.equal(w.macs[B].settings.reasoning, 'high')
  assert.deepEqual(w.calls.find(c => c.method?.endsWith('.save_settings')).params, { at: B, revision: 50, patch: { reasoning: 'max' } })
  await act(async () => nextRead.release())
  await until(() => ui.value('Reasoning') === 'high', 'fresh read restored the saved level')
  await ui.open('Reasoning')
  await ui.item('max')
  assert.equal(w.calls.filter(c => c.method?.endsWith('.save_settings')).at(-1).params.revision, 51)
  assert.equal(w.macs[B].settings.reasoning, 'max')
})

test('missing lists, counts and limits do not borrow MacBook values or block model settings', async t => {
  const w = world({ selected: B })
  Object.assign(w.macs[B], { ready: null, limits: null, lists: null })
  const ui = await mount(t, w)
  await until(() => ui.value('Reasoning') === 'high', 'model and reasoning still available')
  assert.equal(ui.value('Ready to start'), '—')
  assert.ok(ui.row('Tasks at once').querySelector('button:disabled'))
  assert.ok(ui.row('Pickup lists').querySelector('button:disabled'))
  await ui.open('Reasoning')
  await ui.item('max')
  assert.equal(w.macs[B].settings.reasoning, 'max')
})

test('a board without pickup discovery explains the required update and keeps its settings visible', async t => {
  const w = world()
  w.status = () => { throw new Error('404: unknown route') }
  const ui = await mount(t, w)
  await ui.refresh()
  await until(() => ui.locked() && ui.node.textContent.includes('Update Reminders Kanban on this Mac'), 'missing pickup endpoint')
  assert.equal(w.calls.some(call => call.maximum || call.options?.method === 'POST'), false)
})

test('a confirmed standalone board keeps its own settings and concurrency control', async t => {
  const w = world({ paired: false })
  const ui = await mount(t, w)
  await until(() => ui.value('Reasoning') === 'low', 'standalone settings available')
  await ui.open('Reasoning')
  await ui.item('medium')
  assert.equal(w.macs[A].settings.reasoning, 'medium')
  await ui.click(ui.row('Tasks at once').querySelector('[aria-label="More tasks at once"]'))
  assert.ok(w.calls.some(c => c.local && c.maximum === 3 && c.ownership.install === A && c.ownership.revision === w.macs[A].revision))
  assert.equal(w.calls.some(c => c.method?.endsWith('pickup.settings') || c.method?.endsWith('pickup.maximum') || c.method?.endsWith('pickup.save_settings')), false)
})

test('a selected Mini going offline clears warm controls and closes its open menu', async t => {
  const w = world({ selected: B })
  const ui = await mount(t, w)
  await until(() => ui.value('Reasoning') === 'high', 'warm Mini controls')
  await ui.open('Model')
  await until(() => ui.button('mini-next'), 'Mini menu open')
  w.offline.add(B)
  await ui.refresh()
  await until(() => ui.locked(), 'the open menu and all editable values are gone')
  assert.equal(ui.button('mini-next'), undefined)
  assert.match(ui.node.querySelector('.rk-pickup-notice').textContent, /Mac mini/)
  assert.doesNotMatch(ui.value('Model'), /mini-first|book-first|Hermes default/)
})

test('an unsent standalone edit is dropped when the board becomes paired', async t => {
  const w = world({ paired: false })
  const ui = await mount(t, w)
  await until(() => ui.value('Reasoning') === 'low', 'standalone controls')
  const first = w.hold(A, 'local-save')
  await ui.open('Reasoning')
  await ui.item('medium')
  await until(() => first.reached, 'standalone save in transit')
  await ui.open('Pickup lists')
  await ui.item('book Home')
  w.paired = true
  w.select(B)
  await ui.refresh()
  await until(() => ui.value('Reasoning') === 'high', 'Mini now owns pickup')
  await act(async () => first.release())
  assert.equal(w.calls.filter(c => c.local && c.options?.method === 'POST').length, 1)
  assert.equal(w.macs[A].settings.pickup_lists, null)
  assert.equal(w.macs[B].settings.pickup_lists, null)
})

test('returning to the Mini opens the native picker with its updated catalog', async t => {
  const w = world({ selected: B })
  const ui = await mount(t, w)
  await until(() => ui.value('Reasoning') === 'high', 'first Mini visit')
  await ui.open('Model')
  await until(() => ui.button('mini-next'), 'first Mini catalog')
  await ui.open('Model')
  await ui.pick(A)
  await until(() => ui.value('Reasoning') === 'low', 'MacBook visit')
  w.macs[B].models.providers[0].models = ['mini-first', 'mini-new']
  await ui.pick(B)
  await until(() => ui.value('Reasoning') === 'high', 'returned to Mini')
  await ui.open('Model')
  await until(() => ui.button('mini-new'), 'updated native catalog')
  assert.equal(ui.button('mini-next'), undefined)
  const menuKey = ['model-options', routes[B].profile, 'global', 'owner', routes[B].connectionId]
  await act(() => {
    ui.client.setQueryData(menuKey, { providers: [{ slug: 'mini', models: ['mini-next'] }] })
  })
  await until(() => ui.button('mini-next'), 'another native consumer refreshed the shared menu')
  await ui.item('mini-next')
  assert.equal(w.macs[B].settings.model.model, 'mini-first')
  await ui.open('Model')
  await until(() => ui.button('mini-new'), 'menu returns to the validated catalog')
  await ui.item('mini-new')
  assert.equal(w.macs[B].settings.model.model, 'mini-new')
})

test('an active owner can edit when Desktop cannot enumerate other connections', async t => {
  const w = world()
  w.routeError = true
  const ui = await mount(t, w)
  await until(() => ui.value('Reasoning') === 'low', 'active settings through its own gateway')
  await ui.open('Reasoning')
  await ui.item('medium')
  assert.equal(w.macs[A].settings.reasoning, 'medium')
  assert.ok(w.calls.some(c => c.local && c.method?.endsWith('pickup.save_settings') && c.params.at === A))
  w.select(B)
  await ui.refresh()
  await until(() => ui.locked(), 'unknown remote route never uses the local gateway')
})

test('the native menu never remembers a custom model the board refused', async t => {
  const w = world({ selected: B })
  const ui = await mount(t, w)
  await until(() => ui.value('Reasoning') === 'high', 'Mini settings loaded')
  await ui.open('Model')
  await until(() => ui.button('mini-next'), 'native catalog loaded')
  await ui.item('Add custom model')
  assert.equal(w.calls.some(c => c.customModel || c.method?.endsWith('pickup.save_settings')), false)
  assert.equal(w.macs[B].settings.model.model, 'mini-first')
})

test('a failed scan or silent duplicate cannot clear a known identity conflict', async t => {
  const w = world()
  w.duplicate = true
  const ui = await mount(t, w)
  const duplicateWarning = () => ui.node.querySelector('.rk-pickup-notice')?.textContent.includes('two connections')
  await until(duplicateWarning, 'both connections answered as this Mac')
  w.routeError = true
  await ui.refresh()
  assert.ok(ui.locked() && duplicateWarning())
  w.routeError = false
  w.duplicateOffline = true
  await ui.refresh()
  assert.ok(ui.locked() && duplicateWarning())
  w.duplicate = false
  await ui.refresh()
  await until(() => ui.value('Reasoning') === 'low', 'removing the duplicate restores editing')
  await ui.open('Reasoning')
  await ui.item('medium')
  assert.equal(w.macs[A].settings.reasoning, 'medium')
})

test('a saved model can be reset even when the catalog cannot load', async t => {
  const w = world({ paired: false })
  w.catalogError = true
  const ui = await mount(t, w)
  await until(() => ui.value('Model') === 'Unavailable', 'catalog failed')
  await ui.click(ui.row('Model').querySelector('[aria-label="Use Hermes default"]'))
  await until(() => w.macs[A].settings.model === null, 'reset saved')
})

test('an omitted duplicate is cleared only after the registry confirms removal', async t => {
  const w = world()
  w.duplicate = true
  const ui = await mount(t, w)
  await until(() => ui.node.querySelector('.rk-pickup-notice')?.textContent.includes('two connections'), 'duplicate found')
  w.omitDuplicate = true
  w.registryError = true
  await ui.refresh()
  assert.ok(ui.locked(), 'unreadable registry cannot confirm removal')
  w.registryError = false
  await ui.refresh()
  assert.ok(ui.locked(), 'the registered duplicate still exists without a route')
  w.duplicate = false
  await ui.refresh()
  await until(() => ui.value('Reasoning') === 'low', 'registry confirmed removal')
})

test('all three routes that answered as one Mac remain accounted for across partial scans', async t => {
  const w = world()
  w.duplicate = w.thirdDuplicate = true
  const ui = await mount(t, w)
  await until(() => ui.node.querySelector('.rk-pickup-notice')?.textContent.includes('two connections'), 'three connections answered as this Mac')
  w.thirdOffline = true
  await ui.refresh()
  assert.ok(ui.locked(), 'two answering duplicates and a silent third')
  w.duplicate = false
  await ui.refresh()
  assert.ok(ui.locked(), 'a previously confirmed duplicate is still registered and silent')
  w.thirdDuplicate = false
  await ui.refresh()
  await until(() => ui.value('Reasoning') === 'low', 'registry confirmed the remaining duplicate was removed')
})

test('a distinct identity from a partial scan still resolves a duplicate on the next scan', async t => {
  const w = world()
  w.duplicate = w.thirdDuplicate = true
  const ui = await mount(t, w)
  await until(() => ui.node.querySelector('.rk-pickup-notice')?.textContent.includes('two connections'), 'duplicate confirmed')
  w.offline.add(A)
  w.thirdOffline = true
  w.secondIdentity = { install: '33333333-3333-4333-8333-333333333333', mac: 'Another Mac' }
  await ui.refresh()
  assert.ok(ui.locked(), 'this Mac and its third registration have not answered')
  w.offline.delete(A)
  w.thirdDuplicate = false
  w.duplicateOffline = true
  await ui.refresh()
  await until(() => ui.value('Reasoning') === 'low', 'the silent second route already identified itself as another Mac')
  await ui.open('Reasoning')
  await ui.item('medium')
  assert.equal(w.macs[A].settings.reasoning, 'medium')
})
