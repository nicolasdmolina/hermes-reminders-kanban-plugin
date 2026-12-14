// Opening a question with quick replies (#202): the dialog shows the question's words and its
// choices together, never the choices (or a reply box) while the task's chat is still loading.
// Mounted TaskConversation over a fake backend whose reads answer when the test says.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<body><div id="root"></div></body>')
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
const product = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
`)

const question = {
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'question',
  actions: ['comment'], comments: [], attempts: [], occurrence_ids: []
}
const feed = {
  status: 'ok',
  tasks: [{ task_id: 't_1', attention: { token: 'tok', kind: 'question', payload: { kind: 'needs_input', reason: 'Which blue?', choices: ['Navy', 'Teal'] } } }]
}
const chat = {
  status: 'resolved', task_id: 't_1', now: Date.now() / 1000,
  chat: {
    session: 's1', running: false, queued: 0, truncated: false,
    entries: [
      { kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' },
      { kind: 'handback', id: 'h1', at: 1001, ask: true, text: 'Which blue?' }
    ]
  }
}

const seen = () => ({
  question: document.body.textContent.includes('Which blue?'),
  choices: Boolean(document.querySelector('.rk-quick')),
  box: Boolean(document.querySelector('.rk-composer:not([hidden])'))
})

test('the choices wait for the question they answer: no choices or reply box before the chat shows it', async () => {
  const pending = { resolve: [], chat: [], controls: [] }
  const api = {
    get: path => new Promise(resolve => {
      const kind = path === '/attention' || path === '/occurrences' ? 'controls' : path.includes('/chat?') ? 'chat' : 'resolve'
      pending[kind].push({ path, resolve })
    })
  }
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  try {
    await act(async () => root.render(createElement(product.TaskConversation, { api, dest, title: 'Paint the fence' })))
    await act(async () => pending.resolve[0].resolve(question))
    await act(async () => {
      for (const read of pending.controls.splice(0)) read.resolve(read.path === '/attention' ? feed : { status: 'ok', tasks: [] })
    })
    // The task and its controls are in; its chat is not.
    assert.deepEqual(seen(), { question: false, choices: false, box: false })
    await act(async () => {
      for (const read of pending.chat.splice(0)) read.resolve(chat)
    })
    assert.deepEqual(seen(), { question: true, choices: true, box: false })
  } finally {
    await act(async () => root.unmount())
  }
})

test('a chat that never answers holds the question and its choices a second at most, then shows them together', async () => {
  const pending = { resolve: [], chat: [], controls: [] }
  const api = {
    get: path => new Promise(resolve => {
      const kind = path === '/attention' || path === '/occurrences' ? 'controls' : path.includes('/chat?') ? 'chat' : 'resolve'
      pending[kind].push({ path, resolve })
    })
  }
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  try {
    await act(async () => root.render(createElement(product.TaskConversation, { api, dest, title: 'Paint the fence' })))
    // The run that asked, as the task's own record holds it: the thread shown without the chat.
    const asked = { ...question, attempts: [{ id: 1, status: 'blocked', outcome: 'blocked', summary: 'Which blue?', started_at: 1000, ended_at: 1001 }] }
    await act(async () => pending.resolve[0].resolve(asked))
    await act(async () => {
      for (const read of pending.controls.splice(0)) read.resolve(read.path === '/attention' ? feed : { status: 'ok', tasks: [] })
    })
    assert.deepEqual(seen(), { question: false, choices: false, box: false }, 'still waiting for the chat')
    await act(() => new Promise(resolve => setTimeout(resolve, 1_100)))
    assert.deepEqual(seen(), { question: true, choices: true, box: false }, 'the question and its choices, together')
  } finally {
    await act(async () => root.unmount())
  }
})
