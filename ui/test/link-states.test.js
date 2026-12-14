// Which box a task gets, for every task state a link read can answer. The backend lists them
// (fixtures/link-states.json, held to the real store by tests/test_link_states.py), and this walks
// the same list through the popup: the mode table first, then the mounted popup. The Message
// Hermes box follows `say`, which only a task working in its chat is offered. A task Hermes has
// not started (it waits for a start or a slot, or its chat is being created) has no box: typing
// before Hermes starts is not built (#254).
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'

import { COMPOSER_MODES, composerMode } from '../src/lib/composer-mode.js'
import { inputMode, taskView } from '../src/lib/task-link.js'
import { loadPlugin } from './helpers/load-plugin.js'

const { states } = JSON.parse(await readFile(new URL('./fixtures/link-states.json', import.meta.url), 'utf8'))

const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
const { createRoot } = await import('react-dom/client')
const product = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
`)

/** The link read for a listed state, as the backend sends it. */
const read = link => ({ status: 'resolved', binding: { task: 't_1', profile: 'default' }, comments: [], attempts: [], occurrence_ids: [], ...link })
/** The box the popup's own decision gives a link read (TaskPanel.jsx). */
function box(link) {
  const view = taskView(read(link))
  return composerMode({ input: inputMode(view), say: view.actions.includes('say') })
}

test('the list covers every box, and every state the backend can answer', () => {
  assert.deepEqual([...new Set(states.map(state => state.link.state))].sort(), ['active', 'done', 'failed', 'needs_reconciliation', 'paused', 'question', 'ready', 'result', 'stopped'])
  assert.deepEqual([...new Set(states.map(state => state.box).filter(Boolean))].sort(), ['question', 'result', 'working'])
  assert.deepEqual(states.filter(state => state.not_started).map(state => state.name), ['ready, not parked', 'waiting for a start', 'answered, waiting for a slot', 'chat being created'])
})

for (const state of states) {
  test(`${state.name}: the mode table gives ${state.box ?? 'no box'}`, () => {
    assert.equal(box(state.link), state.box)
    if (state.box) assert.ok(COMPOSER_MODES[state.box].placeholder, 'a mode is a box')
    if (state.not_started) assert.equal(state.box, null, 'not started: no box')
  })
}

const CHAT = { session: 's1', running: true, queued: 0, queue: [], truncated: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }] }
/** A backend for one listed state: a task that has started has a chat, one that has not has none. */
function backend(state) {
  return {
    get: async path => (path.includes('/chat?') ? { status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat: state.not_started ? null : CHAT } : path === '/attention' || path === '/occurrences' ? { status: 'ok', tasks: [] } : read(state.link)),
    post: () => new Promise(() => {})
  }
}
async function mount(api) {
  const root = createRoot(document.getElementById('root'))
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest: { owner: 'owner', link: 'link', profile: 'default' }, footer: null, onClose: () => {}, title: 'Paint the fence' })))
  await act(async () => {})
  return root
}
const field = () => document.querySelector('.rk-say .rk-composer-field')

for (const state of states.filter(state => state.box === 'working' || state.box === null)) {
  test(`${state.name}: the popup ${state.box ? 'has the Message Hermes box' : 'has no message box'}`, async () => {
    localStorage.clear()
    const root = await mount(backend(state))
    try {
      assert.equal(field()?.placeholder ?? null, state.box ? 'Message Hermes' : null)
    } finally {
      await act(async () => root.unmount())
    }
  })
}

test('a task offered a message whose chat read says it has no chat has no box, as before the composer', async () => {
  localStorage.clear()
  const working = states.find(state => state.name === 'working in its chat')
  const root = await mount(backend({ ...working, not_started: true }))
  try {
    assert.equal(field(), null)
  } finally {
    await act(async () => root.unmount())
  }
})
