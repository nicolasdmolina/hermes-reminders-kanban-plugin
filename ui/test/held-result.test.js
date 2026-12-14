// A result held after a steer (ADR 004, decided 2026-12-08 with ticket 02): the row carries the
// refusal from the first read, so the popup and the browser page open with the result, the
// sentence and Retry in Accept's place. Nobody pressed Accept. Mounted TaskConversation over a
// fake backend.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'

import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.CustomEvent = dom.window.CustomEvent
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

const STEERED = 'You steered a message in while Hermes was working, so its result may not cover it. Retry to get one that does.'
const task = {
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'result', host_status: 'review',
  actions: ['accept', 'comment'], comments: [], occurrence_ids: [], result: 'Checked the backups.', result_run: 4,
  attempts: [{ id: 4, outcome: 'review_requested', status: 'review', started_at: 1000, ended_at: 1010, summary: 'Checked the backups.' }]
}
const chat = {
  status: 'resolved', task_id: 't_1', now: Date.now() / 1000,
  chat: {
    session: 's1', running: false, queued: 0, queue: [], truncated: false,
    entries: [
      { kind: 'user', id: 'm1', at: 1000, text: 'Check the backups' },
      { kind: 'user', id: 'm2', at: 1002, text: 'Also look at the photos folder.', steer: true },
      { kind: 'handback', id: 'h1', at: 1005, text: 'Checked the backups.' },
      { kind: 'assistant', id: 'a1', at: 1006, text: 'Done.' }
    ]
  }
}
const feed = { status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'tok', kind: 'review', run_id: 4, payload: { summary: 'Checked the backups.' } } }] }
const row = { task_id: 't_1', expected: { id: 'A' }, status: 'result', state: 'result', required_action: 'retry', guard: { status: 'active' }, accept_refused: { run_id: 4, reason: STEERED, kind: 'retry' } }

const buttons = () => [...document.querySelectorAll('button')].map(button => button.textContent.trim())

for (const surface of ['popup', 'browser page']) {
  test(`a result held after a steer opens with Retry in Accept's place on the ${surface}`, async () => {
    localStorage.clear()
    const posts = []
    const api = {
      get: async path => (path.includes('/chat?') ? chat : path === '/attention' ? feed : path === '/occurrences' ? { status: 'ok', tasks: [] } : task),
      post: (path, body) => new Promise(resolve => posts.push({ path, body, resolve }))
    }
    const root = createRoot(document.getElementById('root'))
    const dest = { owner: 'owner', link: 'link', profile: 'default' }
    const props = surface === 'popup' ? { onClose: () => {} } : { hostState: 'result' }
    await act(async () => root.render(createElement(product.TaskConversation, { api, dest, recovery: { row }, repeating: false, title: 'Check the backups', ...props })))
    await act(async () => {})
    await act(async () => {})
    try {
      const page = document.getElementById('root').textContent
      assert.ok(page.includes('Checked the backups.'), 'the result stays on screen')
      assert.ok(page.includes(STEERED), 'the steer sentence says why')
      assert.ok(page.includes('Needs a retry'), page)
      assert.ok(!page.includes('Partial result') && !page.includes('stopped before finishing'), 'the turn finished: nothing reads as cut short')
      assert.ok(!page.includes("isn't sure whether this finished"))
      assert.ok(buttons().includes('Retry'), buttons().join(' | '))
      assert.ok(!buttons().includes('Accept'), 'Accept is never offered')
      assert.ok(document.querySelector('.rk-composer-field'), 'Ask for changes keeps its box')
      // Retry goes to the recovery route for that result's run.
      const retry = [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Retry')
      const board = []
      const heard = event => board.push(event.type)
      window.addEventListener('rk:task-changed', heard)
      window.addEventListener('rk:attention-refresh', heard)
      await act(async () => retry.click())
      assert.deepEqual(posts.map(post => [post.path, post.body]), [['/recovery/actions', { action: 'retry', source_id: 'A', run_id: 4 }]])
      // The board's card rereads once the Retry went out, as after a send: its pill never keeps
      // the held result's "Needs a retry" over the new attempt.
      await act(async () => posts[0].resolve({ status: 'ok', tasks: [] }))
      window.removeEventListener('rk:task-changed', heard)
      window.removeEventListener('rk:attention-refresh', heard)
      if (surface === 'popup') assert.deepEqual(board.sort(), ['rk:attention-refresh', 'rk:task-changed'])
    } finally {
      await act(async () => root.unmount())
    }
  })
}

// A Retry Hermes answers at once can start and end between two chat reads, so no read ever saw it
// running. The chat then shows the new result while the task read still says Working: the popup
// reads the task again at once, and Accept comes with that read.
test('a turn that ended between two chat reads moves the popup on from Working to its result', async () => {
  localStorage.clear()
  const working = {
    status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'active', host_status: 'running',
    actions: ['say'], comments: [], occurrence_ids: [],
    attempts: [{ id: 5, status: 'running', started_at: 1020 }, { id: 4, outcome: 'review_requested', status: 'review', started_at: 1000, ended_at: 1010, summary: 'Checked the backups.' }]
  }
  const ready = {
    ...task, result: 'Checked the backups and the photos.', result_run: 5,
    attempts: [{ id: 5, outcome: 'review_requested', status: 'review', started_at: 1020, ended_at: 1026, summary: 'Checked the backups and the photos.' }, working.attempts[1]]
  }
  const settled = {
    ...chat,
    chat: { ...chat.chat, entries: [...chat.chat.entries, { kind: 'handback', id: 'h2', at: 1025, text: 'Checked the backups and the photos.' }] }
  }
  const taskReads = []
  const answers = [working, ready]
  const api = {
    get: async path => {
      if (path.includes('/chat?')) return settled
      if (path.startsWith('/chat/voice?')) return { status: 'unavailable' }
      if (path === '/attention') return { status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'tok', kind: 'review', run_id: 5, payload: { summary: 'Checked the backups and the photos.' } } }] }
      if (path === '/occurrences') return { status: 'ok', tasks: [] }
      taskReads.push(path)
      return answers[Math.min(taskReads.length, answers.length) - 1]
    },
    post: async () => ({})
  }
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, onClose: () => {}, repeating: false, title: 'Check the backups' })))
  for (let i = 0; i < 8; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
  try {
    assert.equal(taskReads.length, 2, 'read again once the chat showed the turn ended, not at the next poll')
    const page = document.getElementById('root').textContent
    assert.ok(!page.includes('Working'), page)
    assert.ok(buttons().includes('Accept'), buttons().join(' | '))
  } finally {
    await act(async () => root.unmount())
  }
})

