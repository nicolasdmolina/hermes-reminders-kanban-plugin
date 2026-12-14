// Files and pictures from the Reply and Ask for changes box (ticket 11), as Message Hermes takes
// them (ticket 07): picked from the "+" menu, dropped or pasted, they show as pills over the field
// and go with the reply, also alone. The submission carries their bytes, never a path; one that got
// no answer posts the same key and the same bytes again, also from a popup opened again. A send
// waits for files still being read, and opening the box never drops bytes it does not name.
// Mounted TaskConversation over a fake backend.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'

import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<body><div id="root"></div><div id="elsewhere"></div></body>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.localStorage = dom.window.localStorage
globalThis.FileReader = dom.window.FileReader
// The box tells the board to read again with window events; they must be this window's own.
globalThis.CustomEvent = dom.window.CustomEvent
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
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

const link = more => ({ status: 'resolved', binding: { task: 't_1', profile: 'default' }, comments: [], attempts: [], occurrence_ids: [], ...more })
const MODES = {
  question: { link: link({ state: 'question', question: 'Which shade?', actions: ['comment'] }), attention: { token: 'tok', kind: 'question', payload: { reason: 'Which shade?' } }, box: 'Reply', action: 'reply' },
  result: { link: link({ state: 'result', result: 'Painted it blue.', result_run: 4, actions: ['accept'] }), attention: { token: 'tok', kind: 'review', run_id: 4, payload: { summary: 'Painted it blue.' } }, box: 'Review', action: 'request_changes' },
  choices: { link: link({ state: 'question', question: 'Which shade?', actions: ['comment'] }), attention: { token: 'tok', kind: 'question', payload: { reason: 'Which shade?', choices: ['Navy', 'Teal'] } }, box: 'Reply', action: 'reply' }
}

function backend(name) {
  const mode = MODES[name]
  const posts = []
  const api = {
    get: async path =>
      path.includes('/chat?')
        ? { status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat: { session: 's1', running: false, queued: 0, queue: [], truncated: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }] } }
        : path === '/attention'
          ? { status: 'ok', tasks: [{ task_id: 't_1', attention: mode.attention }] }
          : path === '/occurrences' ? { status: 'ok', tasks: [] } : mode.link,
    post: (path, body) => new Promise((resolve, reject) => posts.push({ path, body, resolve, reject }))
  }
  return { api, posts, mode }
}

async function mount(api, at = 'root') {
  const root = createRoot(document.getElementById(at))
  await act(async () => root.render(createElement(product.TaskConversation, { api, dest: { owner: 'owner', link: 'link', profile: 'default' }, footer: null, onClose: () => {}, title: 'Paint the fence' })))
  await settle()
  return root
}

async function settle() {
  for (let round = 0; round < 6; round += 1) await act(async () => new Promise(resolve => setTimeout(resolve, 0)))
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]
const textFile = (name = 'plan.md', body = '# plan') => new window.File([body], name, { type: 'text/markdown' })
const pngFile = (name = 'shot.png') => new window.File([new Uint8Array(PNG)], name, { type: 'image/png' })
const b64 = bytes => Buffer.from(bytes).toString('base64')
const PLAN = { kind: 'file', name: 'plan.md', data: `data:text/markdown;base64,${b64('# plan')}` }
const SHOT = { kind: 'image', name: 'shot.png', data: `data:image/png;base64,${b64(PNG)}` }

const box = (name, root = document) => root.querySelector(`section[aria-label="${MODES[name].box}"]`)
// where: the mount a box is in, when two are open at once.
const field = (name, where = document) => box(name, where).querySelector('.rk-composer-field')
const round = name => box(name).querySelector('.rk-composer .rk-send')
const pills = name => [...box(name).querySelectorAll('.rk-attachment')].map(pill => `${pill.dataset.kind}:${pill.querySelector('.rk-attachment-name').textContent}${pill.dataset.missing ? ' (gone)' : ''}`)
const chips = row => [...row.querySelectorAll('.rk-attachment-chip')].map(chip => `${chip.dataset.kind}:${chip.textContent}`)
const note = name => box(name).querySelector('.rk-composer-note')?.textContent ?? null

async function pick(name, files, where = document) {
  const input = box(name, where).querySelector('.rk-attach-input[data-pick="files"]')
  Object.defineProperty(input, 'files', { configurable: true, value: files })
  await act(async () => input.dispatchEvent(new window.Event('change', { bubbles: true })))
  await settle()
}
async function drop(name, files) {
  for (const type of ['dragenter', 'drop']) {
    const event = new window.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files, dropEffect: 'none' } })
    await act(async () => field(name).dispatchEvent(event))
  }
  await settle()
}
async function type(name, text, where = document) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field(name, where), text)
    field(name, where).dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
const press = (name, where = document) => act(async () => field(name, where).dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))

