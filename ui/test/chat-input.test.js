// Dictation and `@` references in the task popup's box (ticket 10). Mounted TaskConversation over
// a fake backend. The microphone is a stand-in that records one made-up chunk: no test opens a
// real one, and Hermes' transcription and file list are the backend's answers.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement } from 'react'

import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'http://localhost/', pretendToBeVisual: true })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.Blob = dom.window.Blob
globalThis.FileReader = dom.window.FileReader
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame

const notes = []
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } }, notify: note => notes.push(note), request: async () => ({}) }

// Only the standard media API may request access, even when a private bridge exists.
const mic = { refuse: null, asked: [], tracks: [], recorders: [], checks: 0 }
Object.defineProperty(window, 'hermesDesktop', {
  get() {
    mic.checks += 1
    throw new Error('Private Desktop bridge accessed')
  }
})
Object.defineProperty(globalThis.navigator, 'mediaDevices', {
  configurable: true,
  value: {
    getUserMedia: async constraints => {
      mic.asked.push(constraints)
      if (mic.refuse) throw Object.assign(new Error('refused'), { name: mic.refuse })
      const track = { live: true, stop: () => (track.live = false) }
      mic.tracks.push(track)
      return { getTracks: () => [track] }
    }
  }
})
globalThis.MediaRecorder = class {
  static isTypeSupported = type => type === 'audio/webm;codecs=opus'
  constructor(stream, options) {
    this.mimeType = options?.mimeType ?? ''
    this.state = 'inactive'
    mic.recorders.push(this)
  }
  start() {
    this.state = 'recording'
  }
  stop() {
    this.state = 'inactive'
    this.ondataavailable?.({ data: new Blob(['made-up audio'], { type: this.mimeType }) })
    this.onstop?.()
  }
}

const { createRoot } = await import('react-dom/client')
const product = await loadPlugin(
  `export { TaskConversation } from './src/task-link/TaskPanel.jsx'`,
  `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => <span data-spinner="" />
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
export const GHOST_ICON_BTN = ''
`
)

const working = () => ({
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'active', host_status: 'running',
  actions: ['say'], comments: [], attempts: [], occurrence_ids: []
})

/** Reads answer at once; posts answer when the test says. lists: Hermes' rows by the word asked
 *  (an Error: the ask fails; a promise: the rows once it settles). state.voice: what Hermes says of the profile's speech to text;
 *  state.chat: the chat the task holds (its id), state.queue and state.running: the chat read's. */
function backend(lists = {}, state = {}) {
  const posts = []
  const words = []
  const voices = []
  Object.assign(state, { voice: 'ready', chat: 's1', queue: [], running: false, ...state })
  const api = {
    get: async path => {
      if (path.includes('/chat/mentions?')) {
        const word = new URLSearchParams(path.split('?')[1]).get('word')
        words.push(word)
        const listed = await lists[word]
        if (listed instanceof Error) throw listed
        return { status: 'resolved', items: listed ?? [] }
      }
      if (path.startsWith('/chat/voice?')) {
        voices.push(path)
        return { status: state.voice }
      }
      if (path.includes('/chat/model?')) return { status: 'refused', reason: 'gone' }
      if (path.includes('/chat?')) {
        return { status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat: { id: state.chat, conversation: state.chat, session: state.chat, running: state.running, turn: state.running ? 'a1:1' : null, queued: state.queue.length, queue: state.queue, truncated: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }] } }
      }
      return path === '/attention' || path === '/occurrences' ? { status: 'ok', tasks: [] } : working()
    },
    post: (path, body) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject }))
  }
  return { api, posts, words, voices, state }
}

const settle = async () => {
  for (let i = 0; i < 6; i++) await act(() => new Promise(resolve => setTimeout(resolve, 0)))
}
/** Past the list's wait after a key (60 ms), and its answer. */
const listed = async () => {
  await act(() => new Promise(resolve => setTimeout(resolve, 90)))
  await settle()
}

