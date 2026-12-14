// Files and pictures from the task popup's box (ticket 07): picked from the "+" menu, dropped or
// pasted, they show as pills over the field and go with the next message, also alone. The send
// carries their bytes, never a path; a send that got no answer posts the same key and the same
// bytes again, also from a popup opened again; nothing goes to another task. A message with files
// is never steered or edited. Mounted TaskConversation over a fake backend.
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
globalThis.FileReader = dom.window.FileReader
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
// Node's own object URLs take only Node's blobs; the thumbnails need one for jsdom's.
URL.createObjectURL = () => 'blob:thumb'
URL.revokeObjectURL = () => {}
const { createRoot } = await import('react-dom/client')
const sdk = (await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')).replace(
  'export const icons = { Pencil: () => null, SteeringWheel: () => null }',
  'export const icons = { Pencil: () => null, SteeringWheel: () => null, FileText: () => null, ImageIcon: () => null, Clipboard: () => null }'
)
const product = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
  export { bytes } from './src/lib/attachment-bytes.js'
`, `${sdk}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
`)

const working = (task = 't_1') => ({
  status: 'resolved', binding: { task, profile: 'default' }, state: 'active', host_status: 'running',
  actions: ['say'], comments: [], attempts: [], occurrence_ids: []
})
const chatWith = (queue, entries = [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }]) => ({
  status: 'resolved', task_id: 't_1', now: Date.now() / 1000,
  chat: { session: 's1', running: true, turn: 'turn-1', queued: queue.length, queue, truncated: false, entries }
})

function backend(task, queue = [], entries) {
  const posts = []
  const api = {
    queue,
    get: async path => (path.includes('/chat?') ? chatWith(api.queue, entries) : path === '/attention' || path === '/occurrences' ? { status: 'ok', tasks: [] } : task),
    post: (path, body) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject }))
  }
  return { api, posts }
}

async function mount(api) {
  const root = createRoot(document.getElementById('root'))
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, footer: null, onClose: () => {}, title: 'Paint the fence' })))
  await act(async () => {})
  return root
}

/** Let the box read, store and post what it was given (blob reads are promises and timers). */
async function settle() {
  for (let round = 0; round < 6; round += 1) await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]
const textFile = (name = 'notes.txt', body = 'abc') => new window.File([body], name, { type: 'text/plain' })
const pngFile = (name = 'shot.png') => new window.File([new Uint8Array(PNG)], name, { type: 'image/png' })
const b64 = bytes => Buffer.from(bytes).toString('base64')

const field = () => document.querySelector('.rk-say .rk-composer-field')
const round = () => document.querySelector('.rk-say .rk-composer .rk-send')
const pills = () => [...document.querySelectorAll('.rk-say .rk-attachment')].map(pill => `${pill.dataset.kind}:${pill.querySelector('.rk-attachment-name').textContent}${pill.dataset.missing ? ' (gone)' : ''}`)
const note = () => document.querySelector('.rk-say .rk-composer-note')?.textContent ?? null
const plus = () => document.querySelector('.rk-say .rk-attach-btn')

async function pick(files, which = 'files') {
  const input = document.querySelector(`.rk-say .rk-attach-input[data-pick="${which}"]`)
  Object.defineProperty(input, 'files', { configurable: true, value: files })
  await act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })))
  await settle()
}
async function drag(type, files = []) {
  const event = new window.Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files, dropEffect: 'none' } })
  await act(async () => field().dispatchEvent(event))
  if (type === 'drop') await settle()
  return event
}
async function paste(files, words = '') {
  const event = new window.Event('paste', { bubbles: true, cancelable: true })
  const items = files.map(file => ({ kind: 'file', type: file.type, getAsFile: () => file }))
  Object.defineProperty(event, 'clipboardData', { value: { items, getData: () => words } })
  await act(async () => field().dispatchEvent(event))
  await settle()
  return event
}
async function type(text) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field(), text)
    field().dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
const press = key => act(async () => field().dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })))
function opened() {
  const header = document.querySelector('.rk-queue-trigger')
  if (header?.getAttribute('aria-expanded') === 'false') act(() => header.click())
  return [...document.querySelectorAll('.rk-queue-row')]
}
const chips = row => [...row.querySelectorAll('.rk-attachment-chip')].map(chip => `${chip.dataset.kind}:${chip.textContent}`)

test('the "+" menu offers Files… and Images…, and a picked file goes alone as the next message', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  const root = await mount(api)
  try {
    assert.equal(plus().getAttribute('aria-label'), 'Add context')
    await act(async () => plus().click())
    const items = [...document.querySelectorAll('[role="menu"] .rk-attach-item')].map(item => item.textContent)
    assert.deepEqual(items, ['Files…', 'Images…'], 'no Paste image where the page cannot read the clipboard')
    assert.equal(document.querySelector('[role="menu"] .rk-attach-label').textContent, 'Attach')
    assert.equal(round().disabled, true, 'nothing to send yet')

    await pick([textFile()])
    assert.deepEqual(pills(), ['file:notes.txt'])
    assert.equal(round().disabled, false, 'files alone can be sent')
    assert.equal(document.activeElement, field(), 'the caret stays in the box')

    await press('Enter')
    await settle()
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].body, { key: posts[0].body.key, text: '', attachments: [{ kind: 'file', name: 'notes.txt', data: `data:text/plain;base64,${b64('abc')}` }] })
    assert.ok(!('path' in posts[0].body.attachments[0]), 'never a path')
    assert.deepEqual(pills(), [], 'the box is empty again')
    const [row] = opened()
    assert.deepEqual(chips(row), ['file:notes.txt'])
    assert.equal(row.querySelector('.rk-queue-text'), null, 'no empty words line')

    const message = { id: 'a1', key: posts[0].body.key, text: '', state: 'queued', can: ['remove'], attachments: [{ kind: 'file', name: 'notes.txt' }] }
    await act(async () => posts[0].resolve({ status: 'sent', message }))
    await settle()
    const [sent] = opened()
    assert.deepEqual(chips(sent), ['file:notes.txt'])
    assert.equal(sent.querySelector('[data-act="edit"]'), null)
    assert.equal(sent.querySelector('[data-act="steer"]'), null)
    assert.ok(sent.querySelector('[data-act="remove"]'))
  } finally {
    await act(async () => root.unmount())
  }
})

test('a dropped picture and typed words go together; Steer is gone while files are in the box', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  const root = await mount(api)
  try {
    await type('see this')
    assert.ok(document.querySelector('.rk-say .rk-steer'), 'words alone can be steered')
    await drag('dragenter')
    assert.equal(document.querySelector('.rk-drop-sheet').dataset.over, 'true')
    assert.equal(document.querySelector('.rk-drop-label').textContent, 'Drop files to attach')
    const dropped = await drag('drop', [pngFile('screenshot'), textFile('plan.md', '# plan')])
    assert.equal(dropped.defaultPrevented, true, 'the page does not open the file')
    assert.equal(document.querySelector('.rk-drop-sheet').dataset.over, undefined)
    assert.deepEqual(pills(), ['image:screenshot', 'file:plan.md'])
    assert.equal(document.querySelector('.rk-say .rk-steer'), null, 'no Steer with files')
    assert.equal(document.querySelector('.rk-say .rk-queue-send'), null, 'the only send action queues the files')

    await press('Enter')
    await settle()
    assert.deepEqual(posts[0].body.attachments, [
      { kind: 'image', name: 'screenshot', data: `data:image/png;base64,${b64(PNG)}` },
      { kind: 'file', name: 'plan.md', data: `data:text/plain;base64,${b64('# plan')}` }
    ])
    assert.equal(posts[0].body.text, 'see this')
    assert.deepEqual(chips(opened()[0]), ['file:plan.md', 'image:screenshot'], 'files first, as Hermes lists them')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a pasted picture joins the box and the words pasted with it still type', async () => {
  localStorage.clear()
  const { api } = backend(working())
  const root = await mount(api)
  try {
    const alone = await paste([pngFile('image.png')])
    assert.equal(alone.defaultPrevented, true)
    const withWords = await paste([pngFile('image.png')], 'caption')
    assert.equal(withWords.defaultPrevented, false, 'the words paste as typed')
    const words = await paste([], 'just words')
    assert.equal(words.defaultPrevented, false)
    assert.deepEqual(pills(), ['image:image.png', 'image:image.png'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a send with files that got no answer retries with the same key and bytes, also after the popup opens again', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  let root = await mount(api)
  try {
    await pick([pngFile(), textFile()])
    await type('both')
    await press('Enter')
    await settle()
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await settle()
    const [lost] = opened()
    assert.deepEqual(chips(lost), ['file:notes.txt', 'image:shot.png'])
    await act(async () => lost.querySelector('[data-act="retry"]').click())
    await settle()
    assert.deepEqual(posts[1].body, posts[0].body, 'the same key, words and bytes')
    await act(async () => posts[1].reject(new Error('Failed to fetch')))
    await settle()

    await act(async () => root.unmount())
    root = await mount(api)
    await settle()
    const [again] = opened()
    assert.deepEqual(chips(again), ['file:notes.txt', 'image:shot.png'])
    await act(async () => again.querySelector('[data-act="retry"]').click())
    await settle()
    assert.equal(posts.length, 3)
    assert.deepEqual(posts[2].body, posts[0].body, 'one message however often it is retried')
  } finally {
    await act(async () => root.unmount())
  }
})

test('files in the box are kept for their task and never show in another', async () => {
  localStorage.clear()
  const first = backend(working('t_1'))
  let root = await mount(first.api)
  try {
    await pick([textFile('for-one.txt')])
    await act(async () => root.unmount())
    root = await mount(first.api)
    await settle()
    assert.deepEqual(pills(), ['file:for-one.txt'], 'back as the popup opens again')

    await act(async () => root.unmount())
    const other = backend(working('t_2'))
    root = await mount(other.api)
    await settle()
    assert.deepEqual(pills(), [], 'a new task on the reminder starts empty')
    await type('hello')
    await press('Enter')
    await settle()
    assert.deepEqual(other.posts[0].body, { key: other.posts[0].body.key, text: 'hello' })
  } finally {
    await act(async () => root.unmount())
  }
})

test('Remove takes a file back, and the limits say what they left out', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  const root = await mount(api)
  try {
    await pick([textFile('a.txt'), textFile('empty.txt', ''), textFile('b.txt')])
    assert.deepEqual(pills(), ['file:a.txt', 'file:b.txt'])
    assert.equal(note(), 'empty.txt is empty.')
    await pick(Array.from({ length: 9 }, (_, at) => textFile(`n${at}.txt`)))
    assert.equal(pills().length, 10)
    assert.equal(note(), 'Up to 10 files can go with one message.')

    for (const remove of [...document.querySelectorAll('.rk-attachment-remove')]) await act(async () => remove.click())
    await settle()
    assert.deepEqual(pills(), [])
    assert.equal(round().disabled, true, 'nothing left to send')
    await press('Enter')
    assert.equal(posts.length, 0)
  } finally {
    await act(async () => root.unmount())
  }
})

test('a pill opens its preview under the pills', async () => {
  localStorage.clear()
  const { api } = backend(working())
  const root = await mount(api)
  try {
    await pick([textFile('notes.txt', 'hello there')])
    const pill = document.querySelector('.rk-attachment-pill')
    assert.equal(pill.getAttribute('aria-label'), 'Preview notes.txt')
    await act(async () => pill.click())
    await settle()
    assert.equal(pill.getAttribute('aria-expanded'), 'true')
    assert.match(document.querySelector('.rk-attachments-wrap').textContent, /hello there/)
    await act(async () => pill.click())
    assert.equal(pill.getAttribute('aria-expanded'), 'false')
  } finally {
    await act(async () => root.unmount())
  }
})

test('editing a waiting message keeps the files out of it', async () => {
  localStorage.clear()
  const { api } = backend(working(), [{ id: 'a1', key: null, text: 'typed in Desktop', state: 'queued', can: ['edit', 'remove'] }])
  const root = await mount(api)
  try {
    await pick([textFile()])
    const edit = opened()[0].querySelector('[data-act="edit"]')
    await act(async () => edit.click())
    assert.equal(field().value, 'typed in Desktop')
    assert.deepEqual(pills(), [], 'the edit changes words only')
    assert.equal(plus().disabled, true)
    await drag('dragenter')
    assert.equal(document.querySelector('.rk-drop-sheet').dataset.over, undefined, 'no drop while editing')
    await press('Escape')
    await settle()
    assert.deepEqual(pills(), ['file:notes.txt'], 'back once the edit ends')
    assert.equal(plus().disabled, false)
  } finally {
    await act(async () => root.unmount())
  }
})

test('a file whose bytes are gone shows so, and the box will not send it', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  // Kept from a popup whose window closed: the descriptor is in the draft, the bytes went with it.
  const saved = { text: '', taskId: 't_1', rows: [], files: [{ id: 'never-stored', kind: 'file', name: 'lost.txt', size: 3, type: 'text/plain' }] }
  localStorage.setItem('rk-task-draft:owner:link:current:say', JSON.stringify(saved))
  const root = await mount(api)
  await settle()
  try {
    assert.deepEqual(pills(), ['file:lost.txt (gone)'])
    await press('Enter')
    await settle()
    assert.equal(posts.length, 0)
    assert.equal(note(), 'A file in the box is gone. Remove it and add it again.')
    await act(async () => document.querySelector('.rk-attachment-remove').click())
    assert.equal(note(), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('what went with a message in the chat lists under its words, and alone without a bubble', async () => {
  localStorage.clear()
  const entries = [
    { kind: 'user', id: 'm1', at: 1000, text: 'look', attachments: [{ kind: 'file', name: 'plan.md' }, { kind: 'image' }] },
    { kind: 'assistant', id: 'm2', at: 1001, text: 'Seen.' },
    { kind: 'user', id: 'm3', at: 1002, text: '', attachments: [{ kind: 'image' }] }
  ]
  const { api } = backend(working(), [], entries)
  const root = await mount(api)
  try {
    const yours = [...document.querySelectorAll('.rk-msg-you')]
    assert.deepEqual(yours.map(row => chips(row)), [['file:plan.md', 'image:Image'], ['image:Image']])
    assert.ok(yours[0].querySelector('.rk-user-bubble'))
    assert.equal(yours[1].querySelector('.rk-user-bubble'), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('Paste image is offered only where the page may read the clipboard, and adds the picture there', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  const clipboard = { read: async () => [{ types: ['text/plain', 'image/png'], getType: async () => new window.Blob([new Uint8Array(PNG)], { type: 'image/png' }) }] }
  const answer = { state: 'denied' }
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: clipboard })
  Object.defineProperty(globalThis.navigator, 'permissions', { configurable: true, value: { query: async () => answer } })
  const File = globalThis.File
  globalThis.File = window.File
  let root = await mount(api)
  const menu = async () => {
    await act(async () => plus().click())
    return [...document.querySelectorAll('[role="menu"] .rk-attach-item')]
  }
  try {
    await settle()
    assert.deepEqual((await menu()).map(item => item.textContent), ['Files…', 'Images…'], 'Desktop refuses the clipboard: no item that only fails')
    await act(async () => root.unmount())
    answer.state = 'prompt'
    root = await mount(api)
    await settle()
    const items = await menu()
    assert.deepEqual(items.map(item => item.textContent), ['Files…', 'Images…', 'Paste image'])
    await act(async () => items[2].click())
    await settle()
    assert.deepEqual(pills(), ['image:Pasted image.png'])
    const read = Promise.withResolvers()
    clipboard.read = () => read.promise
    await type('With both images')
    await act(async () => (await menu())[2].click())
    await press('Enter')
    await settle()
    assert.equal(posts.length, 0)
    assert.equal(note(), null)
    await act(async () => read.resolve([]))
    await settle()
    assert.equal(field().value, 'With both images')
    assert.equal(note(), 'No image found in clipboard')
    clipboard.read = async () => [{ types: ['text/plain'], getType: async () => new window.Blob(['x']) }]
    await act(async () => (await menu())[2].click())
    await settle()
    assert.equal(note(), 'No image found in clipboard')
  } finally {
    await act(async () => root.unmount())
    globalThis.File = File
    delete globalThis.navigator.clipboard
    delete globalThis.navigator.permissions
  }
})

// -- Round 2: what a press does while files are read, edits, PDFs, other popups' bytes ----------

/** A file the box is still reading (its first bytes come only once released). */
function slow(file) {
  let open
  const gate = new Promise(resolve => {
    open = resolve
  })
  const slice = file.slice.bind(file)
  file.slice = (...range) => {
    const part = slice(...range)
    return { arrayBuffer: () => gate.then(() => part.arrayBuffer()) }
  }
  return {
    file,
    release: async () => {
      open()
      await settle()
    }
  }
}
const queued = text => ({ id: 'a1', key: null, text, state: 'queued', can: ['edit', 'remove'] })
async function editFirst() {
  const [row] = opened()
  await act(async () => row.querySelector('[data-act="edit"]').click())
}

/** The chat read the popup polls for, with what Hermes lists then. */
async function nextRead(api, queue) {
  api.queue = queue
  await act(async () => mock.timers.tick(2000))
  await act(async () => {})
}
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

test('Enter while a picked file is still being read waits for it, and the file goes with the words', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  const root = await mount(api)
  try {
    const reading = slow(pngFile('scan'))
    await type('see the scan')
    await pick([reading.file], 'images')
    await press('Enter')
    await settle()
    assert.equal(posts.length, 0, 'nothing goes before the file is read')
    await reading.release()
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].body, { key: posts[0].body.key, text: 'see the scan', attachments: [{ kind: 'image', name: 'scan', data: `data:image/png;base64,${b64(PNG)}` }] })
    assert.equal(field().value, '')
    assert.deepEqual(pills(), [], 'never left behind in the next draft')
  } finally {
    await act(async () => root.unmount())
  }
})

test('Enter in the same moment as a drop, with no words, waits for the file and never steers a waiting message', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [{ id: 'a1', key: null, text: 'waits', state: 'queued', can: ['edit', 'steer', 'remove'] }])
  const root = await mount(api)
  try {
    const reading = slow(pngFile())
    const drop = new window.Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [reading.file], dropEffect: 'none' } })
    // One act: the box has not drawn the read yet when Enter lands.
    await act(async () => {
      field().dispatchEvent(drop)
      field().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await settle()
    assert.equal(posts.length, 0, 'no steer of the waiting message, and nothing before the read')
    await reading.release()
    assert.equal(posts.length, 1)
    assert.ok(!posts[0].path.includes('/a1'), 'a send, not a steer')
    assert.deepEqual(posts[0].body.attachments.map(item => item.name), ['shot.png'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a file the box refuses after Enter was pressed sends nothing, and says why', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  const root = await mount(api)
  try {
    const reading = slow(textFile('empty.txt', ''))
    await type('with the log')
    await pick([reading.file])
    await press('Enter')
    await reading.release()
    assert.equal(posts.length, 0, 'the words never go alone in its place')
    assert.equal(note(), 'empty.txt is empty.')
    assert.equal(field().value, 'with the log')
  } finally {
    await act(async () => root.unmount())
  }
})

test('Steer is gone while a picture is read, so the words never go without it', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  const root = await mount(api)
  try {
    const reading = slow(pngFile())
    await type('look now')
    assert.ok(document.querySelector('.rk-say .rk-steer'), 'words alone can be steered')
    await pick([reading.file], 'images')
    assert.equal(document.querySelector('.rk-say .rk-steer'), null, 'not while the picture is read')
    assert.equal(round().getAttribute('aria-label'), 'Queue message', 'the round button stays the send, never Stop')
    await reading.release()
    assert.equal(posts.length, 0, 'Hermes steers words alone: with the picture they stay in the box')
    assert.deepEqual(pills(), ['image:shot.png'])
    assert.equal(field().value, 'look now')
    assert.equal(document.querySelector('.rk-say .rk-steer'), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('Edit pressed while a file is read opens once it is, and the file waits with the draft', async () => {
  localStorage.clear()
  const { api } = backend(working(), [queued('typed in Desktop')])
  const root = await mount(api)
  try {
    const reading = slow(textFile())
    await pick([reading.file])
    await editFirst()
    await reading.release()
    assert.equal(field().value, 'typed in Desktop')
    assert.deepEqual(pills(), [])
    await press('Escape')
    await settle()
    assert.deepEqual(pills(), ['file:notes.txt'], 'never dropped')
  } finally {
    await act(async () => root.unmount())
  }
})

for (const draft of ['my draft', '']) {
  test(`a message that starts while open in the box gives the draft back whole after the edited words (${draft ? 'words and a file' : 'a file alone'})`, () =>
    polled(async () => {
      localStorage.clear()
      const { api, posts } = backend(working(), [queued('typed in Desktop')])
      const root = await mount(api)
      try {
        await pick([textFile()])
        if (draft) await type(draft)
        await editFirst()
        await type('edited words')
        await nextRead(api, [])
        assert.equal(field().value, 'edited words')
        assert.deepEqual(pills(), [], 'the edited words go alone')
        await press('Enter')
        await settle()
        assert.deepEqual(posts[0].body, { key: posts[0].body.key, text: 'edited words' })
        assert.equal(field().value, draft)
        assert.deepEqual(pills(), ['file:notes.txt'], 'the draft comes back with its file')
        await act(async () => posts[0].resolve({ status: 'sent', message: { id: 'a2', key: posts[0].body.key, text: 'edited words', state: 'queued', can: ['remove'] } }))
        await press('Enter')
        await settle()
        assert.equal(posts[1].body.text, draft)
        assert.deepEqual(posts[1].body.attachments, [{ kind: 'file', name: 'notes.txt', data: `data:text/plain;base64,${b64('abc')}` }], 'its bytes were kept')
      } finally {
        await act(async () => root.unmount())
      }
    }))
}

test('an edit kept from a closed popup keeps the draft files apart when its message starts', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [queued('typed in Desktop')])
    let root = await mount(api)
    try {
      await pick([textFile()])
      await type('my draft')
      await editFirst()
      await type('edited words')
      await act(async () => root.unmount())
      root = await mount(api)
      await settle()
      assert.equal(field().value, 'edited words')
      assert.deepEqual(pills(), [])
      await nextRead(api, [])
      assert.deepEqual(pills(), [], 'the draft files never go with the edited words')
      await press('Enter')
      await settle()
      assert.deepEqual(posts[0].body, { key: posts[0].body.key, text: 'edited words' })
      assert.equal(field().value, 'my draft')
      assert.deepEqual(pills(), ['file:notes.txt'])
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('a save that finds its message started keeps the draft files for the draft', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [queued('typed in Desktop')])
  const root = await mount(api)
  try {
    await pick([textFile()])
    await type('my draft')
    await editFirst()
    await type('edited words')
    await press('Enter')
    await act(async () => posts[0].resolve({ status: 'refused', reason: 'gone' }))
    await settle()
    assert.equal(field().value, 'edited words')
    assert.deepEqual(pills(), [])
    await press('Enter')
    await settle()
    assert.deepEqual(posts[1].body, { key: posts[1].body.key, text: 'edited words' })
    assert.equal(field().value, 'my draft')
    assert.deepEqual(pills(), ['file:notes.txt'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a PDF opens in its preview as a PDF, from a local copy that can only be one', async () => {
  localStorage.clear()
  const made = []
  const create = URL.createObjectURL
  URL.createObjectURL = blob => {
    made.push(blob)
    return `blob:${made.length}`
  }
  const { api } = backend(working())
  const root = await mount(api)
  try {
    await pick([new window.File(['%PDF-1.7\n1 0 obj\n'], 'report.pdf', { type: '' }), new window.File(['<script>alert(1)</script>'], 'page.pdf', { type: 'text/html' })])
    const [report, page] = document.querySelectorAll('.rk-attachment-pill')
    await act(async () => report.click())
    await settle()
    const frame = document.querySelector('.rk-file-preview iframe')
    assert.ok(frame, 'shown as a PDF')
    assert.equal(frame.getAttribute('title'), 'report.pdf')
    assert.equal(made.at(-1).type, 'application/pdf', 'only ever a PDF, whatever type the file said')
    assert.equal(frame.getAttribute('src'), `blob:${made.length}`)
    await act(async () => page.click())
    await settle()
    assert.equal(document.querySelector('.rk-file-preview iframe'), null, 'a file that is not a PDF is never shown as a page')
    assert.match(document.querySelector('.rk-file-preview').textContent, /Preview unavailable/)
  } finally {
    await act(async () => root.unmount())
    URL.createObjectURL = create
  }
})

test('a popup that opens never deletes the bytes of a file another popup on the task just added', async () => {
  localStorage.clear()
  // The other popup put the bytes of the file it is adding; its draft does not name it yet.
  await product.bytes().put('theirs', new window.Blob(['x']))
  const { api } = backend(working())
  const root = await mount(api)
  await settle()
  try {
    assert.ok(await product.bytes().get('theirs'), 'still there for the popup that added it')
  } finally {
    await act(async () => root.unmount())
    await product.bytes().drop(['theirs'])
  }
})

test('a slash command with a file keeps both in the draft until the user chooses what to send', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  const get = api.get
  api.get = async path => {
    if (path.includes('/chat/commands?')) return { status: 'resolved', menu: { commands: [], skills: [], warning: null } }
    const answer = await get(path)
    if (answer.chat) answer.chat.conversation = 'c1'
    return answer
  }
  const root = await mount(api)
  try {
    const reading = slow(textFile())
    await pick([reading.file])
    await type('/stop')
    await press('Enter')
    await press('Enter')
    assert.equal(posts.length, 0)
    await reading.release()
    await settle()
    assert.equal(posts.length, 0)
    assert.equal(field().value, '/stop')
    assert.deepEqual(pills(), ['file:notes.txt'])
    assert.match(note(), /attachment/i)
    assert.equal(document.querySelector('.rk-say .rk-steer'), null)
    await type('Keep the original plan')
    assert.equal(note(), null, 'the attachment refusal belonged to the command')
    await press('Enter')
    await settle()
    assert.equal(posts.length, 1)
    assert.equal(posts[0].body.text, 'Keep the original plan')
    assert.equal(posts[0].body.attachments[0].name, 'notes.txt')
  } finally {
    await act(async () => root.unmount())
  }
})

// -- Round 3: Paste image's read, presses that wait, closed popups, parked drafts, two popups ------

const KEPT = 'rk-task-draft:owner:link:current:say'

/** A clipboard whose first answer comes only once released: `at` names the call that waits. */
function slowClipboard(at) {
  let open
  const gate = new Promise(resolve => {
    open = resolve
  })
  const picture = () => new window.Blob([new Uint8Array(PNG)], { type: 'image/png' })
  const clipboard = {
    read: async () => {
      if (at === 'read') await gate
      return [{ types: ['text/plain', 'image/png'], getType: async () => (at === 'getType' ? gate.then(picture) : picture()) }]
    }
  }
  return { clipboard, release: async () => {
    open()
    await settle()
  } }
}
async function pasteImageItem() {
  await act(async () => plus().click())
  const item = [...document.querySelectorAll('[role="menu"] .rk-attach-item')].find(entry => entry.textContent === 'Paste image')
  await act(async () => item.click())
}

for (const at of ['read', 'getType']) {
  test(`Enter while Paste image waits on the clipboard's ${at} waits for the picture, and the words go with it`, async () => {
    localStorage.clear()
    const { api, posts } = backend(working())
    const slowly = slowClipboard(at)
    Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: slowly.clipboard })
    const File = globalThis.File
    globalThis.File = window.File
    const root = await mount(api)
    try {
      await type('caption')
      await pasteImageItem()
      await press('Enter')
      await settle()
      assert.equal(posts.length, 0, 'the words never go before the picture')
      await slowly.release()
      assert.equal(posts.length, 1)
      assert.deepEqual(posts[0].body, { key: posts[0].body.key, text: 'caption', attachments: [{ kind: 'image', name: 'Pasted image.png', data: `data:image/png;base64,${b64(PNG)}` }] })
      assert.equal(field().value, '')
      assert.deepEqual(pills(), [])
    } finally {
      await act(async () => root.unmount())
      globalThis.File = File
      delete globalThis.navigator.clipboard
    }
  })
}

