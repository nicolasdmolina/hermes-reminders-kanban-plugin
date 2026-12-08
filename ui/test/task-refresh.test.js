import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { useTaskLink } from '../src/task-link/useTaskLink.js'

test('Stop, Run again and Accept refresh the mounted conversation without waiting for a poll', async () => {
  const dom = new JSDOM('<div id="root"></div>')
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  const requests = []
  const api = { get: () => new Promise(resolve => requests.push(resolve)) }
  let current
  function Conversation({ row }) {
    current = useTaskLink(dest, api, undefined, row)
    return createElement('span', null, current.load.view?.state ?? 'loading')
  }
  const render = row => act(async () => root.render(createElement(Conversation, { row })))
  const answer = (index, state, task = 't_1') => act(async () => requests[index]({
    status: 'resolved', binding: { task, profile: 'default' }, state,
    actions: [], comments: [], attempts: [], occurrence_ids: [],
    current_occurrence_id: 'occ-1', selected_occurrence_id: 'occ-1'
  }))
  try {
    const running = { task_id: 't_1', status: 'active', accepted: false }
    await render(running)
    await answer(0, 'active')
    await render({ ...running })
    assert.equal(requests.length, 1, 'equivalent board snapshots do not refetch')

    let oldRead
    await act(async () => { oldRead = current.refresh({ quiet: true }) })
    await render({ ...running, status: 'stopped' })
    assert.equal(requests.length, 3, 'Stop supersedes the unfinished running-state read immediately')
    await answer(2, 'stopped')
    await answer(1, 'active')
    await oldRead
    assert.equal(document.querySelector('span').textContent, 'stopped', 'late pre-Stop data cannot restore Working')

    await render({ task_id: 't_2', status: 'ready', accepted: false })
    assert.equal(requests.length, 4, 'Run again resolves the new task behind the stable link immediately')
    await answer(3, 'ready', 't_2')
    assert.equal(current.load.view.taskId, 't_2')
    assert.equal(document.querySelector('span').textContent, 'ready')

    await render({ task_id: 't_2', status: 'done', accepted: true })
    assert.equal(requests.length, 5, 'Accept refreshes the completed state immediately')
    await answer(4, 'done', 't_2')
    assert.equal(document.querySelector('span').textContent, 'done')

    // The conversation's own Accept action also refreshes before its board row changes.
    let poll, accepted
    await act(async () => { poll = current.refresh({ quiet: true }) })
    await act(async () => { accepted = current.refresh() })
    assert.equal(requests.length, 7, 'an action refresh is not swallowed by a pending poll')
    await answer(6, 'done', 't_2')
    await answer(5, 'active', 't_2')
    await Promise.all([poll, accepted])
    assert.equal(document.querySelector('span').textContent, 'done')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})

test('a question shows together with its reply controls, so the box never flashes before the choices (#171)', async () => {
  const dom = new JSDOM('<div id="root"></div>')
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  const pending = { resolve: [], attention: [], occurrences: [] }
  const api = { get: path => new Promise(resolve => pending[path === '/attention' ? 'attention' : path === '/occurrences' ? 'occurrences' : 'resolve'].push(resolve)) }
  const renders = []
  function Conversation() {
    const current = useTaskLink(dest, api, undefined, { task_id: 't_1', status: 'blocked', accepted: false })
    renders.push({ state: current.load.view?.state ?? null, choices: current.attention.entry?.attention?.payload?.choices ?? null, loading: Boolean(current.attention.loading) })
    return null
  }
  const question = {
    status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'question',
    actions: ['comment'], comments: [], attempts: [], occurrence_ids: []
  }
  const feed = { status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'tok', kind: 'question', payload: { choices: ['Navy', 'Teal'] } } }] }
  try {
    await act(async () => root.render(createElement(Conversation)))
    await act(async () => pending.resolve[0](question))
    assert.ok(renders.every(seen => seen.state !== 'question'), 'the question waits for its controls')
    await act(async () => {
      pending.attention[0](feed)
      pending.occurrences[0]({ status: 'ok', tasks: [] })
    })
    const shown = renders.filter(seen => seen.state === 'question')
    assert.ok(shown.length > 0, 'the question shows once its controls answer')
    assert.deepEqual(shown.map(seen => seen.choices), shown.map(() => ['Navy', 'Teal']), 'never a render of the question without its choices')

    // A slow controls read never holds the question back: it shows after the wait, the reply
    // controls still loading (the composer's queued Enter covers that), as before this change.
    renders.length = 0
    await act(async () => root.render(createElement(Conversation, { key: 'again' })))
    await act(async () => pending.resolve[1](question))
    await act(() => new Promise(resolve => setTimeout(resolve, 1_100)))
    assert.deepEqual(renders.at(-1), { state: 'question', choices: null, loading: true })
    await act(async () => {
      pending.attention[1](feed)
      pending.occurrences[1]({ status: 'ok', tasks: [] })
    })
    assert.deepEqual(renders.at(-1).choices, ['Navy', 'Teal'])
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})
