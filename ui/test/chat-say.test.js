// Message Hermes (task chat parity, slices 1, 2 and 5): while a task is with Hermes the popup has
// the regular chat's box, whose round button is Stop until something is typed. Enter sends, the
// row shows at once marked Sending, and Remove takes back what waits.
// Mounted TaskConversation over a fake backend.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mock, test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'

import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
// Loaded once the DOM is in place, so React listens for real input events as a browser's does.
const { createRoot } = await import('react-dom/client')
const product = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
  export { StopControl } from './src/task-link/StopControl.jsx'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
`)

const working = (actions = ['say']) => ({
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'active', host_status: 'running',
  actions, comments: [], attempts: [], occurrence_ids: []
})
const waiting = (id, key, text) => ({ id, key, text, state: 'queued', can: ['remove'] })
const chatWith = (queue, turn = null) => ({
  status: 'resolved', task_id: 't_1', now: Date.now() / 1000,
  chat: { session: 's1', running: true, turn, queued: queue.length, queue, truncated: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }] }
})

/** A backend whose reads answer at once and whose posts answer when the test says. */
function backend(task, queue) {
  const posts = []
  const api = {
    queue,
    get: async path => (path.includes('/chat?') ? chatWith(api.queue, api.turn) : path === '/attention' || path === '/occurrences' ? { status: 'ok', tasks: [] } : task),
    post: (path, body) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject }))
  }
  return { api, posts }
}

async function mount(api, footer, into = document.getElementById('root')) {
  const root = createRoot(into)
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, footer, onClose: () => {}, title: 'Paint the fence' })))
  await act(async () => {})
  return root
}

const field = () => document.querySelector('.rk-say .rk-composer-field')
// The rows are behind the "{n} Queued" header, closed until pressed as in the regular chat: these
// open it first. A row reads as its text, its state line, then its controls by their old names.
const ACTS = { retry: 'Retry', edit: 'Edit', steer: 'Steer', remove: 'Remove' }
const header = () => document.querySelector('.rk-queue-trigger')
function opened() {
  if (header()?.getAttribute('aria-expanded') === 'false') act(() => header().click())
  return [...document.querySelectorAll('.rk-queue-row')]
}
const rows = () =>
  opened().map(row => {
    const state = [...row.querySelectorAll('.rk-queue-sub > span:not([role="alert"])')].map(part => part.textContent).join('')
    const acts = Object.keys(ACTS).filter(name => row.querySelector(`[data-act="${name}"]`))
    return `${row.querySelector('.rk-queue-text').textContent}${state}${acts.map(name => ACTS[name]).join('')}`
  })
const button = (label, at = 0) => opened().flatMap(row => [...row.querySelectorAll(`[data-act="${Object.keys(ACTS).find(name => ACTS[name] === label)}"]`)])[at]
/** Press a row's control. The row is found first: the header opens outside the press's own act. */
function click(label, at = 0) {
  const target = button(label, at)
  return act(async () => target.click())
}
async function type(text, textarea = field()) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, text)
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
const press = (key, extra = {}) => act(async () => field().dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, ...extra })))

test('a working task has Message Hermes, with what waits above it', async () => {
  localStorage.clear()
  const { api } = backend(working(), [waiting('a1', null, 'typed in Desktop')])
  const root = await mount(api, null)
  try {
    assert.equal(field().placeholder, 'Message Hermes')
    assert.deepEqual(rows(), ['typed in DesktopRemove'])
    assert.equal(document.querySelectorAll('.rk-composer').length, 1, 'no reply box beside it')
  } finally {
    await act(async () => root.unmount())
  }
})

// -- The round button and Stop (ticket 05) ----------------------------------------------------

const round = () => document.querySelector('.rk-say .rk-composer .rk-send')
/** The board's footer while Hermes works: its Stop, through the product's own StopControl. */
function footerStop(onStop, busy = false) {
  return createElement('div', { className: 'rk-agent-actions' }, createElement(product.StopControl, { busy, onStop }))
}

test('with nothing typed the round button is Stop; with text it sends; no second Stop anywhere', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [])
  const stops = []
  const root = await mount(api, footerStop(() => stops.push('stop')))
  try {
    assert.equal(round().getAttribute('aria-label'), 'Stop')
    assert.equal(round().dataset.kind, 'stop')
    assert.equal(document.querySelectorAll('.rk-say button:not(.rk-attach-btn):not(.rk-mic)').length, 1, 'the footer draws no Stop of its own')
    await type('also the gate')
    assert.equal(round().getAttribute('aria-label'), 'Queue message')
    assert.equal(round().dataset.kind, 'send')
    mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    await act(async () => round().click())
    assert.equal(posts.length, 1)
    assert.deepEqual(stops, [], 'a click that sends never stops')
    assert.equal(round().getAttribute('aria-label'), 'Stop', 'empty again')
    // The second click of a double click lands on Stop: it stops nothing, and the button shows
    // that it will not (C10), never an enabled Stop that ignores the press.
    assert.equal(round().disabled, true)
    await act(async () => mock.timers.tick(300))
    assert.equal(round().disabled, true)
    await act(async () => round().click())
    assert.deepEqual(stops, [])
    await act(async () => mock.timers.tick(400))
    assert.equal(round().disabled, false)
    await act(async () => round().click())
    assert.deepEqual(stops, ['stop'])
  } finally {
    mock.timers.reset()
    await act(async () => root.unmount())
  }
})

test('Redirect empties the box to Stop too: the second click of that gesture stops nothing', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [])
  api.turn = 'adm_1:3'
  const stops = []
  const root = await mount(api, footerStop(() => stops.push('stop')))
  try {
    await act(async () => {})
    await type('also the gate')
    assert.equal(round().getAttribute('aria-label'), 'Redirect the current run')
    mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    await act(async () => round().click())
    assert.equal(posts[0].body.intent, 'redirect')
    assert.equal(round().getAttribute('aria-label'), 'Stop')
    assert.equal(round().disabled, true)
    await act(async () => round().click())
    assert.deepEqual(stops, [])
    await act(async () => mock.timers.tick(700))
    assert.equal(round().disabled, false)
  } finally {
    mock.timers.reset()
    await act(async () => root.unmount())
  }
})

test('C10: a clock set back after a send never keeps Stop out of reach', async () => {
  localStorage.clear()
  const { api } = backend(working(), [])
  const stops = []
  const root = await mount(api, footerStop(() => stops.push('stop')))
  try {
    await type('also the gate')
    // The timers run on their own steady count, as a browser's do, and the wall clock is this.
    let clock = 10_000_000
    mock.method(Date, 'now', () => clock)
    mock.timers.enable({ apis: ['setTimeout'] })
    await act(async () => round().click())
    assert.equal(round().disabled, true)
    // The wall clock goes back an hour (a time sync, a zone change): the wait is still 600 ms.
    clock -= 3_600_000
    await act(async () => mock.timers.tick(600))
    assert.equal(round().disabled, false)
    await act(async () => round().click())
    assert.deepEqual(stops, ['stop'])
  } finally {
    mock.timers.reset()
    mock.restoreAll()
    await act(async () => root.unmount())
  }
})

test('C10: typing during the wait shows the arrow, enabled, and a send by Enter starts no wait', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [])
  const stops = []
  const root = await mount(api, footerStop(() => stops.push('stop')))
  try {
    await type('also the gate')
    mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    await act(async () => round().click())
    await type('and the shed')
    assert.equal(round().dataset.kind, 'send')
    assert.equal(round().disabled, false, 'the wait is on Stop alone')
    await press('Enter')
    assert.equal(round().dataset.kind, 'stop')
    assert.equal(round().disabled, true, 'the click before still counts')
    await act(async () => mock.timers.tick(600))
    await type('one more')
    await press('Enter')
    assert.deepEqual(rows(), ['also the gateSending', 'and the shedSending', 'one moreSending'])
    assert.equal(posts.length, 1, 'one at a time')
    assert.equal(round().dataset.kind, 'stop')
    assert.equal(round().disabled, false, 'no click sent it, so no second click can follow')
    await act(async () => round().click())
    assert.deepEqual(stops, ['stop'])
  } finally {
    mock.timers.reset()
    await act(async () => root.unmount())
  }
})

test('with no Stop on offer the round button only sends', async () => {
  localStorage.clear()
  const { api } = backend(working(), [])
  const root = await mount(api, null)
  try {
    assert.equal(round().dataset.kind, 'send')
    assert.equal(round().disabled, true, 'nothing to send yet')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a press on the round button never takes the caret out of the box', async () => {
  localStorage.clear()
  const { api } = backend(working(), [])
  const root = await mount(api, null)
  try {
    await type('also the gate')
    field().focus()
    const down = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => round().dispatchEvent(down))
    assert.equal(down.defaultPrevented, true, 'the press leaves focus where it was')
    await act(async () => round().click())
    assert.equal(document.activeElement, field())
  } finally {
    await act(async () => root.unmount())
  }
})

// -- Hermes does not show the task's own prompt yet: a send is refused, like any refusal --------

const NOT_YET = { status: 'refused', reason: 'not_yet' }
const STILL_STARTING = 'Hermes is still starting. Try again in a moment.'
/** One popup's rows, where two are open: its header opened first. */
function rowsIn(popup) {
  const trigger = popup.querySelector('.rk-queue-trigger')
  if (trigger?.getAttribute('aria-expanded') === 'false') act(() => trigger.click())
  return [...popup.querySelectorAll('.rk-queue-row')].map(row => {
    const state = [...row.querySelectorAll('.rk-queue-sub > span:not([role="alert"])')].map(part => part.textContent).join('')
    const acts = Object.keys(ACTS).filter(name => row.querySelector(`[data-act="${name}"]`))
    return `${row.querySelector('.rk-queue-text').textContent}${state}${acts.map(name => ACTS[name]).join('')}`
  })
}

test('a send refused because Hermes is still starting is Not sent and says so; nothing sends it but Retry', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [])
    const root = await mount(api, null)
    try {
      await type('first')
      await press('Enter')
      await act(async () => posts[0].resolve(NOT_YET))
      assert.equal(header().getAttribute('aria-expanded'), 'false')
      assert.equal(document.querySelectorAll('.rk-queue-row').length, 1, 'it shows with the section closed')
      assert.equal(header().textContent, '1 Not sent')
      assert.equal(alert(), STILL_STARTING)
      assert.deepEqual(rows(), ['firstNot sentRetryRemove'])
      // Reads that show the chat running send nothing: the row is the person's to send again.
      await nextRead(api, [])
      await nextRead(api, [])
      assert.equal(posts.length, 1)
      assert.deepEqual(rows(), ['firstNot sentRetryRemove'])
      // A second message is its own send, and never takes the first one with it.
      await type('second')
      await press('Enter')
      assert.equal(posts.length, 2)
      assert.equal(posts[1].body.text, 'second')
      assert.notEqual(posts[1].body.key, posts[0].body.key)
      await act(async () => posts[1].resolve({ status: 'sent', message: waiting('a2', posts[1].body.key, 'second') }))
      assert.equal(posts.length, 2)
      assert.deepEqual(rows(), ['firstNot sentRetryRemove', 'secondRemove'])
      assert.equal(header().textContent, '1 Queued')
      // Retry posts the same key and words.
      await click('Retry')
      assert.equal(posts.length, 3)
      assert.deepEqual(posts[2].body, posts[0].body)
      await act(async () => posts[2].resolve({ status: 'sent', message: waiting('a1', posts[0].body.key, 'first') }))
      assert.equal(alert(), null)
      assert.equal(header().textContent, '2 Queued')
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('Remove on a send refused while Hermes was starting drops it for good, and nothing of it is kept', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [])
    const root = await mount(api, null)
    try {
      await type('first')
      await press('Enter')
      await act(async () => posts[0].resolve(NOT_YET))
      await click('Remove')
      assert.equal(document.querySelector('.rk-queue'), null)
      await nextRead(api, [])
      assert.equal(posts.length, 1)
      assert.equal(localStorage.length, 0)
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('a send refused while Hermes was starting is the same Not sent row in a reopened popup and in a second one', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [])
  let root = await mount(api, null)
  const beside = document.body.appendChild(document.createElement('div'))
  let second = null
  try {
    await type('first')
    await press('Enter')
    await act(async () => posts[0].resolve(NOT_YET))
    await act(async () => root.unmount())
    root = await mount(api, null)
    second = await mount(api, null, beside)
    assert.equal(posts.length, 1, 'no popup sends it on opening')
    for (const popup of [document.getElementById('root'), beside]) {
      assert.deepEqual(rowsIn(popup), ['firstNot sentRetryRemove'])
      assert.equal(popup.querySelector('.rk-queue-row [role="alert"]').textContent, STILL_STARTING)
    }
    await click('Retry')
    assert.deepEqual(posts[1].body, posts[0].body, 'the same key and words')
    await act(async () => posts[1].resolve({ status: 'sent', message: waiting('a1', posts[0].body.key, 'first') }))
    assert.deepEqual(rowsIn(document.getElementById('root')), ['firstRemove'])
  } finally {
    await act(async () => root.unmount())
    if (second) await act(async () => second.unmount())
    beside.remove()
  }
})

test('Enter sends, the row shows at once as Sending, then waits with Remove', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [])
  const root = await mount(api, null)
  try {
    await type('also do the gate')
    await press('Enter', { shiftKey: true })
    assert.equal(posts.length, 0, 'Shift+Enter adds a line')
    await press('Enter')
    assert.equal(field().value, '')
    assert.deepEqual(rows(), ['also do the gateSending'])
    assert.equal(posts.length, 1)
    assert.equal(posts[0].path, '/task-links/owner/link/chat/messages?profile=default')
    assert.equal(posts[0].body.text, 'also do the gate')
    assert.match(posts[0].body.key, /^[A-Za-z0-9_-]{8,64}$/)
    await act(async () => posts[0].resolve({ status: 'sent', message: waiting('a2', posts[0].body.key, 'also do the gate') }))
    assert.deepEqual(rows(), ['also do the gateRemove'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a send whose answer was lost keeps its row, and Retry posts the same key', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [])
  const root = await mount(api, null)
  try {
    await type('hello')
    await press('Enter')
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    assert.deepEqual(rows(), ['helloNot confirmedRetryRemove'])
    await click('Retry')
    assert.deepEqual(posts[1].body, posts[0].body)
    assert.deepEqual(rows(), ['helloSending'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('Remove takes back a waiting message', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [waiting('a1', 'k-1234567', 'first'), waiting('a2', null, 'second')])
  const root = await mount(api, null)
  try {
    await click('Remove')
    assert.equal(posts[0].path, '/task-links/owner/link/chat/messages/a1?profile=default')
    assert.deepEqual(posts[0].body, { action: 'remove' })
    await act(async () => posts[0].resolve({ status: 'removed' }))
    assert.deepEqual(rows(), ['secondRemove'])
  } finally {
    await act(async () => root.unmount())
  }
})

// -- The queue section (ticket 05) --------------------------------------------------------------

const steerable = (id, key, text) => ({ ...waiting(id, key, text), can: ['remove', 'steer'] })
const shownRows = () => [...document.querySelectorAll('.rk-queue-row .rk-queue-text')].map(row => row.textContent)

test('what waits sits under a "{n} Queued" header that is closed until pressed, as in the regular chat', async () => {
  localStorage.clear()
  const { api } = backend(working(), [waiting('a1', null, 'first'), waiting('a2', null, 'second')])
  const root = await mount(api, null)
  try {
    assert.equal(header().textContent, '2 Queued')
    assert.equal(header().getAttribute('aria-expanded'), 'false')
    assert.deepEqual(shownRows(), [], 'closed: no rows')
    await act(async () => header().click())
    assert.equal(header().getAttribute('aria-expanded'), 'true')
    assert.deepEqual(shownRows(), ['first', 'second'])
    await act(async () => header().click())
    assert.deepEqual(shownRows(), [])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a closed section still shows a message that needs you, with its Retry', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [waiting('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await type('hello')
    await press('Enter')
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    assert.equal(header().textContent, '1 Queued', 'the one to retry is not queued (D)')
    assert.equal(header().getAttribute('aria-expanded'), 'false')
    assert.deepEqual(shownRows(), ['hello'], 'only the one to retry')
    assert.ok(document.querySelector('.rk-queue-row [data-act="retry"]'))
  } finally {
    await act(async () => root.unmount())
  }
})

test('a refusal is said on the row it is about, and shows with the section closed', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [steerable('a1', null, 'first'), waiting('a2', null, 'second')])
  const root = await mount(api, null)
  try {
    await click('Steer')
    await act(async () => posts[0].resolve({ status: 'refused', reason: 'not_now' }))
    await act(async () => header().click())
    assert.equal(header().getAttribute('aria-expanded'), 'false')
    assert.deepEqual(shownRows(), ['first'])
    assert.equal(document.querySelector('.rk-queue-row [role="alert"]').textContent, "Hermes couldn't take it into this turn. It still waits.")
    assert.equal(document.querySelector('.rk-say > [role="alert"]'), null, 'said once, on the row')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a long or many-line message offers Expand, then Collapse; a short one does not', async () => {
  localStorage.clear()
  const { api } = backend(working(), [waiting('a1', null, 'short'), waiting('a2', null, 'line one\nline two')])
  const root = await mount(api, null)
  try {
    const [short, long] = opened()
    assert.equal(short.querySelector('[data-act="expand"]'), null)
    const expand = long.querySelector('[data-act="expand"]')
    assert.equal(expand.getAttribute('aria-label'), 'Expand')
    assert.equal(expand.getAttribute('aria-expanded'), 'false')
    await act(async () => expand.click())
    assert.equal(long.querySelector('[data-act="expand"]').getAttribute('aria-label'), 'Collapse')
    assert.equal(long.querySelector('.rk-queue-text').dataset.expanded, 'true')
  } finally {
    await act(async () => root.unmount())
  }
})

test("a row's controls carry the regular chat's names", async () => {
  localStorage.clear()
  const { api } = backend(working(), [steerable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    assert.equal(button('Remove').getAttribute('aria-label'), 'Delete')
    assert.equal(button('Steer').getAttribute('aria-label'), 'Steer — redirect the live turn now')
  } finally {
    await act(async () => root.unmount())
  }
})

// -- Steer (ticket 02) ----------------------------------------------------------------------

const alert = () => document.querySelector('.rk-say [role="alert"]')?.textContent ?? null

test('Steer sits beside Remove where the server offers it, says what it costs, and hands the message over', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [steerable('a1', null, 'first'), waiting('a2', null, 'second')])
  const root = await mount(api, null)
  try {
    assert.deepEqual(rows(), ['firstSteerRemove', 'secondRemove'], 'only where the server says')
    assert.equal(button('Steer').getAttribute('aria-label'), 'Steer — redirect the live turn now', "the regular chat's own name")
    assert.match(button('Steer').getAttribute('aria-description'), /Retry/, 'the cost is on the button, not in helper text')
    assert.equal(document.querySelector('.rk-say').textContent.includes('Retry'), false)
    await click('Steer')
    assert.equal(posts[0].path, '/task-links/owner/link/chat/messages/a1?profile=default')
    assert.equal(posts[0].body.action, 'steer')
    assert.match(posts[0].body.key, /^[A-Za-z0-9_-]{8,64}$/, 'the press carries its own key')
    assert.deepEqual(rows(), ['firstSteering', 'secondRemove'], 'on its way: nothing to press')
    await act(async () => posts[0].resolve({ status: 'steering', message: { id: 'a1', key: null, text: 'first', state: 'steering', can: [] } }))
    assert.deepEqual(rows(), ['firstSteering', 'secondRemove'])
    assert.equal(alert(), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('a message Hermes is taking into the turn lists as Steering, with nothing to press', async () => {
  localStorage.clear()
  const { api } = backend(working(), [{ id: 'a1', key: null, text: 'first', state: 'steering', can: [] }])
  const root = await mount(api, null)
  try {
    assert.deepEqual(rows(), ['firstSteering'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a steer Hermes refused leaves the message waiting and says why', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [steerable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await click('Steer')
    await act(async () => posts[0].resolve({ status: 'refused', reason: 'not_now' }))
    assert.deepEqual(rows(), ['firstSteerRemove'])
    assert.equal(alert(), "Hermes couldn't take it into this turn. It still waits.")
    // Pressing again clears what the last try said.
    await click('Steer')
    assert.equal(alert(), null)
    await act(async () => posts[1].resolve({ status: 'refused', reason: 'gone' }))
    assert.deepEqual(rows(), [], 'it no longer waits')
    assert.equal(alert(), 'That message is no longer waiting.')
  } finally {
    await act(async () => root.unmount())
  }
})

/** The chat read the popup polls for while Hermes works, with what Hermes lists then. */
async function nextRead(api, queue) {
  api.queue = queue
  await act(async () => mock.timers.tick(2000))
  await act(async () => {})
}

// -- C14: the count, for a screen reader ---------------------------------------------------------

const said = () => document.querySelector('.rk-say [role="status"]')

test('C14: the queue count is said politely as it changes, from a region that is there at zero and never takes focus', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [])
    const root = await mount(api, null)
    try {
      const region = said()
      assert.ok(region, 'mounted with nothing waiting, so the first message is announced')
      assert.equal(region.getAttribute('aria-live'), 'polite')
      assert.equal(region.textContent, '0 Queued')
      assert.equal(header(), null, 'and nothing of the queue is drawn')
      field().focus()
      await type('also the gate')
      await press('Enter')
      assert.equal(said().textContent, '1 Queued')
      await act(async () => posts[0].resolve({ status: 'sent', message: waiting('a1', posts[0].body.key, 'also the gate') }))
      await nextRead(api, [waiting('a1', posts[0].body.key, 'also the gate'), waiting('a2', null, 'typed in Desktop')])
      assert.equal(said().textContent, '2 Queued', 'one typed elsewhere counts too')
      await nextRead(api, [])
      assert.equal(said().textContent, '0 Queued', 'Hermes took them')
      assert.equal(said(), region, 'the same region all along: one swapped in is not announced')
      assert.equal(document.activeElement, field(), 'the caret never left the box')
      assert.equal(region.tabIndex, -1, 'and the region is no stop for Tab')
      assert.equal(region.closest('button'), null)
    } finally {
      await act(async () => root.unmount())
    }
  }))

/** Run with the popup's poll under the test's control. */
async function polled(run) {
  mock.timers.enable({ apis: ['setInterval'] })
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  try {
    await run()
  } finally {
    mock.timers.reset()
    delete document.visibilityState
  }
}

test('a steer whose answer was lost says Not confirmed with nothing to press, until a chat read shows where the message is', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [steerable('a1', null, 'first')])
    const root = await mount(api, null)
    try {
      await click('Steer')
      await act(async () => posts[0].reject(new Error('Failed to fetch')))
      assert.deepEqual(rows(), ['firstNot confirmed'], 'asking again could steer it into another turn')
      assert.equal(posts.length, 1)
      // The turn ended before taking it: Hermes shows it waiting again, behind the turn running now.
      await nextRead(api, [steerable('a1', null, 'first')])
      assert.deepEqual(rows(), ['firstSteerRemove'], 'steering into this turn is a new press')
      await click('Steer')
      assert.equal(posts.length, 2)
      await act(async () => posts[1].reject(new Error('Failed to fetch')))
      assert.deepEqual(rows(), ['firstNot confirmed'])
      await nextRead(api, [{ id: 'a1', key: null, text: 'first', state: 'steering', can: [] }])
      assert.deepEqual(rows(), ['firstSteering'], 'it did go in')
      await nextRead(api, [])
      assert.deepEqual(rows(), [])
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('Remove on a message another window steered says so, and the row comes back if Hermes requeues it', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [steerable('a1', null, 'first')])
    const root = await mount(api, null)
    try {
      await click('Remove')
      await act(async () => posts[0].resolve({ status: 'refused', reason: 'steering' }))
      assert.deepEqual(rows(), ['firstSteering'], 'not gone: Hermes is handing it to the turn')
      assert.equal(alert(), 'Hermes is already taking that message into this turn.')
      await nextRead(api, [{ id: 'a1', key: null, text: 'first', state: 'steering', can: [] }])
      assert.deepEqual(rows(), ['firstSteering'])
      // The turn ended before taking it: it waits again, and this window lists it again.
      await nextRead(api, [steerable('a1', null, 'first')])
      assert.deepEqual(rows(), ['firstSteerRemove'])
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('the row follows the state a steer answers with at once, then a newer chat read', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [steerable('a1', null, 'first'), steerable('a2', null, 'second')])
    const root = await mount(api, null)
    try {
      await click('Steer')
      // The turn ended before taking it: Hermes shows it waiting again, with no turn to steer into.
      await act(async () => posts[0].resolve({ status: 'steering', message: { id: 'a1', key: null, text: 'first', state: 'queued', can: ['remove'] } }))
      assert.deepEqual(rows(), ['firstRemove', 'secondSteerRemove'])
      assert.equal(alert(), "Hermes couldn't take it into this turn. It still waits.")
      await click('Steer')
      // The turn took it and finished before the answer was read: nothing waits.
      await act(async () => posts[1].resolve({ status: 'steering', message: { id: 'a2', key: null, text: 'second', state: 'ended', can: [] } }))
      assert.deepEqual(rows(), ['firstRemove'])
      assert.equal(alert(), null)
      await nextRead(api, [steerable('a1', null, 'first')])
      assert.deepEqual(rows(), ['firstSteerRemove'], 'the newer read takes over')
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('a steer answered with the message waiting again is not hidden by a read made while it was on its way', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [steerable('a1', null, 'first')])
    const root = await mount(api, null)
    try {
      await click('Steer')
      // A poll lands while the steer is on its way, and Hermes shows it in transfer.
      await nextRead(api, [{ id: 'a1', key: null, text: 'first', state: 'steering', can: [] }])
      assert.deepEqual(rows(), ['firstSteering'])
      // The turn ended before taking it: the answer says it waits again.
      await act(async () => posts[0].resolve({ status: 'steering', message: { id: 'a1', key: null, text: 'first', state: 'queued', can: ['remove'] } }))
      assert.deepEqual(rows(), ['firstRemove'], 'the answer is newer than that read')
      await nextRead(api, [steerable('a1', null, 'first')])
      assert.deepEqual(rows(), ['firstSteerRemove'], 'a later read takes over')
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('a repeating task pins Steer to the occurrence on screen', async () => {
  localStorage.clear()
  const task = { ...working(), occurrence_ids: ['o-1'], current_occurrence_id: 'o-1', selected_occurrence_id: 'o-1' }
  const { api, posts } = backend(task, [steerable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await click('Steer')
    assert.equal(posts[0].path, '/task-links/owner/link/chat/messages/a1?profile=default&occurrence=o-1')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a backend that does not offer say shows no box: the popup never infers it', async () => {
  localStorage.clear()
  const { api } = backend(working([]), [])
  const root = await mount(api, createElement('button', { className: 'rk-fake-stop' }, 'Stop'))
  try {
    assert.equal(field(), null)
    assert.ok(document.querySelector('.rk-tl-board-foot > .rk-fake-stop'), 'Stop stays where it was')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a repeating task pins Send and Remove to the occurrence on screen; the draft keeps its key', async () => {
  localStorage.clear()
  const task = { ...working(), occurrence_ids: ['o-1'], current_occurrence_id: 'o-1', selected_occurrence_id: 'o-1' }
  const { api, posts } = backend(task, [waiting('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await type('also the gate')
    assert.equal(JSON.parse(localStorage.getItem('rk-task-draft:owner:link:current:say')).text, 'also the gate')
    await press('Enter')
    assert.equal(posts[0].path, '/task-links/owner/link/chat/messages?profile=default&occurrence=o-1')
    await click('Remove')
    assert.equal(posts[1].path, '/task-links/owner/link/chat/messages/a1?profile=default&occurrence=o-1')
  } finally {
    await act(async () => root.unmount())
  }
})

test('the box is there before any chat read lands, and what waits follows the read', async () => {
  localStorage.clear()
  const { api } = backend(working(), [waiting('a1', null, 'typed in Desktop')])
  // Every chat read waits until the test lets them all land at once.
  const held = []
  const land = () => held.splice(0).forEach(resolve => resolve(chatWith(api.queue)))
  const read = api.get
  api.get = path => (path.includes('/chat?') ? new Promise(resolve => held.push(resolve)) : read(path))
  const root = await mount(api, null)
  try {
    await act(async () => new Promise(resolve => setTimeout(resolve, 1_100)))
    assert.equal(field().placeholder, 'Message Hermes', 'a slow chat read never hides the box')
    assert.equal(field().disabled, false)
    assert.deepEqual(rows(), [])
    await act(async () => land())
    assert.deepEqual(rows(), ['typed in DesktopRemove'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('Remove on a message this popup sent drops it from the kept outbox too', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [])
  const root = await mount(api, null)
  try {
    await type('also the gate')
    await press('Enter')
    const key = posts[0].body.key
    await act(async () => posts[0].resolve({ status: 'sent', message: waiting('a2', key, 'also the gate') }))
    await click('Remove')
    await act(async () => posts[1].resolve({ status: 'removed' }))
    assert.deepEqual(rows(), [])
    const kept = JSON.parse(localStorage.getItem('rk-task-draft:owner:link:current:say') ?? 'null')
    assert.ok(!kept?.rows?.some(entry => entry.key === key), 'a reopened popup never lists it again')
  } finally {
    await act(async () => root.unmount())
  }
})

test('text left in Message Hermes carries into the reply box when Hermes asks, under Type your own', async () => {
  localStorage.clear()
  const say = 'rk-task-draft:owner:link:current:say'
  const now = { task: working(), feed: { status: 'ok', tasks: [] }, chat: chatWith([]) }
  const posts = []
  const api = {
    get: async path => (path.includes('/chat?') ? now.chat : path === '/attention' ? now.feed : path === '/occurrences' ? { status: 'ok', tasks: [] } : now.task),
    post: (path, body) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject }))
  }
  let root = await mount(api, null)
  try {
    await type('first')
    await press('Enter')
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await type('also the gate')
    await act(async () => root.unmount())
    // Hermes asks a question with choices; the popup opens on it.
    now.task = { ...working(['comment']), state: 'question', host_status: 'ready' }
    now.feed = { status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'tok', kind: 'question', payload: { kind: 'needs_input', reason: 'Which blue?', choices: ['Navy', 'Teal'] } } }] }
    now.chat = { ...chatWith([]), chat: { ...chatWith([]).chat, running: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }, { kind: 'handback', id: 'h1', at: 1001, ask: true, text: 'Which blue?' }] } }
    root = await mount(api, null)
    await act(async () => {})
    assert.ok(document.querySelector('.rk-quick'), 'the choices show first')
    assert.equal(document.querySelector('.rk-composer:not([hidden])'), null)
    const own = [...document.querySelectorAll('.rk-quick button')].find(button => button.textContent.includes('Type your own'))
    await act(async () => own.click())
    const box = () => document.querySelector('.rk-composer:not([hidden]) .rk-composer-field')
    assert.equal(box().value, 'also the gate')
    assert.equal(JSON.parse(localStorage.getItem(say)).text, 'also the gate', 'still the message box\'s until it is edited or sent here')
    // Edited in the reply box: now it is the reply's draft, and the message box gives it up.
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(box(), 'also the gate, in teal')
      box().dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    const left = JSON.parse(localStorage.getItem(say))
    assert.equal(left.text, '')
    assert.deepEqual(left.rows.map(row => row.text), ['first'], 'the unsent message stays for Retry')
  } finally {
    await act(async () => root.unmount())
  }
})

test('the reply box taking the draft leaves an open edit and its words with the message box (C8)', async () => {
  localStorage.clear()
  const say = 'rk-task-draft:owner:link:current:say'
  const now = { task: working(), feed: { status: 'ok', tasks: [] }, chat: chatWith([{ id: 'a1', key: null, text: 'first', state: 'queued', can: ['edit', 'remove'] }]) }
  const api = {
    get: async path => (path.includes('/chat?') ? now.chat : path === '/attention' ? now.feed : path === '/occurrences' ? { status: 'ok', tasks: [] } : now.task),
    post: () => new Promise(() => {})
  }
  let root = await mount(api, null)
  try {
    await type('also the gate')
    await click('Edit')
    await type('first, in blue')
    await act(async () => root.unmount())
    now.task = { ...working(['comment']), state: 'question', host_status: 'ready' }
    now.feed = { status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'tok', kind: 'question', payload: { kind: 'needs_input', reason: 'Which blue?', choices: ['Navy', 'Teal'] } } }] }
    now.chat = { ...chatWith([]), chat: { ...chatWith([]).chat, running: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }, { kind: 'handback', id: 'h1', at: 1001, ask: true, text: 'Which blue?' }] } }
    root = await mount(api, null)
    await act(async () => {})
    const own = [...document.querySelectorAll('.rk-quick button')].find(button => button.textContent.includes('Type your own'))
    await act(async () => own.click())
    const box = () => document.querySelector('.rk-composer:not([hidden]) .rk-composer-field')
    assert.equal(box().value, 'also the gate', 'the draft from before the edit carries')
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(box(), 'also the gate, in teal')
      box().dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    const left = JSON.parse(localStorage.getItem(say))
    assert.equal(left.text, '')
    assert.equal(left.edit.said, 'first, in blue', 'the words typed over the message are still kept')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a quick reply leaves the unsent Message Hermes text for when the task works again', async () => {
  localStorage.clear()
  const say = 'rk-task-draft:owner:link:current:say'
  const now = { task: working(), feed: { status: 'ok', tasks: [] }, chat: chatWith([]) }
  const posts = []
  const api = {
    get: async path => (path.includes('/chat?') ? now.chat : path === '/attention' ? now.feed : path === '/occurrences' ? { status: 'ok', tasks: [] } : now.task),
    post: (path, body) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject }))
  }
  let root = await mount(api, null)
  try {
    await type('also the gate')
    await act(async () => root.unmount())
    now.task = { ...working(['comment']), state: 'question', host_status: 'ready' }
    now.feed = { status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'tok', kind: 'question', payload: { kind: 'needs_input', reason: 'Which blue?', choices: ['Navy', 'Teal'] } } }] }
    now.chat = { ...chatWith([]), chat: { ...chatWith([]).chat, running: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }, { kind: 'handback', id: 'h1', at: 1001, ask: true, text: 'Which blue?' }] } }
    root = await mount(api, null)
    await act(async () => {})
    const navy = [...document.querySelectorAll('.rk-quick button')].find(button => button.textContent.includes('Navy'))
    await act(async () => navy.click())
    assert.equal(posts[0].body.text, 'Navy')
    await act(async () => posts[0].resolve({ status: 'submitted' }))
    assert.equal(JSON.parse(localStorage.getItem(say)).text, 'also the gate')
    assert.equal(localStorage.getItem('rk-task-draft:owner:link:current:reply'), null, 'the reply box kept no copy of it')
  } finally {
    await act(async () => root.unmount())
  }
})

/** A popup with `draft` left unsent in Message Hermes, reopened on a question offering Navy or Teal. */
async function askedWith(draft) {
  localStorage.clear()
  const now = { task: working(), feed: { status: 'ok', tasks: [] }, chat: chatWith([]) }
  const posts = []
  const api = {
    get: async path => (path.includes('/chat?') ? now.chat : path === '/attention' ? now.feed : path === '/occurrences' ? { status: 'ok', tasks: [] } : now.task),
    post: (path, body) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject }))
  }
  const first = await mount(api, null)
  await type(draft)
  await act(async () => first.unmount())
  now.task = { ...working(['comment']), state: 'question', host_status: 'ready' }
  now.feed = { status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'tok', kind: 'question', payload: { kind: 'needs_input', reason: 'Which blue?', choices: ['Navy', 'Teal'] } } }] }
  now.chat = { ...chatWith([]), chat: { ...chatWith([]).chat, running: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }, { kind: 'handback', id: 'h1', at: 1001, ask: true, text: 'Which blue?' }] } }
  const root = await mount(api, null)
  await act(async () => {})
  return { api, now, posts, root }
}
const quick = label => [...document.querySelectorAll('.rk-quick button')].find(button => button.textContent.includes(label))
const stored = mode => JSON.parse(localStorage.getItem(`rk-task-draft:owner:link:current:${mode}`))

test('a quick reply that reads the same as the unsent Message Hermes text still leaves that text', async () => {
  const { posts, root } = await askedWith('Navy')
  try {
    await act(async () => quick('Navy').click())
    await act(async () => posts[0].resolve({ status: 'submitted' }))
    assert.equal(stored('say').text, 'Navy')
  } finally {
    await act(async () => root.unmount())
  }
})

test('carried text edited and put back the way it was is the reply box\'s draft, not lost', async () => {
  const { root } = await askedWith('also the gate')
  try {
    await act(async () => quick('Type your own').click())
    const box = () => document.querySelector('.rk-composer:not([hidden]) .rk-composer-field')
    const set = async text => act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(box(), text)
      box().dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await set('also the gate!')
    await set('also the gate')
    assert.equal(stored('say'), null, 'the message box gave it up on the first edit')
    assert.equal(stored('reply').text, 'also the gate')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a quick reply whose answer was lost keeps its retry, without a copy of the Message Hermes text', async () => {
  const { posts, root } = await askedWith('also the gate')
  try {
    await act(async () => quick('Navy').click())
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    assert.equal(stored('say').text, 'also the gate')
    const reply = stored('reply')
    assert.equal(reply.sent, 'Navy')
    assert.equal(reply.key, posts[0].body.key)
    assert.equal(reply.text, '')
  } finally {
    await act(async () => root.unmount())
  }
})

test('retrying a lost quick reply from the open box still leaves the Message Hermes text', async () => {
  const { posts, root } = await askedWith('Navy')
  try {
    await act(async () => quick('Type your own').click())
    await act(async () => quick('Navy').click())
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    const box = document.querySelector('.rk-composer:not([hidden]) .rk-composer-field')
    await act(async () => box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    assert.equal(posts.length, 2)
    assert.equal(posts[1].body.key, posts[0].body.key, 'the same reply, replayed')
    assert.equal(stored('say')?.text, 'Navy')
    assert.equal(stored('reply').text, '')
  } finally {
    await act(async () => root.unmount())
  }
})

test('after a lost quick reply Hermes did get, the next question still carries the Message Hermes text', async () => {
  const { api, now, posts, root } = await askedWith('also the gate')
  let next = null
  try {
    await act(async () => quick('Navy').click())
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await act(async () => root.unmount())
    now.feed = { status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'tok2', kind: 'question', payload: { kind: 'needs_input', reason: 'Which trim?', choices: ['White', 'Grey'] } } }] }
    now.chat = { ...now.chat, chat: { ...now.chat.chat, entries: [...now.chat.chat.entries, { kind: 'user', id: 'm2', at: 1002, text: 'Navy' }, { kind: 'handback', id: 'h2', at: 1003, ask: true, text: 'Which trim?' }] } }
    next = await mount(api, null)
    await act(async () => {})
    await act(async () => quick('Type your own').click())
    assert.equal(document.querySelector('.rk-composer:not([hidden]) .rk-composer-field').value, 'also the gate')
    assert.equal(stored('say').text, 'also the gate')
  } finally {
    await act(async () => (next ?? root).unmount())
  }
})

test('reopened on a lost quick reply, the Message Hermes text waits until that reply\'s fate is known', async () => {
  const { api, now, posts, root } = await askedWith('also the gate')
  let again = null
  try {
    await act(async () => quick('Navy').click())
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await act(async () => root.unmount())
    // The reply controls are still loading when the popup opens again.
    const feed = now.feed
    let loaded
    now.feed = new Promise(resolve => { loaded = resolve })
    again = await mount(api, null)
    const box = () => document.querySelector('.rk-composer:not([hidden]) .rk-composer-field')
    // A read slower than the popup waits for: it shows with its reply controls still loading.
    await act(async () => new Promise(resolve => setTimeout(resolve, 1_100)))
    assert.equal(box().value, '', 'not offered while Send could mean the kept reply')
    await act(async () => box().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    await act(async () => loaded(feed))
    await act(async () => {})
    assert.equal(posts.length, 1, 'Enter did not send the old choice')
    assert.equal(stored('say').text, 'also the gate')
  } finally {
    await act(async () => (again ?? root).unmount())
  }
})

// -- Edit a waiting message (ticket 05) ----------------------------------------------------------

const editable = (id, key, text) => ({ ...waiting(id, key, text), can: ['edit', 'remove', 'steer'] })
const banner = () => document.querySelector('.rk-say .rk-edit-banner')
const editingRows = () => [...document.querySelectorAll('.rk-queue-row[data-editing="true"] .rk-queue-text')].map(row => row.textContent)
const { keepsEscape } = await import('../src/lib/keeps-escape.js')
/** Whether the popup would leave an Escape pressed in the box to the box. */
const escapeStaysInside = () => keepsEscape({ target: field() })

test('Edit opens a waiting message in the box; Enter saves it to the back of the line and the draft comes back', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', 'k-1234567', 'first'), editable('a2', null, 'second')])
  const root = await mount(api, null)
  try {
    await type('half a thought')
    await click('Edit')
    assert.equal(field().value, 'first')
    assert.equal(field().getAttribute('aria-label'), 'Edit message')
    assert.deepEqual(editingRows(), ['first'])
    assert.match(document.querySelector('.rk-queue-row[data-editing="true"] .rk-queue-editing').textContent, /Editing in composer/)
    assert.equal(banner().querySelector('.rk-edit-label').textContent, 'Editing queued turn in composer')
    assert.equal(round().getAttribute('aria-label'), 'Save')
    assert.equal(button('Edit', 1).disabled, true, 'one message at a time')
    assert.equal(button('Steer', 0).disabled, true, 'not steered while it is being changed')
    assert.equal(document.activeElement, field())
    assert.equal(JSON.parse(localStorage.getItem('rk-task-draft:owner:link:current:say')).text, 'half a thought', 'the kept draft is what was being typed')

    await type('first, in blue')
    await press('Enter')
    assert.equal(posts.length, 1)
    assert.equal(posts[0].path, '/task-links/owner/link/chat/messages/a1?profile=default')
    assert.equal(posts[0].body.action, 'edit')
    assert.equal(posts[0].body.text, 'first, in blue')
    assert.ok(posts[0].body.key.length >= 8)
    assert.equal(field().readOnly, true, 'the words are on their way')
    await act(async () => posts[0].resolve({ status: 'edited', message: { id: 'a9', key: posts[0].body.key, text: 'first, in blue', state: 'queued', can: ['edit', 'remove'] } }))
    assert.deepEqual(shownRows(), ['second', 'first, in blue'])
    assert.equal(banner(), null)
    assert.equal(field().value, 'half a thought')
    assert.equal(field().readOnly, false)
    assert.equal(document.activeElement, field())
  } finally {
    await act(async () => root.unmount())
  }
})

test('Escape leaves the edit and keeps the popup open; with no edit open Escape is the popup\'s', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await type('half a thought')
    assert.equal(escapeStaysInside(), false)
    await click('Edit')
    await type('changed my mind')
    assert.equal(escapeStaysInside(), true)
    await press('Escape')
    assert.equal(field().value, 'half a thought')
    assert.equal(banner(), null)
    assert.deepEqual(editingRows(), [])
    assert.equal(posts.length, 0)
    assert.equal(escapeStaysInside(), false)
  } finally {
    await act(async () => root.unmount())
  }
})

test('the banner has Cancel and Save, and Escape on a row button leaves the edit too', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await click('Edit')
    await act(async () => banner().querySelector('[data-act="cancel-edit"]').click())
    assert.equal(banner(), null)
    await click('Edit')
    await act(async () => button('Remove').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    assert.equal(banner(), null)
    await click('Edit')
    await type('first, in blue')
    await act(async () => banner().querySelector('[data-act="save-edit"]').click())
    assert.equal(posts.length, 1)
    assert.equal(posts[0].body.text, 'first, in blue')
  } finally {
    await act(async () => root.unmount())
  }
})

test('C12: on the browser page, with no dialog around it, an Escape a layer or an IME took ends no edit', async () => {
  localStorage.clear()
  const { api } = backend(working(), [editable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await click('Edit')
    await type('first, in blue')
    // An open tooltip hears the press on the document first and marks it taken.
    const taken = event => event.key === 'Escape' && event.preventDefault()
    document.addEventListener('keydown', taken, { capture: true })
    await press('Escape', { cancelable: true })
    document.removeEventListener('keydown', taken, { capture: true })
    assert.ok(banner(), 'the tooltip closed, the edit did not')
    await press('Escape', { isComposing: true })
    assert.ok(banner(), 'the IME closed its candidates, the edit did not')
    assert.equal(field().value, 'first, in blue')
    await press('Escape', { cancelable: true })
    assert.equal(banner(), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('saving unchanged words asks nothing and the message keeps its place', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first'), editable('a2', null, 'second')])
  const root = await mount(api, null)
  try {
    await click('Edit')
    await press('Enter')
    assert.equal(posts.length, 0)
    assert.equal(banner(), null)
    assert.equal(field().value, '')
    assert.deepEqual(shownRows(), ['first', 'second'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a save with no answer stays open and saves again under the same key and words', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    assert.equal(alert(), 'The edit may not have saved. Save it again.')
    assert.notEqual(banner(), null)
    assert.equal(field().readOnly, true, 'the key answers for these words only')
    await press('Enter')
    assert.equal(posts.length, 2)
    assert.deepEqual(posts[1].body, posts[0].body)
    assert.equal(posts[1].path, posts[0].path)
    await act(async () => posts[1].resolve({ status: 'edited', message: { id: 'a9', key: posts[0].body.key, text: 'first, in blue', state: 'queued', can: ['edit', 'remove'] } }))
    assert.deepEqual(shownRows(), ['first, in blue'])
    assert.equal(alert(), null)
    assert.equal(field().value, '')
  } finally {
    await act(async () => root.unmount())
  }
})

test('an unanswered save that did land shows as the edited message at the next read', async () => {
  localStorage.clear()
  await polled(async () => {
    const { api, posts } = backend(working(), [editable('a1', null, 'first')])
    const root = await mount(api, null)
    try {
      await type('half a thought')
      await click('Edit')
      await type('first, in blue')
      await press('Enter')
      await act(async () => posts[0].reject(new Error('Failed to fetch')))
      await nextRead(api, [editable('a9', posts[0].body.key, 'first, in blue')])
      assert.equal(banner(), null)
      assert.equal(field().value, 'half a thought')
      assert.deepEqual(rows(), ['first, in blueEditSteerRemove'])
      assert.equal(alert(), null)
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('Hermes started the message before the edit landed: the row says so and the words stay in the box', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first'), editable('a2', null, 'second')])
  const root = await mount(api, null)
  try {
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => posts[0].resolve({ status: 'refused', reason: 'started', message: { id: 'a1', key: null, text: 'first', state: 'running', can: [] } }))
    assert.equal(alert(), 'Hermes already started on that message.')
    assert.equal(banner(), null)
    assert.equal(field().value, 'first, in blue')
    assert.equal(field().readOnly, false)
    assert.deepEqual(shownRows(), ['second'])
    // The words are an ordinary message now.
    await press('Enter')
    assert.equal(posts[1].path, '/task-links/owner/link/chat/messages?profile=default')
    assert.equal(posts[1].body.text, 'first, in blue')
  } finally {
    await act(async () => root.unmount())
  }
})

// C7. Hermes refuses an edit of any message that no longer waits in its queue with one word, and
// a steer from another window is among them. The row is hidden only when it left the queue.
test('an edit that lost to a steer from another window keeps the row, and it waits again if Hermes requeues it', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [editable('a1', null, 'first'), editable('a2', null, 'second')])
    const root = await mount(api, null)
    try {
      await click('Edit')
      await type('first, in blue')
      await press('Enter')
      // The answer names what the message is doing now, whatever word the refusal came under.
      await act(async () => posts[0].resolve({ status: 'refused', reason: 'started', message: { id: 'a1', key: null, text: 'first', state: 'steering', can: [] } }))
      assert.deepEqual(rows(), ['firstSteering', 'secondEditSteerRemove'], 'not gone: Hermes is handing it to the turn')
      assert.equal(alert(), 'Hermes is already taking that message into this turn.')
      assert.equal(banner(), null)
      assert.equal(field().value, 'first, in blue', 'the typed words are never lost')
      await nextRead(api, [{ id: 'a1', key: null, text: 'first', state: 'steering', can: [] }, editable('a2', null, 'second')])
      assert.deepEqual(rows(), ['firstSteering', 'secondEditSteerRemove'])
      // The turn ended before taking it: it waits again, and this window lists it again.
      await nextRead(api, [editable('a1', null, 'first'), editable('a2', null, 'second')])
      assert.deepEqual(rows(), ['firstEditSteerRemove', 'secondEditSteerRemove'])
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('an edit refused over a steer that already came back stays open, and saves again as a new edit', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => posts[0].resolve({ status: 'refused', reason: 'not_now', message: { id: 'a1', key: null, text: 'first', state: 'queued', can: ['edit', 'remove'] } }))
    assert.equal(alert(), 'That message was on its way into the turn and waits again. Save the edit again.')
    assert.notEqual(banner(), null, 'still open on the same message')
    assert.deepEqual(shownRows(), ['first'])
    assert.equal(field().value, 'first, in blue')
    await press('Enter')
    assert.equal(posts[1].path, posts[0].path)
    assert.equal(posts[1].body.text, 'first, in blue')
    assert.notEqual(posts[1].body.key, posts[0].body.key)
  } finally {
    await act(async () => root.unmount())
  }
})

test('a save Hermes could not be asked stays open, and the next save is a new edit', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => posts[0].resolve({ status: 'refused', reason: 'unavailable' }))
    assert.equal(alert(), "Couldn't save the edit. Try again.")
    assert.notEqual(banner(), null)
    assert.equal(field().readOnly, false)
    await type('first, in navy')
    await press('Enter')
    assert.equal(posts[1].body.text, 'first, in navy')
    assert.notEqual(posts[1].body.key, posts[0].body.key, 'a key is never reused with other words')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a message that leaves the line while open in the box: changed words stay, unchanged ones give the draft back', async () => {
  localStorage.clear()
  await polled(async () => {
    const { api } = backend(working(), [editable('a1', null, 'first'), editable('a2', null, 'second')])
    const root = await mount(api, null)
    try {
      await type('half a thought')
      await click('Edit')
      await nextRead(api, [editable('a2', null, 'second')])
      assert.equal(banner(), null)
      assert.equal(field().value, 'half a thought')
      assert.equal(alert(), null)
      await click('Edit')
      await type('second, in blue')
      await nextRead(api, [])
      assert.equal(banner(), null)
      assert.equal(field().value, 'second, in blue')
      assert.equal(alert(), 'That message is no longer waiting.')
    } finally {
      await act(async () => root.unmount())
    }
  })
})

// -- Keys, the regular chat's set (ticket 05) ----------------------------------------------------

// -- C8. Nothing typed is lost: an open edit and its key outlive the popup -------------------------

test('a popup closed mid-edit opens on the same edit, with the words typed over it and the earlier draft both kept', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  let root = await mount(api, null)
  try {
    await type('a draft of my own')
    await click('Edit')
    await type('first, in blue')
    await act(async () => root.unmount())
    root = await mount(api, null)
    assert.equal(field().value, 'first, in blue', 'the words typed over the message')
    assert.notEqual(banner(), null, 'still an edit of that message')
    assert.deepEqual(editingRows(), ['first'])
    await press('Enter')
    assert.equal(posts[0].path, '/task-links/owner/link/chat/messages/a1?profile=default')
    assert.equal(posts[0].body.text, 'first, in blue')
    await act(async () => posts[0].resolve({ status: 'edited', message: { id: 'a9', key: posts[0].body.key, text: 'first, in blue', state: 'queued', can: ['edit', 'remove'] } }))
    assert.equal(field().value, 'a draft of my own', 'the draft from before the edit')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a popup closed on an unanswered save asks again under the same key with the exact words', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  let root = await mount(api, null)
  try {
    await type('a draft of my own')
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await act(async () => root.unmount())
    root = await mount(api, null)
    assert.equal(field().value, 'first, in blue')
    assert.equal(field().readOnly, true, 'the words stay as they were sent')
    assert.equal(alert(), 'The edit may not have saved. Save it again.')
    await press('Enter')
    assert.equal(posts.length, 2)
    assert.equal(posts[1].path, posts[0].path)
    assert.deepEqual(posts[1].body, posts[0].body, 'the same key and words: never a second message')
    await act(async () => posts[1].resolve({ status: 'edited', message: { id: 'a9', key: posts[1].body.key, text: 'first, in blue', state: 'queued', can: ['edit', 'remove'] } }))
    assert.equal(field().value, 'a draft of my own')
    assert.equal(banner(), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('C21: an edit whose words were cleared is still the open edit when the popup comes back', async () => {
  localStorage.clear()
  const { api } = backend(working(), [editable('a1', null, 'first')])
  let root = await mount(api, null)
  try {
    await type('a draft of my own')
    await click('Edit')
    // Select all, delete, then close the popup.
    await type('')
    await act(async () => root.unmount())
    root = await mount(api, null)
    assert.notEqual(banner(), null, 'the edit is still open')
    assert.equal(field().value, '', 'as the person left it: empty')
    await type('first, rewritten')
    await press('Escape')
    assert.equal(banner(), null)
    assert.equal(field().value, 'a draft of my own', 'the draft from before the edit')
  } finally {
    await act(async () => root.unmount())
  }
})

test('C20: a second popup on the task never erases the first popup\'s unanswered save', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  // Two popups on one task, both open before the edit starts.
  const first = await mount(api, null)
  const beside = document.body.appendChild(document.createElement('div'))
  const second = await mount(api, null, beside)
  let again = null
  try {
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    assert.equal(posts.length, 1, 'the save is out, unanswered')
    // The other popup never saw the edit: what it keeps as its own draft changes must not take
    // the first one's key and words with it.
    await type('typed in the other window', beside.querySelector('.rk-say .rk-composer-field'))
    await act(async () => first.unmount())
    await act(async () => second.unmount())
    again = await mount(api, null)
    assert.equal(field().value, 'first, in blue', 'the exact words of the save that was out')
    assert.equal(field().readOnly, true)
    assert.equal(alert(), 'The edit may not have saved. Save it again.')
    await press('Enter')
    assert.equal(posts.length, 2)
    assert.deepEqual(posts[1].body, posts[0].body, 'the same key and words: never a second message')
    await act(async () => posts[1].resolve({ status: 'edited', message: { id: 'a9', key: posts[1].body.key, text: 'first, in blue', state: 'queued', can: ['edit', 'remove'] } }))
    assert.equal(field().value, 'typed in the other window', 'and the other popup\'s draft is still there')
    // The save is settled: nothing of it is kept for a later popup to ask about again.
    await act(async () => again.unmount())
    api.queue = [editable('a9', posts[1].body.key, 'first, in blue')]
    again = await mount(api, null)
    assert.equal(field().readOnly, false)
    assert.equal(alert(), null)
  } finally {
    if (again) await act(async () => again.unmount())
    beside.remove()
  }
})

// Fix round 3, C29: a save is kept until it settles, whichever popup the person dismisses it in.
const EDITED = (key, text) => ({ status: 'edited', message: { id: 'a9', key, text, state: 'queued', can: ['edit', 'remove'] } })
const escapeIn = box => act(async () => box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))

test('C29: Escape in a second popup leaves the first popup\'s unanswered save for a later popup to ask about', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  const first = await mount(api, null)
  const beside = document.body.appendChild(document.createElement('div'))
  let second = null
  let again = null
  try {
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    assert.equal(posts.length, 1, 'the save is out, unanswered')
    // The second popup opens before the answer, on that save, and the person dismisses it there.
    second = await mount(api, null, beside)
    const box = beside.querySelector('.rk-say .rk-composer-field')
    assert.equal(box.value, 'first, in blue')
    await escapeIn(box)
    assert.equal(beside.querySelector('.rk-edit-banner'), null, 'dismissed in that popup')
    assert.equal(box.value, '')
    await act(async () => second.unmount())
    await act(async () => first.unmount())
    again = await mount(api, null)
    assert.equal(field().value, 'first, in blue', 'the exact words of the save that was out')
    assert.equal(field().readOnly, true)
    assert.equal(alert(), 'The edit may not have saved. Save it again.')
    await press('Enter')
    assert.deepEqual(posts[1].body, posts[0].body, 'the same key and words: never a second message')
  } finally {
    if (again) await act(async () => again.unmount())
    beside.remove()
  }
})

test('C29: a save that settles after its popup closed leaves nothing for a later popup to ask about', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  let root = await mount(api, null)
  try {
    await type('a draft of my own')
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => root.unmount())
    // Hermes answers the closed popup's request: the edit saved.
    await act(async () => posts[0].resolve(EDITED(posts[0].body.key, 'first, in blue')))
    assert.deepEqual(Object.keys(localStorage).filter(key => key.includes(':edit:')), [], 'the save is settled')
    // Hermes took the edited message meanwhile, so no read says what became of the save. The
    // answer did: the words are not left in the box to be sent a second time.
    api.queue = []
    root = await mount(api, null)
    assert.equal(banner(), null)
    assert.equal(alert(), null)
    assert.equal(field().value, 'a draft of my own')
    assert.equal(field().readOnly, false)
  } finally {
    await act(async () => root.unmount())
  }
})

test('C29: once a save\'s answer is lost the person can dismiss it for good, also from a later popup', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  let root = await mount(api, null)
  try {
    await type('a draft of my own')
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => root.unmount())
    await act(async () => posts[0].reject(new Error('Failed to fetch'))) // lost, after the popup closed
    root = await mount(api, null)
    assert.equal(field().value, 'first, in blue')
    assert.equal(alert(), 'The edit may not have saved. Save it again.')
    await press('Escape')
    assert.equal(banner(), null)
    assert.equal(field().value, 'a draft of my own')
    await act(async () => root.unmount())
    root = await mount(api, null)
    assert.equal(banner(), null, 'the request settled before the person dismissed it: nothing is kept')
    assert.equal(field().value, 'a draft of my own')
  } finally {
    await act(async () => root.unmount())
  }
})

// Fix round 4, C37: a read that omits the old message does not say the save failed. In a
// second popup it never turns the save into a new draft, and never drops its key.
test('C37: a read that omits the old message leaves an unanswered save as it is, key and words, in every popup', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [editable('a1', null, 'first')])
    const first = await mount(api, null)
    const beside = document.body.appendChild(document.createElement('div'))
    let second = null
    let again = null
    try {
      await click('Edit')
      await type('first, in blue')
      await press('Enter')
      assert.equal(posts.length, 1, 'the save is out, unanswered')
      second = await mount(api, null, beside)
      const box = beside.querySelector('.rk-say .rk-composer-field')
      assert.equal(box.value, 'first, in blue')
      // Hermes no longer lists the old message: the save may have landed, or a turn took it.
      await nextRead(api, [])
      assert.equal(box.value, 'first, in blue')
      assert.equal(box.readOnly, true, 'still that save, never a new draft')
      assert.notEqual(beside.querySelector('.rk-edit-banner'), null)
      assert.equal(beside.querySelector('.rk-say [role="alert"]').textContent, 'The edit may not have saved. Save it again.')
      // Both close with the request still out: a later popup asks again with the same key.
      await act(async () => second.unmount())
      await act(async () => first.unmount())
      again = await mount(api, null)
      await nextRead(api, [])
      assert.equal(field().value, 'first, in blue')
      assert.equal(field().readOnly, true)
      await press('Enter')
      assert.equal(posts.length, 2)
      assert.deepEqual(posts[1].body, posts[0].body, 'the same key and words: never a second message')
      assert.equal(posts[1].path, posts[0].path)
      // The first request's answer finds the save and settles it.
      await act(async () => posts[1].resolve(EDITED(posts[0].body.key, 'first, in blue')))
      assert.equal(field().readOnly, false)
      assert.equal(field().value, '')
    } finally {
      if (again) await act(async () => again.unmount())
      beside.remove()
    }
  }))

test('C37: a save another popup has out that did land is dismissed here, and its entry is left to its own request', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [editable('a1', null, 'first')])
    const first = await mount(api, null)
    const beside = document.body.appendChild(document.createElement('div'))
    let second = null
    try {
      await click('Edit')
      await type('first, in blue')
      await press('Enter')
      second = await mount(api, null, beside)
      const box = beside.querySelector('.rk-say .rk-composer-field')
      const key = posts[0].body.key
      const entries = () => Object.keys(localStorage).filter(name => name.includes(':edit:'))
      assert.equal(entries().length, 1)
      // The read lists the message the save made: it landed, whatever became of the answer.
      await nextRead(api, [editable('a9', key, 'first, in blue')])
      assert.equal(beside.querySelector('.rk-edit-banner'), null)
      assert.equal(box.value, '')
      assert.equal(entries().length, 1, 'the request is still out: its entry is its own to settle')
      await act(async () => posts[0].resolve(EDITED(key, 'first, in blue')))
      assert.equal(entries().length, 0)
    } finally {
      await act(async () => first.unmount())
      if (second) await act(async () => second.unmount())
      beside.remove()
    }
  }))

test('a popup closed while a save was out opens unsure, and Save posts the same key', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  let root = await mount(api, null)
  try {
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => root.unmount())
    root = await mount(api, null)
    assert.equal(field().value, 'first, in blue')
    assert.equal(field().readOnly, true)
    await press('Enter')
    assert.deepEqual(posts[1].body, posts[0].body)
  } finally {
    await act(async () => root.unmount())
  }
})

test('reopened after an unanswered save that did land: the edited message lists once and the draft is back', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  let root = await mount(api, null)
  try {
    await type('a draft of my own')
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    const { key } = posts[0].body
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await act(async () => root.unmount())
    api.queue = [editable('a9', key, 'first, in blue')]
    root = await mount(api, null)
    assert.equal(banner(), null)
    assert.equal(field().value, 'a draft of my own')
    assert.deepEqual(rows(), ['first, in blueEditSteerRemove'])
    assert.equal(posts.length, 1)
  } finally {
    await act(async () => root.unmount())
  }
})

test('an edit Hermes refused leaves its words in the box, and the earlier draft comes back once they are sent', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  let root = await mount(api, null)
  try {
    await type('a draft of my own')
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => posts[0].resolve({ status: 'refused', reason: 'started', message: { id: 'a1', key: null, text: 'first', state: 'running', can: [] } }))
    assert.equal(field().value, 'first, in blue')
    // Both drafts outlive the popup.
    await act(async () => root.unmount())
    api.queue = []
    root = await mount(api, null)
    assert.equal(field().value, 'first, in blue')
    await press('Enter')
    assert.equal(posts[1].body.text, 'first, in blue')
    assert.equal(field().value, 'a draft of my own', 'the draft the edit pushed aside')
    await act(async () => root.unmount())
    root = await mount(api, null)
    assert.equal(field().value, 'a draft of my own')
  } finally {
    await act(async () => root.unmount())
  }
})

test('C22: the second click of a double click never sends the draft the first click brought back', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  const root = await mount(api, footerStop(() => {}))
  try {
    await type('a draft of my own')
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => posts[0].resolve({ status: 'refused', reason: 'started', message: { id: 'a1', key: null, text: 'first', state: 'running', can: [] } }))
    api.queue = []
    mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    // A double click on the arrow: the first sends the revised words and the earlier draft comes
    // back into the box, under the same arrow.
    await act(async () => round().click())
    assert.equal(field().value, 'a draft of my own')
    assert.equal(round().dataset.kind, 'send')
    assert.equal(round().disabled, true, 'the arrow shows it will not send what nobody typed just now')
    await act(async () => round().click())
    assert.equal(field().value, 'a draft of my own', 'still in the box, not sent')
    assert.deepEqual(rows(), ['first, in blueSending'])
    // The person can still send it on purpose: Enter is its own press, and typing makes it theirs.
    await type('a draft of my own, and more')
    assert.equal(round().disabled, false)
    await type('a draft of my own')
    await act(async () => mock.timers.tick(600))
    assert.equal(round().disabled, false)
    await act(async () => round().click())
    assert.deepEqual(rows(), ['first, in blueSending', 'a draft of my ownSending'])
  } finally {
    mock.timers.reset()
    await act(async () => root.unmount())
  }
})

test('C22: a click that sends nothing starts no wait on Stop', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [])
  const stops = []
  const root = await mount(api, footerStop(() => stops.push('stop')))
  try {
    // Longer than a message may be (pasted past the box's limit): the arrow sends nothing.
    await type('x'.repeat(4001))
    mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    await act(async () => round().click())
    assert.equal(posts.length, 0)
    await type('')
    assert.equal(round().dataset.kind, 'stop')
    assert.equal(round().disabled, false, 'nothing was sent, so no second click of a send can follow')
    await act(async () => round().click())
    assert.deepEqual(stops, ['stop'])
  } finally {
    mock.timers.reset()
    await act(async () => root.unmount())
  }
})

test('C22: a double click that closes an unchanged edit never stops the task', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  const stops = []
  const root = await mount(api, footerStop(() => stops.push('stop')))
  try {
    await click('Edit')
    mock.timers.enable({ apis: ['Date', 'setTimeout'] })
    // The first click closes the edit with nothing asked, the box is empty and the same button
    // is Stop: the second click of that gesture must not end the run.
    await act(async () => round().click())
    assert.equal(banner(), null)
    assert.equal(posts.length, 0)
    assert.equal(round().dataset.kind, 'stop')
    assert.equal(round().disabled, true)
    await act(async () => round().click())
    assert.deepEqual(stops, [])
    await act(async () => mock.timers.tick(600))
    await act(async () => round().click())
    assert.deepEqual(stops, ['stop'])
  } finally {
    mock.timers.reset()
    await act(async () => root.unmount())
  }
})

test('emptying the box by hand gives back the draft a refused edit pushed aside', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await type('a draft of my own')
    await click('Edit')
    await type('first, in blue')
    await press('Enter')
    await act(async () => posts[0].resolve({ status: 'refused', reason: 'gone' }))
    assert.equal(field().value, 'first, in blue')
    await type('')
    assert.equal(field().value, 'a draft of my own')
    await type('')
    assert.equal(field().value, '', 'given back once')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a message that leaves the line while its changed words are in the box: the earlier draft comes back after them', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [editable('a1', null, 'first')])
    const root = await mount(api, null)
    try {
      await type('a draft of my own')
      await click('Edit')
      await type('first, in blue')
      await nextRead(api, [])
      assert.equal(banner(), null)
      assert.equal(field().value, 'first, in blue')
      await press('Enter')
      assert.equal(posts[0].body.text, 'first, in blue')
      assert.equal(field().value, 'a draft of my own')
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('Enter on an empty box steers the first waiting message Hermes would take', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [waiting('a1', null, 'first'), { ...steerable('a2', null, 'second'), turn: 'turn-7' }, steerable('a3', null, 'third')])
  const root = await mount(api, null)
  try {
    await press('Enter')
    assert.equal(posts.length, 1)
    assert.equal(posts[0].path, '/task-links/owner/link/chat/messages/a2?profile=default')
    assert.equal(posts[0].body.action, 'steer')
    assert.equal(posts[0].body.turn, 'turn-7')
    assert.equal(document.activeElement, field())
  } finally {
    await act(async () => root.unmount())
  }
})

test('C11: holding Enter sends the draft once and steers nothing that waits', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [{ ...steerable('a2', null, 'second'), turn: 'turn-7' }])
  const root = await mount(api, null)
  try {
    await type('also the gate')
    await press('Enter')
    // The key is still down: the box is empty by now and a waiting message could be steered.
    const repeat = new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, repeat: true })
    await act(async () => field().dispatchEvent(repeat))
    await press('Enter', { repeat: true })
    assert.deepEqual(posts.map(post => [post.path, post.body.action ?? 'send']), [['/task-links/owner/link/chat/messages?profile=default', 'send']])
    assert.equal(repeat.defaultPrevented, true, 'and it adds no line')
    assert.equal(field().value, '')
    // Let go and pressed again, it steers as before.
    await act(async () => posts[0].resolve({ status: 'sent', message: waiting('a9', posts[0].body.key, 'also the gate') }))
    await press('Enter')
    assert.equal(posts[1]?.body.action, 'steer')
    assert.match(posts[1].path, /\/messages\/a2\?/)
  } finally {
    await act(async () => root.unmount())
  }
})

test('Enter on an empty box with nothing Hermes would take does nothing; Shift+Enter is a new line; Cmd+Enter queues', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [{ ...waiting('a1', null, 'use the blue paint'), can: ['edit', 'remove'] }])
  const root = await mount(api, null)
  try {
    await press('Enter')
    assert.equal(posts.length, 0)
    await type('and the gate')
    await press('Enter', { shiftKey: true })
    assert.equal(posts.length, 0, 'Shift+Enter is a new line')
    await press('Enter', { metaKey: true })
    assert.equal(posts.length, 1)
    assert.equal(posts[0].body.text, 'and the gate')
  } finally {
    await act(async () => root.unmount())
  }
})

test('Up on an empty box opens the newest waiting message; Up and Down walk them; Down past the newest leaves', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first'), editable('a2', null, 'second')])
  const root = await mount(api, null)
  try {
    await press('ArrowUp')
    assert.equal(field().value, 'second')
    assert.equal(header().getAttribute('aria-expanded'), 'false')
    assert.deepEqual(editingRows(), ['second'], 'shown though the section is closed')
    await press('ArrowUp')
    assert.deepEqual(editingRows(), ['first'])
    assert.equal(field().value, 'first')
    await press('ArrowDown')
    assert.deepEqual(editingRows(), ['second'])
    await press('ArrowDown')
    assert.equal(banner(), null)
    assert.equal(field().value, '')
    assert.equal(posts.length, 0)
  } finally {
    await act(async () => root.unmount())
  }
})

test('Up never replaces a typed draft', async () => {
  localStorage.clear()
  const { api } = backend(working(), [editable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await type('half a thought')
    await press('ArrowUp')
    assert.equal(field().value, 'half a thought')
    assert.equal(banner(), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('with nothing waiting, Up and Down walk the messages typed earlier in this chat, never the reminder itself', async () => {
  localStorage.clear()
  const { api } = backend(working(), [])
  const read = api.get
  const said = (id, text) => ({ kind: 'user', id, at: 1000, text })
  api.get = async path => {
    if (!path.includes('/chat?')) return read(path)
    const answer = chatWith([])
    return { ...answer, chat: { ...answer.chat, entries: [said('m1', 'Paint the fence'), said('m2', 'Use red'), said('m3', 'Two coats')] } }
  }
  const root = await mount(api, null)
  try {
    await press('ArrowUp')
    assert.equal(field().value, 'Two coats')
    await press('ArrowUp')
    assert.equal(field().value, 'Use red')
    await press('ArrowUp')
    assert.equal(field().value, 'Use red', 'the reminder is not a typed message')
    await press('ArrowDown')
    assert.equal(field().value, 'Two coats')
    await press('ArrowDown')
    assert.equal(field().value, '')
  } finally {
    await act(async () => root.unmount())
  }
})

test('deleting the message open in the box ends its edit and gives the draft back', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [editable('a1', null, 'first')])
  const root = await mount(api, null)
  try {
    await type('half a thought')
    await click('Edit')
    await type('first, in blue')
    await click('Remove')
    assert.equal(banner(), null)
    assert.equal(field().value, 'half a thought')
    assert.deepEqual(posts[0].body, { action: 'remove' })
    await act(async () => posts[0].resolve({ status: 'removed' }))
    assert.equal(alert(), null)
  } finally {
    await act(async () => root.unmount())
  }
})