test('Enter while Paste image finds no picture sends nothing, and says why', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  let open
  const gate = new Promise(resolve => {
    open = resolve
  })
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: { read: () => gate.then(() => [{ types: ['text/plain'], getType: async () => new window.Blob(['x']) }]) } })
  const root = await mount(api)
  try {
    await type('caption')
    await pasteImageItem()
    await press('Enter')
    open()
    await settle()
    assert.equal(posts.length, 0, 'the words never go alone in the picture\'s place')
    assert.equal(note(), 'No image found in clipboard')
    assert.equal(field().value, 'caption')
  } finally {
    await act(async () => root.unmount())
    delete globalThis.navigator.clipboard
  }
})

for (const before of [true, false]) test(`a refusal survives a successful file added ${before ? 'before' : 'after'} Enter during a read`, async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  const root = await mount(api)
  try {
    const empty = slow(textFile('empty.txt', ''))
    const fine = slow(textFile('plan.md', '# plan'))
    await type('with the log')
    await pick([empty.file])
    if (before) await pick([fine.file])
    await press('Enter')
    if (!before) await pick([fine.file])
    await empty.release()
    assert.equal(note(), 'empty.txt is empty.')
    await fine.release()
    assert.equal(posts.length, 0)
    assert.equal(note(), 'empty.txt is empty.', 'still says why nothing went')
    assert.deepEqual(pills(), ['file:plan.md'])
    assert.equal(field().value, 'with the log')
  } finally {
    await act(async () => root.unmount())
  }
})