async function mount(api) {
  localStorage.clear()
  notes.length = 0
  Object.assign(mic, { refuse: null, asked: [], tracks: [], recorders: [], checks: 0 })
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  const conversation = createElement(product.TaskConversation, { api, dest, onClose: () => {}, title: 'Paint the fence' })
  await act(async () => root.render(createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) }, conversation)))
  await settle()
  return { unmount: () => act(async () => root.unmount()) }
}

const field = () => document.querySelector('.rk-say .rk-composer-field')
const list = () => document.querySelector('.rk-say [role="listbox"]')
const rows = () => [...(list()?.querySelectorAll('[role="option"]') ?? [])]
const names = () => rows().map(row => row.querySelector('.rk-mention-name').textContent)
const highlighted = () => rows().findIndex(row => row.hasAttribute('data-highlighted'))
const micButton = () => document.querySelector('.rk-say .rk-mic')
const strip = () => document.querySelector('.rk-say .rk-voice')
async function type(text) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field(), text)
    field().dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
async function key(name, extra = {}) {
  const event = new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra })
  await act(async () => field().dispatchEvent(event))
  await settle()
  return event
}
async function press(target) {
  await act(async () => target.click())
  await settle()
}

// Rows as Hermes lists them (tui_gateway/methods_complete.py): a folder's path ends in `/`.
const NOTES = { text: '@file:notes.md', display: 'notes.md', meta: '' }
const DOCS = { text: '@folder:docs/', display: 'docs/', meta: 'dir' }
const PLAN = { text: '@file:docs/plan.md', display: 'plan.md', meta: '' }

// -- `@` references --------------------------------------------------------------------------

test("typing `@` lists Hermes' references; Up and Down go round; Enter puts one in and sends nothing", async () => {
  const { api, posts, words } = backend({ '@': [NOTES, DOCS], '@no': [NOTES] })
  const shown = await mount(api)
  try {
    assert.equal(field().getAttribute('aria-autocomplete'), 'list')
    await type('read @')
    assert.ok(list(), 'the list opens at once')
    await listed()
    assert.deepEqual(words, ['@'])
    assert.deepEqual(names(), ['notes.md', 'docs/'])
    assert.equal(rows()[1].dataset.kind, 'folder')
    assert.equal(field().getAttribute('aria-controls'), list().id)
    assert.equal(field().getAttribute('aria-activedescendant'), rows()[0].id)
    await key('ArrowDown')
    assert.equal(highlighted(), 1)
    await key('ArrowDown')
    assert.equal(highlighted(), 0, 'round the list')
    await key('ArrowUp')
    assert.equal(highlighted(), 1)
    await type('read @no')
    await listed()
    assert.deepEqual(words, ['@', '@no'])
    assert.deepEqual(names(), ['notes.md'])
    const enter = await key('Enter')
    assert.ok(enter.defaultPrevented)
    assert.equal(field().value, 'read @file:notes.md ')
    assert.equal(field().selectionStart, field().value.length, 'the caret after the space')
    assert.equal(list(), null)
    assert.equal(posts.length, 0, 'Enter took the row, it sent nothing')
    await type('read @no')
    await settle()
    assert.deepEqual(words, ['@', '@no'], 'a word is asked once while the popup is open')
  } finally {
    await shown.unmount()
  }
})

test('a click puts the row in; Escape closes the list and keeps the box, and the next Enter sends', async () => {
  const { api, posts } = backend({ '@': [NOTES, DOCS] })
  const shown = await mount(api)
  try {
    await type('@')
    await listed()
    await press(rows()[0])
    assert.equal(field().value, '@file:notes.md ')
    await type('see @')
    await listed()
    const section = document.querySelector('.rk-say')
    assert.ok(section.hasAttribute('data-rk-keeps-escape'), 'the popup passes Escape to the open list')
    const escape = await key('Escape')
    assert.ok(escape.defaultPrevented)
    assert.equal(list(), null)
    assert.equal(field().value, 'see @')
    assert.equal(section.hasAttribute('data-rk-keeps-escape'), false, 'the next Escape is the popup’s')
    await key('Enter')
    assert.equal(posts.length, 1)
    assert.equal(posts[0].body.text, 'see @')
  } finally {
    await shown.unmount()
  }
})

