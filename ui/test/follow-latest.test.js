// Follow the latest (#12): the task popup keeps the newest answer in view like the regular chat.
// A run that settles swaps its Working rows for "Worked for" and the answer at the same row count,
// and the footer swaps the message box for Accept and Ask for changes: neither may leave the answer
// below the view. Reading further up keeps your place and offers Jump to latest. Mounted
// TaskConversation over a fake backend; the scroller's geometry is modelled from what is on screen
// (rows by kind, a taller footer with Accept), and the fake ResizeObserver stands in for the
// browser's size notifications.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'

import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<head><style>.rk-task-body { overflow-y: auto }</style></head><body><div id="root"></div></body>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.localStorage = dom.window.localStorage
globalThis.sessionStorage = dom.window.sessionStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.CustomEvent = dom.window.CustomEvent
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
const observers = new Set()
globalThis.ResizeObserver = dom.window.ResizeObserver = class {
  constructor(callback) {
    this.callback = callback
  }
  observe() {
    observers.add(this)
  }
  unobserve() {}
  disconnect() {
    observers.delete(this)
  }
}
const { createRoot } = await import('react-dom/client')
const product = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
`)

// The thread's scroller: each row 100px, an answer 600px; the dialog's 400px less its footer
// (200px with Accept and Ask for changes, 100px with the message box).
const geometry = { dialog: 400, wide: 1 }
const scrollTops = new WeakMap()
const isBody = node => node.classList?.contains('rk-task-body')
const content = node => [...node.querySelectorAll('.rk-thread > li')].reduce((sum, row) => sum + (row.dataset.row === 'handback' ? 600 : 100) * geometry.wide, 0)
const visible = () => geometry.dialog - (document.querySelector('.rk-accept') ? 200 : 100)
const Element = dom.window.HTMLElement.prototype
Object.defineProperty(Element, 'clientHeight', { configurable: true, get() { return isBody(this) ? visible() : 0 } })
Object.defineProperty(Element, 'scrollHeight', { configurable: true, get() { return isBody(this) ? Math.max(content(this), visible()) : 0 } })
Object.defineProperty(Element, 'scrollTop', {
  configurable: true,
  get() { return scrollTops.get(this) ?? 0 },
  set(value) { scrollTops.set(this, Math.max(0, Math.min(Math.round(value), this.scrollHeight - this.clientHeight))) }
})

const scroller = () => document.querySelector('.rk-task-body')
const gap = () => scroller().scrollHeight - scroller().clientHeight - scroller().scrollTop
const jump = () => [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Jump to latest') ?? null

// The browser after a change: layout, then size notifications.
async function painted() {
  for (let pass = 0; pass < 4; pass++) await act(async () => {})
  await act(async () => {
    for (const observer of [...observers]) observer.callback([])
  })
}
// You scroll the thread (a wheel or a drag).
async function scrollTo(top) {
  await act(async () => {
    scroller().scrollTop = top
    scroller().dispatchEvent(new dom.window.Event('scroll'))
  })
}

const asked = [
  { kind: 'user', id: 'm1', at: 1000, text: 'Plan the trip' },
  { kind: 'tool', id: 't1', at: 1001, end: 1002, label: 'Read notes', status: 'ok' },
  { kind: 'handback', id: 'h1', at: 1003, text: 'Here is the plan.' },
  { kind: 'user', id: 'm2', at: 1010, text: 'Make it shorter' }
]
// Hermes on the change you asked for, then its revised answer: six rows each.
const STATES = {
  result: {
    task: { state: 'result', host_status: 'review', actions: ['accept', 'request_changes'], result: 'Here is the plan.', result_run: 1, attempts: [{ id: 1, outcome: 'review_requested', status: 'review', started_at: 1000, ended_at: 1003, summary: 'Here is the plan.' }] },
    chat: { running: false, entries: asked.slice(0, 3) }
  },
  working: {
    task: { state: 'active', host_status: 'running', actions: ['pause', 'stop', 'say'], attempts: [{ id: 2, status: 'running', started_at: 1010 }, { id: 1, outcome: 'review_requested', status: 'review', started_at: 1000, ended_at: 1003 }] },
    chat: { running: true, entries: [...asked, { kind: 'tool', id: 't2', at: 1011, label: 'Edit plan', status: 'running' }] }
  },
  revised: {
    task: { state: 'result', host_status: 'review', actions: ['accept', 'request_changes'], result: 'A shorter plan.', result_run: 2, attempts: [{ id: 2, outcome: 'review_requested', status: 'review', started_at: 1010, ended_at: 1013, summary: 'A shorter plan.' }, { id: 1, outcome: 'review_requested', status: 'review', started_at: 1000, ended_at: 1003 }] },
    chat: { running: false, entries: [...asked, { kind: 'tool', id: 't2', at: 1011, end: 1012, label: 'Edit plan', status: 'ok' }, { kind: 'handback', id: 'h2', at: 1013, text: 'A shorter plan.' }] }
  },
  done: {
    task: { state: 'done', host_status: 'done', actions: [], result: 'A shorter plan.', result_run: 2, attempts: [{ id: 2, outcome: 'completed', status: 'done', started_at: 1010, ended_at: 1013, summary: 'A shorter plan.' }] },
    chat: { running: false, entries: [...asked, { kind: 'tool', id: 't2', at: 1011, end: 1012, label: 'Edit plan', status: 'ok' }, { kind: 'handback', id: 'h2', at: 1013, text: 'A shorter plan.' }] }
  }
}

async function open(state, historical = false) {
  const server = { state }
  const answer = path => {
    if (historical && path.includes('occurrence=old')) {
      const earlier = { ...STATES.done.task, result: 'A previous trip.', result_run: 3 }
      if (path.includes('/chat?')) return { status: 'resolved', task_id: 't_old', chat: { ...STATES.done.chat, session: 's0', queue: [], entries: STATES.done.chat.entries.map(row => ({ ...row, id: 'old-' + row.id })) } }
      return { status: 'resolved', binding: { task: 't_old', profile: 'default' }, comments: [], occurrence_ids: ['old', 'current'], selected_occurrence_id: 'old', current_occurrence_id: 'current', ...earlier }
    }
    const { task, chat } = STATES[server.state]
    if (path.includes('/chat?')) return { status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat: { session: 's1', queued: 0, queue: [], truncated: false, ...chat } }
    if (path === '/attention') return { status: 'ok', tasks: task.state === 'result' ? [{ task_id: 't_1', attention: { token: `tok${task.result_run}`, kind: 'review', run_id: task.result_run, payload: { summary: task.result } } }] : [] }
    if (path === '/occurrences') return { status: 'ok', tasks: [] }
    return { status: 'resolved', binding: { task: 't_1', profile: 'default' }, comments: [], occurrence_ids: historical ? ['old', 'current'] : [], ...(historical ? { selected_occurrence_id: 'current', current_occurrence_id: 'current' } : {}), ...task }
  }
  const api = { get: async path => answer(path), post: () => new Promise(() => {}) }
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, onClose: () => {}, repeating: false, title: 'Plan the trip' })))
  await painted()
  return {
    // The server moves on and Hermes' attention event asks the popup to read again.
    async moveTo(next) {
      server.state = next
      await act(async () => window.dispatchEvent(new CustomEvent('rk:attention-event', { detail: { taskIds: ['t_1'] } })))
      await painted()
    },
    close: () => act(async () => root.unmount())
  }
}

test('the revised answer comes into view when the run settles at the same row count', async () => {
  sessionStorage.clear()
  const popup = await open('result')
  try {
    assert.equal(gap(), 0, 'a result opens at the newest message')
    await popup.moveTo('working')
    assert.ok(document.querySelector('[data-row="working"]'), 'Hermes works on the change')
    assert.equal(gap(), 0, 'its work follows')
    await popup.moveTo('revised')
    assert.ok(document.querySelector('.rk-accept'), 'Accept is back')
    assert.equal(document.querySelectorAll('.rk-thread > li').length, 6, 'the same count of rows as while it worked')
    assert.ok(gap() <= 80, `the revised answer is in view, not ${gap()}px below it`)
    assert.equal(jump(), null)
  } finally {
    await popup.close()
  }
})

test('a taller footer or box keeps a follower at the newest line, and a reader where they are', async () => {
  sessionStorage.clear()
  geometry.dialog = 400
  const popup = await open('result')
  try {
    geometry.dialog = 250
    await painted()
    assert.equal(gap(), 0, 'the box grew while you followed: still at the newest line')
    await scrollTo(100)
    geometry.dialog = 400
    await painted()
    assert.equal(scroller().scrollTop, 100, 'reading further up: the view stays put')
  } finally {
    geometry.dialog = 400
    await popup.close()
  }
})

test('reading further up keeps your place through new messages and polls, with Jump to latest', async () => {
  sessionStorage.clear()
  const popup = await open('result')
  try {
    await scrollTo(0)
    await popup.moveTo('working')
    assert.equal(scroller().scrollTop, 0, 'new work never pulls the view down')
    assert.ok(jump(), 'Jump to latest offers the newest')
    await popup.moveTo('revised')
    assert.equal(scroller().scrollTop, 0)
    assert.ok(jump(), 'still offered beside Accept')
    await popup.moveTo('revised')
    assert.equal(scroller().scrollTop, 0, 'a read with nothing new moves nothing')
    await act(async () => jump().click())
    await painted()
    assert.equal(gap(), 0, 'Jump to latest goes to the newest message')
    assert.equal(jump(), null, 'and goes away')
  } finally {
    await popup.close()
  }
})

test('reopening after a revised answer opens at it, not at the place saved before it', async () => {
  sessionStorage.clear()
  const first = await open('working')
  await scrollTo(200)
  await first.close()
  const again = await open('revised')
  try {
    assert.equal(document.querySelectorAll('.rk-thread > li').length, 6, 'the same count of rows as when you left')
    assert.ok(gap() <= 80, `opens at the revised answer, not ${gap()}px above it`)
  } finally {
    await again.close()
  }
  // With nothing new since, your place holds.
  sessionStorage.clear()
  const left = await open('revised')
  await scrollTo(200)
  await left.close()
  const back = await open('revised')
  try {
    assert.equal(scroller().scrollTop, 200)
  } finally {
    await back.close()
  }
})

test('left at the newest message, the task opens there again in a narrower window', async () => {
  sessionStorage.clear()
  const left = await open('revised')
  await scrollTo(scroller().scrollHeight)
  assert.equal(gap(), 0)
  await left.close()
  // Narrower: every row wraps onto more lines, so the same place in pixels is no longer the end.
  geometry.wide = 1.5
  const back = await open('revised')
  try {
    assert.equal(gap(), 0, `opens at the newest message, not ${gap()}px above it`)
  } finally {
    geometry.wide = 1
    await back.close()
  }
})

test('a finished task opens at the top and stays there', async () => {
  sessionStorage.clear()
  const popup = await open('done')
  try {
    assert.ok(document.querySelector('[data-row="handback"]'), 'the thread is on screen')
    assert.equal(scroller().scrollTop, 0, 'opens at the top')
    await painted()
    await popup.moveTo('done')
    assert.equal(scroller().scrollTop, 0, 'sizes settling and polls leave it there')
    assert.equal(jump(), null)
  } finally {
    await popup.close()
  }
})

test('closing after a new answer while reading preserves the spot on that answer', async () => {
  sessionStorage.clear()
  const popup = await open('working')
  await scrollTo(100)
  await popup.moveTo('revised')
  assert.ok(jump())
  await popup.close()
  const reopened = await open('revised')
  try {
    assert.equal(scroller().scrollTop, 100)
  } finally {
    await reopened.close()
  }
})

test('an earlier occurrence opens as a separate thread without a new message alert', async () => {
  sessionStorage.clear()
  const popup = await open('revised', true)
  try {
    await scrollTo(0)
    const select = document.querySelector('.rk-tl-occurrence select')
    await act(async () => {
      select.value = 'old'
      select.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await painted()
    assert.equal(document.querySelector('.rk-tl-occurrence select').value, 'old')
    assert.equal(scroller().scrollTop, 0)
    assert.ok(!jump(), 'the earlier answer was already there')
  } finally {
    await popup.close()
  }
})

test('Jump to latest survives closing before the browser fires a scroll event', async () => {
  sessionStorage.clear()
  const popup = await open('working')
  await scrollTo(100)
  await popup.moveTo('revised')
  await act(async () => jump().click())
  assert.equal(gap(), 0)
  await popup.close()
  const reopened = await open('revised')
  try {
    assert.equal(gap(), 0)
  } finally {
    await reopened.close()
  }
})