test('two Enters while a file is read send the message once', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  const root = await mount(api)
  try {
    const reading = slow(pngFile('scan'))
    await type('once')
    await pick([reading.file], 'images')
    await press('Enter')
    await press('Enter')
    await reading.release()
    assert.equal(posts.length, 1)
    assert.equal(posts[0].body.text, 'once')
    // Sends go one at a time: a second one would post only once the first is answered.
    await act(async () => posts[0].resolve({ status: 'sent', message: { id: 'a1', key: posts[0].body.key, text: 'once', state: 'queued', can: ['remove'] } }))
    await settle()
    assert.equal(posts.length, 1, 'one message')
    assert.equal(opened().length, 1)
    assert.equal(field().value, '')
    assert.deepEqual(pills(), [])
  } finally {
    await act(async () => root.unmount())
  }
})

test('two Enters while a file is read take a parked draft back once, and never send it', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [queued('typed in Desktop')])
    const root = await mount(api)
    try {
      await pick([textFile('draft.txt')])
      await editFirst()
      await type('edited words')
      await nextRead(api, [])
      const reading = slow(pngFile('later'))
      await pick([reading.file], 'images')
      await type('')
      await press('Enter')
      await press('Enter')
      await reading.release()
      assert.equal(posts.length, 1, 'one message: the picture')
      assert.deepEqual(posts[0].body.attachments.map(item => item.name), ['later'])
      assert.deepEqual(pills(), ['file:draft.txt'], 'the parked draft is back in the box, not sent')
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('a file picked after Enter stays separate from the parked draft', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [queued('typed in Desktop')])
    const root = await mount(api)
    try {
      await type('original draft')
      await pick([textFile('draft.txt')])
      await editFirst()
      await type('edited words')
      await nextRead(api, [])
      const first = slow(textFile('first.txt'))
      const second = slow(textFile('second.txt'))
      await pick([first.file])
      await press('Enter')
      await pick([second.file])
      await first.release()
      await second.release()
      assert.deepEqual(posts[0].body.attachments.map(item => item.name), ['first.txt'])
      assert.deepEqual(pills(), ['file:second.txt'])
      assert.equal(field().value, '')
      await press('Enter')
      await settle()
      assert.deepEqual(pills(), ['file:draft.txt'])
      assert.equal(field().value, 'original draft')
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('a press waiting on a file is dropped when the popup closes, and never overwrites the next popup\'s draft', async () => {
  localStorage.clear()
  const { api, posts } = backend(working())
  let root = await mount(api)
  try {
    const reading = slow(pngFile('scan'))
    await type('first words')
    await pick([reading.file], 'images')
    await press('Enter')
    await act(async () => root.unmount())
    root = await mount(api)
    await settle()
    await type('newer words')
    const kept = product.bytes()
    const put = kept.put
    let puts = 0
    kept.put = (...given) => {
      puts += 1
      return put(...given)
    }
    try {
      await reading.release()
    } finally {
      kept.put = put
    }
    assert.equal(posts.length, 0, 'nothing goes from a closed popup')
    assert.equal(puts, 0, 'and no bytes are kept for it')
    assert.equal(field().value, 'newer words')
    assert.equal(JSON.parse(localStorage.getItem(KEPT)).text, 'newer words')
    await act(async () => root.unmount())
    root = await mount(api)
    await settle()
    assert.equal(field().value, 'newer words', 'the newer draft is what is kept')
  } finally {
    await act(async () => root.unmount())
  }
})

test('clearing the words while a file is read keeps a parked draft waiting, so its files never mix', () =>
  polled(async () => {
    localStorage.clear()
    const { api, posts } = backend(working(), [queued('typed in Desktop')])
    const root = await mount(api)
    try {
      await pick([textFile('draft.txt')])
      await type('my draft')
      await editFirst()
      await type('edited words')
      await nextRead(api, [])
      assert.equal(field().value, 'edited words')
      const reading = slow(pngFile('later'))
      await pick([reading.file], 'images')
      await type('')
      assert.equal(field().value, '', 'not yet: a file is still coming')
      assert.deepEqual(pills(), [])
      await reading.release()
      assert.deepEqual(pills(), ['image:later'], 'the new picture alone')
      assert.equal(field().value, '')
      await press('Enter')
      await settle()
      assert.deepEqual(posts[0].body.attachments.map(item => item.name), ['later'])
      assert.equal(posts[0].body.text, '')
      assert.equal(field().value, 'my draft')
      assert.deepEqual(pills(), ['file:draft.txt'])
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('an edit whose words were cleared gives the draft back as its message starts', () =>
  polled(async () => {
    localStorage.clear()
    const { api } = backend(working(), [queued('typed in Desktop')])
    const root = await mount(api)
    try {
      await pick([textFile('draft.txt')])
      await type('my draft')
      await editFirst()
      await type('')
      await nextRead(api, [])
      assert.equal(field().value, 'my draft')
      assert.deepEqual(pills(), ['file:draft.txt'])
    } finally {
      await act(async () => root.unmount())
    }
  }))

test('removing the last pill gives back a parked draft', () =>
  polled(async () => {
    localStorage.clear()
    const { api } = backend(working(), [queued('typed in Desktop')])
    const root = await mount(api)
    try {
      await pick([textFile('draft.txt')])
      await type('my draft')
      await editFirst()
      await type('edited words')
      await nextRead(api, [])
      await pick([textFile('extra.txt')])
      await type('')
      assert.equal(field().value, '')
      assert.deepEqual(pills(), ['file:extra.txt'], 'a box with a file keeps it, and the draft waits')
      await act(async () => document.querySelector('.rk-attachment-remove').click())
      await settle()
      assert.equal(field().value, 'my draft')
      assert.deepEqual(pills(), ['file:draft.txt'])
    } finally {
      await act(async () => root.unmount())
    }
  }))

/** A second popup on the same task, in its own part of the page. */
async function mountAt(api, name) {
  let element = document.getElementById(name)
  if (!element) {
    element = document.createElement('div')
    element.id = name
    document.body.append(element)
  }
  const root = createRoot(element)
  const dest = { owner: 'owner', link: 'link', profile: 'default' }
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest, footer: null, onClose: () => {}, title: 'Paint the fence' })))
  await act(async () => {})
  await settle()
  return { root, element, in: selector => element.querySelector(`.rk-say ${selector}`) }
}
const pillsIn = popup => [...popup.element.querySelectorAll('.rk-say .rk-attachment')].map(pill => `${pill.dataset.kind}:${pill.querySelector('.rk-attachment-name').textContent}${pill.dataset.missing ? ' (gone)' : ''}`)
async function editIn(popup) {
  const header = popup.element.querySelector('.rk-queue-trigger')
  if (header?.getAttribute('aria-expanded') === 'false') await act(async () => header.click())
  await act(async () => popup.element.querySelector('.rk-queue-row [data-act="edit"]').click())
}
async function typeIn(popup, text) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(popup.in('.rk-composer-field'), text)
    popup.in('.rk-composer-field').dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
const pressIn = (popup, key) => act(async () => popup.in('.rk-composer-field').dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })))