// The board's row can be a read behind the task's: a Retry Hermes answered at once hands back a
// newer result while the row still carries the refusal of the one it replaced. Only a refusal of
// the result on screen holds it.
test('a refusal of an earlier result never holds the newer result on screen', async () => {
  localStorage.clear()
  const newer = {
    ...task, result: 'Checked the backups and the photos.', result_run: 5,
    attempts: [{ id: 5, outcome: 'review_requested', status: 'review', started_at: 1020, ended_at: 1026, summary: 'Checked the backups and the photos.' }, task.attempts[0]]
  }
  const api = {
    get: async path => (path.includes('/chat?') ? chat : path === '/attention' ? feed : path === '/occurrences' ? { status: 'ok', tasks: [] } : newer),
    post: async () => ({})
  }
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, onClose: () => {}, recovery: { row }, repeating: false, title: 'Check the backups' })))
  await act(async () => {})
  await act(async () => {})
  try {
    const page = document.getElementById('root').textContent
    assert.ok(!page.includes(STEERED), page)
    assert.ok(!page.includes('Needs a retry'), page)
    assert.ok(buttons().includes('Accept'), buttons().join(' | '))
    assert.ok(!buttons().includes('Retry'), buttons().join(' | '))
  } finally {
    await act(async () => root.unmount())
  }
})

// Right after a Retry the board's card can still name the held result ("Needs a retry") for one
// read while the task already reads Working: the header follows the task on screen.
test('the board pill of a held result gives way once the task on screen moved on', async () => {
  localStorage.clear()
  const working = {
    status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'active', host_status: 'running',
    actions: ['say'], comments: [], occurrence_ids: [],
    attempts: [{ id: 5, status: 'running', started_at: 1020 }, task.attempts[0]]
  }
  const api = {
    get: async path => (path.includes('/chat?') ? { ...chat, chat: { ...chat.chat, running: true } } : path === '/attention' ? feed : path === '/occurrences' ? { status: 'ok', tasks: [] } : working),
    post: async () => ({})
  }
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  const pill = createElement('span', { className: 'board-pill' }, 'Needs a retry')
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, onClose: () => {}, pill, recovery: { row }, repeating: false, title: 'Check the backups' })))
  await act(async () => {})
  await act(async () => {})
  try {
    const page = document.getElementById('root').textContent
    assert.ok(!page.includes('Needs a retry'), page)
    assert.ok(page.includes('Working'), page)
  } finally {
    await act(async () => root.unmount())
  }
})