test('a reply goes with files alone, in the order added, and shows them while it is sent', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const root = await mount(api)
  try {
    assert.equal(round('question').disabled, true, 'nothing to send yet')
    await pick('question', [textFile()])
    await drop('question', [pngFile()])
    assert.deepEqual(pills('question'), ['file:plan.md', 'image:shot.png'])
    assert.equal(round('question').disabled, false, 'files alone can be sent')

    await press('question')
    await settle()
    assert.equal(posts.length, 1)
    assert.equal(posts[0].path, '/attention/submissions')
    assert.deepEqual(posts[0].body, { key: posts[0].body.key, task_id: 't_1', token: 'tok', action: 'reply', text: '', attachments: [PLAN, SHOT] })
    assert.ok(posts[0].body.attachments.every(item => !('path' in item)), 'never a path')

    await act(async () => posts[0].resolve({ status: 'submitted' }))
    await settle()
    const sending = document.querySelector('.rk-msg-you[data-pending="true"]')
    assert.deepEqual(chips(sending), ['file:plan.md', 'image:shot.png'])
    assert.equal(sending.querySelector('.rk-user-bubble'), null, 'no empty bubble for files alone')
    assert.deepEqual(pills('question'), [], 'the box is empty again')
    assert.equal(localStorage.getItem('rk-task-draft:owner:link:current:reply'), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('Ask for changes takes words and files together; Accept is unchanged', async () => {
  localStorage.clear()
  const { api, posts } = backend('result')
  const root = await mount(api)
  try {
    assert.ok(document.querySelector('.rk-accept'), 'Accept is still offered')
    await type('result', 'Use this shade')
    await pick('result', [pngFile()])
    await press('result')
    await settle()
    assert.deepEqual(posts[0].body, { key: posts[0].body.key, task_id: 't_1', token: 'tok', action: 'request_changes', text: 'Use this shade', attachments: [SHOT] })
  } finally {
    await act(async () => root.unmount())
  }
})

test('a reply with files that got no answer posts the same key and bytes again, also after the box opens again', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  let root = await mount(api)
  try {
    await type('question', 'This one')
    await pick('question', [textFile(), pngFile()])
    await press('question')
    await settle()
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await settle()
    // The kept reply is fixed: what it carries shows, with no Remove and no "+".
    assert.deepEqual(chips(box('question')), ['file:plan.md', 'image:shot.png'])
    assert.equal(box('question').querySelector('.rk-attachment-remove'), null)
    assert.equal(box('question').querySelector('.rk-attach-btn').disabled, true)
    const saved = JSON.parse(localStorage.getItem('rk-task-draft:owner:link:current:reply'))
    assert.ok(!JSON.stringify(saved).includes('base64'), 'the draft keeps descriptors, never bytes')
    assert.deepEqual(saved.sentFiles.map(item => item.name), ['plan.md', 'shot.png'])

    await press('question')
    await settle()
    assert.deepEqual(posts[1].body, posts[0].body, 'the same key, words and bytes')
    await act(async () => posts[1].reject(new Error('Failed to fetch')))
    await settle()

    await act(async () => root.unmount())
    root = await mount(api)
    await press('question')
    await settle()
    assert.equal(posts.length, 3)
    assert.deepEqual(posts[2].body, posts[0].body, 'one reply however often it is sent again')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a send waits for files still being read, so the words never go without them', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const root = await mount(api)
  try {
    let release
    const gate = new Promise(resolve => {
      release = resolve
    })
    const slow = textFile()
    const slice = slow.slice.bind(slow)
    slow.slice = (...span) => ({ arrayBuffer: () => gate.then(() => slice(...span).arrayBuffer()) })
    await type('question', 'With the plan')
    await pick('question', [slow])
    await press('question')
    await settle()
    assert.equal(posts.length, 0, 'nothing goes while the file is read')
    release()
    await settle()
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].body.attachments, [PLAN])
    assert.equal(posts[0].body.text, 'With the plan')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a file whose bytes are gone shows so, and the box will not send it', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const saved = { text: 'Here', files: [{ id: 'never-stored', kind: 'file', name: 'lost.md', size: 3, type: 'text/markdown' }] }
  localStorage.setItem('rk-task-draft:owner:link:current:reply', JSON.stringify(saved))
  const root = await mount(api)
  try {
    assert.deepEqual(pills('question'), ['file:lost.md (gone)'])
    await press('question')
    await settle()
    assert.equal(posts.length, 0)
    assert.equal(note('question'), 'A file in the box is gone. Remove it and add it again.')
    await act(async () => box('question').querySelector('.rk-attachment-remove').click())
    assert.equal(note('question'), null)
    await press('question')
    await settle()
    assert.deepEqual(posts[0].body, { key: posts[0].body.key, task_id: 't_1', token: 'tok', action: 'reply', text: 'Here' })
  } finally {
    await act(async () => root.unmount())
  }
})

test('a kept reply whose bytes are gone comes back to the box instead of going without them', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const lost = { id: 'never-stored', kind: 'file', name: 'lost.md', size: 3, type: 'text/markdown' }
  const saved = { text: 'Here', files: [lost], key: 'k-old', token: 'tok', sent: 'Here', sentFiles: [lost], seen: 0 }
  localStorage.setItem('rk-task-draft:owner:link:current:reply', JSON.stringify(saved))
  const root = await mount(api)
  try {
    await press('question')
    await settle()
    assert.equal(posts.length, 0, 'nothing is posted without its bytes')
    assert.equal(note('question'), 'A file in the box is gone. Remove it and add it again.')
    assert.deepEqual(pills('question'), ['file:lost.md (gone)'])
    assert.equal(field('question').value, 'Here')
    await act(async () => box('question').querySelector('.rk-attachment-remove').click())
    await press('question')
    await settle()
    assert.notEqual(posts[0].body.key, 'k-old', 'a new send; if the old one landed, Hermes says it was already answered')
    assert.equal(posts[0].body.text, 'Here')
  } finally {
    await act(async () => root.unmount())
  }
})

test('opening the box elsewhere never drops bytes this box still names', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const KEY = 'rk-task-draft:owner:link:current:reply'
  let root = await mount(api)
  try {
    await pick('question', [textFile()])
    const draft = localStorage.getItem(KEY)
    // Another window opens the same box from an older draft that does not name the file yet.
    localStorage.removeItem(KEY)
    const other = await mount(api, 'elsewhere')
    await act(async () => other.unmount())
    // This box opens again with its own draft: the bytes are still there.
    localStorage.setItem(KEY, draft)
    await act(async () => root.unmount())
    root = await mount(api)
    assert.deepEqual(pills('question'), ['file:plan.md'])
    await press('question')
    await settle()
    assert.deepEqual(posts[0].body.attachments, [PLAN])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a reply with files shows them in the task record, and alone without a bubble', async () => {
  localStorage.clear()
  const { api } = backend('question')
  const comments = [
    { id: 1, author: 'reminders-kanban:a', body: 'Use this', created_at: 1001, attachments: [{ kind: 'file', name: 'plan.md' }] },
    { id: 2, author: 'reminders-kanban:b', body: '', created_at: 1002, attachments: [{ kind: 'image', name: 'shot.png' }] }
  ]
  const get = api.get
  api.get = async path => (path.includes('/chat?') ? { status: 'resolved', task_id: 't_1', chat: null } : path === '/attention' || path === '/occurrences' ? get(path) : { ...(await get(path)), comments })
  const root = await mount(api)
  try {
    const yours = [...document.querySelectorAll('.rk-msg-you')]
    assert.deepEqual(yours.map(row => chips(row)), [['file:plan.md'], ['image:shot.png']])
    assert.ok(yours[0].querySelector('.rk-user-bubble'))
    assert.equal(yours[1].querySelector('.rk-user-bubble'), null)
  } finally {
    await act(async () => root.unmount())
  }
})

// Lifecycle and recovery (Sol's review of ticket 11): a send never goes without what is still
// being read, a quick reply never takes the box's draft, a late answer stays on its own thread,
// an unreadable file never locks the box, and closing it mid-read leaves no bytes behind.

const KEY = 'rk-task-draft:owner:link:current:reply'
const gated = () => {
  let release
  const gate = new Promise(resolve => {
    release = resolve
  })
  return { gate, release }
}
const slowRead = (file, gate) => {
  const slice = file.slice.bind(file)
  file.slice = (...span) => ({ arrayBuffer: () => gate.then(() => slice(...span).arrayBuffer()) })
  return file
}
const emptyFile = () => new window.File([], 'empty.md', { type: 'text/markdown' })
const unreadable = name => {
  const file = textFile(name)
  file.slice = () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError')) })
  return file
}
async function pasteImage(name) {
  await act(async () => box(name).querySelector('.rk-attach-btn').click())
  const item = [...box(name).querySelectorAll('[role="menu"] .rk-attach-item')].find(entry => entry.textContent === 'Paste image')
  await act(async () => item.click())
}
async function withClipboard(clipboard, run) {
  Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: clipboard })
  const File = globalThis.File
  globalThis.File = window.File
  try {
    await run()
  } finally {
    globalThis.File = File
    delete globalThis.navigator.clipboard
  }
}
// Every byte write and drop the box makes, by id.
function watchBytes() {
  const store = product.bytes()
  const put = store.put
  const dropped = store.drop
  const seen = { put: [], dropped: [], hold: null }
  store.put = async (id, blob) => {
    if (seen.hold) await seen.hold
    seen.put.push(id)
    return put(id, blob)
  }
  store.drop = async ids => {
    seen.dropped.push(...ids)
    return dropped(ids)
  }
  seen.restore = () => {
    store.put = put
    store.drop = dropped
  }
  return seen
}