test('a cached popup can be discarded without keeping shared bytes, or restore them on return', async () => {
  localStorage.clear()
  const { api } = backend(working(), [queued('typed in Desktop')])
  const one = await mountAt(api, 'root')
  let two
  try {
    await pick([textFile('shared.txt', 'both')])
    const [{ id }] = JSON.parse(localStorage.getItem(KEPT)).files
    two = await mountAt(api, 'second')
    await editIn(two)
    window.dispatchEvent(new window.PageTransitionEvent('pagehide', { persisted: true }))
    await act(async () => one.in('.rk-attachment-remove').click())
    await settle()
    assert.equal(await product.bytes().get(id), null, 'no leftover bytes if the cached page never returns')
    window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true }))
    await settle()
    await pressIn(two, 'Escape')
    await settle()
    assert.deepEqual(pillsIn(two), ['file:shared.txt'])
    assert.equal(await (await product.bytes().get(id)).text(), 'both')
  } finally {
    await act(async () => one.root.unmount())
    if (two) await act(async () => two.root.unmount())
    document.getElementById('second')?.remove()
  }
})

test('a file another popup holds open in an edit keeps its bytes when one popup removes it', async () => {
  localStorage.clear()
  const { api } = backend(working(), [queued('typed in Desktop')])
  const one = await mountAt(api, 'root')
  let two = null
  try {
    await pick([textFile('shared.txt', 'both')])
    const [{ id }] = JSON.parse(localStorage.getItem(KEPT)).files
    two = await mountAt(api, 'second')
    assert.deepEqual(pillsIn(two), ['file:shared.txt'])
    await editIn(two)
    window.dispatchEvent(new window.PageTransitionEvent('pagehide', { persisted: true }))
    window.dispatchEvent(new window.PageTransitionEvent('pageshow', { persisted: true }))
    await act(async () => one.in('.rk-attachment-remove').click())
    await settle()
    assert.deepEqual(pillsIn(one), [])
    assert.ok(await product.bytes().get(id), 'still there for the other popup')
    await pressIn(two, 'Escape')
    await settle()
    assert.deepEqual(pillsIn(two), ['file:shared.txt'])
    await act(async () => two.root.unmount())
    two = await mountAt(api, 'second')
    assert.deepEqual(pillsIn(two), ['file:shared.txt'], 'never gone when it opens again')
  } finally {
    await act(async () => one.root.unmount())
    if (two) await act(async () => two.root.unmount())
    document.getElementById('second')?.remove()
  }
})