// A Retry Hermes answers at once can be held again (another steered turn): the feed and the task
// read it first, while the board's row is still the read before (no refusal yet, or the refusal of
// the result it replaced). One refusal of the result on screen, from whichever read has it, holds
// the header, Retry in Accept's place and what a screen reader hears; a refusal of an earlier
// result, from any read, holds nothing.
const held5 = { run_id: 5, reason: STEERED, kind: 'retry' }
const working5 = {
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'active', host_status: 'running',
  actions: ['say'], comments: [], occurrence_ids: [],
  attempts: [{ id: 5, status: 'running', started_at: 1020 }, task.attempts[0]]
}
const result5 = {
  ...task, result: 'Checked the backups and the photos.', result_run: 5,
  attempts: [{ id: 5, outcome: 'review_requested', status: 'review', started_at: 1020, ended_at: 1026, summary: 'Checked the backups and the photos.' }, task.attempts[0]]
}
const settled5 = { ...chat, chat: { ...chat.chat, entries: [...chat.chat.entries, { kind: 'handback', id: 'h2', at: 1025, text: 'Checked the backups and the photos.' }] } }
const feedFor = refused => ({ status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'tok5', kind: 'review', run_id: 5, payload: { summary: 'Checked the backups and the photos.' } }, ...(refused ? { accept_refused: refused } : {}) }] })

// Opens on the run going, then the task reads its result (a chat settled past the run rereads it),
// so a result that is ready is announced in the same scope.
async function afterTheRun({ boardRow, feedNow }) {
  localStorage.clear()
  const posts = []
  const answers = [working5, result5]
  let reads = 0
  const api = {
    get: async path => {
      if (path.includes('/chat?')) return settled5
      if (path.startsWith('/chat/voice?')) return { status: 'unavailable' }
      if (path === '/attention') return typeof feedNow === 'function' ? feedNow() : feedNow
      if (path === '/occurrences') return { status: 'ok', tasks: [] }
      reads += 1
      return answers[Math.min(reads, answers.length) - 1]
    },
    post: async (path, body) => {
      posts.push([path, body])
      return { status: 'ok', tasks: [] }
    }
  }
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, onClose: () => {}, recovery: { row: boardRow }, repeating: false, title: 'Check the backups' })))
  for (let i = 0; i < 8; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
  const heard = [...document.querySelectorAll('.rk-sr[role="status"]')].map(node => node.textContent)
  return { heard, posts, reads, root }
}