test('a word Escape closed opens again once it is gone and typed anew', async () => {
  const { api } = backend({ '@': [NOTES, DOCS] })
  const shown = await mount(api)
  try {
    await type('@')
    await listed()
    await key('Escape')
    assert.equal(list(), null)
    await type('@')
    assert.equal(list(), null, 'the same word, never left: still closed')
    await type('')
    await type('@')
    await listed()
    assert.ok(list(), 'cleared and typed again: the list is back')
    assert.deepEqual(names(), ['notes.md', 'docs/'])
  } finally {
    await shown.unmount()
  }
})

test('Tab goes into a folder and lists it; Backspace at the end goes back up', async () => {
  const { api, words } = backend({ '@': [DOCS, NOTES], '@docs/': [PLAN] })
  const shown = await mount(api)
  try {
    await type('@')
    await listed()
    await key('Tab')
    assert.equal(field().value, '@docs/')
    assert.ok(list(), 'the list stays open')
    await listed()
    assert.deepEqual(words, ['@', '@docs/'])
    assert.deepEqual(names(), ['docs/plan.md'])
    const back = await key('Backspace')
    assert.ok(back.defaultPrevented)
    assert.equal(field().value, '@')
    await listed()
    assert.deepEqual(names(), ['docs/', 'notes.md'])
  } finally {
    await shown.unmount()
  }
})

test("no rows from Hermes, or no answer, shows the kinds to start from; a scope's list says its kind", async () => {
  const { api } = backend({ '@fi': new Error('offline'), '@file:': [] })
  const shown = await mount(api)
  try {
    await type('@fi')
    await listed()
    assert.deepEqual(names(), ['@file:'])
    await key('Enter')
    assert.equal(field().value, '@file:', 'a kind stays open for the path')
    await listed()
    assert.equal(list().querySelector('.rk-mentions-group').textContent, 'Files')
    await type('@zz')
    await listed()
    assert.match(list().textContent, /No matches\..*@file:.*@folder:/)
  } finally {
    await shown.unmount()
  }
})

// -- Dictation -------------------------------------------------------------------------------

test("the mic records after a press, Stop sends the take to Hermes, and its words go after what is typed", async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await type('Paint it')
    assert.equal(micButton().getAttribute('aria-label'), 'Voice dictation')
    assert.equal(mic.asked.length, 0, 'no microphone until the press')
    await press(micButton())
    assert.equal(mic.checks, 0)
    assert.deepEqual(mic.asked, [{ audio: { echoCancellation: true, noiseSuppression: true } }])
    assert.equal(mic.recorders[0].mimeType, 'audio/webm;codecs=opus')
    assert.equal(micButton().getAttribute('aria-label'), 'Stop dictation')
    assert.equal(micButton().getAttribute('aria-pressed'), 'true')
    assert.equal(strip().getAttribute('role'), 'status')
    assert.match(strip().textContent, /Dictating0:00/)
    await press(micButton())
    assert.equal(mic.tracks[0].live, false, 'the microphone is closed once the take ends')
    assert.match(strip().textContent, /Transcribing/)
    assert.equal(micButton().disabled, true)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].path, '/chat/transcribe?profile=default')
    assert.deepEqual(Object.keys(posts[0].body), ['data_url', 'mime_type'])
    assert.match(posts[0].body.data_url, /^data:audio\/webm;codecs=opus;base64,/)
    assert.equal(posts[0].body.mime_type, 'audio/webm;codecs=opus')
    await act(async () => posts[0].resolve({ status: 'ok', transcript: ' and the gate too ' }))
    await settle()
    assert.equal(field().value, 'Paint it\nand the gate too')
    assert.equal(strip(), null)
    assert.equal(micButton().getAttribute('aria-label'), 'Voice dictation')
    assert.equal(notes.length, 0)
  } finally {
    await shown.unmount()
  }
})

