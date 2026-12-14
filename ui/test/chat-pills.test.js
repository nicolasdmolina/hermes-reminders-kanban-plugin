// The regular chat's model and effort pills in the task popup's box, its Steer button (ticket
// 06), and its busy row's Redirect and Queue and the effort menu's speed rows (ticket 09). Mounted TaskConversation over a fake backend, with Desktop's pills handed in as TaskSection
// hands them (composerPills) and a real QueryClient, as Desktop has one.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement } from 'react'

import { loadPlugin } from './helpers/load-plugin.js'

// Visible, as Desktop's window is: the chat read polls only then.
const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'http://localhost/', pretendToBeVisual: true })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle

const catalog = {
  model: 'hermes-default',
  provider: 'nous',
  providers: [
    { slug: 'nous', models: ['hermes-default', 'hermes-plain'], capabilities: { 'hermes-default': { reasoning: true, can_disable_reasoning: true }, 'hermes-plain': { reasoning: false } } },
    { slug: 'anthropic', models: ['claude-sonnet-5-5'], capabilities: { 'claude-sonnet-5-5': { reasoning: true, can_disable_reasoning: false } } }
  ]
}
const notes = []
const asked = []
// The models the host's own list kept after an Add custom model it took (store/custom-models.ts).
const customs = []
globalThis.pickupHost = {
  navigate: () => {},
  rememberCustomModel: model => customs.push(model),
  state: { profile: { get: () => 'default' } },
  notify: note => notes.push(note),
  request: async (method, params) => {
    asked.push({ method, params })
    return catalog
  }
}
// The host's confirm dialog (surfaceModelSwitchConfirm), as each test answers it.
globalThis.confirmSwitch = async () => false
/** The host's dialog as Hermes Desktop runs it (lib/guarded-model-switch.ts): asks, and on Switch
 *  anyway checks isStale, repaints, sends, and takes a resend Hermes still asks about as a
 *  failure, with the host's error notice. yes: the person's answer to each dialog. */
const hostDialog = (yes, seen = []) => async options => {
  seen.push(options)
  if (!yes(options, seen.length)) return false
  if (options.isStale?.()) return false
  options.repaint?.()
  try {
    const result = await options.requestConfirmed()
    if (result?.confirm_required) throw new Error(result.confirm_message || options.failureMessage)
    options.finish?.(result)
    return true
  } catch (error) {
    options.rollback?.(error)
    notes.push({ kind: 'error', title: options.failureMessage, message: error.message })
    return false
  }
}

