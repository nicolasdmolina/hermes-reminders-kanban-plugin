// Dialog states (#230): a run cut short never reads "Stopped before finishing" without what the
// host offers for it. The label and its actions come from the host's one read of the task.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<body><div id="root"></div></body>', { pretendToBeVisual: true })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.CustomEvent = dom.window.CustomEvent
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
const product = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
  export { hostBehind, taskView } from './src/lib/task-link.js'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
`)

const dest = { owner: 'owner', link: 'link', profile: 'default' }
const cutShort = {
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'failed',
  actions: [], comments: [], occurrence_ids: [],
  attempts: [{ id: 1, status: 'crashed', outcome: 'crashed', summary: null, started_at: 1000, ended_at: 1001 }]
}
const failedView = product.taskView(cutShort)

test('the host is behind only while it still has the run working, asking or delivering', () => {
  assert.equal(product.hostBehind(failedView, 'active'), 'active')
  assert.equal(product.hostBehind(failedView, 'question'), 'question')
  assert.equal(product.hostBehind(failedView, 'result'), 'result')
  // The host read the failure: its own label and actions take over.
  assert.equal(product.hostBehind(failedView, 'failed'), null)
  // No host read to wait for (the browser page's repeating reminder), or the host holds it for another reason.
  for (const host of [null, 'ready', 'paused', 'stopped', 'needs_reconciliation', 'waiting_source']) assert.equal(product.hostBehind(failedView, host), null)
  assert.equal(product.hostBehind({ ...failedView, historical: true }, 'active'), null)
  assert.equal(product.hostBehind(product.taskView({ ...cutShort, state: 'active' }), 'active'), null)
})

function mount() {
  const api = { get: async path => (path.includes('/chat?') ? { status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat: null } : path === '/attention' || path === '/occurrences' ? { status: 'ok', tasks: [] } : cutShort) }
  const root = createRoot(document.getElementById('root'))
  const asked = []
  const onAsk = event => asked.push(event.detail?.taskIds)
  window.addEventListener('rk:attention-event', onAsk)
  return {
    api,
    asked,
    render: props => act(async () => root.render(createElement(product.TaskConversation, { api, dest, title: 'Sort the photos', ...props }))),
    unmount: async () => {
      window.removeEventListener('rk:attention-event', onAsk)
      await act(async () => root.unmount())
    }
  }
}

const pills = () => [...document.querySelectorAll('.rk-pill')].map(pill => pill.textContent)
const footer = createElement('button', { type: 'button' }, 'Stop')
const failedRow = recovery => ({ task_id: 't_1', status: 'failed', guard: { status: 'active' }, recovery })
const needsCheck = { run_id: 1, cause: 'ordinary', reconciliation: 'required', action: 'reconcile', column: 'Needs you', occupied: false, authorized: false, next_check_at: null }

test("a board dialog whose read sees the failure first keeps the card's word and asks the board once", async () => {
  const view = mount()
  try {
    await view.render({ footer, onClose: () => {}, hostState: 'active', recovery: { row: { task_id: 't_1', status: 'active', guard: { status: 'active' } } } })
    await act(async () => {})
    assert.deepEqual(pills(), ['Working'], 'the pill keeps what the card says, never the failure without its actions')
    assert.ok(document.body.textContent.includes('Stop'), "the card's own actions stay")
    assert.ok(view.asked.some(ids => ids?.includes('t_1')), 'the board is asked to read again')
    const askedOnce = view.asked.length
    // Its own rereads (the event rereads this conversation too) don't ask again for the same run.
    await act(async () => {})
    await view.render({ footer, onClose: () => {}, hostState: 'active', recovery: { row: { task_id: 't_1', status: 'active', guard: { status: 'active' } } } })
    assert.equal(view.asked.length, askedOnce)
    // The board read the failure, with its recovery: its label and its actions, together.
    await view.render({ footer, onClose: () => {}, hostState: 'failed', recovery: { row: failedRow(needsCheck) } })
    assert.deepEqual(pills(), ['Needs a check'])
  } finally {
    await view.unmount()
  }
})

test("the browser page rereads its own row instead, and a repeating reminder there (no row) keeps Hermes' word", async () => {
  const view = mount()
  try {
    let rereads = 0
    await view.render({ hostState: 'active', recovery: { row: { task_id: 't_1', status: 'active', state: 'active', guard: { status: 'active' } }, refresh: async () => { rereads++ } } })
    await act(async () => {})
    assert.equal(rereads, 1)
    assert.equal(view.asked.filter(ids => ids?.includes('t_1')).length, 0)
    assert.deepEqual(pills(), ['Working'])
    await view.render({ hostState: null, recovery: null })
    assert.deepEqual(pills(), ['Stopped before finishing'], 'nothing to wait for: the task says what Hermes says')
  } finally {
    await view.unmount()
  }
})