test("silence, a refusal and no transcription each say the host's notice, and the box keeps its words", async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await type('kept')
    const take = async answer => {
      await press(micButton())
      await press(micButton())
      await act(async () => posts.at(-1).resolve(answer))
      await settle()
    }
    await take({ status: 'ok', transcript: '' })
    await take({ status: 'failed', message: 'Audio recording is empty' })
    await take({ status: 'unavailable' })
    assert.ok(micButton(), 'Hermes still says it can transcribe: the mic stays')
    assert.deepEqual(notes, [
      { kind: 'warning', title: 'No speech detected', message: 'Try recording again.' },
      { kind: 'error', title: 'Voice transcription failed', message: 'Audio recording is empty' },
      { kind: 'warning', title: 'Voice unavailable', message: 'Voice transcription is not available yet.' }
    ])
    assert.equal(field().value, 'kept')
  } finally {
    await shown.unmount()
  }
})

test("denied or missing microphone access records and sends nothing", async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    mic.refuse = 'NotAllowedError'
    await press(micButton())
    mic.refuse = 'NotFoundError'
    await press(micButton())
    assert.deepEqual(notes, [
      { kind: 'error', title: 'Voice recording failed', message: 'Microphone permission was denied.' },
      { kind: 'error', title: 'Voice recording failed', message: 'No microphone was found.' }
    ])
    assert.equal(mic.checks, 0)
    assert.equal(mic.recorders.length, 0)
    assert.equal(strip(), null)
    assert.equal(posts.length, 0)
  } finally {
    await shown.unmount()
  }
})

test('without a public microphone API there is no fallback to the private bridge', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  const devices = navigator.mediaDevices
  try {
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined })
    await press(micButton())
    assert.equal(mic.checks, 0)
    assert.equal(mic.recorders.length, 0)
    assert.equal(posts.length, 0)
    assert.equal(strip(), null)
    assert.equal(notes[0].message, 'This runtime does not support microphone recording.')
  } finally {
    Object.defineProperty(navigator, 'mediaDevices', { value: devices })
    await shown.unmount()
  }
})

test('Escape while recording drops the take, and closing the popup closes the microphone', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await type('as it was')
    await press(micButton())
    assert.ok(document.querySelector('.rk-say').hasAttribute('data-rk-keeps-escape'))
    const escape = await key('Escape')
    assert.ok(escape.defaultPrevented)
    assert.equal(mic.tracks[0].live, false)
    assert.equal(strip(), null)
    assert.equal(posts.length, 0, 'nothing is transcribed')
    assert.equal(field().value, 'as it was')
    await press(micButton())
    assert.equal(mic.tracks[1].live, true)
  } finally {
    await shown.unmount()
  }
  assert.equal(mic.tracks[1].live, false, 'the popup closed mid-take')
  assert.equal(notes.length, 0)
})

test('Escape cancels recording before closing the command list and keeps the attached draft', async () => {
  const { api, posts } = backend()
  const root = await mount(api)
  try {
    const input = document.querySelector('.rk-say .rk-attach-input[data-pick="files"]')
    Object.defineProperty(input, 'files', { value: [new window.File(['plan'], 'plan.md', { type: 'text/plain' })] })
    await act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })))
    await settle()
    await type('/')
    await press(micButton())
    const drawer = () => document.querySelector('.rk-say .rk-drawer')
    assert.ok(drawer())
    assert.ok(strip())
    await key('Escape')
    assert.equal(strip(), null)
    assert.equal(mic.tracks[0].live, false)
    assert.ok(drawer())
    await key('Escape')
    assert.equal(drawer(), null)
    assert.equal(field().value, '/')
    assert.equal(document.querySelector('.rk-say .rk-attachment-name').textContent, 'plan.md')
    assert.equal(posts.length, 0)
  } finally {
    await root.unmount()
  }
})

