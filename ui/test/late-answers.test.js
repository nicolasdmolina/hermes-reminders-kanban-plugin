// Late answers (#222): a slow chat read lands on the conversation it was asked for, whatever the
// polls do meanwhile, and never swaps a thread the reader already has.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { mock, test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<body><div id="root"></div></body>', { pretendToBeVisual: true })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
const product = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
  export { useTaskChat } from './src/task-link/useTaskChat.js'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
`)

const dest = { owner: 'owner', link: 'link', profile: 'default' }
const chatAnswer = (text, taskId = 't_1') => ({
  status: 'resolved', task_id: taskId, now: Date.now() / 1000,
  chat: { session: 's1', running: false, queued: 0, truncated: false, entries: [{ kind: 'user', id: `m-${text}`, at: 1000, text }] }
})

function mountChat() {
  const reads = []
  const api = { get: path => new Promise(resolve => reads.push({ path, resolve })) }
  const root = createRoot(document.getElementById('root'))
  const shown = {}
  function Probe({ occurrence = null, version, active = false, taskId = 't_1' }) {
    Object.assign(shown, useTaskChat(dest, api, occurrence, version, active, taskId))
    return null
  }
  const useTaskChat = product.useTaskChat
  return {
    reads,
    shown,
    render: props => act(async () => root.render(createElement(Probe, props))),
    answer: (index, response) => act(async () => reads[index].resolve(response)),
    unmount: () => act(async () => root.unmount())
  }
}

const text = shown => shown.chat?.entries?.[0]?.text ?? null

test('a chat read slower than the 15-second refresh still lands, and refreshes wait for it', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  const chat = mountChat()
  try {
    await chat.render({ version: 'v1' })
    assert.equal(chat.reads.length, 1)
    await act(async () => mock.timers.tick(45_000))
    assert.equal(chat.reads.length, 1, 'no refresh starts while the load is still out')
    await chat.answer(0, chatAnswer('Paint the fence'))
    assert.equal(chat.shown.phase, 'ready')
    assert.equal(text(chat.shown), 'Paint the fence')
    await act(async () => mock.timers.tick(15_000))
    assert.equal(chat.reads.length, 2, 'the refresh resumes once it answered')
  } finally {
    await chat.unmount()
    mock.timers.reset()
  }
})

test('while Hermes runs, a read slower than the 2-second follow still lands', async () => {
  mock.timers.enable({ apis: ['setInterval'] })
  const chat = mountChat()
  try {
    await chat.render({ version: 'v1', active: true })
    await act(async () => mock.timers.tick(6_000))
    assert.equal(chat.reads.length, 1)
    await chat.answer(0, chatAnswer('Working on it'))
    assert.equal(text(chat.shown), 'Working on it')
  } finally {
    await chat.unmount()
    mock.timers.reset()
  }
})

test('answers apply in the order asked: an older one landing after a newer one is dropped, never the newer', async () => {
  const chat = mountChat()
  try {
    await chat.render({ version: 'v1' })
    await chat.render({ version: 'v2' })
    assert.equal(chat.reads.length, 2, 'a newer task read asks again at once')
    // The older read lands first: shown until the newer one answers.
    await chat.answer(0, chatAnswer('older'))
    assert.equal(text(chat.shown), 'older')
    assert.equal(chat.shown.version, 'v1')
    await chat.answer(1, chatAnswer('newer'))
    assert.equal(text(chat.shown), 'newer')
    assert.equal(chat.shown.version, 'v2')

    await chat.render({ version: 'v3' })
    await chat.render({ version: 'v4' })
    await chat.answer(3, chatAnswer('newest'))
    await chat.answer(2, chatAnswer('stale'))
    assert.equal(text(chat.shown), 'newest', 'a late older answer never replaces a newer one')
    assert.equal(chat.shown.version, 'v4')
  } finally {
    await chat.unmount()
  }
})

test("another task's newer answer never outdates a slower one for this task", async () => {
  const chat = mountChat()
  try {
    await chat.render({ version: 'v1' })
    await chat.render({ version: 'v2' })
    await chat.answer(1, chatAnswer('next run', 't_2'))
    assert.equal(chat.shown.phase, 'loading')
    await chat.answer(0, chatAnswer('this run'))
    assert.equal(text(chat.shown), 'this run')
  } finally {
    await chat.unmount()
  }
})

test('a late answer for the conversation you left is dropped', async () => {
  const chat = mountChat()
  try {
    await chat.render({ version: 'v1', occurrence: 'K1' })
    await chat.render({ version: 'v1', occurrence: 'K2' })
    await chat.answer(0, chatAnswer('first occurrence'))
    assert.equal(chat.shown.phase, 'loading')
    await chat.answer(1, chatAnswer('second occurrence'))
    assert.equal(text(chat.shown), 'second occurrence')
    // Back to the first: its old read (already answered) never comes back, a fresh one does.
    await chat.render({ version: 'v1', occurrence: 'K1' })
    assert.equal(chat.shown.phase, 'loading')
    await chat.answer(2, chatAnswer('first again'))
    assert.equal(text(chat.shown), 'first again')
  } finally {
    await chat.unmount()
  }
})

// The task's own record for a question, and its chat with words the record doesn't have.
const asked = (comments = []) => ({
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'question',
  actions: ['comment'], comments, occurrence_ids: [],
  attempts: [{ id: 1, status: 'blocked', outcome: 'blocked', summary: 'Which blue?', started_at: 1000, ended_at: 1001 }]
})
const feed = {
  status: 'ok',
  tasks: [{ task_id: 't_1', attention: { token: 'tok', kind: 'question', payload: { kind: 'needs_input', reason: 'Which blue?', choices: ['Navy', 'Teal'] } } }]
}
const chatFor = entries => ({ status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat: { session: 's1', running: false, queued: 0, truncated: false, entries } })
const fromChat = 'Paint it a nice blue please'

test('a chat that lands after the task record stood in does not swap the thread; the next change brings it', async () => {
  const pending = { resolve: [], chat: [], controls: [] }
  const api = {
    get: path => new Promise(resolve => {
      const kind = path === '/attention' || path === '/occurrences' ? 'controls' : path.includes('/chat?') ? 'chat' : 'resolve'
      pending[kind].push({ path, resolve })
    })
  }
  const root = createRoot(document.getElementById('root'))
  const shows = () => document.body.textContent
  try {
    await act(async () => root.render(createElement(product.TaskConversation, { api, dest, title: 'Paint the fence' })))
    await act(async () => pending.resolve[0].resolve(asked()))
    await act(async () => {
      for (const read of pending.controls.splice(0)) read.resolve(read.path === '/attention' ? feed : { status: 'ok', tasks: [] })
    })
    await act(() => new Promise(resolve => setTimeout(resolve, 1_100)))
    assert.ok(shows().includes('Which blue?'), 'the record stands in after a second')
    // The chat answers late: the thread the reader has stays as it is.
    await act(async () => pending.chat.at(-1).resolve(chatFor([
      { kind: 'user', id: 'a1', at: 1000, text: fromChat },
      { kind: 'handback', id: 'h1', at: 1001, ask: true, text: 'Which blue?' }
    ])))
    assert.ok(!shows().includes(fromChat), 'no swap under the reader')
    assert.ok(shows().includes('Which blue?'))
    // The conversation moves on (a reply lands): the chat answering with it takes the thread.
    await act(async () => window.dispatchEvent(new window.CustomEvent('rk:attention-event', { detail: { taskIds: ['t_1'] } })))
    const reread = pending.resolve.at(-1)
    assert.notEqual(reread, pending.resolve[0], 'the task rereads')
    await act(async () => reread.resolve(asked([{ id: 9, author: 'you', body: 'Navy', created_at: 1002 }])))
    await act(async () => {
      for (const read of pending.controls.splice(0)) read.resolve(read.path === '/attention' ? feed : { status: 'ok', tasks: [] })
    })
    await act(async () => pending.chat.at(-1).resolve(chatFor([
      { kind: 'user', id: 'a1', at: 1000, text: fromChat },
      { kind: 'handback', id: 'h1', at: 1001, ask: true, text: 'Which blue?' },
      { kind: 'user', id: 'm2', at: 1002, text: 'Navy' }
    ])))
    assert.ok(shows().includes(fromChat), 'the chat shows from the next change on')
  } finally {
    await act(async () => root.unmount())
  }
})

// A conversation whose reads can fail: each read waits in `pending` to be answered or rejected.
function mountFailing() {
  const pending = { resolve: [], chat: [], controls: [] }
  const api = {
    get: path => new Promise((resolve, reject) => {
      const kind = path === '/attention' || path === '/occurrences' ? 'controls' : path.includes('/chat?') ? 'chat' : 'resolve'
      pending[kind].push({ path, resolve, reject })
    })
  }
  const root = createRoot(document.getElementById('root'))
  return {
    pending,
    render: () => act(async () => root.render(createElement(product.TaskConversation, { api, dest, title: 'Paint the fence' }))),
    answerControls: () => act(async () => {
      for (const read of pending.controls.splice(0)) read.resolve(read.path === '/attention' ? feed : { status: 'ok', tasks: [] })
    }),
    unmount: () => act(async () => root.unmount())
  }
}
const threadOnScreen = () => Boolean(document.querySelector('.rk-thread'))
const chatAsked = chatFor([
  { kind: 'user', id: 'a1', at: 1000, text: fromChat },
  { kind: 'handback', id: 'h1', at: 1001, ask: true, text: 'Which blue?' }
])
const FAILURES = {
  'a chat read that fails': read => read.reject(new Error('503: Service Unavailable')),
  'Hermes unable to read the chat': read => read.resolve({ status: 'unavailable_owner' })
}

for (const [failure, fail] of Object.entries(FAILURES)) {
  test(`after ${failure}, the record stands in after the second, and a good read after it does not swap the thread (#230)`, async () => {
    mock.timers.enable({ apis: ['setInterval'] })
    const view = mountFailing()
    const { pending } = view
    const shows = () => document.body.textContent
    try {
      await view.render()
      await act(async () => pending.resolve[0].resolve(asked()))
      await view.answerControls()
      assert.equal(pending.chat.length, 2, 'the chat is read again for the task the read named')
      await act(async () => fail(pending.chat.at(-1)))
      assert.ok(!threadOnScreen(), 'the failure waits out the second, like a slow read')
      await act(() => new Promise(resolve => setTimeout(resolve, 1_100)))
      assert.ok(threadOnScreen() && shows().includes('Which blue?'), 'then the record stands in')
      // The next poll answers at once: the thread the reader has stays as it is.
      const before = pending.chat.length
      await act(async () => mock.timers.tick(15_000))
      for (const read of pending.resolve.splice(1)) await act(async () => read.resolve(asked()))
      await view.answerControls()
      assert.ok(pending.chat.length > before, 'the chat reads again')
      await act(async () => pending.chat.at(-1).resolve(chatAsked))
      assert.ok(!shows().includes(fromChat), 'no swap under the reader')
      assert.ok(shows().includes('Which blue?'))
    } finally {
      await view.unmount()
      mock.timers.reset()
    }
  })
}

test('a failed read overlapping a newer good one within the second shows the chat, never the record first (#230)', async () => {
  const view = mountFailing()
  const { pending } = view
  try {
    await view.render()
    await act(async () => pending.resolve[0].resolve(asked()))
    await view.answerControls()
    const older = pending.chat.at(-1)
    // The task changes while that read is out: the chat is read again for it.
    await act(async () => window.dispatchEvent(new window.CustomEvent('rk:attention-event', { detail: { taskIds: ['t_1'] } })))
    await act(async () => pending.resolve.at(-1).resolve(asked([{ id: 9, author: 'you', body: 'Navy', created_at: 1002 }])))
    await view.answerControls()
    const newer = pending.chat.at(-1)
    assert.notEqual(newer, older, 'two chat reads are out')
    await act(async () => older.reject(new Error('503: Service Unavailable')))
    assert.ok(!threadOnScreen(), 'the older read failing shows no record yet')
    await act(async () => newer.resolve(chatFor([...chatAsked.chat.entries, { kind: 'user', id: 'm2', at: 1002, text: 'Navy' }])))
    assert.ok(document.body.textContent.includes(fromChat), 'the newer read shows the chat')
  } finally {
    await view.unmount()
  }
})