for (const [name, boardRow] of [
  ['has no refusal yet', { ...row, required_action: null, accept_refused: undefined }],
  ['still names the refusal of the result it replaced', row]
]) {
  test(`a result held again after a Retry holds while the board's row ${name}`, async () => {
    const { heard, posts, reads, root } = await afterTheRun({ boardRow, feedNow: feedFor(held5) })
    try {
      assert.equal(reads, 2, 'the task read its result')
      const page = document.getElementById('root').textContent
      assert.ok(page.includes('Checked the backups and the photos.'), page)
      assert.ok(page.includes('Needs a retry'), page)
      assert.ok(page.includes(STEERED), 'the steer sentence says why')
      assert.ok(buttons().includes('Retry'), buttons().join(' | '))
      assert.ok(!buttons().includes('Accept'), buttons().join(' | '))
      assert.ok(!heard.includes('Result ready'), heard.join(' | '))
      const retry = [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Retry')
      await act(async () => retry.click())
      assert.deepEqual(posts, [['/recovery/actions', { action: 'retry', source_id: 'A', run_id: 5 }]], 'Retry names the result on screen')
    } finally {
      await act(async () => root.unmount())
    }
  })
}

test("a refusal of the earlier result in a read behind never holds the newer one", async () => {
  const behind = { ...feedFor({ run_id: 4, reason: STEERED, kind: 'retry' }) }
  behind.tasks[0].attention = feed.tasks[0].attention
  const { heard, root } = await afterTheRun({ boardRow: { ...row, required_action: null, accept_refused: undefined }, feedNow: behind })
  try {
    const page = document.getElementById('root').textContent
    assert.ok(page.includes('Checked the backups and the photos.'), page)
    assert.ok(!page.includes('Needs a retry'), page)
    assert.ok(!page.includes(STEERED), page)
    assert.ok(buttons().includes('Accept'), buttons().join(' | '))
    assert.ok(!buttons().includes('Retry'), buttons().join(' | '))
    assert.ok(heard.includes('Result ready'), heard.join(' | '))
  } finally {
    await act(async () => root.unmount())
  }
})

// The browser page reads a one-off task's row (GET /recovery) beside the task and the feed. The
// feed can hold the result first: Retry shows, but it needs the row's source to send anything, so
// it waits for that read instead of going out without one.
test("on the browser page, Retry waits for the task's row before it sends", async () => {
  localStorage.clear()
  const posts = []
  const heldFeed = { status: 'ok', tasks: [{ ...feed.tasks[0], accept_refused: row.accept_refused }] }
  const api = {
    get: async path => (path.includes('/chat?') ? chat : path === '/attention' ? heldFeed : path === '/occurrences' ? { status: 'ok', tasks: [] } : task),
    post: async (path, body) => {
      posts.push([path, body])
      return { status: 'ok', tasks: [] }
    }
  }
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  // As the page renders it before its /recovery read answered: no row, so repeating until it says.
  const page = recovery => createElement(product.TaskConversation, { api, dest, hostState: recovery ? 'result' : null, recovery, repeating: !recovery, title: 'Check the backups' })
  await act(async () => root.render(page(null)))
  for (let i = 0; i < 4; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
  try {
    const retry = () => [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Retry')
    assert.ok(document.getElementById('root').textContent.includes(STEERED), 'the feed holds the result')
    assert.ok(retry(), buttons().join(' | '))
    assert.ok(!buttons().includes('Accept'), buttons().join(' | '))
    assert.equal(retry().disabled, true, 'nothing to send it to yet')
    await act(async () => retry().click())
    assert.deepEqual(posts, [], 'never sent without the source')
    await act(async () => root.render(page({ row })))
    for (let i = 0; i < 4; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
    assert.equal(retry().disabled, false)
    await act(async () => retry().click())
    assert.deepEqual(posts, [['/recovery/actions', { action: 'retry', source_id: 'A', run_id: 4 }]])
  } finally {
    await act(async () => root.unmount())
  }
})

// The feed reads every task, so it can take longer than the second the popup waits for it. After a
// Retry of a held result, the task then shows its new result before anyone knows whether that one
// is held again, while the board's row still names the refusal of the result it replaced. Until
// the feed answers for that result, Accept waits, the header keeps its last word and nothing says
// "Result ready"; once it answers, the screen says what it says.
async function retriedWithSlowFeed() {
  localStorage.clear()
  const posts = []
  const answers = [task, working5, result5]
  let reads = 0
  let retried = false
  let release
  const slow = new Promise(resolve => (release = resolve))
  const api = {
    get: async path => {
      if (path.includes('/chat?')) return retried ? settled5 : chat
      if (path.startsWith('/chat/voice?')) return { status: 'unavailable' }
      if (path === '/attention') return reads >= 3 ? slow : feed
      if (path === '/occurrences') return { status: 'ok', tasks: [] }
      reads += 1
      return answers[Math.min(reads, answers.length) - 1]
    },
    post: async (path, body) => {
      posts.push([path, body])
      retried = true
      return { status: 'ok', tasks: [] }
    }
  }
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  const settle = async () => {
    for (let i = 0; i < 8; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
  }
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, onClose: () => {}, recovery: { row }, repeating: false, title: 'Check the backups' })))
  await settle()
  const retry = [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Retry')
  await act(async () => retry.click())
  await settle()
  assert.equal(reads, 3, 'the task read its new result')
  // Past the second the popup waits for the feed (CONTROLS_WAIT_MS).
  await act(async () => new Promise(resolve => setTimeout(resolve, 1_100)))
  await settle()
  const heard = () => [...document.querySelectorAll('.rk-sr[role="status"]')].map(node => node.textContent)
  const pill = () => document.querySelector('.rk-pill')?.textContent ?? ''
  const accept = () => [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Accept')
  return { accept, heard, pill, posts, release: async answer => { release(answer); await settle() }, root }
}

for (const [name, refused] of [['is held again', held5], ['is not held', null]]) {
  test(`a retried result that ${name} offers nothing and says nothing until the slow feed answers for it`, async () => {
    const { accept, heard, pill, posts, release, root } = await retriedWithSlowFeed()
    try {
      assert.deepEqual(posts, [['/recovery/actions', { action: 'retry', source_id: 'A', run_id: 4 }]])
      assert.ok(document.getElementById('root').textContent.includes('Checked the backups and the photos.'), 'the new result shows')
      assert.ok(!accept() || accept().disabled, 'Accept waits for the feed')
      assert.ok(!heard().includes('Result ready'), heard().join(' | '))
      assert.ok(!pill().includes('Result ready'), pill())
      await release(feedFor(refused))
      const page = document.getElementById('root').textContent
      if (refused) {
        assert.ok(page.includes('Needs a retry'), page)
        assert.ok(page.includes(STEERED), page)
        assert.ok(buttons().includes('Retry'), buttons().join(' | '))
        assert.ok(!accept(), buttons().join(' | '))
        assert.ok(!heard().includes('Result ready'), heard().join(' | '))
      } else {
        assert.ok(pill().includes('Result ready'), pill())
        assert.equal(accept()?.disabled, false, buttons().join(' | '))
        assert.ok(heard().includes('Result ready'), heard().join(' | '))
      }
    } finally {
      await act(async () => root.unmount())
    }
  })
}

// A refusal can reach the feed after it first answered for the result: the "Result ready" a screen
// reader was told is taken back, so it never reads on beside Retry.
test('a Result ready a later feed read holds is taken back', async () => {
  let current = feedFor(null)
  const { heard, root } = await afterTheRun({ boardRow: { ...row, required_action: null, accept_refused: undefined }, feedNow: () => current })
  try {
    assert.ok(heard.includes('Result ready'), heard.join(' | '))
    current = feedFor(held5)
    await act(async () => window.dispatchEvent(new CustomEvent('rk:attention-event', { detail: { taskIds: ['t_1'] } })))
    for (let i = 0; i < 8; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
    const page = document.getElementById('root').textContent
    assert.ok(page.includes('Needs a retry'), page)
    assert.ok(buttons().includes('Retry'), buttons().join(' | '))
    const now = [...document.querySelectorAll('.rk-sr[role="status"]')].map(node => node.textContent)
    assert.ok(!now.includes('Result ready'), now.join(' | '))
  } finally {
    await act(async () => root.unmount())
  }
})

// Opening a result whose feed is slow: Accept waits for it, and a result already up for review when
// the popup opened is never announced, however late the feed answers.
test('a result opened with a slow feed waits for it to offer Accept and stays quiet', async () => {
  localStorage.clear()
  let release
  const slow = new Promise(resolve => (release = resolve))
  const api = {
    get: async path => (path.includes('/chat?') ? settled5 : path === '/attention' ? slow : path === '/occurrences' ? { status: 'ok', tasks: [] } : result5),
    post: async () => ({})
  }
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  const settle = async () => {
    for (let i = 0; i < 8; i++) await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
  }
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, onClose: () => {}, repeating: false, title: 'Check the backups' })))
  await act(async () => new Promise(resolve => setTimeout(resolve, 1_100)))
  await settle()
  const accept = () => [...document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Accept')
  const heard = () => [...document.querySelectorAll('.rk-sr[role="status"]')].map(node => node.textContent)
  try {
    assert.ok(document.getElementById('root').textContent.includes('Checked the backups and the photos.'), 'the result shows')
    assert.ok(!accept() || accept().disabled, 'Accept waits for the feed')
    release(feedFor(null))
    await settle()
    assert.equal(accept()?.disabled, false, buttons().join(' | '))
    assert.equal(document.querySelector('.rk-pill')?.textContent, 'Result ready')
    assert.ok(!heard().includes('Result ready'), heard().join(' | '))
  } finally {
    await act(async () => root.unmount())
  }
})

test('a failed attention read after retry cannot confirm a result', async () => {
  const { accept, heard, pill, release, root } = await retriedWithSlowFeed()
  try {
    await release({ status: 'unavailable' })
    assert.ok(!accept() || accept().disabled)
    assert.ok(!heard().includes('Result ready'))
    assert.ok(!pill().includes('Result ready'))
  } finally {
    await act(async () => root.unmount())
  }
})
