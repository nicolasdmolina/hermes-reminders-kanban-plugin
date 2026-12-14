// Slash commands in the task popup's box (ticket 08): a slash at the start opens the regular Hermes
// chat's command drawer, keys and the pointer pick from it as in Hermes, and a command sent runs
// for the task's chat through its own route, never as words. Mounted TaskConversation over a fake
// backend, in chat-say.test.js's harness.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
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
const { createRoot } = await import('react-dom/client')
const product = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
  export { StopControl } from './src/task-link/StopControl.jsx'
  export { AgentActions } from './src/delegation/Agent.jsx'
  export { stopOutcome } from './src/lib/delegation-outcomes.js'
  export { agentState } from './src/lib/placement.js'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
`)

const working = {
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'active', host_status: 'running',
  actions: ['say'], comments: [], attempts: [], occurrence_ids: []
}
const chat = {
  status: 'resolved', task_id: 't_1', now: Date.now() / 1000,
  chat: { session: 's1', conversation: 'c1', running: true, turn: 'turn-1', queued: 0, queue: [], truncated: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }] }
}
const editable = (id, text) => ({ id, key: null, text, state: 'queued', can: ['edit', 'remove', 'steer'] })
const MENU = {
  commands: [
    { name: 'title', about: 'Set a title for the current session', aliases: [], run: 'title', takes: true, category: 'Session' },
    { name: 'stop', about: 'Interrupt the running turn', aliases: [], run: 'stop', takes: false, category: 'Session' },
    { name: 'queue', about: 'Queue a prompt for the next turn', aliases: ['q'], run: 'queue', takes: true, category: 'Session' },
    { name: 'steer', about: 'Inject a message after the next tool call', aliases: ['s'], run: 'steer', takes: true, category: 'Session' },
    { name: 'status', about: 'Show session, model, token, and context info', aliases: [], run: 'output', takes: false, category: 'Info' },
    { name: 'help', about: 'Show the commands you can use here', aliases: [], run: 'help', takes: false, category: 'Info' }
  ],
  skills: [
    { name: 'tidy', about: 'Tidy a folder', usage: 5, origin: 'user' },
    { name: 'plan', about: 'Write a plan first', usage: 2, origin: 'user' }
  ],
  warning: null
}

/** Reads answer at once (`menus` lists the drawer's); posts answer when the test says. queue:
 *  what waits in the chat (`api.queue`, which a test may change between reads). */
function backend({ queue = [] } = {}) {
  const posts = []
  const api = {
    menus: [],
    queue,
    turn: 'turn-1',
    get: async path => {
      if (path.includes('/chat/commands?')) {
        api.menus.push(path)
        return { status: 'resolved', menu: MENU }
      }
      if (path.includes('/chat?')) return { ...chat, chat: { ...chat.chat, turn: api.turn, queue: api.queue, queued: api.queue.length } }
      if (path === '/attention' || path === '/occurrences') return { status: 'ok', tasks: [] }
      return working
    },
    post: (path, body) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject }))
  }
  return { api, posts }
}

async function mount(api, props = {}) {
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, onClose: () => {}, title: 'Paint the fence', ...props })))
  await act(async () => {})
  return root
}

const field = () => document.querySelector('.rk-say .rk-composer-field')
const drawer = () => document.querySelector('.rk-say .rk-drawer')
const steerButton = () => document.querySelector('.rk-say .rk-steer')
const round = () => document.querySelector('.rk-say .rk-send')
const queued = async () => {
  const header = document.querySelector('.rk-queue-trigger')
  if (header?.getAttribute('aria-expanded') === 'false') await act(async () => header.click())
  return [...document.querySelectorAll('.rk-queue-row .rk-queue-text')].map(row => row.textContent)
}
const shown = () => [...drawer().querySelectorAll('.rk-drawer-group, .rk-drawer-row')].map(node => (node.classList.contains('rk-drawer-group') ? `[${node.textContent}]` : node.querySelector('.rk-drawer-name').textContent))
const highlighted = () => drawer().querySelector('[data-highlighted]')?.querySelector('.rk-drawer-name').textContent
const card = () => document.querySelector('.rk-say .rk-command')
const note = () => document.querySelector('.rk-say .rk-composer-note')?.textContent ?? null
const keeps = () => document.querySelector('.rk-say').hasAttribute('data-rk-keeps-escape')
async function type(text) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field(), text)
    field().dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await act(async () => {})
}
async function press(key, extra = {}) {
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })
  await act(async () => field().dispatchEvent(event))
  return event
}
const commands = posts => posts.filter(post => post.path.includes('/chat/commands?'))
const popupStop = { status: 'ran', kind: 'popup', command: '/stop', run: 'stop', words: '' }
const messages = posts => posts.filter(post => /\/chat\/messages\?/.test(post.path))
const answer = (post, value) => act(async () => post.resolve(value))
/** Types a whole command and sends it: an Enter that only takes the drawer's row comes first. */
async function run(text) {
  await type(text)
  if (drawer()) await press('Enter')
  await press('Enter')
}

test("a slash opens Hermes' drawer; Enter takes the command, and the next Enter runs it for the chat", async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const root = await mount(api)
  try {
    assert.equal(drawer(), null)
    await type('/')
    assert.equal(api.menus.length, 1, 'the chat list is read as the drawer opens')
    assert.match(api.menus[0], /[?&]chat=c1(&|$)/, 'for the chat the popup shows')
    assert.deepEqual(shown(), ['[Session]', '/title', '/stop', '/queue', '/steer', '[Info]', '/status', '/help', '[Skills]', '/tidy', '/plan'])
    assert.equal(drawer().getAttribute('role'), 'listbox')
    assert.equal(drawer().dataset.slot, 'composer-completion-drawer')
    assert.equal(field().getAttribute('aria-controls'), drawer().id)
    assert.equal(field().getAttribute('aria-activedescendant'), `${drawer().id}-0`)
    assert.ok(keeps(), 'Escape closes the drawer, never the popup')
    assert.equal(highlighted(), '/title')
    assert.deepEqual([...drawer().querySelectorAll('.rk-drawer-icon')].map(icon => icon.dataset.ref), ['command', 'command', 'command', 'command', 'command', 'command', 'skill', 'skill'])

    await type('/stat')
    assert.deepEqual(shown(), ['[Commands]', '/status'])
    const enter = await press('Enter')
    assert.ok(enter.defaultPrevented)
    assert.equal(field().value, '/status ', 'the pick goes in with a space, as in Hermes')
    assert.equal(drawer(), null)
    assert.equal(keeps(), false)
    assert.equal(posts.length, 0, 'taking a row runs nothing')

    await press('Enter')
    const [run] = commands(posts)
    assert.equal(run.body.text, '/status')
    assert.match(run.body.key, /\S/)
    assert.equal(run.body.chat, 'c1', 'it names the chat the popup shows, so a replaced one refuses')
    assert.equal(field().readOnly, true, 'the box holds the command while it runs')
    await press('Enter')
    assert.equal(commands(posts).length, 1, 'one run at a time')

    await answer(run, { status: 'ran', kind: 'output', command: '/status', text: 'Model: claude-sonnet-5-5\nContext: 12%' })
    assert.equal(card().querySelector('.rk-command-name').textContent, '/status')
    assert.equal(card().querySelector('.rk-command-text').textContent, 'Model: claude-sonnet-5-5\nContext: 12%')
    assert.equal(field().value, '', 'the box empties')
    assert.equal(field().readOnly, false)
    assert.deepEqual(messages(posts), [], 'nothing went to the chat as words')
    await act(async () => card().querySelector('[aria-label="Close"]').click())
    assert.equal(card(), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('the arrows wrap, Tab and Space take a row, and Escape closes only the drawer until the query changes', async () => {
  localStorage.clear()
  const { api } = backend()
  const root = await mount(api)
  try {
    await type('/')
    await press('ArrowUp')
    assert.equal(highlighted(), '/plan', 'up from the top wraps to the end')
    assert.equal(field().getAttribute('aria-activedescendant'), `${drawer().id}-7`)
    await press('ArrowDown')
    assert.equal(highlighted(), '/title')
    await press('ArrowDown')
    assert.equal(highlighted(), '/stop')
    // An arrowed row is what Enter takes, even on a bare slash.
    await press('Enter')
    assert.equal(field().value, '/stop ')

    // `s` is /steer's alias, so it leads; a new query starts at the top.
    await type('/s')
    assert.equal(highlighted(), '/steer')
    await type('/st')
    assert.deepEqual(shown(), ['[Commands]', '/stop', '/steer', '/status'])
    assert.equal(highlighted(), '/stop')
    await press('ArrowDown')
    await press('Tab')
    assert.equal(field().value, '/steer ')

    await type('/ti')
    const space = await press(' ')
    assert.ok(space.defaultPrevented)
    assert.equal(field().value, '/title ')

    await type('/')
    const escape = await press('Escape')
    assert.ok(escape.defaultPrevented)
    assert.equal(drawer(), null)
    assert.equal(field().value, '/', 'the slash stays')
    assert.equal(keeps(), false, 'the next Escape is the popup again')
    await type('/h')
    assert.deepEqual(shown(), ['[Commands]', '/help'])
    // Bare Enter with nothing arrowed sends the slash as it is, and the box says why it ran nothing.
    await type('/')
    await press('Enter')
    assert.equal(note(), 'Type a command after the slash.')
    assert.equal(field().value, '/')
    assert.equal(drawer(), null, 'the drawer stays shut over what the box says')
  } finally {
    await act(async () => root.unmount())
  }
})

test('the pointer highlights a row and a click takes it, with the caret left in the box', async () => {
  localStorage.clear()
  const { api } = backend()
  const root = await mount(api)
  try {
    await type('/')
    const rows = drawer().querySelectorAll('.rk-drawer-row')
    await act(async () => rows[2].dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true })))
    assert.equal(highlighted(), '/queue')
    const down = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true })
    await act(async () => rows[6].dispatchEvent(down))
    assert.ok(down.defaultPrevented, 'pressing a row never takes the caret out of the box')
    await act(async () => rows[6].click())
    assert.equal(field().value, '/tidy ')
    assert.equal(drawer(), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('a skill is listed to find and runs in Hermes: nothing goes to the chat from here', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const opened = []
  const root = await mount(api, { canOpenChat: true, onOpen: async options => void opened.push(options) })
  try {
    await type('/plan fix the gate')
    assert.equal(drawer(), null, 'a command with words has no drawer')
    await press('Enter')
    const [run] = commands(posts)
    assert.equal(run.body.text, '/plan fix the gate')
    await answer(run, { status: 'ran', kind: 'hermes', command: '/plan' })
    assert.equal(field().value, '/plan fix the gate', 'the box keeps it')
    assert.equal(card().dataset.kind, 'hermes')
    assert.deepEqual(messages(posts), [], 'never sent as words')
    await act(async () => card().querySelector('[data-act="open-in-hermes"]').click())
    assert.equal(opened[0].draft, '/plan fix the gate')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a command that runs only in Hermes keeps the box and opens the chat there with it', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const opened = []
  const root = await mount(api, { canOpenChat: true, onOpen: async options => void opened.push(options) })
  try {
    await type('/new')
    await press('Enter')
    await answer(commands(posts)[0], { status: 'ran', kind: 'hermes', command: '/new' })
    assert.equal(field().value, '/new', 'nothing ran: the command stays')
    assert.equal(drawer(), null, 'the drawer stays shut over the answer until the box changes')
    assert.equal(card().dataset.kind, 'hermes')
    assert.equal(card().querySelector('.rk-command-text').textContent, 'Runs in Hermes.')
    await act(async () => card().querySelector('[data-act="open-in-hermes"]').click())
    assert.equal(opened.length, 1)
    assert.equal(opened[0].draft, '/new')
    assert.equal(opened[0].taskId, 't_1')
    assert.equal(opened[0].expect, 'c1', 'only the chat the command was typed for opens')
    // The offer is for the box exactly as it was sent: a space added drops it too (S10).
    await type('/new ')
    assert.equal(card(), null, 'a space is a change')
    await type('/ne')
    assert.ok(drawer(), 'an edit opens it again')

    await type('/export')
    await press('Enter')
    await answer(commands(posts)[1], { status: 'ran', kind: 'hermes', command: '/export', text: '`/export` is now `/backup export`.' })
    assert.equal(card().querySelector('.rk-command-text').textContent, '`/export` is now `/backup export`.', "Hermes' own notice")

    // An offer is for the words it was made for (S10).
    await type('/branch first')
    await press('Enter')
    await answer(commands(posts)[2], { status: 'ran', kind: 'hermes', command: '/branch' })
    assert.equal(card().dataset.kind, 'hermes')
    await type('/branch second')
    assert.equal(card(), null, 'an edit drops it, so Open never carries the old words')
    await press('Enter')
    await answer(commands(posts)[3], { status: 'ran', kind: 'hermes', command: '/branch' })
    await act(async () => card().querySelector('[data-act="open-in-hermes"]').click())
    assert.equal(opened.at(-1).draft, '/branch second')
  } finally {
    await act(async () => root.unmount())
  }
})

test("an unknown name, Hermes' refusal and a lost answer keep the box and the key until the box settles", async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const root = await mount(api)
  try {
    await type('/nope')
    await press('Enter')
    await answer(commands(posts)[0], { status: 'ran', kind: 'unknown', command: '/nope' })
    assert.equal(note(), 'Unknown command: /nope (use /help)')
    assert.equal(field().value, '/nope')

    await type('/title Fence job')
    await press('Enter')
    const first = commands(posts)[1]
    await act(async () => first.reject(new Error('network down')))
    assert.equal(note(), "Hermes didn't answer. It may have run.")
    assert.equal(field().value, '/title Fence job')
    await press('Enter')
    const again = commands(posts)[2]
    assert.equal(again.body.key, first.body.key, 'the same words go under the same key')
    await answer(again, { status: 'refused', reason: 'failed', message: 'Title too long' })
    assert.equal(note(), 'Title too long')
    await press('Enter')
    assert.equal(commands(posts)[3].body.key, first.body.key, 'a refusal settles nothing: the box still holds the same command, under the same key')
    await answer(commands(posts)[3], { status: 'refused', reason: 'unavailable' })
    assert.equal(note(), "Couldn't reach Hermes. Nothing ran.")
    await press('Enter')
    assert.equal(commands(posts)[4].body.key, first.body.key, 'nor does Hermes being out of reach after a lost answer (S3)')
    await answer(commands(posts)[4], { status: 'ran', kind: 'output', command: '/title', text: 'Session title set: Fence job' })
    assert.equal(field().value, '', 'settled: the box empties')
    await type('/title Fence job')
    await press('Enter')
    assert.notEqual(commands(posts)[5].body.key, first.body.key, 'the same words once settled are a new command')
  } finally {
    await act(async () => root.unmount())
  }
})

test("the popup's own commands: /queue and /steer go in as the box's own message, /stop is the box's Stop, /help lists", async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const stops = []
  const footer = createElement('div', { className: 'rk-agent-actions' }, createElement(product.StopControl, { busy: false, onStop: options => new Promise(resolve => stops.push({ options, resolve })) }))
  const root = await mount(api, { footer })
  try {
    await run('/q then blue')
    const queuing = commands(posts)[0]
    assert.equal(queuing.body.text, '/q then blue')
    assert.deepEqual(messages(posts), [], 'nothing goes in before the route says what the command is')
    await answer(queuing, { status: 'ran', kind: 'popup', command: '/queue', run: 'queue', words: 'then blue' })
    const [first] = messages(posts)
    assert.deepEqual(first.body, { key: queuing.body.key, text: 'then blue', chat: 'c1' }, "the words go in as the box's own message, under the command's key, for the chat it was typed in")
    assert.equal(field().value, '')
    assert.deepEqual(await queued(), ['then blue'], 'the words, never the command')
    await answer(first, { status: 'sent', message: { id: 'm2', key: queuing.body.key, text: 'then blue', state: 'queued', can: ['steer', 'remove'] } })
    assert.deepEqual(posts.filter(post => post.path.includes('/chat/messages/m2')), [], 'a queued message is never steered')

    await run('/steer')
    await answer(commands(posts)[1], { status: 'ran', kind: 'popup', command: '/steer', run: 'steer', words: '' })
    assert.equal(note(), 'Type a message after /steer.')
    assert.equal(field().value, '/steer ', 'the box keeps what was typed')

    await run('/steer then the gate')
    const steering = commands(posts)[2]
    assert.notEqual(steering.body.key, commands(posts)[1].body.key, 'other words are another command')
    await answer(steering, { status: 'ran', kind: 'popup', command: '/steer', run: 'steer', words: 'then the gate' })
    const second = messages(posts)[1]
    assert.deepEqual(second.body, { key: steering.body.key, text: 'then the gate', chat: 'c1' })
    await answer(second, { status: 'sent', message: { id: 'm3', key: steering.body.key, text: 'then the gate', state: 'queued', can: ['steer', 'remove'] } })
    const into = posts.filter(post => post.path.includes('/chat/messages/m3'))
    assert.equal(into.length, 1, 'the message is steered once, into the running turn')
    assert.equal(into[0].body.turn, 'turn-1')
    await answer(into[0], { status: 'steered' })

    await run('/stop')
    const stopping = commands(posts)[3]
    await answer(stopping, popupStop)
    assert.equal(stops.length, 1)
    assert.deepEqual(stops[0].options, { conversation: 'c1' }, "the board's Stop, for the chat the command named")
    assert.equal(field().value.trim(), '/stop', 'kept until the board says it stopped')
    await act(async () => stops[0].resolve('stopping'))
    assert.equal(field().value.trim(), '/stop', 'still stopping is not stopped (S6)')
    await press('Enter')
    assert.equal(commands(posts)[4].body.key, stopping.body.key, 'asked again under the same key')
    await answer(commands(posts)[4], popupStop)
    await act(async () => stops[1].resolve(null))
    assert.equal(field().value.trim(), '/stop', 'a stop that did not happen keeps it')
    await press('Enter')
    await answer(commands(posts)[5], popupStop)
    await type('and the gate')
    await act(async () => stops[2].resolve('stopped'))
    assert.equal(field().value, 'and the gate', 'words typed while it stopped are never emptied')
    await type('/stop ')
    await press('Enter')
    assert.equal(commands(posts)[6].body.key, stopping.body.key, 'nothing settled the command: the same key')
    await answer(commands(posts)[6], popupStop)
    await act(async () => stops[3].resolve('stopped'))
    assert.equal(field().value, '', 'stopped: the box empties')
    await act(async () => round().click())
    assert.equal(stops[4].options, undefined, "the round button's Stop names no chat, as before")
    await act(async () => stops[4].resolve('already_stopped'))

    await run('/help')
    await answer(commands(posts)[7], { status: 'ran', kind: 'popup', command: '/help', run: 'help', words: '', menu: MENU })
    assert.match(card().querySelector('.rk-command-text').textContent, /^Session:\n {2}\/title {13}Set a title/)
    assert.match(card().querySelector('.rk-command-text').textContent, /2 skill commands available\.$/)

    // No pills in this box: /model runs in Hermes.
    await run('/model')
    await answer(commands(posts)[8], { status: 'ran', kind: 'popup', command: '/model', run: 'pills', words: '' })
    assert.equal(card().dataset.kind, 'hermes')
    assert.equal(field().value, '/model')
  } finally {
    await act(async () => root.unmount())
  }
})

test("/stop is the board's own Stop for the chat it named: only a stop the board confirms empties the box (S2, S6)", async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const acts = []
  const row = { task_id: 't_1', status: 'active', expected: { id: 'r1' } }
  const agent = product.agentState(row)
  const task = { id: 'c1', column: agent.column, source: { id: 'r1', title: 'Paint', rules: [] }, agent: { ...agent, row } }
  const delegation = { pickup: true, data: { status: 'ok' }, act: (action, _, options) => new Promise(resolve => acts.push({ action, options, resolve })) }
  const editor = { pending: {}, unsure: false, announce: () => {}, refreshBoard: async () => {} }
  const root = await mount(api, { footer: createElement(product.AgentActions, { card: task, delegation, editor }) })
  try {
    assert.equal(round().dataset.kind, 'stop', "the board's Stop is the round button")
    await run('/stop')
    const first = commands(posts)[0]
    await answer(first, popupStop)
    assert.deepEqual(acts.map(({ action, options }) => [action, options]), [['stop', { conversation: 'c1' }]])
    await act(async () => acts[0].resolve(product.stopOutcome({ status: 'ok', outcome: 'stopping' })))
    assert.equal(field().value.trim(), '/stop', 'Hermes is still clearing the chat: not stopped yet')

    // The task's chat was replaced after the route answered: the board refuses and stops nothing.
    await press('Enter')
    await answer(commands(posts)[1], popupStop)
    assert.deepEqual(acts[1].options, { conversation: 'c1' })
    await act(async () => acts[1].resolve(product.stopOutcome({ status: 'refused', reason: 'moved', outcome: 'moved' })))
    assert.equal(field().value.trim(), '/stop')
    assert.equal(document.querySelector('.rk-agent-why[role="alert"]').textContent, 'This task has a different chat now. Nothing was stopped.')

    await press('Enter')
    await answer(commands(posts)[2], popupStop)
    await act(async () => acts[2].resolve(product.stopOutcome({ status: 'ok', outcome: 'stopped' })))
    assert.equal(field().value, '', 'stopped: the box empties')
    assert.deepEqual(new Set(commands(posts).map(post => post.body.key)), new Set([first.body.key]), 'one command, asked again under its key')

    await act(async () => round().click())
    assert.deepEqual(acts[3].options, {}, "the round button's Stop names no chat, as before")
    await act(async () => acts[3].resolve(product.stopOutcome({ status: 'ok', outcome: 'already_stopped' })))
  } finally {
    await act(async () => root.unmount())
  }
})

test('a command keeps its key until the box it was sent from settles, also in a popup closed and opened again (S3)', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  let root = await mount(api)
  try {
    await type('/title Fence job')
    await press('Enter')
    const first = commands(posts)[0]
    await act(async () => root.unmount())
    // Hermes answers once the popup has closed: nothing settled the box it kept.
    await answer(first, { status: 'ran', kind: 'output', command: '/title', text: 'Session title set: Fence job' })
    root = await mount(api)
    assert.equal(field().value, '/title Fence job', 'the command is still in the box')
    await press('Enter')
    const again = commands(posts)[1]
    assert.equal(again.body.key, first.body.key, "the same key: the route answers from Hermes' receipt, never renames twice")
    await answer(again, { status: 'ran', kind: 'output', command: '/title', text: 'Session title set: Fence job' })
    assert.equal(field().value, '')
    await act(async () => root.unmount())
    root = await mount(api)
    assert.equal(field().value, '', 'settled for good: the popup opened again has an empty box')

    await type('/title Fence job')
    await press('Enter')
    const later = commands(posts)[2]
    assert.notEqual(later.body.key, first.body.key, 'the same words once settled are a new command')
    await act(async () => later.reject(new Error('network down')))
    await type('/title Gate job')
    await press('Enter')
    assert.notEqual(commands(posts)[3].body.key, later.body.key, 'other words are another command')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a /steer whose message got no answer is steered once, by the read that lists it, into the turn it was typed in (S11)', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  let root = await mount(api)
  const into = () => posts.filter(post => post.path.includes('/chat/messages/m3'))
  try {
    await run('/steer then the gate')
    const steering = commands(posts)[0]
    await answer(steering, { status: 'ran', kind: 'popup', command: '/steer', run: 'steer', words: 'then the gate' })
    const [sending] = messages(posts)
    assert.equal(sending.body.key, steering.body.key)
    await act(async () => root.unmount())
    // Hermes had it, and the turn moved on: the popup opened again reads it waiting by its key.
    const waiting = { id: 'm3', key: steering.body.key, text: 'then the gate', state: 'queued', can: ['steer', 'remove'] }
    api.queue = [waiting]
    api.turn = 'turn-2'
    root = await mount(api)
    await act(async () => {})
    assert.equal(into().length, 1, 'the read finishes the steer')
    assert.equal(into()[0].body.action, 'steer')
    assert.equal(into()[0].body.turn, 'turn-1', 'into the turn shown when /steer was sent, never the one after')
    // The closed popup's answer comes late: it steers nothing more.
    await answer(sending, { status: 'sent', message: waiting })
    await answer(into()[0], { status: 'refused', reason: 'not_now', message: { ...waiting, turn: 'turn-2' } })
    await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
    await act(async () => {})
    assert.equal(into().length, 1, 'steered once, never again')
    assert.deepEqual(commands(posts).length, 1, 'and the command never ran again')
  } finally {
    api.queue = []
    await act(async () => root.unmount())
  }
})

test("Steer from the box never takes a command, and an edit never saves one as a waiting message (S5)", async () => {
  localStorage.clear()
  const { api, posts } = backend({ queue: [editable('a1', 'first')] })
  const root = await mount(api)
  try {
    await type('and the gate')
    assert.ok(steerButton())
    for (const typed of ['/stop', '/queue then blue', '/steer now', '/plan x']) {
      await type(typed)
      assert.equal(steerButton(), null, `no Steer for ${typed}`)
    }
    await type('/etc/hosts is broken')
    assert.ok(steerButton(), 'a path is words')

    await type('')
    await press('ArrowUp')
    assert.equal(field().value, 'first', 'the waiting message is open in the box')
    await type('/stop')
    assert.equal(drawer(), null)
    await press('Enter')
    assert.deepEqual(posts, [], 'nothing saved, nothing stopped')
    assert.equal(note(), "A waiting message can't become a command.")
    assert.equal(field().value, '/stop', 'the words stay')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a task whose chat was replaced runs nothing from the popup (S2)', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const root = await mount(api)
  try {
    await type('/title Fence job')
    await press('Enter')
    await answer(commands(posts)[0], { status: 'refused', reason: 'moved' })
    assert.equal(note(), 'This task has a different chat now. Nothing ran.')
    assert.equal(field().value, '/title Fence job')
  } finally {
    await act(async () => root.unmount())
  }
})

test('Enter on a name Hermes knows sends it as typed, never a longer row the drawer shows (S9)', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const menu = {
    ...MENU,
    commands: [...MENU.commands, { name: 'context', about: 'Show detailed context window view', aliases: ['ctx'], run: 'output', takes: false, category: 'Info' }],
    skills: [...MENU.skills, { name: 'model-audit', about: 'Audit models', usage: 9, origin: 'user' }, { name: 'ctx-check', about: 'Check context', usage: 1, origin: 'user' }],
    known: ['context', 'ctx', 'ctx-check', 'help', 'model', 'model-audit', 'new', 'plan', 'queue', 'q', 's', 'status', 'steer', 'stop', 'tidy', 'title']
  }
  const get = api.get
  api.get = async path => (path.includes('/chat/commands?') ? { status: 'resolved', menu } : get(path))
  const root = await mount(api)
  try {
    await type('/model')
    assert.deepEqual(shown(), ['[Skills]', '/model-audit'])
    await press('Enter')
    assert.equal(commands(posts)[0]?.body.text, '/model', 'Enter ran /model, the pick was not taken')
    await answer(commands(posts)[0], { status: 'ran', kind: 'hermes', command: '/model' })
    await type('/mod')
    await press('Enter')
    assert.equal(field().value, '/model-audit ', 'a part of a name still completes')
    // An alias typed whole takes its command, never a longer skill the alias starts.
    await type('/ctx')
    assert.deepEqual(shown(), ['[Commands]', '/context', '[Skills]', '/ctx-check'])
    await press('Enter')
    assert.equal(field().value, '/context ')
    await type('/ctx')
    await press('ArrowDown')
    await press('Enter')
    assert.equal(field().value, '/ctx-check ', 'an arrowed row still wins')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a path is words: no drawer, and it goes to the chat as a message', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const root = await mount(api)
  try {
    await type('/etc/hosts is broken')
    assert.equal(drawer(), null)
    await press('Enter')
    assert.deepEqual(commands(posts), [])
    assert.equal(messages(posts)[0].body.text, '/etc/hosts is broken')
  } finally {
    await act(async () => root.unmount())
  }
})

test('adding a file cancels the offer to open a text-only command in Hermes', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const root = await mount(api, { canOpenChat: true, onOpen: async () => {} })
  try {
    await type('/branch plan')
    await press('Enter')
    await answer(commands(posts)[0], { status: 'ran', kind: 'hermes', command: '/branch' })
    assert.ok(card())
    const input = document.querySelector('.rk-say .rk-attach-input[data-pick="files"]')
    Object.defineProperty(input, 'files', { value: [new window.File(['draft'], 'plan.md')] })
    await act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })))
    assert.ok(!card())
    assert.equal(field().value, '/branch plan')
    assert.equal(posts.length, 1)
  } finally {
    await act(async () => root.unmount())
  }
})

test('checking status cannot replace an unanswered rename receipt', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  let root = await mount(api)
  try {
    await run('/title\u0085Blue shed')
    const first = commands(posts)[0]
    await act(async () => first.reject(new Error('lost reply')))
    await run('/status')
    await answer(commands(posts)[1], { status: 'ran', kind: 'output', command: '/status', text: 'Ready' })
    await act(async () => root.unmount())
    root = await mount(api)
    await run('/title\u0085Blue shed')
    assert.equal(commands(posts)[2].body.key, first.body.key)
  } finally {
    await act(async () => root.unmount())
  }
})

test('a confirmed stop settles its own saved draft after the task closes the box', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  let finish
  const footer = createElement('div', { className: 'rk-agent-actions' }, createElement(product.StopControl, { busy: false, onStop: () => new Promise(resolve => { finish = resolve }) }))
  const root = await mount(api, { footer })
  await run('/stop')
  await answer(commands(posts)[0], popupStop)
  await act(async () => root.unmount())
  const reopened = await mount(api)
  await act(async () => finish('stopped'))
  try {
    assert.equal(field().value, '')
    assert.ok(!JSON.stringify(localStorage).includes(commands(posts)[0].body.key))
  } finally {
    await act(async () => reopened.unmount())
  }
})

test('a delayed status does not erase a newer saved draft with files', async () => {
  localStorage.clear()
  const { api, posts } = backend()
  const root = await mount(api)
  try {
    await run('/status')
    const key = 'rk-task-draft:owner:link:current:say'
    const saved = { ...JSON.parse(localStorage.getItem(key)), text: 'new', files: [{ id: 'file', kind: 'file', name: 'plan.md' }] }
    localStorage.setItem(key, JSON.stringify(saved))
    await answer(commands(posts)[0], { status: 'ran', kind: 'output', command: '/status', text: 'Ready' })
    assert.deepEqual(JSON.parse(localStorage.getItem(key)), saved)
  } finally {
    await act(async () => root.unmount())
  }
})