// -- Ticket 10 corrections: the take's and the list's lifecycles -------------------------------

const transcribes = posts => posts.filter(post => post.path.startsWith('/chat/transcribe'))
const sends = posts => posts.filter(post => post.path.includes('/chat/messages'))
/** Until a chat read (every 2 s while Hermes works) has landed again. */
const nextRead = async () => {
  await act(() => new Promise(resolve => setTimeout(resolve, 2300)))
  await settle()
}

test('Escape drops a take before it closes the @ list, and the list stays for the next Escape (S1)', async () => {
  const { api, posts } = backend({ '@': [NOTES, DOCS] })
  const shown = await mount(api)
  try {
    await type('see @')
    await listed()
    assert.ok(list())
    await press(micButton())
    assert.ok(strip(), 'recording')
    const first = await key('Escape')
    assert.ok(first.defaultPrevented)
    assert.equal(mic.tracks[0].live, false, 'the microphone is closed')
    assert.equal(strip(), null)
    assert.ok(list(), 'the list is still open: the first Escape was the take’s')
    assert.equal(field().value, 'see @')
    await key('Escape')
    assert.equal(list(), null)
    assert.equal(transcribes(posts).length, 0, 'nothing went to Hermes')
  } finally {
    await shown.unmount()
  }
})

test('Escape while Hermes transcribes drops the take, and its late words are left out (S1)', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await type('kept')
    await press(micButton())
    await press(micButton())
    assert.match(strip().textContent, /Transcribing/)
    assert.ok(document.querySelector('.rk-say').hasAttribute('data-rk-keeps-escape'))
    const escape = await key('Escape')
    assert.ok(escape.defaultPrevented)
    assert.equal(strip(), null)
    assert.equal(micButton().getAttribute('aria-label'), 'Voice dictation')
    await act(async () => posts[0].resolve({ status: 'ok', transcript: 'late words' }))
    await settle()
    assert.equal(field().value, 'kept')
    assert.equal(notes.length, 0)
  } finally {
    await shown.unmount()
  }
})

test("the mic shows only where Hermes can transcribe in the task's profile, asked again before the microphone opens (S2)", async () => {
  const off = backend({}, { voice: 'unavailable' })
  let shown = await mount(off.api)
  try {
    assert.deepEqual(off.voices, ['/chat/voice?profile=default'])
    assert.equal(micButton(), null, 'speech to text is off: no mic, as nothing could transcribe')
  } finally {
    await shown.unmount()
  }
  const { api, posts, voices, state } = backend()
  shown = await mount(api)
  try {
    assert.ok(micButton())
    state.voice = 'unavailable'
    await press(micButton())
    assert.equal(voices.length, 2, 'asked again at the press')
    assert.equal(mic.checks, 0, "the host's microphone check is never reached")
    assert.equal(mic.asked.length, 0)
    assert.equal(micButton(), null)
    assert.deepEqual(notes, [{ kind: 'warning', title: 'Voice unavailable', message: 'Voice transcription is not available yet.' }])
    assert.equal(posts.length, 0)
  } finally {
    await shown.unmount()
  }
})

test('a transcription Hermes cannot give asks again whether the mic should show (S2)', async () => {
  const { api, posts, voices, state } = backend()
  const shown = await mount(api)
  try {
    await press(micButton())
    await press(micButton())
    state.voice = 'unavailable'
    await act(async () => posts[0].resolve({ status: 'unavailable' }))
    await settle()
    assert.equal(voices.length, 3, 'at the mount, at the press, after the refusal')
    assert.equal(micButton(), null)
  } finally {
    await shown.unmount()
  }
})