test('Paste image holds a send until the picture is read; the words never go alone', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const { gate, release } = gated()
  const clipboard = { read: () => gate.then(() => [{ types: ['image/png'], getType: async () => new window.Blob([new Uint8Array(PNG)], { type: 'image/png' }) }]) }
  await withClipboard(clipboard, async () => {
    const root = await mount(api)
    try {
      await type('question', 'With the shot')
      await pasteImage('question')
      await press('question')
      await settle()
      assert.equal(posts.length, 0, 'nothing goes while the clipboard is read')
      release()
      await settle()
      assert.equal(posts.length, 1)
      assert.equal(posts[0].body.text, 'With the shot')
      assert.deepEqual(posts[0].body.attachments.map(item => [item.kind, item.name]), [['image', 'Pasted image.png']])
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('a paste or add that fails or is refused cancels the waiting send and keeps the draft and the good files', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const { gate, release } = gated()
  const clipboard = { read: () => gate.then(() => [{ types: ['image/png'], getType: async () => Promise.reject(new Error('denied')) }]) }
  await withClipboard(clipboard, async () => {
    const root = await mount(api)
    try {
      await type('question', 'With the shot')
      await pick('question', [textFile()])
      await pasteImage('question')
      await press('question')
      release()
      await settle()
      assert.equal(posts.length, 0, 'the waiting send is cancelled')
      assert.equal(note('question'), 'Clipboard paste failed')
      assert.equal(field('question').value, 'With the shot')
      assert.deepEqual(pills('question'), ['file:plan.md'])

      const slow = gated()
      await pick('question', [slowRead(pngFile(), slow.gate), emptyFile()])
      await press('question')
      slow.release()
      await settle()
      assert.equal(posts.length, 0, 'a refused file cancels it too')
      assert.equal(note('question'), 'empty.md is empty.')
      assert.deepEqual(pills('question'), ['file:plan.md', 'image:shot.png'])

      await pick('question', [unreadable('broken.md')])
      assert.equal(note('question'), "broken.md couldn't be added.")
      assert.deepEqual(pills('question'), ['file:plan.md', 'image:shot.png'])
      await press('question')
      await settle()
      assert.equal(posts.length, 1, 'a file that cannot be read is said, never sent; the next send is deliberate')
      assert.deepEqual(posts[0].body.attachments, [PLAN, SHOT])
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('an unreadable file in the box never holds the send: it can be removed or added again', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const root = await mount(api)
  const Reader = globalThis.FileReader
  try {
    await type('question', 'Here')
    await pick('question', [textFile()])
    globalThis.FileReader = class {
      readAsDataURL() {
        setTimeout(() => {
          this.error = new Error('NotReadableError')
          this.onerror()
        })
      }
    }
    await press('question')
    await settle()
    globalThis.FileReader = Reader
    assert.equal(posts.length, 0)
    assert.equal(note('question'), 'A file in the box is gone. Remove it and add it again.')
    assert.deepEqual(pills('question'), ['file:plan.md (gone)'])
    await act(async () => box('question').querySelector('.rk-attachment-remove').click())
    await pick('question', [textFile()])
    await press('question')
    await settle()
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].body.attachments, [PLAN])
  } finally {
    globalThis.FileReader = Reader
    await act(async () => root.unmount())
  }
})

test('a quick reply leaves the box draft, its files and their bytes for later, also when sent again', async () => {
  localStorage.clear()
  const { api, posts } = backend('choices')
  let root = await mount(api)
  const rows = () => [...box('choices').querySelectorAll('.rk-quick-row')]
  try {
    await act(async () => rows().find(row => row.dataset.own).click())
    await type('choices', 'Not yet')
    await pick('choices', [textFile()])
    await act(async () => rows()[0].click())
    await settle()
    assert.deepEqual(posts[0].body, { key: posts[0].body.key, task_id: 't_1', token: 'tok', action: 'reply', text: 'Navy' })
    await act(async () => posts[0].resolve({ status: 'submitted' }))
    await settle()
    assert.deepEqual(JSON.parse(localStorage.getItem(KEY)), { text: 'Not yet', files: [{ ...JSON.parse(localStorage.getItem(KEY)).files[0], name: 'plan.md' }] })
    await act(async () => root.unmount())
    root = await mount(api)
    assert.equal(field('choices').value, 'Not yet')
    assert.deepEqual(pills('choices'), ['file:plan.md'])
    await press('choices')
    await settle()
    assert.deepEqual(posts[1].body.attachments, [PLAN], 'the bytes are still there')
    await act(async () => posts[1].reject(new Error('Failed to fetch')))
    await settle()
    await act(async () => root.unmount())

    // A quick reply whose answer was lost, sent again after the box opens again.
    localStorage.clear()
    root = await mount(api)
    await act(async () => rows().find(row => row.dataset.own).click())
    await type('choices', 'Not yet')
    await pick('choices', [textFile()])
    await act(async () => rows()[1].click())
    await settle()
    await act(async () => posts[2].reject(new Error('Failed to fetch')))
    await settle()
    await act(async () => root.unmount())
    root = await mount(api)
    await press('choices')
    await settle()
    assert.deepEqual([posts[3].body.key, posts[3].body.text], [posts[2].body.key, 'Teal'])
    await act(async () => posts[3].resolve({ status: 'submitted' }))
    await settle()
    assert.equal(field('choices').value, 'Not yet')
    assert.deepEqual(pills('choices'), ['file:plan.md'])
    const kept = JSON.parse(localStorage.getItem(KEY))
    assert.equal(kept.key, undefined, 'only the receipt goes')
    assert.equal(kept.text, 'Not yet')
    assert.ok(await product.bytes().get(kept.files[0].id), 'its bytes are kept')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a files-only draft stays open beside the choices', async () => {
  localStorage.clear()
  await product.bytes().put('kept-plan', textFile())
  localStorage.setItem(KEY, JSON.stringify({ text: '', files: [{ id: 'kept-plan', kind: 'file', name: 'plan.md', size: 6, type: 'text/markdown' }] }))
  const { api } = backend('choices')
  const root = await mount(api)
  try {
    assert.deepEqual(pills('choices'), ['file:plan.md'])
    assert.equal(box('choices').querySelector('.rk-composer').hidden, false, 'not hidden behind the choices')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a reply answered after the occurrence on screen changed stays on its own thread', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const both = { occurrence_ids: ['o-1', 'o-2'], current_occurrence_id: 'o-2' }
  const now = { ...MODES.question.link, ...both, selected_occurrence_id: 'o-2' }
  const earlier = link({ ...both, selected_occurrence_id: 'o-1', state: 'done', result: 'Painted it.', binding: { task: 't_0', profile: 'default' }, actions: [] })
  const get = api.get
  const gate = { status: 'resolved', task_id: 't_0', now: Date.now() / 1000, chat: { session: 's0', running: false, queued: 0, queue: [], truncated: false, entries: [{ kind: 'user', id: 'm0', at: 900, text: 'Paint the gate' }] } }
  api.get = async path =>
    path.includes('occurrence=o-1') ? (path.includes('/chat?') ? gate : earlier) : path.includes('/chat?') || path === '/attention' || path === '/occurrences' ? get(path) : now
  const root = await mount(api)
  try {
    await type('question', 'Navy')
    await pick('question', [textFile()])
    await press('question')
    await settle()
    const select = document.querySelector('.rk-tl-occurrence select')
    await act(async () => {
      select.value = 'o-1'
      select.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await settle()
    assert.equal(box('question'), null, 'the earlier occurrence is on screen')
    await act(async () => posts[0].resolve({ status: 'submitted' }))
    await settle()
    assert.ok(document.body.textContent.includes('Paint the gate'), "the earlier occurrence's thread shows")
    assert.equal(document.querySelector('.rk-msg-you[data-pending="true"]'), null)
  } finally {
    await act(async () => root.unmount())
  }
})

test('closing the box mid-read leaves no bytes behind, and drops only what that add wrote', async () => {
  localStorage.clear()
  const { api } = backend('question')
  const seen = watchBytes()
  let root = await mount(api)
  try {
    await pick('question', [textFile()])
    const [kept] = seen.put
    // A file still being read when the box closes is never written.
    const slow = gated()
    await pick('question', [slowRead(pngFile(), slow.gate)])
    await act(async () => root.unmount())
    slow.release()
    await settle()
    assert.deepEqual(seen.put, [kept])
    // One whose write was out when the box closed is dropped once it lands.
    root = await mount(api)
    const write = gated()
    seen.hold = write.gate
    await pick('question', [pngFile()])
    await act(async () => root.unmount())
    write.release()
    await settle()
    const late = seen.put.at(-1)
    assert.notEqual(late, kept)
    assert.deepEqual(seen.dropped, [late], 'only the late write is dropped')
    assert.equal(await product.bytes().get(late), null)
    assert.ok(await product.bytes().get(kept), 'the draft keeps its file')
    seen.hold = null
    root = await mount(api)
    assert.deepEqual(pills('question'), ['file:plan.md'])
  } finally {
    seen.restore()
    await act(async () => root.unmount())
  }
})

// Sol's second review: a send settles only its own receipt and draft, a send that waited never
// goes to a question that replaced its own, and closing the box never strands what it just stored.

// GET /attention names the question on screen by its token. ask(token) brings in the next one, as
// a new question or result arriving in the open box; ask.token = token sets it for the next read.
// ask(null): the task is briefly out of the feed, with no token to send to.
function asks(api, name) {
  const get = api.get
  const ask = async token => {
    ask.token = token
    await act(async () => window.dispatchEvent(new window.CustomEvent('rk:attention-event', { detail: { taskIds: ['t_1'] } })))
    await settle()
  }
  ask.token = MODES[name].attention.token
  api.get = path => (path === '/attention' ? Promise.resolve({ status: 'ok', tasks: ask.token ? [{ task_id: 't_1', attention: { ...MODES[name].attention, token: ask.token } }] : [] }) : get(path))
  return ask
}
const quickRows = (name, where = document) => [...box(name, where).querySelectorAll('.rk-quick-row')]
const ALREADY = { status: 'conflict', reason: 'attention_already_submitted', submission: { key: 'k-old', status: 'submitted' } }

test('a reply that loses to one already saved stays in the box with its files, and never goes on by itself', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const ask = asks(api, 'question')
  const lost = { id: 'never-stored', kind: 'file', name: 'lost.md', size: 3, type: 'text/markdown' }
  localStorage.setItem(KEY, JSON.stringify({ text: 'Here', files: [lost], key: 'k-old', token: 'tok', sent: 'Here', sentFiles: [lost], seen: 0 }))
  let root = await mount(api)
  try {
    // The kept reply's file is gone, so it comes back to the box; a new one goes in its place.
    await press('question')
    await settle()
    await act(async () => box('question').querySelector('.rk-attachment-remove').click())
    await type('question', 'Here, with the plan')
    await pick('question', [textFile()])
    await press('question')
    await settle()
    // The first one had reached Hermes after all: it is the answer, this one never went.
    await act(async () => posts[0].resolve(ALREADY))
    await settle()
    assert.equal(note('question'), 'This was already answered.')
    assert.equal(field('question').value, 'Here, with the plan')
    assert.deepEqual(pills('question'), ['file:plan.md'])
    const saved = JSON.parse(localStorage.getItem(KEY))
    assert.equal(saved.key, undefined, 'only its receipt goes')
    assert.equal(saved.text, 'Here, with the plan')
    assert.ok(await product.bytes().get(saved.files[0].id), 'its bytes stay')

    // The next question comes while the box is closed: the draft waits for the person.
    await act(async () => root.unmount())
    ask.token = 'tok2'
    root = await mount(api)
    assert.equal(field('question').value, 'Here, with the plan')
    assert.deepEqual(pills('question'), ['file:plan.md'])
    assert.equal(posts.length, 1, 'nothing goes to the next question by itself')
    await press('question')
    await settle()
    assert.deepEqual([posts[1].body.token, posts[1].body.text, posts[1].body.attachments], ['tok2', 'Here, with the plan', [PLAN]])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a typed reply that reads like a choice, sent again from its row, leaves nothing to send twice', async () => {
  localStorage.clear()
  const { api, posts } = backend('choices')
  const root = await mount(api)
  try {
    await act(async () => quickRows('choices').find(row => row.dataset.own).click())
    await type('choices', 'Navy')
    await pick('choices', [textFile()])
    await press('choices')
    await settle()
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await settle()
    await act(async () => quickRows('choices')[0].click())
    await settle()
    assert.deepEqual(posts[1].body, posts[0].body, 'the same key, words and bytes')
    await act(async () => posts[1].resolve({ status: 'submitted' }))
    await settle()
    assert.equal(localStorage.getItem(KEY), null, 'what it sent is not kept as a draft')
    assert.equal(field('choices').value, '')
    assert.deepEqual(pills('choices'), [])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a late answer to an earlier reply never clears a newer draft or the next question\'s kept reply', async () => {
  for (const name of ['choices', 'question']) {
    localStorage.clear()
    const { api, posts } = backend(name)
    const ask = asks(api, name)
    let root = await mount(api)
    try {
      // A reply goes out, and the box closes before its answer.
      if (name === 'choices') await act(async () => quickRows(name)[0].click())
      else {
        await type(name, 'Navy')
        await press(name)
      }
      await settle()
      await act(async () => root.unmount())
      // The next question; its reply gets no answer and is kept to send again.
      ask.token = 'tok2'
      root = await mount(api)
      if (name === 'choices') await act(async () => quickRows(name)[1].click())
      else {
        await type(name, 'Teal instead')
        await press(name)
      }
      await settle()
      await act(async () => posts[1].reject(new Error('Failed to fetch')))
      await settle()
      const next = JSON.parse(localStorage.getItem(KEY))
      assert.equal(next.key, posts[1].body.key)
      // The first reply's answer comes in late.
      await act(async () => posts[0].resolve({ status: 'submitted' }))
      await settle()
      assert.deepEqual(JSON.parse(localStorage.getItem(KEY)), next, `${name}: the newer draft and kept reply stay`)
      await act(async () => root.unmount())
      root = await mount(api)
      if (name === 'choices') await act(async () => quickRows(name)[1].click())
      else await press(name)
      await settle()
      assert.deepEqual(posts[2].body, posts[1].body, `${name}: sent again under its own key`)
    } finally {
      await act(async () => root.unmount())
    }
  }
})

test('a send waiting on a paste or a file never goes to a question that replaced its own', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const ask = asks(api, 'question')
  const { gate, release } = gated()
  const clipboard = { read: () => gate.then(() => [{ types: ['image/png'], getType: async () => new window.Blob([new Uint8Array(PNG)], { type: 'image/png' }) }]) }
  await withClipboard(clipboard, async () => {
    const root = await mount(api)
    try {
      await type('question', 'With the shot')
      await pasteImage('question')
      await press('question')
      await ask('tok2')
      release()
      await settle()
      assert.equal(posts.length, 0, 'not to the new question')
      assert.equal(note('question'), 'The task changed. Your draft is kept.')
      assert.equal(field('question').value, 'With the shot')
      assert.deepEqual(pills('question'), ['image:Pasted image.png'])

      const slow = gated()
      await pick('question', [slowRead(textFile(), slow.gate)])
      await press('question')
      await ask('tok3')
      slow.release()
      await settle()
      assert.equal(posts.length, 0, 'nor after a file pick')
      assert.deepEqual(pills('question'), ['image:Pasted image.png', 'file:plan.md'])

      // Sending it to the question now on screen is the person's own call.
      await press('question')
      await settle()
      assert.deepEqual([posts[0].body.token, posts[0].body.text, posts[0].body.attachments.map(item => item.name)], ['tok3', 'With the shot', ['Pasted image.png', 'plan.md']])
    } finally {
      await act(async () => root.unmount())
    }
  })
})

test('Enter pressed before the reply controls load sends once they do', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const { gate, release } = gated()
  const get = api.get
  api.get = path => (path === '/attention' ? gate.then(() => get(path)) : get(path))
  const root = await mount(api)
  try {
    // The task shows without its reply controls once it has waited for them.
    await act(async () => new Promise(resolve => setTimeout(resolve, 1100)))
    await settle()
    await type('question', 'Navy')
    await press('question')
    await settle()
    assert.equal(posts.length, 0)
    release()
    await settle()
    assert.deepEqual([posts[0]?.body.token, posts[0]?.body.text], ['tok', 'Navy'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('closing the box before a new file is saved with the draft drops that file\'s bytes, and only those', async () => {
  localStorage.clear()
  const { api } = backend('question')
  await product.bytes().put('theirs', textFile())
  const seen = watchBytes()
  let root = await mount(api)
  try {
    await pick('question', [textFile()])
    const [kept] = seen.put
    const write = gated()
    seen.hold = write.gate
    await pick('question', [pngFile()])
    // Its bytes land, and the box closes before the draft that names them is saved.
    await act(async () => {
      write.release()
      for (let round = 0; round < 6; round += 1) await new Promise(resolve => setTimeout(resolve, 0))
      root.unmount()
    })
    await settle()
    const late = seen.put.at(-1)
    assert.notEqual(late, kept)
    assert.deepEqual(JSON.parse(localStorage.getItem(KEY)).files.map(item => item.id), [kept])
    assert.deepEqual(seen.dropped, [late], 'only what was never saved is dropped')
    assert.equal(await product.bytes().get(late), null)
    assert.ok(await product.bytes().get(kept), 'the draft keeps its file')
    assert.ok(await product.bytes().get('theirs'), 'bytes this box never wrote stay')
    seen.hold = null
    root = await mount(api)
    assert.deepEqual(pills('question'), ['file:plan.md'])
  } finally {
    seen.restore()
    await act(async () => root.unmount())
  }
})

// Sol's third review: whatever settles a send (its answer, late or not, or Hermes moving on) goes
// by the saved draft, the one place every box for this task keeps. It clears only what that send
// made, word for word and file for file; a draft or kept reply saved since stays, with its bytes.

test('a late answer in one box never clears what another box saved since, nor its bytes', async () => {
  for (const name of ['question', 'choices']) {
    localStorage.clear()
    const { api, posts } = backend(name)
    const ask = asks(api, name)
    const elsewhere = document.getElementById('elsewhere')
    let roots = [await mount(api)]
    try {
      // This box sends, typed with a file or as a quick reply, and its answer is slow.
      if (name === 'choices') await act(async () => quickRows(name)[0].click())
      else {
        await type(name, 'Navy')
        await pick(name, [textFile()])
        await press(name)
      }
      await settle()
      // Another box opens on the next question and replies to it; that answer is lost.
      ask.token = 'tok2'
      roots.push(await mount(api, 'elsewhere'))
      if (name === 'choices') await act(async () => quickRows(name, elsewhere)[1].click())
      else {
        await type(name, 'Teal', elsewhere)
        await press(name, elsewhere)
      }
      await settle()
      await act(async () => posts[1].reject(new Error('Failed to fetch')))
      await settle()
      const newer = JSON.parse(localStorage.getItem(KEY))
      assert.equal(newer.key, posts[1].body.key)
      // The first box's answer comes in.
      await act(async () => posts[0].resolve({ status: 'submitted' }))
      await settle()
      assert.deepEqual(JSON.parse(localStorage.getItem(KEY)), newer, `${name}: the other box's draft and kept reply stay`)
      for (const item of newer.sentFiles ?? []) assert.ok(await product.bytes().get(item.id), `${name}: with their bytes`)
      for (const root of roots.splice(0)) await act(async () => root.unmount())
      roots = [await mount(api)]
      if (name === 'choices') await act(async () => quickRows(name)[1].click())
      else await press(name)
      await settle()
      assert.deepEqual(posts[2].body, posts[1].body, `${name}: sent again under its own key and bytes`)
    } finally {
      for (const root of roots) await act(async () => root.unmount())
    }
  }
})

test('a kept reply sent again from its row leaves the edits made while the question was away', async () => {
  localStorage.clear()
  const { api, posts } = backend('choices')
  const ask = asks(api, 'choices')
  const root = await mount(api)
  try {
    await act(async () => quickRows('choices').find(row => row.dataset.own).click())
    await type('choices', 'Navy')
    await pick('choices', [textFile()])
    await press('choices')
    await settle()
    await act(async () => posts[0].reject(new Error('Failed to fetch')))
    await settle()
    const [first] = JSON.parse(localStorage.getItem(KEY)).sentFiles.map(item => item.id)
    // The question is out of the feed for a moment: the box opens, and the person changes the
    // words and puts another plan.md in place of the first.
    await ask(null)
    await type('choices', 'Navy blue')
    await act(async () => box('choices').querySelector('.rk-attachment-remove').click())
    await pick('choices', [textFile('plan.md', '# other plan')])
    const [second] = JSON.parse(localStorage.getItem(KEY)).files.map(item => item.id)
    assert.notEqual(second, first)
    // It is back. The kept reply's row sends that reply as it went, and only that.
    await ask('tok')
    await act(async () => quickRows('choices')[0].click())
    await settle()
    assert.deepEqual(posts[1].body, posts[0].body, 'the same key, words and bytes')
    await act(async () => posts[1].resolve({ status: 'submitted' }))
    await settle()
    assert.equal(field('choices').value, 'Navy blue')
    assert.deepEqual(pills('choices'), ['file:plan.md'])
    const saved = JSON.parse(localStorage.getItem(KEY))
    assert.equal(saved.key, undefined, 'only its receipt goes')
    assert.deepEqual([saved.text, saved.files.map(item => item.id)], ['Navy blue', [second]])
    assert.ok(await product.bytes().get(second), 'the new file keeps its bytes')
    assert.equal(await product.bytes().get(first), null, 'what went is no longer held')
  } finally {
    await act(async () => root.unmount())
  }
})

test('a reply with files is never taken as answered by a copy with the same words and file names', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const ask = asks(api, 'question')
  // The thread comes to hold a reply "Here" with a plan.md: the first one, with other bytes.
  let landed = false
  const copy = { id: 1, author: 'reminders-kanban:k-old', body: 'Here', created_at: 1001, attachments: [{ kind: 'file', name: 'plan.md' }] }
  const get = api.get
  api.get = async path => (path.includes('/chat?') || path === '/attention' || path === '/occurrences' ? get(path) : { ...(await get(path)), comments: landed ? [copy] : [] })
  const lost = { id: 'never-stored', kind: 'file', name: 'plan.md', size: 6, type: 'text/markdown' }
  localStorage.setItem(KEY, JSON.stringify({ text: 'Here', files: [lost], key: 'k-old', token: 'tok', sent: 'Here', sentFiles: [lost], seen: 0 }))
  let root = await mount(api)
  const kept = async phase => {
    assert.equal(field('question').value, 'Here', phase)
    assert.deepEqual(pills('question'), ['file:plan.md'], phase)
    const saved = JSON.parse(localStorage.getItem(KEY))
    assert.equal(saved.key, undefined, `${phase}: only its receipt goes`)
    assert.equal(saved.files.length, 1, phase)
    assert.ok(await product.bytes().get(saved.files[0].id), `${phase}: its bytes stay`)
    return saved
  }
  try {
    // The kept reply's file is gone, so the same words go again with another plan.md.
    await press('question')
    await settle()
    await act(async () => box('question').querySelector('.rk-attachment-remove').click())
    await pick('question', [textFile('plan.md', '# other plan')])
    await press('question')
    await settle()
    const [replacement] = posts[0].body.attachments
    assert.notEqual(replacement.data, PLAN.data)
    // The first one had landed: the next question and its copy come before this one's answer.
    landed = true
    await ask('tok2')
    assert.equal(JSON.parse(localStorage.getItem(KEY)).key, posts[0].body.key, 'nothing settles while its send is out')
    await act(async () => posts[0].resolve(ALREADY))
    await settle()
    const saved = await kept('answered')

    // Its answer lost instead, the box opens on the next question with that copy in the thread.
    await act(async () => root.unmount())
    localStorage.setItem(KEY, JSON.stringify({ ...saved, key: 'k-new', token: 'tok2', sent: 'Here', sentFiles: saved.files, seen: 0 }))
    ask.token = 'tok3'
    root = await mount(api)
    assert.deepEqual((await kept('opened again')).files, saved.files)
  } finally {
    await act(async () => root.unmount())
  }
})

test('choosing another occurrence while a reply is answered shows that occurrence, however late its read', async () => {
  localStorage.clear()
  const { api, posts } = backend('question')
  const both = { occurrence_ids: ['o-1', 'o-2'], current_occurrence_id: 'o-2' }
  const now = { ...MODES.question.link, ...both, selected_occurrence_id: 'o-2' }
  const earlier = link({ ...both, selected_occurrence_id: 'o-1', state: 'done', result: 'Painted it.', binding: { task: 't_0', profile: 'default' }, actions: [] })
  const get = api.get
  const thread = { status: 'resolved', task_id: 't_0', now: Date.now() / 1000, chat: { session: 's0', running: false, queued: 0, queue: [], truncated: false, entries: [{ kind: 'user', id: 'm0', at: 900, text: 'Paint the gate' }] } }
  const slow = gated()
  api.get = async path =>
    path.includes('occurrence=o-1') ? (path.includes('/chat?') ? thread : slow.gate.then(() => earlier)) : path.includes('/chat?') || path === '/attention' || path === '/occurrences' ? get(path) : now
  const root = await mount(api)
  try {
    await type('question', 'Navy')
    await press('question')
    await settle()
    const select = document.querySelector('.rk-tl-occurrence select')
    await act(async () => {
      select.value = 'o-1'
      select.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await settle()
    // An attention event, then the reply's answer, come while o-1 is still being read.
    await act(async () => window.dispatchEvent(new window.CustomEvent('rk:attention-event', { detail: { taskIds: ['t_1'] } })))
    await settle()
    assert.ok(box('question'), 'the answered occurrence stays on screen until o-1 is read')
    await act(async () => posts[0].resolve({ status: 'submitted' }))
    await settle()
    slow.release()
    await settle()
    assert.ok(document.body.textContent.includes('Paint the gate'), "the chosen occurrence's thread shows")
    assert.equal(box('question'), null)
    assert.equal(document.querySelector('.rk-tl-occurrence select').value, 'o-1')
    assert.equal(document.querySelector('.rk-msg-you[data-pending="true"]'), null)
  } finally {
    await act(async () => root.unmount())
  }
})

// Sol's fifth review: a kept reply this box took from the saved draft is settled only by what this
// box reads after taking it; a kept reply whose file is gone leaves the draft as it is now; and a
// send's reread is for the occurrence it answered.

test('a kept reply another box saved stays until this box reads its question, then the next', async () => {
  for (const [name, reread] of [['question', 'fails'], ['choices', 'fails'], ['question', 'slow'], ['choices', 'slow']]) {
    localStorage.clear()
    const { api, posts } = backend(name)
    const ask = asks(api, name)
    // hold: what this box's next read of the task gets, when it is not the usual answer.
    const asked = api.get
    let hold = null
    api.get = path => (hold && !path.includes('/chat?') && path !== '/attention' && path !== '/occurrences' ? hold() : asked(path))
    const elsewhere = document.getElementById('elsewhere')
    const root = await mount(api)
    try {
      if (name === 'choices') await act(async () => quickRows(name)[0].click())
      else {
        await type(name, 'Navy')
        await pick(name, [textFile()])
        await press(name)
      }
      await settle()
      // Another box replies to the next question, keeps that reply unanswered, and closes.
      ask.token = 'tok2'
      const other = await mount(api, 'elsewhere')
      if (name === 'choices') await act(async () => quickRows(name, elsewhere)[1].click())
      else {
        await type(name, 'Teal', elsewhere)
        await press(name, elsewhere)
      }
      await settle()
      await act(async () => posts[1].reject(new Error('Failed to fetch')))
      await settle()
      await act(async () => other.unmount())
      const newer = JSON.parse(localStorage.getItem(KEY))
      assert.equal(newer.key, posts[1].body.key)
      // This box's answer comes in. Its read of the task after it fails, or is still out.
      const slow = gated()
      hold = reread === 'fails' ? () => Promise.reject(new Error('Failed to fetch')) : () => slow.gate.then(() => MODES[name].link)
      await act(async () => posts[0].resolve({ status: 'submitted' }))
      await settle()
      assert.deepEqual(JSON.parse(localStorage.getItem(KEY)), newer, `${name}, read ${reread}: the other box's kept reply stays`)
      if (name === 'question' && reread === 'slow') {
        await press(name)
        await settle()
        assert.equal(posts.length, 2, 'Enter cannot resubmit the old question during refresh')
        assert.deepEqual(JSON.parse(localStorage.getItem(KEY)), newer, 'the newer reply keeps its retry key')
      }
      hold = null
      slow.release()
      await settle()
      await ask('tok2')
      assert.deepEqual(JSON.parse(localStorage.getItem(KEY)), newer, `${name}, read ${reread}: on its own question too`)
      // Hermes moves past that question: now it settles like any kept reply.
      await ask('tok3')
      assert.equal(JSON.parse(localStorage.getItem(KEY))?.key, undefined, `${name}, read ${reread}: and goes once Hermes moved on`)
    } finally {
      await act(async () => root.unmount())
    }
  }
})

test('a kept reply whose file is gone, sent again from its row, leaves the draft as it is now', async () => {
  localStorage.clear()
  const { api, posts } = backend('choices')
  const ask = asks(api, 'choices')
  const lost = { id: 'never-stored', kind: 'file', name: 'plan.md', size: 6, type: 'text/markdown' }
  localStorage.setItem(KEY, JSON.stringify({ text: 'Navy', files: [lost], key: 'k-old', token: 'tok', sent: 'Navy', sentFiles: [lost], seen: 0 }))
  const root = await mount(api)
  try {
    // The question is out of the feed for a moment: the box opens, and the person changes the
    // words and puts another plan.md in place of the one whose bytes are gone.
    await ask(null)
    await type('choices', 'Navy blue')
    await act(async () => box('choices').querySelector('.rk-attachment-remove').click())
    await pick('choices', [textFile('plan.md', '# other plan')])
    const [second] = JSON.parse(localStorage.getItem(KEY)).files.map(item => item.id)
    // It is back. The kept reply can't go again without its file: only that reply goes.
    await ask('tok')
    await act(async () => quickRows('choices')[0].click())
    await settle()
    assert.equal(posts.length, 0, 'nothing is posted without its bytes')
    assert.equal(field('choices').value, 'Navy blue')
    assert.deepEqual(pills('choices'), ['file:plan.md'])
    const saved = JSON.parse(localStorage.getItem(KEY))
    assert.equal(saved.key, undefined, 'only its receipt goes')
    assert.deepEqual([saved.text, saved.files.map(item => item.id)], ['Navy blue', [second]])
    assert.ok(await product.bytes().get(second), 'the new file keeps its bytes')
    assert.equal(note('choices'), "That reply's file is gone. Your draft is kept.")
    await press('choices')
    await settle()
    assert.notEqual(posts[0].body.key, 'k-old')
    assert.deepEqual([posts[0].body.text, posts[0].body.attachments], ['Navy blue', [{ kind: 'file', name: 'plan.md', data: `data:text/markdown;base64,${b64('# other plan')}` }]])
  } finally {
    await act(async () => root.unmount())
  }
})

for (const mode of ['question', 'result']) test(`${mode === 'result' ? 'Accept' : 'Reply'} never takes over a pending occurrence switch`, async () => {
  localStorage.clear()
  const { api, posts } = backend(mode)
  const both = { occurrence_ids: ['o-1', 'o-2'], current_occurrence_id: 'o-2' }
  const now = { ...MODES[mode].link, ...both, selected_occurrence_id: 'o-2' }
  const earlier = link({ ...both, selected_occurrence_id: 'o-1', state: 'done', result: 'Painted it.', binding: { task: 't_0', profile: 'default' }, actions: [] })
  const get = api.get
  const thread = { status: 'resolved', task_id: 't_0', now: Date.now() / 1000, chat: { session: 's0', running: false, queued: 0, queue: [], truncated: false, entries: [{ kind: 'user', id: 'm0', at: 900, text: 'Paint the gate' }] } }
  // o-1's first read is slow; any read of it after that fails.
  const slow = gated()
  let reads = 0
  api.get = async path =>
    reads && path === '/occurrences' ? { status: 'ok', tasks: [{ task_id: 't_1', key: 'o-2', review: true }] } :
    path.includes('occurrence=o-1')
      ? path.includes('/chat?')
        ? thread
        : (reads += 1) === 1 ? slow.gate.then(() => earlier) : Promise.reject(new Error('Failed to fetch'))
      : path.includes('/chat?') || path === '/attention' || path === '/occurrences' ? get(path) : now
  const root = await mount(api)
  try {
    const select = document.querySelector('.rk-tl-occurrence select')
    await act(async () => {
      select.value = 'o-1'
      select.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await settle()
    if (mode === 'result') {
      await act(async () => document.querySelector('.rk-accept').click())
      await settle()
      assert.deepEqual(posts[0].body, { action: 'accept', occurrence_id: 'o-2', run_id: 4 })
      await act(async () => posts[0].resolve({ status: 'ok', tasks: [{ task_id: 't_1', status: 'done', completion: { status: 'completed' } }] }))
    } else {
      await type('question', 'Navy')
      await press('question')
      await settle()
      await act(async () => posts[0].resolve({ status: 'submitted' }))
    }
    await settle()
    slow.release()
    await settle()
    assert.equal(reads, 1, 'o-1 is read once, by its own choosing')
    assert.ok(document.body.textContent.includes('Paint the gate'), "the chosen occurrence's thread shows")
    assert.equal(box(mode), null)
    assert.equal(document.querySelector('.rk-tl-occurrence select').value, 'o-1')
  } finally {
    await act(async () => root.unmount())
  }
})

test('removing a file in one popup keeps the bytes when another saves its draft again', async () => {
  localStorage.clear()
  const { api } = backend('question')
  const first = await mount(api)
  await pick('question', [textFile()])
  const other = await mount(api, 'elsewhere')
  try {
    const id = JSON.parse(localStorage.getItem(KEY)).files[0].id
    await act(async () => box('question').querySelector('.rk-attachment-remove').click())
    await type('question', 'Use my plan', document.getElementById('elsewhere'))
    await settle()
    assert.equal(JSON.parse(localStorage.getItem(KEY)).files[0].id, id)
    assert.ok(await product.bytes().get(id), 'the saved file can be reopened')
  } finally {
    await act(async () => { first.unmount(); other.unmount() })
  }
})

for (const name of ['question', 'result']) {
  test(`${name} takes the working draft and its file together`, async () => {
    localStorage.clear()
    const { api, posts } = backend(name)
    const key = 'rk-task-draft:owner:link:current:say'
    const file = { id: 'carry', name: 'plan.md', kind: 'file', size: 6, type: 'text/markdown' }
    await product.bytes().put(file.id, textFile())
    localStorage.setItem(key, JSON.stringify({ taskId: 't_1', text: 'See plan', files: [file], rows: [] }))
    const root = await mount(api)
    try {
      assert.equal(field(name).value, 'See plan')
      await press(name)
      await settle()
      assert.deepEqual(posts[0].body.attachments, [PLAN])
      assert.equal(localStorage.getItem(key), null)
    } finally {
      await act(async () => root.unmount())
    }
  })
}