const { createRoot } = await import('react-dom/client')
const product = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
  export { ChatPills } from './src/task-link/ChatModel.jsx'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => <span data-spinner="" />
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
export const GHOST_ICON_BTN = ''
export const surfaceModelSwitchConfirm = options => globalThis.confirmSwitch(options)
`)

const working = () => ({
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'active', host_status: 'running',
  actions: ['say'], comments: [], attempts: [], occurrence_ids: []
})
/** The turn handed back a result: the box is Ask for changes. */
const result = () => ({
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'result', host_status: 'review',
  actions: ['accept', 'comment'], comments: [], occurrence_ids: [], result: 'Painted the fence.', result_run: 4,
  attempts: [{ id: 4, outcome: 'review_requested', status: 'review', started_at: 1000, ended_at: 1010, summary: 'Painted the fence.' }]
})
const ON_HERMES = { model: 'hermes-default', provider: 'nous', reasoning: 'high', wire: 'high', running: true, pending: null, default: 'medium', closed: false, chat: 'local-1' }
/** The pick Hermes keeps for the chat's next turn, as its read reports it. */
const SONNET_WAITS = { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium', confirm: null }

/** A backend whose reads answer at once from what the test set, and whose posts answer when the
 *  test says. modelFailures: what the next model reads answer instead (an Error is thrown). */
function backend({ settings = ON_HERMES, running = true, queue = [] } = {}) {
  const posts = []
  const api = {
    settings, running, queue, model: null, task: null, turn: null, modelReads: 0, modelFailures: [], session: 's1', blocked: false, blockedTurn: null, blockedReads: 0,
    get: async path => {
      // Hermes can transcribe in this profile, so the mic shows (chat-voice-contract.md).
      if (path.startsWith('/chat/voice?')) return { status: 'ready' }
      if (path.includes('/chat/model?')) {
        api.modelReads += 1
        await api.held
        const failure = api.modelFailures.shift()
        if (failure instanceof Error) throw failure
        return failure ?? api.model ?? { status: 'resolved', settings: api.settings }
      }
      if (path.includes('/chat/blocked?')) {
        api.blockedReads += 1
        // Answered as Hermes was when it was asked, even when the test holds the answer back.
        const read = { status: 'resolved', turn: api.blockedTurn ?? (api.running ? api.turn : null), blocked: api.blocked }
        await api.blockedHeld
        return read
      }
      if (path.includes('/chat?')) {
        return { status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat: { session: api.session, running: api.running, turn: api.running ? api.turn : null, queued: api.queue.length, queue: api.queue, truncated: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }] } }
      }
      return path === '/attention' || path === '/occurrences' ? { status: 'ok', tasks: [] } : (api.task ?? working())
    },
    post: (path, body) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject }))
  }
  return { api, posts }
}

// React Query tells its readers on a timer: each round lets one more answer land.
const settle = async () => {
  for (let i = 0; i < 6; i++) await act(() => new Promise(resolve => setTimeout(resolve, 0)))
}

/** kept: what an earlier popup kept for the task stays, as for a popup opened again. */
async function mount(api, { pills = true, client = new QueryClient({ defaultOptions: { queries: { retry: false } } }), kept = false } = {}) {
  if (!kept) localStorage.clear()
  notes.length = 0
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  const conversation = createElement(product.TaskConversation, { api, composerPills: pills ? product.ChatPills : null, dest, onClose: () => {}, title: 'Paint the fence' })
  await act(async () => root.render(createElement(QueryClientProvider, { client }, conversation)))
  await settle()
  return { unmount: () => act(async () => root.unmount()) }
}

const pill = name => document.querySelector(`.rk-say .rk-chat-pill[data-pill="${name}"]`)
const controls = () => [...document.querySelector('.rk-say .rk-composer-controls').children].map(node => node.className.split(' ')[0])
const menu = () => document.querySelector('[role="menu"]')
const menuButton = text => [...(menu()?.querySelectorAll('button') ?? [])].find(button => button.textContent === text)
const level = name => menu()?.querySelector(`[data-level="${name}"]`)
const field = () => document.querySelector('.rk-say .rk-composer-field')
const steerButton = () => document.querySelector('.rk-say .rk-steer')
const round = () => document.querySelector('.rk-say .rk-send')
async function press(target) {
  await act(async () => target.click())
  await settle()
}
async function type(text) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field(), text)
    field().dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
const key = (name, extra = {}) => act(async () => field().dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, ...extra })))
async function answer(post, body) {
  await act(async () => post.resolve(body))
  await settle()
}
/** The box's width as Desktop lays it out, for the compact rule. */
function boxWidth(width) {
  const original = window.HTMLElement.prototype.getBoundingClientRect
  window.HTMLElement.prototype.getBoundingClientRect = function () {
    return this.classList.contains('rk-composer') ? { width, height: 40, top: 0, left: 0, right: width, bottom: 40, x: 0, y: 0 } : original.call(this)
  }
  return () => {
    window.HTMLElement.prototype.getBoundingClientRect = original
  }
}

// -- The pills ------------------------------------------------------------------------------

test("the box's controls start with the chat's model and level, named as the regular chat names them", async () => {
  const { api } = backend({ settings: { ...ON_HERMES, model: 'claude-sonnet-5-5', provider: 'anthropic' } })
  const shown = await mount(api)
  try {
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-send'])
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    assert.equal(pill('model').getAttribute('aria-label'), 'Model · Anthropic Account: claude-sonnet-5-5')
    assert.equal(pill('effort').textContent, 'High')
    assert.equal(pill('effort').getAttribute('aria-label'), 'Effort: High')
  } finally {
    await shown.unmount()
  }
})

test('a level the route sends as another shows both ends; no level from the chat shows Hermes own', async () => {
  const { api } = backend({ settings: { ...ON_HERMES, reasoning: 'ultra', wire: 'max' } })
  const shown = await mount(api)
  try {
    assert.equal(pill('effort').textContent, 'Ultra→Max')
    assert.equal(pill('effort').getAttribute('aria-label'), 'Effort: Ultra (sends Max on this route)')
  } finally {
    await shown.unmount()
  }
  const plain = backend({ settings: { ...ON_HERMES, reasoning: null, wire: null, default: 'low' } })
  const again = await mount(plain.api)
  try {
    assert.equal(pill('effort').textContent, 'Low')
  } finally {
    await again.unmount()
  }
})

test('no pills on the browser page, for a chat Hermes no longer has, or for a model without levels', async () => {
  const { api } = backend()
  let shown = await mount(api, { pills: false })
  try {
    assert.equal(document.querySelector('.rk-chat-pills'), null)
    assert.deepEqual(controls(), ['rk-mic', 'rk-send'])
  } finally {
    await shown.unmount()
  }
  api.model = { status: 'refused', reason: 'gone' }
  shown = await mount(api)
  try {
    assert.equal(document.querySelector('.rk-chat-pills'), null)
  } finally {
    await shown.unmount()
  }
  api.model = null
  api.settings = { ...ON_HERMES, model: 'hermes-plain', reasoning: null, wire: null }
  shown = await mount(api)
  try {
    assert.equal(pill('model').textContent, 'Hermes Plain')
    assert.equal(pill('effort'), null, 'Hermes says this model has no levels')
  } finally {
    await shown.unmount()
  }
})

test("a read Hermes could not answer is asked again, and one that never lands leaves the model pill as Retry, which reads again", async () => {
  const quick = () => new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
  const { api } = backend()
  api.modelFailures = [{ status: 'refused', reason: 'unavailable' }]
  let shown = await mount(api, { client: quick() })
  try {
    await settle()
    assert.equal(pill('model')?.textContent, 'Hermes Default', 'an answer that Hermes could not be reached is asked again')
    assert.equal(pill('effort').textContent, 'High')
    assert.equal(api.modelReads, 2)
  } finally {
    await shown.unmount()
  }
  // Hermes stays out of reach for every attempt: the pills stay, the model pill as Retry.
  api.modelReads = 0
  api.modelFailures = [{ status: 'unavailable_owner' }, new Error('Failed to fetch'), { status: 'refused', reason: 'unavailable' }, { status: 'refused', reason: 'unavailable' }]
  shown = await mount(api, { client: quick() })
  try {
    await settle()
    await settle()
    assert.equal(api.modelReads, 4, 'asked four times in all')
    assert.ok(pill('model'), 'the model pill stays')
    assert.equal(pill('model').textContent, 'Retry')
    assert.equal(pill('model').getAttribute('aria-label'), "Couldn't read this chat's model. Retry")
    assert.equal(pill('effort'), null, 'no level to show')
    await press(pill('model'))
    assert.ok(!menu(), 'Retry reads again; no menu opens')
    assert.equal(api.modelReads, 5)
    assert.equal(pill('model').textContent, 'Hermes Default')
    assert.equal(pill('effort').textContent, 'High')
  } finally {
    await shown.unmount()
  }
})

test('the compact rule: under 560px the model pill is its chevron alone and the effort pill goes; under 180px neither shows', async () => {
  for (const [width, model, effort] of [[700, 'full', true], [490, 'compact', false], [170, null, false]]) {
    const restore = boxWidth(width)
    const { api } = backend()
    const shown = await mount(api)
    try {
      if (model === null) assert.equal(pill('model'), null, `${width}px`)
      else {
        assert.equal(pill('model').dataset.compact === 'true' ? 'compact' : 'full', model, `${width}px`)
        assert.equal(pill('model').getAttribute('aria-label'), 'Model · Nous Portal: hermes-default', 'still named in full')
      }
      assert.equal(Boolean(pill('effort')), effort, `${width}px`)
    } finally {
      await shown.unmount()
      restore()
    }
  }
})

test('a checked-off task shows its model and level, and neither pill can be pressed', async () => {
  const { api } = backend({ settings: { ...ON_HERMES, closed: true } })
  const shown = await mount(api)
  try {
    assert.equal(pill('model').textContent, 'Hermes Default')
    assert.equal(pill('model').disabled, true)
    assert.equal(pill('effort').disabled, true)
  } finally {
    await shown.unmount()
  }
})

// -- Picking a model ------------------------------------------------------------------------

test('a model is picked for the task chat at its level, and one Hermes takes for its next turn says so', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('model'))
    assert.ok(menu(), 'the host model menu opens')
    await press(menuButton('claude-sonnet-5-5'))
    assert.ok(!menu(), 'a pick closes it')
    assert.equal(posts.length, 1)
    assert.match(posts[0].path, /^\/task-links\/owner\/link\/chat\/model\?profile=default$/)
    // Hermes' own level for a model given none here, as the host applies a model's preset.
    assert.deepEqual(posts[0].body, { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium', chat: 'local-1' })
    assert.equal(pill('model').textContent, 'Sonnet 5.5', 'painted at once')
    assert.equal(pill('effort').textContent, 'Med')
    // Hermes keeps it for the next turn: its read says so, and still names the old model.
    api.settings = { ...ON_HERMES, pending: SONNET_WAITS }
    await answer(posts[0], { status: 'deferred' })
    assert.deepEqual(notes, [{ id: 'model-pick-deferred-owner-link', kind: 'info', message: 'claude-sonnet-5-5 applies from your next message' }])
    assert.equal(pill('model').textContent, 'Sonnet 5.5', "the pick Hermes keeps, painted from Hermes' read")
    // The turn ends (the chat read's next poll) and the chat reads as picked: the read speaks
    // again, Hermes' wording for the level included.
    api.settings = { ...ON_HERMES, model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium', wire: 'low' }
    api.running = false
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    assert.equal(pill('effort').textContent, 'Med→Low', 'no pick drawn over the read any more')
  } finally {
    await shown.unmount()
  }
})

test('a model without levels is picked with none, and its level picked earlier comes back with it', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('effort'))
    await press(level('low'))
    await answer(posts[0], { status: 'applied' })
    api.settings = { ...ON_HERMES, reasoning: 'low', wire: 'low' }
    await press(pill('model'))
    await press(menuButton('hermes-plain'))
    assert.deepEqual(posts[1].body, { model: 'hermes-plain', provider: 'nous', chat: 'local-1' })
    api.settings = { ...ON_HERMES, model: 'hermes-plain', reasoning: null, wire: null }
    await answer(posts[1], { status: 'applied' })
    assert.deepEqual(notes, [], 'taken now: nothing to say')
    assert.equal(pill('model').textContent, 'Hermes Plain')
    assert.equal(pill('effort'), null)
    await press(pill('model'))
    await press(menuButton('hermes-default'))
    assert.deepEqual(posts[2].body, { model: 'hermes-default', provider: 'nous', reasoning: 'low', chat: 'local-1' }, 'at the level it was given here')
  } finally {
    await shown.unmount()
  }
})

test('a model the menu offered that Hermes stopped listing is not picked: the list is read again and the pill stays', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  const listed = catalog.providers[0].models
  try {
    await press(pill('model'))
    // Hermes stops listing Hermes Plain while the menu is open.
    catalog.providers[0].models = ['hermes-default']
    const before = asked.filter(call => call.method === 'model.options').length
    await press(menuButton('hermes-plain'))
    assert.equal(posts.length, 0)
    assert.ok(asked.filter(call => call.method === 'model.options').length > before, 'the catalog is read again')
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    catalog.providers[0].models = listed
    await shown.unmount()
  }
})

test('Add custom model is a pick, as in the regular chat: Hermes takes it or refuses it in its own words', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  customs.length = 0
  try {
    await press(pill('model'))
    await press(menuButton('Add custom model'))
    assert.deepEqual(posts[0]?.body, { model: 'unlisted-custom-model', provider: 'nous', reasoning: 'medium', chat: 'local-1' })
    assert.deepEqual(customs, ['unlisted-custom-model'], "the host's list keeps it")
    assert.equal(pill('model').textContent, 'Unlisted Custom Model', 'painted at once, named as the regular chat names it')
    await answer(posts[0], { status: 'refused', reason: 'invalid', message: 'Hermes has no model unlisted-custom-model.' })
    assert.equal(pill('model').textContent, 'Hermes Default')
    assert.equal(notes.at(-1)?.title, 'Model switch failed')
  } finally {
    await shown.unmount()
  }
})

test("the model menu ends with the regular chat's Refresh models row: Hermes' list is read again, fresh", async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('model'))
    const before = asked.length
    await press(menuButton('Refresh models'))
    const fresh = asked.slice(before).filter(call => call.method === 'model.options')
    assert.ok(fresh.some(call => call.params.refresh === true && call.params.explicit_only === true), 'Hermes is asked for a fresh list')
    assert.ok(menu(), 'the menu stays open')
    assert.equal(posts.length, 0)
  } finally {
    await shown.unmount()
  }
})

test('a refused pick says why in Hermes words, and the pill shows what the chat runs on', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    await answer(posts[0], { status: 'refused', reason: 'closed' })
    assert.deepEqual(notes, [{ kind: 'error', title: 'Model switch failed', message: 'This task was checked off, so its chat keeps its model.' }])
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    await shown.unmount()
  }
})

test("an expensive model is sent again only once the host dialog says Switch anyway, with the token of Hermes' warning", async () => {
  const { api, posts } = backend()
  const seen = []
  globalThis.confirmSwitch = hostDialog(() => false, seen)
  let shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    await answer(posts[0], { status: 'confirm', message: 'Costs more.', token: 'tok-1', chat: 'local-1' })
    assert.equal(seen[0].confirmMessage, 'Costs more.')
    assert.equal(seen[0].model, 'claude-sonnet-5-5')
    assert.equal(posts.length, 1, 'kept: nothing more is sent')
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    await shown.unmount()
  }
  posts.length = 0
  globalThis.confirmSwitch = hostDialog(() => true)
  shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    await answer(posts[0], { status: 'confirm', message: 'Costs more.', token: 'tok-1', chat: 'local-1' })
    assert.deepEqual(posts[1].body, { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium', confirm: 'tok-1', chat: 'local-1' }, 'the yes names the warning it answers and the chat that gave it')
    api.settings = { ...ON_HERMES, model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium', wire: 'medium' }
    await answer(posts[1], { status: 'applied' })
    assert.deepEqual(notes, [])
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
  } finally {
    globalThis.confirmSwitch = async () => false
    await shown.unmount()
  }
})

test("a yes to a warning the chat moved past applies nothing: Hermes' fresh warning is shown, and only a yes to it goes back", async () => {
  const { api, posts } = backend()
  const seen = []
  globalThis.confirmSwitch = hostDialog((_, count) => count < 3, seen)
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    await answer(posts[0], { status: 'confirm', message: 'Costs more.', token: 'tok-1', chat: 'local-1' })
    assert.equal(posts[1].body.confirm, 'tok-1')
    // The chat changed while the dialog was open: Hermes applies nothing and warns again.
    await answer(posts[1], { status: 'confirm', message: 'Costs more now.', token: 'tok-2', chat: 'local-1' })
    assert.equal(seen.length, 2, 'the fresh warning is shown')
    assert.equal(seen[1].confirmMessage, 'Costs more now.')
    assert.deepEqual(notes, [], 'not a failure')
    assert.equal(posts[2].body.confirm, 'tok-2', 'the yes to the fresh warning carries its token')
    assert.equal(posts[2].body.chat, 'local-1')
    // Hermes asks yet again: the person keeps the model this time.
    await answer(posts[2], { status: 'confirm', message: 'Costs more still.', token: 'tok-3', chat: 'local-1' })
    assert.equal(seen.length, 3)
    assert.equal(posts.length, 3, 'declined: nothing more is sent')
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    globalThis.confirmSwitch = async () => false
    await shown.unmount()
  }
})

test('a resend Hermes asks about again with the same token fails in the host words, never loops', async () => {
  const { api, posts } = backend()
  const seen = []
  globalThis.confirmSwitch = hostDialog(() => true, seen)
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    await answer(posts[0], { status: 'confirm', message: 'Costs more.', token: 'tok-1', chat: 'local-1' })
    await answer(posts[1], { status: 'confirm', message: 'Costs more.', token: 'tok-1', chat: 'local-1' })
    assert.equal(seen.length, 1)
    assert.equal(posts.length, 2)
    assert.deepEqual(notes, [{ kind: 'error', title: 'Model switch failed', message: 'Costs more.' }])
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    globalThis.confirmSwitch = async () => false
    await shown.unmount()
  }
})

const UNCONFIRMED = "Hermes didn't answer. The pill shows what the chat runs on now."
const ON_SONNET = { ...ON_HERMES, model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium', wire: 'medium' }

test('a pick whose answer was lost is judged by the read after it, never called a failure', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    // It landed: the pill names it, and nothing is said.
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    api.settings = ON_SONNET
    await answer(posts[0], { status: 'refused', reason: 'unconfirmed' })
    assert.deepEqual(notes, [])
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    // Hermes keeps it for the next turn: said as a deferred answer says it.
    api.settings = ON_HERMES
    await act(() => new Promise(resolve => setTimeout(resolve, 0)))
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    api.settings = { ...ON_HERMES, pending: SONNET_WAITS }
    await answer(posts[1], { status: 'refused', reason: 'unconfirmed' })
    assert.deepEqual(notes, [{ id: 'model-pick-deferred-owner-link', kind: 'info', message: 'claude-sonnet-5-5 applies from your next message' }])
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    // The read does not have it: the pill shows what the chat runs on, and the words say only
    // that Hermes did not answer.
    notes.length = 0
    api.settings = ON_HERMES
    await press(pill('model'))
    await press(menuButton('hermes-plain'))
    await act(async () => posts[2].reject(new Error('timed out')))
    await settle()
    assert.deepEqual(notes, [{ kind: 'warning', message: UNCONFIRMED }])
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    await shown.unmount()
  }
})

test('a yes to Switch anyway whose answer was lost is judged by the read after it too', async () => {
  const { api, posts } = backend()
  globalThis.confirmSwitch = hostDialog(() => true)
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    await answer(posts[0], { status: 'confirm', message: 'Costs more.', token: 'tok-1', chat: 'local-1' })
    api.settings = ON_SONNET
    await answer(posts[1], { status: 'refused', reason: 'unconfirmed' })
    assert.deepEqual(notes, [], 'it landed: no "Model switch failed"')
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    // Asked again with the chat back on its model, and this time it did not land.
    api.settings = ON_HERMES
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    await answer(posts[2], { status: 'confirm', message: 'Costs more.', token: 'tok-2', chat: 'local-1' })
    await answer(posts[3], { status: 'refused', reason: 'unconfirmed' })
    assert.deepEqual(notes, [{ kind: 'warning', message: UNCONFIRMED }])
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    globalThis.confirmSwitch = async () => false
    await shown.unmount()
  }
})

test("an older pick's warning never opens a dialog once a newer pick was made, first or repeated", async () => {
  // Hermes Desktop shows one confirm at a time: opening another dismisses the open one.
  const { api, posts } = backend()
  const open = []
  globalThis.confirmSwitch = options => new Promise(resolve => open.push({ options, resolve }))
  let shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    await press(pill('model'))
    await press(menuButton('hermes-plain'))
    // The newer pick's warning arrives first, then the older one's.
    await answer(posts[1], { status: 'confirm', message: 'Plain costs more.', token: 'tok-p', chat: 'local-1' })
    assert.equal(open.length, 1)
    assert.equal(open[0].options.model, 'hermes-plain')
    await answer(posts[0], { status: 'confirm', message: 'Sonnet costs more.', token: 'tok-s', chat: 'local-1' })
    assert.equal(open.length, 1, "the older pick's warning opens nothing")
    await act(async () => open[0].resolve(false))
    await settle()
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    await shown.unmount()
  }
  // A yes went out; before its answer a newer pick is made, and then Hermes warns afresh for the
  // older one.
  posts.length = 0
  const seen = []
  globalThis.confirmSwitch = hostDialog(() => true, seen)
  shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    await answer(posts[0], { status: 'confirm', message: 'Costs more.', token: 'tok-1', chat: 'local-1' })
    assert.equal(posts[1].body.confirm, 'tok-1')
    await press(pill('model'))
    await press(menuButton('hermes-plain'))
    await answer(posts[1], { status: 'confirm', message: 'Costs more now.', token: 'tok-2', chat: 'local-1' })
    assert.equal(seen.length, 1, 'no second dialog for the older pick')
    api.settings = { ...ON_HERMES, model: 'hermes-plain' }
    await answer(posts[2], { status: 'applied' })
    assert.equal(pill('model').textContent, 'Hermes Plain')
    assert.deepEqual(notes, [])
  } finally {
    globalThis.confirmSwitch = async () => false
    await shown.unmount()
  }
})

test("a warning for a pick a closed popup made opens no dialog, and its yes is never sent", async () => {
  // A pick on its way, the popup closed and opened again, a newer pick there: the newer warning
  // opens first, and the closed popup's must not replace it in Desktop's one confirm dialog.
  const { api, posts } = backend()
  const open = []
  globalThis.confirmSwitch = options => new Promise(resolve => open.push({ options, resolve }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let shown = await mount(api, { client })
  await press(pill('model'))
  await press(menuButton('claude-sonnet-5-5'))
  await shown.unmount()
  shown = await mount(api, { client, kept: true })
  try {
    await press(pill('model'))
    await press(menuButton('hermes-plain'))
    await answer(posts[1], { status: 'confirm', message: 'Plain costs more.', token: 'tok-p', chat: 'local-1' })
    assert.equal(open.length, 1)
    await answer(posts[0], { status: 'confirm', message: 'Sonnet costs more.', token: 'tok-s', chat: 'local-1' })
    assert.equal(open.length, 1, "the closed popup's warning opens nothing")
    assert.equal(open[0].options.model, 'hermes-plain')
    await act(async () => open[0].resolve(false))
    await settle()
  } finally {
    await shown.unmount()
  }
  // A warning that arrives while the popup is closed opens nothing either.
  posts.length = 0
  open.length = 0
  shown = await mount(api, { client, kept: true })
  await press(pill('model'))
  await press(menuButton('claude-sonnet-5-5'))
  await shown.unmount()
  await answer(posts[0], { status: 'confirm', message: 'Sonnet costs more.', token: 'tok-s', chat: 'local-1' })
  assert.equal(open.length, 0, 'no dialog for a popup that is closed')
  // A dialog open when the popup closes: Switch anyway sends nothing.
  posts.length = 0
  const seen = []
  globalThis.confirmSwitch = options => new Promise(resolve => seen.push({ options, resolve }))
  shown = await mount(api, { client, kept: true })
  await press(pill('model'))
  await press(menuButton('claude-sonnet-5-5'))
  await answer(posts[0], { status: 'confirm', message: 'Sonnet costs more.', token: 'tok-s', chat: 'local-1' })
  assert.equal(seen.length, 1)
  await shown.unmount()
  assert.equal(seen[0].options.isStale(), true, 'the dialog of a closed popup is stale')
  const outcome = await act(async () => seen[0].options.requestConfirmed())
  assert.equal(posts.length, 1, 'its yes is not sent')
  assert.equal(outcome?.confirm_required, undefined)
  globalThis.confirmSwitch = async () => false
})

test("a warning for a pick made on a chat the task no longer holds opens no dialog", async () => {
  const { api, posts } = backend()
  const open = []
  globalThis.confirmSwitch = options => new Promise(resolve => open.push({ options, resolve }))
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    // Hermes made the task a new chat meanwhile: the pills read that one.
    api.session = 's2'
    api.settings = { ...ON_HERMES, chat: 'local-2' }
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    await answer(posts[0], { status: 'confirm', message: 'Sonnet costs more.', token: 'tok-s', chat: 'local-1' })
    assert.equal(open.length, 0)
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    globalThis.confirmSwitch = async () => false
    await shown.unmount()
  }
})

test('a menu opened on one chat closes when the read names another, so it never picks for the new one', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('effort'))
    assert.ok(level('low'))
    // Hermes made the task a new chat; the next read names it.
    api.settings = { ...ON_HERMES, chat: 'local-2' }
    api.running = false
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.ok(!menu(), 'closed: it was opened on the chat before')
    assert.equal(posts.length, 0)
    await press(pill('effort'))
    await press(level('low'))
    assert.deepEqual(posts[0].body, { reasoning: 'low', chat: 'local-2' })
  } finally {
    await shown.unmount()
  }
})

test("a pick on its way for one chat is not drawn on, or sent with, a pick for the chat made again", async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    api.settings = { ...ON_HERMES, chat: 'local-2' }
    api.running = false
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(pill('model').textContent, 'Hermes Default', 'the new chat runs on its own model')
    await press(pill('effort'))
    await press(level('low'))
    assert.deepEqual(posts[1].body, { reasoning: 'low', chat: 'local-2' }, "the old chat's model stays out of it")
    await answer(posts[1], { status: 'applied' })
    await answer(posts[0], { status: 'refused', reason: 'gone', message: 'That chat is gone.' })
  } finally {
    await shown.unmount()
  }
})

test('a menu open when the read fails closes with the pills, and Retry brings them back closed', async () => {
  const { api } = backend()
  const quick = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } })
  const shown = await mount(api, { client: quick })
  try {
    await press(pill('model'))
    assert.ok(menu())
    api.modelFailures = [new Error('Failed to fetch'), new Error('Failed to fetch'), new Error('Failed to fetch'), new Error('Failed to fetch')]
    api.running = false
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(pill('model').textContent, 'Retry')
    assert.ok(!menu(), 'the menu closes with the pills')
    await press(pill('model'))
    assert.equal(pill('model').textContent, 'Hermes Default')
    assert.ok(!menu(), 'Retry reads again; it opens nothing')
  } finally {
    await shown.unmount()
  }
})

test("an older pick that settles never takes the dialog from a newer one", async () => {
  const { api, posts } = backend()
  const open = []
  globalThis.confirmSwitch = options => new Promise(resolve => open.push({ options, resolve }))
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    await press(pill('model'))
    await press(menuButton('hermes-plain'))
    await answer(posts[0], { status: 'applied' })
    await answer(posts[1], { status: 'confirm', message: 'Plain costs more.', token: 'tok-p', chat: 'local-1' })
    assert.equal(open.length, 1, "the newer pick's warning still opens")
    await act(async () => open[0].resolve(false))
    await settle()
  } finally {
    globalThis.confirmSwitch = async () => false
    await shown.unmount()
  }
})

// -- A pick Hermes keeps for the next turn ---------------------------------------------------

test("a pick Hermes did not keep for the next turn is not painted as waiting: the pills follow Hermes' read", async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    // The answer says deferred, but Hermes' read keeps no pick (it resolved it already, or a
    // newer pick in the regular chat replaced it): the pill shows what the chat runs on.
    await answer(posts[0], { status: 'deferred' })
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    await shown.unmount()
  }
})

test('a waiting model gone from the read without a word from Hermes is no failure: the pills follow the read', async () => {
  // Hermes may apply the pick between reading the chat's model and reading its slot: the read
  // then names the old model and no waiting pick. Only Hermes' own refusal is a failure.
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    api.settings = { ...ON_HERMES, pending: SONNET_WAITS }
    await answer(posts[0], { status: 'deferred' })
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    notes.length = 0
    api.settings = { ...ON_HERMES }
    api.running = false
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(pill('model').textContent, 'Hermes Default')
    assert.deepEqual(notes, [], 'never "Model switch failed" without Hermes saying so')
    // The next read names the model Hermes applied.
    api.settings = { ...ON_HERMES, model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium' }
    api.running = true
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    assert.deepEqual(notes, [])
  } finally {
    await shown.unmount()
  }
})

test("a waiting model Hermes asks to confirm as the turn ends is dropped in the host words; picked again it shows Hermes' own warning", async () => {
  // Hermes keeps only the token of that question, not its words: Switch anyway is never offered
  // for a warning nobody saw.
  const { api, posts } = backend()
  const seen = []
  globalThis.confirmSwitch = hostDialog(() => true, seen)
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    api.settings = { ...ON_HERMES, pending: SONNET_WAITS }
    await answer(posts[0], { status: 'deferred' })
    notes.length = 0
    // The turn ends; Hermes wants this model confirmed and keeps it, asked.
    api.settings = { ...ON_HERMES, pending: { ...SONNET_WAITS, confirm: 'tok-b' } }
    api.running = false
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(seen.length, 0, 'no dialog without Hermes words')
    assert.deepEqual(notes, [{ kind: 'error', title: 'Model switch failed', message: 'This model switch needs confirmation.' }])
    assert.equal(pill('model').textContent, 'Hermes Default', 'dropped: the chat keeps its model')
    assert.equal(posts.length, 1, 'nothing is sent')
    // Hermes asks again with another token for the same model: said once.
    api.settings = { ...ON_HERMES, pending: { ...SONNET_WAITS, confirm: 'tok-c' } }
    api.running = true
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(notes.length, 1)
    assert.equal(seen.length, 0)
    // Picked again with the chat quiet, Hermes answers with its warning: the host dialog shows it.
    api.running = false
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    assert.deepEqual(posts[1].body, { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium', chat: 'local-1' })
    await answer(posts[1], { status: 'confirm', message: 'Sonnet costs more. Switch anyway?', token: 'tok-d', chat: 'local-1' })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].confirmMessage, 'Sonnet costs more. Switch anyway?')
    assert.deepEqual(posts[2].body, { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium', confirm: 'tok-d', chat: 'local-1' })
    api.settings = { ...ON_HERMES, model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'medium', wire: 'medium' }
    await answer(posts[2], { status: 'applied' })
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    assert.equal(notes.length, 1, 'no new notice')
  } finally {
    globalThis.confirmSwitch = async () => false
    await shown.unmount()
  }
})

test('the pills read the chat again when they are drawn, and for a chat made again for the task', async () => {
  // A switch in the regular chat while the popup was closed: the popup opened again shows it,
  // within the read's 30 seconds too.
  const { api } = backend()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let shown = await mount(api, { client })
  try {
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    await shown.unmount()
  }
  api.settings = ON_SONNET
  let answer = null
  api.held = new Promise(resolve => (answer = resolve))
  shown = await mount(api, { client })
  try {
    // Until that read lands the pill waits, as on a first read: the last read is not drawn.
    assert.equal(pill('model').querySelector('.rk-pill-text'), null, pill('model').textContent)
    assert.ok(pill('model').querySelector('[data-spinner]'))
    api.held = null
    await act(async () => answer())
    await settle()
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    // Hermes made the task a new chat: the pills read that one, not the old chat's answer.
    api.session = 's2'
    api.settings = ON_HERMES
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(pill('model').textContent, 'Hermes Default')
  } finally {
    await shown.unmount()
  }
})

test('every pick names the chat the pills read, so a chat made again for the task takes nothing from an open menu', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('effort'))
    await press(level('low'))
    assert.equal(posts[0].body.chat, 'local-1', 'a first pick names it too')
    await answer(posts[0], { status: 'applied' })
    // Hermes made the task a new chat: the pills read that one, and a pick names it.
    api.session = 's2'
    api.settings = { ...ON_HERMES, chat: 'local-2' }
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    assert.equal(posts[1].body.chat, 'local-2')
  } finally {
    await shown.unmount()
  }
})

// -- Picking a level ------------------------------------------------------------------------

test("the effort menu is the regular chat's: Thinking, then each level, the chat's marked; a pick keeps it open", async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('effort'))
    assert.deepEqual([...menu().querySelectorAll('[data-level]')].map(row => row.textContent), ['Minimal', 'Low', 'Medium', 'High', 'Extra High', 'Max', 'Ultra'])
    assert.equal(level('high').getAttribute('aria-checked'), 'true')
    assert.equal(menu().querySelector('[role="switch"]').getAttribute('aria-checked'), 'true')
    await press(level('xhigh'))
    assert.ok(menu(), 'still open, as in the regular chat')
    assert.deepEqual(posts[0].body, { reasoning: 'xhigh', chat: 'local-1' })
    assert.equal(pill('effort').textContent, 'XHigh', 'painted at once')
    await answer(posts[0], { status: 'applied' })
    await press(menu().querySelector('[role="switch"]'))
    assert.deepEqual(posts[1].body, { reasoning: 'none', chat: 'local-1' }, 'Thinking off')
    await answer(posts[1], { status: 'refused', reason: 'failed', message: 'This model always thinks.' })
    assert.deepEqual(notes.at(-1), { kind: 'error', title: 'Model option update failed', message: 'This model always thinks.' })
  } finally {
    await shown.unmount()
  }
})

test("a level picked while a model waits for the next turn goes with that model, so the turn starts on both", async () => {
  // The popup holds one pick on its way: a level sent alone would replace the waiting model's
  // paint with the old model until Hermes switched. Sent with the model, it replaces the waiting
  // pick, which Hermes then applies with that level.
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    api.settings = { ...ON_HERMES, pending: SONNET_WAITS }
    await answer(posts[0], { status: 'deferred' })
    await press(pill('effort'))
    await press(level('high'))
    assert.deepEqual(posts[1].body, { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'high', chat: 'local-1' })
    assert.equal(pill('model').textContent, 'Sonnet 5.5', 'the waiting model stays painted')
    assert.equal(pill('effort').textContent, 'High')
    api.settings = { ...ON_HERMES, pending: { ...SONNET_WAITS, reasoning: 'high' } }
    await answer(posts[1], { status: 'deferred' })
    assert.equal(pill('model').textContent, 'Sonnet 5.5')
    // Once the chat reads as picked, a level goes alone again. The turn ending (the chat read's
    // next poll) has the pills read the chat again.
    api.settings = { ...ON_HERMES, model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'high', wire: 'high' }
    api.running = false
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    await press(level('low'))
    assert.deepEqual(posts[2].body, { reasoning: 'low', chat: 'local-1' })
  } finally {
    await shown.unmount()
  }
})

test('a pick waiting for the next turn stays painted when the turn ends into a result and the box is drawn anew', async () => {
  // Working, the pills sit in the say box; the result's box (Ask for changes) draws its own. The
  // waiting pick belongs to the chat, not to the box it was picked in.
  const { api, posts } = backend()
  const shown = await mount(api)
  const anyPill = name => document.querySelector(`.rk-chat-pill[data-pill="${name}"]`)
  try {
    await press(pill('model'))
    await press(menuButton('claude-sonnet-5-5'))
    // Hermes still names the old model, and keeps the pick for the next turn.
    api.settings = { ...ON_HERMES, pending: SONNET_WAITS }
    await answer(posts[0], { status: 'deferred' })
    api.task = result()
    api.running = false
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(pill('model'), null, 'the say box is gone')
    assert.ok(anyPill('model'), 'the result box has the pills')
    assert.equal(anyPill('model').textContent, 'Sonnet 5.5', 'the waiting pick, not the model Hermes still names')
    // A level picked there still goes with the waiting model.
    await press(anyPill('effort'))
    await press(level('high'))
    assert.deepEqual(posts[1].body, { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'high', chat: 'local-1' })
  } finally {
    await shown.unmount()
  }
})

test('a model that cannot turn thinking off has no Thinking row', async () => {
  const { api } = backend({ settings: { ...ON_HERMES, model: 'claude-sonnet-5-5', provider: 'anthropic' } })
  const shown = await mount(api)
  try {
    await press(pill('effort'))
    assert.equal(menu().querySelector('[role="switch"]'), null)
  } finally {
    await shown.unmount()
  }
})

// -- Steer from the box (ticket 06) ---------------------------------------------------------

const sent = (body, extra = {}) => ({ status: 'sent', message: { id: 'a9', key: body.key, text: body.text, state: 'queued', can: ['edit', 'steer', 'remove'], ...extra } })
const queueRow = () => {
  const trigger = document.querySelector('.rk-queue-trigger')
  if (trigger?.getAttribute('aria-expanded') === 'false') act(() => trigger.click())
  return document.querySelector('.rk-queue-row')
}

test('while Hermes works, words in the box add Steer left of the round button: it sends them, then steers that message', async () => {
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  const shown = await mount(api)
  try {
    assert.equal(steerButton(), null, 'nothing typed')
    await type('use the blue paint')
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-steer', 'rk-queue-send', 'rk-send'])
    assert.equal(steerButton().getAttribute('aria-label'), 'Steer the current run')
    assert.equal(round().getAttribute('aria-label'), 'Redirect the current run', "the round button is Desktop's busy send")
    await press(steerButton())
    assert.equal(field().value, '')
    assert.equal(steerButton(), null)
    assert.match(posts[0].path, /\/chat\/messages\?/)
    assert.equal(posts[0].body.text, 'use the blue paint')
    await answer(posts[0], sent(posts[0].body, { turn: 'adm_1:3' }))
    assert.equal(posts.length, 2, 'steered once Hermes has it')
    assert.match(posts[1].path, /\/chat\/messages\/a9\?/)
    assert.equal(posts[1].body.action, 'steer')
    assert.equal(posts[1].body.turn, 'adm_1:3', 'the turn the chat read showed when Steer was pressed')
    assert.notEqual(posts[1].body.key, posts[0].body.key, 'its own press')
    await answer(posts[1], { status: 'steering', message: { id: 'a9', key: posts[0].body.key, text: 'use the blue paint', state: 'steering', can: [] } })
    assert.match(queueRow().textContent, /use the blue paint.*Steering/)
  } finally {
    await shown.unmount()
  }
})

test("a steer Hermes refuses reads as a row's Steer refused: the message waits, with Steer under the turn now", async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await type('use the blue paint')
    await press(steerButton())
    await answer(posts[0], sent(posts[0].body, { turn: 'adm_1:3' }))
    assert.equal(posts[1].body.turn, null, 'the chat read showed no turn to steer into')
    await answer(posts[1], { status: 'refused', reason: 'not_now', message: { id: 'a9', key: posts[0].body.key, text: 'use the blue paint', state: 'queued', can: ['edit', 'steer', 'remove'], turn: 'adm_1:4' } })
    const row = queueRow()
    assert.equal(row.querySelector('[role="alert"]').textContent, "Hermes couldn't take it into this turn. It still waits.")
    assert.ok(row.querySelector('[data-act="steer"]'), 'Steer again, under the turn now')
  } finally {
    await shown.unmount()
  }
})

test('Steer from the box goes into the turn shown when it was pressed: one that ended since leaves the words waiting', async () => {
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  const shown = await mount(api)
  try {
    await type('use the blue paint')
    await press(steerButton())
    // That turn ended while the words were on their way; the send's answer offers the next one.
    await answer(posts[0], sent(posts[0].body, { turn: 'adm_1:4' }))
    assert.equal(posts[1].body.turn, 'adm_1:3', 'never the turn that started after the press')
    await answer(posts[1], { status: 'refused', reason: 'not_now', message: { id: 'a9', key: posts[0].body.key, text: 'use the blue paint', state: 'queued', can: ['edit', 'steer', 'remove'], turn: 'adm_1:4' } })
    assert.match(queueRow().textContent, /use the blue paint/, 'it waits in the line')
  } finally {
    await shown.unmount()
  }
})

test('Retry after a refused send finishes the steer into the turn shown at the press, or leaves the words waiting', async () => {
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  const shown = await mount(api)
  try {
    await type('use the blue paint')
    await press(steerButton())
    await answer(posts[0], { status: 'refused', reason: 'unavailable' })
    assert.equal(posts.length, 1, 'nothing to steer yet')
    // The turn moved on meanwhile: Retry still names the turn shown when Steer was pressed.
    api.turn = 'adm_1:4'
    await press(queueRow().querySelector('[data-act="retry"]'))
    assert.equal(posts[1].body.key, posts[0].body.key, 'the same send again')
    await answer(posts[1], sent(posts[1].body, { turn: 'adm_1:3' }))
    assert.equal(posts.length, 3, 'steered once Hermes has it')
    assert.equal(posts[2].body.action, 'steer')
    assert.equal(posts[2].body.turn, 'adm_1:3')
    // That turn has ended: Hermes leaves the words waiting.
    await answer(posts[2], { status: 'refused', reason: 'not_now', message: { id: 'a9', key: posts[0].body.key, text: 'use the blue paint', state: 'queued', can: ['edit', 'steer', 'remove'], turn: 'adm_1:4' } })
    assert.match(queueRow().textContent, /use the blue paint/, 'it waits in the line')
  } finally {
    await shown.unmount()
  }
})

test('a Steer from the box kept by a closed popup is finished by Retry in the next one', async () => {
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  let shown = await mount(api)
  try {
    await type('use the blue paint')
    await press(steerButton())
    await answer(posts[0], { status: 'refused', reason: 'unavailable' })
  } finally {
    await shown.unmount()
  }
  shown = await mount(api, { kept: true })
  try {
    await press(queueRow().querySelector('[data-act="retry"]'))
    await answer(posts[1], sent(posts[1].body))
    assert.equal(posts[2]?.body.action, 'steer')
    assert.equal(posts[2].body.turn, 'adm_1:3')
  } finally {
    await shown.unmount()
  }
})

test('a Steer from the box whose send got no answer is finished once a chat read lists the message by its key', async () => {
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  const shown = await mount(api)
  try {
    await type('use the blue paint')
    await press(steerButton())
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await settle()
    assert.equal(posts.length, 1, 'no answer: nothing to steer yet')
    // Hermes had it: the next read lists it by the send's key, behind the turn still running.
    api.queue = [{ id: 'a9', key: posts[0].body.key, text: 'use the blue paint', state: 'queued', can: ['edit', 'steer', 'remove'] }]
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(posts.length, 2, 'steered once a read shows Hermes has it')
    assert.match(posts[1].path, /\/chat\/messages\/a9\?/)
    assert.equal(posts[1].body.action, 'steer')
    assert.equal(posts[1].body.turn, 'adm_1:3', 'into the turn shown when Steer was pressed')
    // That turn has ended meanwhile: Hermes leaves the words waiting.
    await answer(posts[1], { status: 'refused', reason: 'not_now', message: { id: 'a9', key: posts[0].body.key, text: 'use the blue paint', state: 'queued', can: ['edit', 'steer', 'remove'], turn: 'adm_1:4' } })
    assert.match(queueRow().textContent, /use the blue paint/, 'it waits in the line')
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await settle()
    assert.equal(posts.length, 2, 'steered once, never again')
  } finally {
    api.queue = []
    await shown.unmount()
  }
})

test('a send Hermes refuses is never steered', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await type('use the blue paint')
    await press(steerButton())
    await answer(posts[0], { status: 'refused', reason: 'closed' })
    assert.equal(posts.length, 1)
  } finally {
    await shown.unmount()
  }
})

test('Steer shows only while a turn runs, with words in the box, and never while a waiting message is open', async () => {
  const idle = backend({ running: false })
  let shown = await mount(idle.api)
  try {
    await type('use the blue paint')
    assert.equal(steerButton(), null, 'no turn to steer into')
  } finally {
    await shown.unmount()
  }
  const { api } = backend({ queue: [{ id: 'a1', key: null, text: 'first', state: 'queued', can: ['edit', 'remove'] }] })
  shown = await mount(api)
  try {
    await key('ArrowUp')
    assert.equal(field().value, 'first', 'the waiting message is open in the box')
    assert.equal(steerButton(), null)
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-send'], 'the pills stay while editing')
  } finally {
    await shown.unmount()
  }
})

test('Enter and Cmd+Enter queue what is typed, as the round button does; neither steers it', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await type('one')
    await key('Enter')
    await answer(posts[0], sent(posts[0].body, { turn: 'adm_1:3' }))
    await type('two')
    await key('Enter', { metaKey: true })
    assert.equal(posts.length, 2)
    assert.equal(posts[1].body.text, 'two')
    assert.equal(posts[1].body.action, undefined)
  } finally {
    await shown.unmount()
  }
})

// -- Redirect and Queue while Hermes works (ticket 09) --------------------------------------

const queueSend = () => document.querySelector('.rk-say .rk-queue-send')
const noRows = () => document.querySelector('.rk-queue-trigger') === null && document.querySelector('.rk-queue-row') === null

test("while a turn runs, words in the box make the round button Desktop's Redirect, with Queue left of it", async () => {
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  const shown = await mount(api)
  try {
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-send'])
    await type('use the blue paint')
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-steer', 'rk-queue-send', 'rk-send'])
    assert.equal(round().getAttribute('aria-label'), 'Redirect the current run')
    assert.equal(queueSend().getAttribute('aria-label'), 'Queue message')
    await press(round())
    assert.equal(field().value, '')
    assert.equal(posts.length, 1)
    assert.match(posts[0].path, /\/chat\/messages\?/)
    assert.deepEqual(posts[0].body, { key: posts[0].body.key, text: 'use the blue paint', intent: 'redirect', turn: 'adm_1:3' }, 'the turn the chat read showed at the press')
    assert.ok(posts[0].body.key)
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-send'], 'the box emptied: no Redirect left to press twice')
    assert.equal(round().disabled, true)
    // Hermes took it into the turn: nothing waits, and the transcript has the words.
    await answer(posts[0], { status: 'redirected', redirect: { key: posts[0].body.key, text: 'use the blue paint', turn: 'adm_1:3' } })
    assert.ok(noRows(), 'no waiting row')
    assert.equal(posts.length, 1, 'nothing more to ask')
  } finally {
    await shown.unmount()
  }
})

test('while the running turn waits on the person, the box offers no Steer or Redirect: the arrow queues, as in Desktop', async () => {
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  api.blocked = true
  const shown = await mount(api)
  try {
    assert.equal(api.blockedReads, 0, 'asked only once words could go into the turn')
    await type('use the blue paint')
    assert.equal(api.blockedReads, 1)
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-send'])
    assert.equal(round().getAttribute('aria-label'), 'Queue message')
    await press(round())
    assert.deepEqual(posts[0].body, { key: posts[0].body.key, text: 'use the blue paint' }, 'queued, never a redirect')
    await answer(posts[0], sent(posts[0].body))
    // Answered in Hermes: words typed next can go into the turn again.
    api.blocked = false
    await type('two coats')
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-steer', 'rk-queue-send', 'rk-send'])
    assert.equal(round().getAttribute('aria-label'), 'Redirect the current run')
    // An answer about another turn says nothing about the one shown.
    await type('')
    api.blocked = true
    api.blockedTurn = 'adm_1:2'
    await type('three coats')
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-steer', 'rk-queue-send', 'rk-send'])
  } finally {
    await shown.unmount()
  }
})

test('while the running turn waits on the person, a waiting row offers no Steer and Enter on an empty box steers nothing; Edit and Remove stay', async () => {
  const row = { id: 'a1', key: null, text: 'first', state: 'queued', can: ['edit', 'steer', 'remove'], turn: 'adm_1:3' }
  const { api, posts } = backend({ queue: [row] })
  api.turn = 'adm_1:3'
  api.blocked = true
  const shown = await mount(api)
  try {
    assert.equal(field().value, '')
    assert.equal(api.blockedReads, 1, 'asked with an empty box: the row could go into the turn')
    const listed = queueRow()
    assert.equal(listed.querySelector('[data-act="steer"]'), null)
    assert.ok(listed.querySelector('[data-act="edit"]'))
    assert.ok(listed.querySelector('[data-act="remove"]'))
    await key('Enter')
    assert.equal(posts.length, 0, 'Enter steers nothing while the turn waits')
  } finally {
    await shown.unmount()
  }
})

test('a steer Hermes refuses because the turn waits on the person leaves the message waiting, with no Steer until the turn is free', async () => {
  const row = { id: 'a1', key: null, text: 'first', state: 'queued', can: ['edit', 'steer', 'remove'], turn: 'adm_1:3' }
  const { api, posts } = backend({ queue: [row] })
  api.turn = 'adm_1:3'
  const shown = await mount(api)
  try {
    await press(queueRow().querySelector('[data-act="steer"]'))
    assert.equal(posts[0].body.action, 'steer')
    api.blocked = true  // an approval opened in Hermes meanwhile
    await answer(posts[0], { status: 'refused', reason: 'waiting', message: { ...row, can: ['edit', 'remove'], turn: undefined } })
    const listed = queueRow()
    assert.match(listed.textContent, /first/)
    assert.equal(listed.querySelector('[role="alert"]').textContent, 'Hermes needs your answer first. The message still waits.')
    assert.equal(listed.querySelector('[data-act="steer"]'), null)
    await key('Enter')
    assert.equal(posts.length, 1)
    // Words typed now wait in the line too: no Steer or Redirect into that turn.
    await type('two coats')
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-send'])
  } finally {
    await shown.unmount()
  }
})

test('a read asked before a steer was refused for a waiting turn never brings Steer back to the next row', async () => {
  const first = { id: 'a1', key: null, text: 'first', state: 'queued', can: ['edit', 'steer', 'remove'], turn: 'adm_1:3' }
  const second = { id: 'a2', key: null, text: 'second', state: 'queued', can: ['edit', 'steer', 'remove'], turn: 'adm_1:3' }
  const { api, posts } = backend({ queue: [first, second] })
  api.turn = 'adm_1:3'
  let release
  api.blockedHeld = new Promise(resolve => (release = resolve))
  const shown = await mount(api)
  try {
    assert.equal(api.blockedReads, 1, 'asked: the rows could go into the turn')
    queueRow()
    const rows = () => [...document.querySelectorAll('.rk-queue-row')]
    await press(rows()[0].querySelector('[data-act="steer"]'))
    assert.equal(posts[0].body.action, 'steer')
    api.blocked = true // an approval opened in Hermes after that read was asked
    await answer(posts[0], { status: 'refused', reason: 'waiting', message: { ...first, can: ['edit', 'remove'], turn: undefined } })
    assert.equal(rows()[1].querySelector('[data-act="steer"]'), null, 'the turn waits: no Steer on the next row')
    // The read asked before that answer lands now, from before the approval opened.
    api.blockedHeld = null
    await act(async () => release())
    await settle()
    assert.equal(rows()[1].querySelector('[data-act="steer"]'), null, 'an older read says nothing about the turn now')
    assert.ok(rows()[1].querySelector('[data-act="edit"]'))
    await key('Enter')
    assert.equal(posts.length, 1, 'Enter on the empty box steers nothing')
  } finally {
    await shown.unmount()
  }
})

test('a steer the box sends on its own after Steer from the box waits too once the turn waits on the person', async () => {
  // The box asks every few seconds; this test runs that read by hand.
  const timers = []
  const realInterval = globalThis.setInterval
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms === 4_000) timers.push(fn)
    return realInterval(fn, ms, ...rest)
  }
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  const shown = await mount(api)
  try {
    await type('use the blue paint')
    await press(steerButton())
    assert.equal(posts.length, 1, 'the words go out first')
    api.blocked = true
    await act(async () => timers.at(-1)())
    await settle()
    await answer(posts[0], sent(posts[0].body, { turn: 'adm_1:3' }))
    assert.equal(posts.length, 1, 'never steered into a turn that waits on the person')
    const listed = queueRow()
    assert.match(listed.textContent, /use the blue paint/)
    assert.equal(listed.querySelector('[role="alert"]').textContent, 'Hermes needs your answer first. The message still waits.')
    assert.equal(listed.querySelector('[data-act="steer"]'), null)
    assert.ok(listed.querySelector('[data-act="remove"]'))
  } finally {
    globalThis.setInterval = realInterval
    await shown.unmount()
  }
})

test('a Redirect whose turn ended first waits in the line, as a queued message does', async () => {
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  const shown = await mount(api)
  try {
    await type('use the blue paint')
    await press(round())
    await answer(posts[0], sent(posts[0].body))
    assert.match(queueRow().textContent, /use the blue paint/)
  } finally {
    await shown.unmount()
  }
})

test('Queue, Enter and Cmd+Enter queue the words while a turn runs; only the round button redirects', async () => {
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  const shown = await mount(api)
  try {
    await type('one')
    await press(queueSend())
    assert.deepEqual(posts[0].body, { key: posts[0].body.key, text: 'one' })
    await answer(posts[0], sent(posts[0].body))
    await type('two')
    await key('Enter')
    assert.deepEqual(posts[1].body, { key: posts[1].body.key, text: 'two' })
    await answer(posts[1], sent(posts[1].body))
    await type('three')
    await key('Enter', { metaKey: true })
    assert.deepEqual(posts[2].body, { key: posts[2].body.key, text: 'three' })
  } finally {
    await shown.unmount()
  }
})

test('a slash command is never redirected or steered, and with no turn named the arrow queues', async () => {
  const { api } = backend()
  api.turn = 'adm_1:3'
  let shown = await mount(api)
  try {
    await type('/help')
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-send'])
    assert.equal(round().getAttribute('aria-label'), 'Queue message')
  } finally {
    await shown.unmount()
  }
  const unnamed = backend()
  shown = await mount(unnamed.api)
  try {
    await type('use the blue paint')
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-steer', 'rk-send'], 'no turn to redirect into')
    assert.equal(round().getAttribute('aria-label'), 'Queue message')
  } finally {
    await shown.unmount()
  }
  const idle = backend({ running: false })
  shown = await mount(idle.api)
  try {
    await type('use the blue paint')
    assert.deepEqual(controls(), ['rk-chat-pills', 'rk-mic', 'rk-send'])
    assert.equal(round().getAttribute('aria-label'), 'Queue message', 'no turn running')
  } finally {
    await shown.unmount()
  }
})

test('a Redirect with no answer is Not confirmed: Retry, here or in the next popup, asks for the same press', async () => {
  const { api, posts } = backend()
  api.turn = 'adm_1:3'
  let shown = await mount(api)
  try {
    await type('use the blue paint')
    await press(round())
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await settle()
    assert.match(queueRow().textContent, /use the blue paint.*Not confirmed/)
    // The turn moved on meanwhile: Retry still names the press's turn and key.
    api.turn = 'adm_1:4'
    await press(queueRow().querySelector('[data-act="retry"]'))
    assert.deepEqual(posts[1].body, posts[0].body)
    await answer(posts[1], { status: 'refused', reason: 'unconfirmed' })
    assert.match(queueRow().textContent, /Not confirmed/)
  } finally {
    await shown.unmount()
  }
  shown = await mount(api, { kept: true })
  try {
    await press(queueRow().querySelector('[data-act="retry"]'))
    assert.deepEqual(posts[2].body, posts[0].body, 'kept by the closed popup')
    // Hermes had taken it: the server answers the press by its record.
    await answer(posts[2], { status: 'redirected', redirect: { key: posts[0].body.key, text: 'use the blue paint', turn: 'adm_1:3' } })
    assert.ok(noRows())
  } finally {
    await shown.unmount()
  }
})

// -- Speed rows in the effort menu (ticket 09) ----------------------------------------------

const FAST_ROUTE = {
  slug: 'openai',
  models: ['gpt-5.5', 'grok-4', 'grok-4-fast'],
  capabilities: { 'gpt-5.5': { reasoning: true, can_disable_reasoning: false, fast: true, ultrafast: true }, 'grok-4': { reasoning: true, can_disable_reasoning: false }, 'grok-4-fast': { reasoning: true, can_disable_reasoning: false } }
}
const ON_GPT = { ...ON_HERMES, model: 'gpt-5.5', provider: 'openai', fast: false, tier: 'normal' }
const speedRows = () => [...menu().querySelectorAll('[data-speed]')].map(row => [row.dataset.speed, row.textContent, row.querySelector('[role="switch"]')?.getAttribute('aria-checked') ?? null])
const speedSwitch = name => menu().querySelector(`[data-speed="${name}"] [role="switch"]`)
async function withFastRoute(run) {
  catalog.providers.push(FAST_ROUTE)
  try {
    await run()
  } finally {
    catalog.providers.pop()
  }
}

test("the effort menu has the regular chat's Fast and Ultrafast where the chat's model offers them, for this chat only", () => withFastRoute(async () => {
  const { api, posts } = backend({ settings: ON_GPT })
  const shown = await mount(api)
  try {
    const name = pill('model').textContent
    await press(pill('effort'))
    assert.deepEqual(speedRows(), [['fast', 'Fast', 'false'], ['ultrafast', 'Ultrafast', 'false']])
    await press(speedSwitch('fast'))
    assert.ok(menu(), 'still open, as in the regular chat')
    assert.deepEqual(posts[0].body, { speed: 'fast', chat: 'local-1' }, 'a pick for the chat, never a setting')
    assert.equal(pill('model').textContent, `${name} · Fast`, 'painted at once')
    assert.equal(speedSwitch('fast').getAttribute('aria-checked'), 'true')
    api.settings = { ...ON_GPT, fast: true, tier: 'priority' }
    await answer(posts[0], { status: 'applied' })
    assert.equal(pill('model').textContent, `${name} · Fast`, "Hermes' read")
    await press(speedSwitch('ultrafast'))
    assert.deepEqual(posts[1].body, { speed: 'ultrafast', chat: 'local-1' })
    assert.equal(pill('model').textContent, `${name} · Ultrafast`)
    assert.deepEqual(speedRows(), [['fast', 'Fast', 'false'], ['ultrafast', 'Ultrafast', 'true']])
    await answer(posts[1], { status: 'refused', reason: 'failed', message: 'fast_unavailable' })
    assert.deepEqual(notes.at(-1), { kind: 'error', title: 'Model option update failed', message: "Fast isn't available on this chat's model." })
    assert.equal(pill('model').textContent, `${name} · Fast`, 'back to what the chat runs at')
  } finally {
    await shown.unmount()
  }
}))

test('no speed rows for a model that offers none; a chat left on Fast it no longer offers has Use standard speed', () => withFastRoute(async () => {
  const plain = backend()
  let shown = await mount(plain.api)
  try {
    await press(pill('effort'))
    assert.deepEqual(speedRows(), [])
  } finally {
    await shown.unmount()
  }
  // Switched to a model whose route lacks Fast: Hermes keeps the tier and reports the chat not
  // running Fast (fast false), so the pill names no speed and only the way back is offered.
  const { api, posts } = backend({ settings: { ...ON_HERMES, fast: false, tier: 'priority' } })
  shown = await mount(api)
  try {
    assert.doesNotMatch(pill('model').textContent, /Fast/)
    await press(pill('effort'))
    assert.deepEqual(speedRows(), [['standard', 'Use standard speed', null]])
    await press(menu().querySelector('[data-speed="standard"]'))
    assert.deepEqual(posts[0].body, { speed: 'normal', chat: 'local-1' })
    assert.doesNotMatch(pill('model').textContent, /Fast/)
    // No answer, and the read still has the tier: it did not land, so the popup says so.
    await answer(posts[0], { status: 'refused', reason: 'unconfirmed' })
    assert.deepEqual(notes.at(-1), { kind: 'warning', message: UNCONFIRMED })
    assert.deepEqual(speedRows(), [['standard', 'Use standard speed', null]])
    notes.length = 0
    await press(menu().querySelector('[data-speed="standard"]'))
    api.settings = { ...ON_HERMES, fast: false, tier: null }
    await answer(posts[1], { status: 'refused', reason: 'unconfirmed' })
    assert.deepEqual(notes, [], 'the read has no tier: it landed')
    assert.deepEqual(speedRows(), [])
  } finally {
    await shown.unmount()
  }
}))

test('while a model waits for the next turn, the speed rows are the running model\'s and act on it; a level still goes with the waiting model', () => withFastRoute(async () => {
  const { api, posts } = backend({ settings: { ...ON_GPT, pending: SONNET_WAITS } })
  let shown = await mount(api)
  try {
    assert.match(pill('model').textContent, /Sonnet/)
    await press(pill('effort'))
    assert.deepEqual(speedRows(), [['fast', 'Fast', 'false'], ['ultrafast', 'Ultrafast', 'false']], "gpt-5.5's, not the waiting model's")
    await press(speedSwitch('fast'))
    assert.deepEqual(posts[0].body, { speed: 'fast', chat: 'local-1' })
    assert.match(pill('model').textContent, /Sonnet/, 'the waiting model stays drawn')
    api.settings = { ...ON_GPT, fast: true, tier: 'priority', pending: SONNET_WAITS }
    await answer(posts[0], { status: 'applied' })
    await press(level('low'))
    assert.deepEqual(posts[1].body, { model: 'claude-sonnet-5-5', provider: 'anthropic', reasoning: 'low', chat: 'local-1' })
  } finally {
    await shown.unmount()
  }
  const sibling = backend({ settings: { ...ON_HERMES, model: 'grok-4', provider: 'openai', pending: SONNET_WAITS } })
  shown = await mount(sibling.api)
  try {
    await press(pill('effort'))
    assert.deepEqual(speedRows(), [['fast', 'Fast', 'false']])
    await press(speedSwitch('fast'))
    assert.equal(sibling.posts[0].body.model, 'grok-4-fast', 'the running model\'s sibling')
    assert.equal(sibling.posts[0].body.provider, 'openai')
  } finally {
    await shown.unmount()
  }
}))

test('a waiting model without levels keeps the running model\'s speed rows: the pill reads Options, with no Thinking or levels', () => withFastRoute(async () => {
  const PLAIN_WAITS = { model: 'hermes-plain', provider: 'nous', reasoning: null, confirm: null }
  const { api, posts } = backend({ settings: { ...ON_GPT, pending: PLAIN_WAITS } })
  const shown = await mount(api)
  try {
    assert.ok(pill('effort'), 'the running model offers Fast')
    assert.equal(pill('effort').textContent, 'Options')
    assert.equal(pill('effort').getAttribute('aria-label'), 'Options')
    await press(pill('effort'))
    assert.deepEqual(speedRows(), [['fast', 'Fast', 'false'], ['ultrafast', 'Ultrafast', 'false']])
    assert.equal(menu().querySelector('[data-level]'), null, 'no levels for a model without them')
    assert.ok(![...menu().querySelectorAll('.rk-effort-row')].some(row => /Thinking/.test(row.textContent)), 'no Thinking switch')
    assert.ok(![...menu().querySelectorAll('.rk-effort-label')].some(label => label.textContent === 'Effort'))
    await press(speedSwitch('fast'))
    assert.deepEqual(posts[0].body, { speed: 'fast', chat: 'local-1' }, 'on the running model')
  } finally {
    await shown.unmount()
  }
  // A model without levels and a running model without speeds: no pill, as before.
  const plain = backend({ settings: { ...ON_HERMES, pending: PLAIN_WAITS } })
  const again = await mount(plain.api)
  try {
    assert.equal(pill('effort'), null)
  } finally {
    await again.unmount()
  }
}))

test('Use standard speed shows for a kept tier the running model does not run, beside its other speed rows', () => withFastRoute(async () => {
  // Kept on Fast (priority) where Fast is a -fast sibling model: the tier does nothing there.
  const sibling = backend({ settings: { ...ON_HERMES, model: 'grok-4', provider: 'openai', fast: false, tier: 'priority' } })
  let shown = await mount(sibling.api)
  try {
    await press(pill('effort'))
    assert.deepEqual(speedRows(), [['standard', 'Use standard speed', null], ['fast', 'Fast', 'false']])
    await press(menu().querySelector('[data-speed="standard"]'))
    assert.deepEqual(sibling.posts[0].body, { speed: 'normal', chat: 'local-1' })
  } finally {
    await shown.unmount()
  }
  // Kept on Ultrafast where only Fast runs.
  catalog.providers.push({ slug: 'mini', models: ['gpt-5.4-mini'], capabilities: { 'gpt-5.4-mini': { reasoning: true, can_disable_reasoning: false, fast: true } } })
  try {
    const mini = backend({ settings: { ...ON_HERMES, model: 'gpt-5.4-mini', provider: 'mini', fast: false, tier: 'ultrafast' } })
    shown = await mount(mini.api)
    try {
      await press(pill('effort'))
      assert.deepEqual(speedRows(), [['standard', 'Use standard speed', null], ['fast', 'Fast', 'false']])
      await press(menu().querySelector('[data-speed="standard"]'))
      assert.deepEqual(mini.posts[0].body, { speed: 'normal', chat: 'local-1' })
    } finally {
      await shown.unmount()
    }
  } finally {
    catalog.providers.pop()
  }
}))

test("where Fast is a -fast sibling model, the Fast switch picks that model, as the host's does", () => withFastRoute(async () => {
  const { api, posts } = backend({ settings: { ...ON_HERMES, model: 'grok-4', provider: 'openai' } })
  const shown = await mount(api)
  try {
    await press(pill('effort'))
    assert.deepEqual(speedRows(), [['fast', 'Fast', 'false']])
    await press(speedSwitch('fast'))
    assert.equal(posts[0].body.model, 'grok-4-fast')
    assert.equal(posts[0].body.provider, 'openai')
    assert.equal(posts[0].body.speed, undefined)
  } finally {
    await shown.unmount()
  }
}))