test('late words never land in a draft that replaced the dictated one, nor in an edit (S4)', async () => {
  const waiting = { id: 'q1', key: null, text: 'Paint it blue', state: 'queued', can: ['edit', 'remove'] }
  const { api, posts } = backend({}, { queue: [waiting], running: true })
  const shown = await mount(api)
  try {
    // Sent while Hermes transcribed: the words were the sent draft's, never the next one's.
    await type('draft one')
    await press(micButton())
    await press(micButton())
    await key('Enter')
    assert.equal(sends(posts).length, 1)
    assert.equal(sends(posts)[0].body.text, 'draft one')
    assert.equal(strip(), null, 'the take went with its draft')
    await act(async () => transcribes(posts)[0].resolve({ status: 'ok', transcript: 'late words' }))
    await settle()
    assert.equal(field().value, '')
    assert.equal(sends(posts)[0].body.text, 'draft one', 'what was sent is as sent')
    // An edit opened while Hermes transcribed: its words stay the waiting message's.
    await type('mine')
    await press(micButton())
    await press(micButton())
    const edit = () => document.querySelector('.rk-say [data-act="edit"]')
    await press(document.querySelector('.rk-say .rk-queue-trigger'))
    await press(edit())
    assert.equal(field().value, 'Paint it blue')
    await act(async () => transcribes(posts)[1].resolve({ status: 'ok', transcript: 'late words' }))
    await settle()
    assert.equal(field().value, 'Paint it blue')
    await key('Escape')
    assert.equal(field().value, 'mine', 'the draft from before the edit, without the words')
    // Saving an edit while Hermes transcribes: the saved words stay as saved.
    await press(edit())
    await type('Paint it red')
    await press(micButton())
    await press(micButton())
    await key('Enter')
    const save = posts.find(post => post.body?.action === 'edit')
    assert.equal(save.body.text, 'Paint it red')
    await act(async () => transcribes(posts)[2].resolve({ status: 'ok', transcript: 'late words' }))
    await settle()
    assert.equal(field().value, 'Paint it red')
    assert.equal(notes.length, 0)
  } finally {
    await shown.unmount()
  }
})

test('a take dropped or closed while it is encoded sends nothing (S5)', async () => {
  const reads = []
  const Real = globalThis.FileReader
  globalThis.FileReader = class {
    readAsDataURL() {
      reads.push(this)
    }
  }
  const done = reader => {
    reader.result = 'data:audio/webm;base64,AAAA'
    reader.onload()
  }
  const { api, posts } = backend()
  let shown = await mount(api)
  try {
    await press(micButton())
    await press(micButton())
    assert.equal(reads.length, 1, 'being encoded')
    await key('Escape')
    await act(async () => done(reads[0]))
    await settle()
    assert.equal(posts.length, 0, 'dropped mid-encoding: nothing is sent')
    await press(micButton())
    await press(micButton())
    assert.equal(reads.length, 2)
    await shown.unmount()
    shown = null
    await act(async () => done(reads[1]))
    await settle()
    assert.equal(posts.length, 0, 'closed mid-encoding: nothing is sent')
    assert.equal(mic.tracks.every(track => !track.live), true)
  } finally {
    globalThis.FileReader = Real
    await shown?.unmount()
  }
})

const later = () => {
  let resolve
  const promise = new Promise(done => (resolve = done))
  return { promise, resolve }
}

test('Enter, Tab and a click never take the rows of a word still being looked up (S6)', async () => {
  const first = later()
  const next = later()
  const { api, posts } = backend({ '@': first.promise, '@no': next.promise })
  const shown = await mount(api)
  try {
    await type('@')
    await listed()
    const before = await key('Enter')
    assert.ok(before.defaultPrevented, 'nothing listed yet: Enter waits, and sends nothing')
    assert.equal(field().value, '@')
    await act(async () => first.resolve([NOTES, DOCS]))
    await listed()
    assert.deepEqual(names(), ['notes.md', 'docs/'])
    await type('@no')
    assert.equal(list().getAttribute('aria-busy'), 'true', 'the rows on screen are the last word’s')
    await key('ArrowDown')
    for (const name of ['Enter', 'Tab']) {
      const pressed = await key(name)
      assert.ok(pressed.defaultPrevented, name)
      assert.equal(field().value, '@no', name)
    }
    await press(rows()[1])
    assert.equal(field().value, '@no', 'a click on a row of the last word takes nothing')
    assert.equal(posts.length, 0)
    await act(async () => next.resolve([NOTES]))
    await listed()
    assert.equal(list().hasAttribute('aria-busy'), false)
    assert.deepEqual(names(), ['notes.md'])
    await key('Enter')
    assert.equal(field().value, '@file:notes.md ')
  } finally {
    await shown.unmount()
  }
})

