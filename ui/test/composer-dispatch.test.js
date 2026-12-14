// C13. The mode table drives what a send does in every box. These mount the popup in each mode
// and check what goes out: the action the mode names, by Enter, by Cmd/Ctrl+Enter, and by the
// round button, with a mouse and on a touch-capable device that has a physical keyboard (where
// Return adds a line and the chord sends). The table's own strings are not what is checked here.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'

import { pressKey } from '../src/lib/composer-keys.js'
import { COMPOSER_MODES } from '../src/lib/composer-mode.js'
import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
// The pointer the device reports: 'fine' (a mouse) or 'coarse' (a touch screen).
let pointer = 'fine'
dom.window.matchMedia = query => ({ matches: query === '(pointer: coarse)' && pointer === 'coarse', addEventListener() {}, removeEventListener() {} })
const { createRoot } = await import('react-dom/client')
const product = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
`)

const link = more => ({ status: 'resolved', binding: { task: 't_1', profile: 'default' }, comments: [], attempts: [], occurrence_ids: [], ...more })
const waiting = { id: 'a1', key: null, text: 'first', state: 'queued', can: ['edit', 'remove'] }
/** Each mode as the popup meets it: the link read, what the chat holds, and what a send must post. */
const MODES = {
  working: { link: link({ state: 'active', host_status: 'running', actions: ['say'] }), sends: ['/task-links/owner/link/chat/messages?profile=default', body => body.text] },
  editing: { link: link({ state: 'active', host_status: 'running', actions: ['say'] }), queue: [waiting], sends: ['/task-links/owner/link/chat/messages/a1?profile=default', body => `${body.action}: ${body.text}`], said: 'edit: use blue' },
  question: { link: link({ state: 'question', question: 'Which color?', actions: ['comment'] }), attention: { token: 'tok', kind: 'question', payload: { reason: 'Which color?' } }, sends: ['/attention/submissions', body => `${body.action}: ${body.text}`], said: 'reply: use blue' },
  result: { link: link({ state: 'result', result: 'Painted.', result_run: 4, actions: ['accept'] }), attention: { token: 'tok', kind: 'review', run_id: 4, payload: { summary: 'Painted.' } }, sends: ['/attention/submissions', body => `${body.action}: ${body.text}`], said: 'request_changes: use blue' }
}

async function mount(name) {
  const mode = MODES[name]
  localStorage.clear()
  const posts = []
  const api = {
    get: async path =>
      path.includes('/chat?')
        ? { status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat: { session: 's1', running: true, queued: mode.queue?.length ?? 0, queue: mode.queue ?? [], truncated: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }] } }
        : path === '/attention'
          ? { status: 'ok', tasks: mode.attention ? [{ task_id: 't_1', attention: mode.attention }] : [] }
          : path === '/occurrences' ? { status: 'ok', tasks: [] } : mode.link,
    post: (path, body) => new Promise(() => posts.push({ path, body }))
  }
  const root = createRoot(document.getElementById('root'))
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest: { owner: 'owner', link: 'link', profile: 'default' }, footer: null, onClose: () => {}, title: 'Paint the fence' })))
  await act(async () => {})
  await act(async () => {})
  if (name === 'editing') await press('ArrowUp')
  assert.equal(field().placeholder, COMPOSER_MODES[name].placeholder, `${name}: its own box is on screen`)
  return { posts, sent: () => posts.map(post => [post.path, mode.sends[1](post.body)]), expected: [[mode.sends[0], mode.said ?? 'use blue']], close: () => act(async () => root.unmount()) }
}
const field = () => document.querySelector('.rk-composer:not([hidden]) .rk-composer-field')
const round = () => document.querySelector('.rk-composer:not([hidden]) .rk-send')
async function type(text) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field(), text)
    field().dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
async function press(key, extra = {}) {
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })
  await act(async () => field().dispatchEvent(event))
  return event
}

const WAYS = {
  Enter: () => press('Enter'),
  'Cmd+Enter': () => press('Enter', { metaKey: true }),
  'Ctrl+Enter': () => press('Enter', { ctrlKey: true }),
  'the round button': () => act(async () => round().click())
}

for (const name of Object.keys(MODES)) {
  for (const [way, send] of Object.entries(WAYS)) {
    test(`${name}: ${way} does what the mode names`, async () => {
      pointer = 'fine'
      const popup = await mount(name)
      try {
        await type('use blue')
        await send()
        assert.deepEqual(popup.sent(), popup.expected)
      } finally {
        await popup.close()
      }
    })
  }

  test(`${name}, touch screen with a keyboard: Return adds a line, Cmd or Ctrl+Enter and the button send`, async () => {
    pointer = 'coarse'
    for (const way of ['Cmd+Enter', 'Ctrl+Enter', 'the round button']) {
      const popup = await mount(name)
      try {
        await type('use blue')
        const plain = await press('Enter')
        assert.equal(plain.defaultPrevented, false, 'Return is left to the box')
        assert.deepEqual(popup.sent(), [])
        await WAYS[way]()
        assert.deepEqual(popup.sent(), popup.expected, way)
      } finally {
        await popup.close()
      }
    }
    pointer = 'fine'
  })

  test(`${name}: Shift+Enter is a line, an IME's Enter is the IME's, and an empty or held Enter sends nothing`, async () => {
    pointer = 'fine'
    const popup = await mount(name)
    try {
      await type(name === 'editing' ? '' : '   ')
      assert.equal((await press('Enter')).defaultPrevented, true, 'taken, so no line is added')
      await type('use blue')
      assert.equal((await press('Enter', { shiftKey: true })).defaultPrevented, false)
      assert.equal((await press('Enter', { isComposing: true })).defaultPrevented, false)
      assert.equal((await press('Enter', { repeat: true })).defaultPrevented, true)
      assert.deepEqual(popup.sent(), [])
    } finally {
      await popup.close()
    }
  })
}

test('a key press is carried out by name: a submit calls the action the mode names, and only that one', () => {
  const enter = () => ({ key: 'Enter', preventDefault() { this.prevented = true } })
  for (const [mode, row] of Object.entries(COMPOSER_MODES)) {
    const called = []
    const actions = new Proxy({}, { get: (_, name) => () => called.push(name) })
    const event = enter()
    assert.equal(pressKey(event, { mode, text: 'use blue', editing: mode === 'editing' ? { id: 'a', text: 'use red' } : null }, actions), true)
    assert.deepEqual(called, [row.enter], mode)
    assert.equal(event.prevented, true)
  }
  // The other decisions go out under their own names, with what they act on.
  const got = []
  const row = { id: 'a', text: 'first', can: ['edit', 'steer'] }
  const actions = { steer: action => got.push(['steer', action.row.id]), edit: action => got.push(['edit', action.row.id]) }
  pressKey(enter(), { mode: 'working', rows: [row] }, actions)
  pressKey({ key: 'ArrowUp', preventDefault() {} }, { mode: 'working', rows: [row] }, actions)
  assert.deepEqual(got, [['steer', 'a'], ['edit', 'a']])
  // A key the box keeps, and a key taken for nothing.
  assert.equal(pressKey({ key: 'a', preventDefault() { throw new Error('left alone') } }, { mode: 'working' }, {}), false)
  assert.equal(pressKey(enter(), { mode: 'working' }, {}), true)
  // A composer that cannot do what its mode names is a mistake in the code, never a silent key.
  assert.throws(() => pressKey(enter(), { mode: 'question', text: 'use blue' }, { changes() {} }))
})