test('a file a closed popup\'s unanswered save set aside keeps its bytes when another popup removes it', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [queued('typed in Desktop')])
  const one = await mountAt(api, 'root')
  let two = null
  try {
    await pick([textFile('shared.txt', 'both')])
    two = await mountAt(api, 'second')
    await editIn(two)
    await typeIn(two, 'edited words')
    await pressIn(two, 'Enter')
    assert.equal(posts.at(-1).body.action, 'edit', 'the save is out')
    await act(async () => two.root.unmount())
    await act(async () => one.in('.rk-attachment-remove').click())
    await settle()
    two = await mountAt(api, 'second')
    assert.equal(two.in('.rk-composer-field').value, 'edited words', 'the save that is out comes back')
    await pressIn(two, 'Escape')
    await settle()
    assert.deepEqual(pillsIn(two), ['file:shared.txt'], 'its draft\'s file still has its bytes')
  } finally {
    await act(async () => one.root.unmount())
    if (two) await act(async () => two.root.unmount())
    document.getElementById('second')?.remove()
  }
})

test('Edit pressed after Enter while a file is read opens on an empty box: the sent draft is never set aside again', async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [queued('typed in Desktop')])
  const root = await mount(api)
  try {
    const reading = slow(textFile())
    await type('my words')
    await pick([reading.file])
    await press('Enter')
    await editFirst()
    await reading.release()
    assert.equal(posts.length, 1)
    assert.equal(posts[0].body.text, 'my words')
    assert.equal(field().value, 'typed in Desktop')
    await press('Escape')
    await settle()
    assert.equal(field().value, '', 'the words went: they never come back as a draft')
    assert.deepEqual(pills(), [])
  } finally {
    await act(async () => root.unmount())
  }
})

for (const draft of ['my words', 'typed in Desktop']) test(`Enter after Edit during a file read never sends the draft “${draft}”`, async () => {
  localStorage.clear()
  const { api, posts } = backend(working(), [queued('typed in Desktop')])
  const root = await mount(api)
  try {
    const reading = slow(textFile())
    await type(draft)
    await pick([reading.file])
    await editFirst()
    await press('Enter')
    await reading.release()
    assert.equal(posts.length, 0)
    assert.equal(field().value, 'typed in Desktop')
    await press('Escape')
    await settle()
    assert.equal(field().value, draft)
    assert.deepEqual(pills(), ['file:notes.txt'], 'the draft comes back whole, once')
    assert.equal(posts.length, 0)
  } finally {
    await act(async () => root.unmount())
  }
})