test("a chat that replaced the task's chat drops the take and asks for references again; the same chat's reads change nothing (S7)", async () => {
  const { api, posts, words, state } = backend({ '@no': [NOTES] }, { running: true })
  const shown = await mount(api)
  try {
    await type('kept @no')
    await listed()
    await key('Escape')
    await press(micButton())
    await press(micButton())
    await nextRead()
    assert.match(strip()?.textContent ?? '', /Transcribing/, 'a read of the same chat leaves the take alone')
    state.chat = 's2'
    await nextRead()
    assert.equal(strip(), null, 'another chat: the take is dropped')
    await act(async () => transcribes(posts)[0].resolve({ status: 'ok', transcript: 'late words' }))
    await settle()
    assert.equal(field().value, 'kept @no', 'the draft stays, without the words')
    await type('kept ')
    await type('kept @no')
    await listed()
    assert.deepEqual(words, ['@no', '@no'], "the new chat's folder is asked, not the old answer kept")
  } finally {
    await shown.unmount()
  }
})

test("Tab into a folder named with a space keeps completing inside a quote, down to a file in it (S8)", async () => {
  const TRIP = { text: '@folder:Trip Plans/', display: 'Trip Plans/', meta: 'dir' }
  const DAY = { text: '@file:Trip Plans/day one.md', display: 'day one.md', meta: '' }
  const { api, words } = backend({ '@': [TRIP, NOTES], '@Trip Plans/': [DAY], '@Trip Plans/da': [DAY] })
  const shown = await mount(api)
  try {
    await type('read @')
    await listed()
    await key('Tab')
    assert.equal(field().value, 'read @`Trip Plans/')
    assert.ok(list(), 'the list stays open inside the quote')
    await listed()
    assert.deepEqual(words, ['@', '@Trip Plans/'])
    assert.deepEqual(names(), ['Trip Plans/day one.md'])
    await type('read @`Trip Plans/da')
    await listed()
    assert.deepEqual(words.at(-1), '@Trip Plans/da')
    await key('Enter')
    assert.equal(field().value, 'read @file:`Trip Plans/day one.md` ')
    assert.equal(list(), null)
    await type('read @`Trip Plans/')
    const back = await key('Backspace')
    assert.ok(back.defaultPrevented)
    assert.equal(field().value, 'read @')
  } finally {
    await shown.unmount()
  }
})

test('submitting a slash command cancels a pending transcript even when the command keeps its draft', async () => {
  const { api, posts } = backend()
  const shown = await mount(api)
  try {
    await type('/branch plan')
    await press(micButton())
    await press(micButton())
    await key('Enter')
    const command = posts.find(post => post.path.includes('/chat/commands?'))
    assert.equal(command.body.text, '/branch plan')
    assert.equal(strip(), null)
    await act(async () => command.resolve({ status: 'ran', kind: 'hermes', command: '/branch' }))
    await act(async () => transcribes(posts)[0].resolve({ status: 'ok', transcript: 'late words' }))
    await settle()
    assert.equal(field().value, '/branch plan')
    assert.equal(sends(posts).length, 0)
  } finally {
    await shown.unmount()
  }
})

test("a chat that replaced the task's chat never shows the old chat's rows while its own are looked up (S7, round 2)", async () => {
  const next = later()
  let asks = 0
  const lists = {
    get '@no'() {
      return asks++ === 0 ? [NOTES] : next.promise
    }
  }
  const { api, words, state } = backend(lists, { running: true })
  const shown = await mount(api)
  try {
    await type('kept @no')
    await listed()
    assert.deepEqual(names(), ['notes.md'])
    state.chat = 's2'
    await nextRead()
    await listed()
    assert.deepEqual(words, ['@no', '@no'], "the new chat's folder is asked")
    assert.ok(list(), 'the word is still open')
    assert.equal(list().getAttribute('aria-busy'), 'true')
    assert.deepEqual(names(), [], "the old chat's rows are gone while the new chat's are looked up")
    assert.match(list().textContent, /Looking up/)
    const enter = await key('Enter')
    assert.ok(enter.defaultPrevented)
    assert.equal(field().value, 'kept @no')
    await act(async () => next.resolve([PLAN]))
    await listed()
    assert.deepEqual(names(), ['docs/plan.md'])
  } finally {
    await shown.unmount()
  }
})

test('a waiting message Hermes starts while its edit is dictated drops the take: the edited words stay, without the late ones (S4, round 2)', async () => {
  const waiting = { id: 'q1', key: null, text: 'Paint it blue', state: 'queued', can: ['edit', 'remove'] }
  const { api, posts, state } = backend({}, { queue: [waiting], running: true })
  const shown = await mount(api)
  try {
    await type('mine')
    await press(document.querySelector('.rk-say .rk-queue-trigger'))
    await press(document.querySelector('.rk-say [data-act="edit"]'))
    assert.equal(field().value, 'Paint it blue')
    await type('Paint it red')
    await press(micButton())
    await press(micButton())
    assert.match(strip()?.textContent ?? '', /Transcribing/)
    state.queue = []
    await nextRead()
    assert.equal(field().value, 'Paint it red', 'the edited words stay as a new draft')
    assert.equal(strip(), null, 'the take was for the edit, which is gone')
    await act(async () => transcribes(posts)[0].resolve({ status: 'ok', transcript: 'late words' }))
    await settle()
    assert.equal(field().value, 'Paint it red')
    assert.equal(sends(posts).length, 0)
  } finally {
    await shown.unmount()
  }
})

test('a pick with the caret before the quote that closes the word leaves no quote behind (S8, round 2)', async () => {
  const DAY = { text: '@file:Trip Plans/day one.md', display: 'day one.md', meta: '' }
  const { api, words } = backend({ '@file:Trip Plans/da': [DAY] })
  const shown = await mount(api)
  try {
    const typed = 'read @file:"Trip Plans/da"'
    await type(typed)
    await act(async () => {
      field().focus()
      field().setSelectionRange(typed.length - 1, typed.length - 1)
      document.dispatchEvent(new window.Event('selectionchange'))
    })
    await listed()
    assert.equal(words.at(-1), '@file:Trip Plans/da')
    await key('Enter')
    assert.equal(field().value, 'read @file:`Trip Plans/day one.md` ')
    assert.equal(field().selectionStart, field().value.length)
  } finally {
    await shown.unmount()
  }
})

test('a transcript batched with the queue read ending its edit cannot enter the draft', async () => {
  const waiting = { id: 'q1', key: null, text: 'Paint it blue', state: 'queued', can: ['edit', 'remove'] }
  const { api, posts, state } = backend({}, { queue: [waiting], running: true })
  const shown = await mount(api)
  try {
    await type('mine')
    await press(document.querySelector('.rk-say .rk-queue-trigger'))
    await press(document.querySelector('.rk-say [data-act="edit"]'))
    assert.equal(field().value, 'Paint it blue')
    await type('Paint it red')
    await press(micButton())
    await press(micButton())
    assert.match(strip()?.textContent ?? '', /Transcribing/)
    state.queue = []
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 2300))
      transcribes(posts)[0].resolve({ status: 'ok', transcript: 'late words' })
    })
    await settle()
    assert.equal(field().value, 'Paint it red')
    assert.equal(sends(posts).length, 0)
  } finally {
    await shown.unmount()
  }
})
