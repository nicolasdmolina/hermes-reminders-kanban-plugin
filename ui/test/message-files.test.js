// File paths in the task chat (task-chat-parity ticket 03): a path a message names is a link, and
// clicking it opens the file's preview under that message. Mounted chat rows over a fake backend,
// drawn by the browser page's own Markdown reader, then the whole popup with a renderer that
// draws links as Desktop's does.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act, createElement } from 'react'

import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
// The browser page's stand-in SDK takes React from the host's global, as the dashboard gives it.
globalThis.__HERMES_PLUGIN_SDK__ = { React }
const { createRoot } = await import('react-dom/client')
const page = await loadPlugin(`export { ChatRows } from './src/task-link/ChatPreview.jsx'`, `export * from './src/task-link/dashboard/sdk.js'`)
// The popup, with message text drawn as Desktop draws it (helpers/host-markdown.jsx, from the
// HTML in fixtures/host-markdown.json): a link to a file becomes the host's own file card, and
// any other link opens a new window unless the click is caught.
const popup = await loadPlugin(`
  export { TaskConversation } from './src/task-link/TaskPanel.jsx'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export { MessageTextContent } from './test/helpers/host-markdown.jsx'
`)
// The messages both suites read (tests/test_chat_file_paths.py checks the backend gives these).
const MESSAGES = JSON.parse(await readFile(new URL('./fixtures/chat-file-spans.json', import.meta.url), 'utf8'))

const dest = { owner: 'owner', link: 'link', profile: 'default' }
const place = (text, label, index) => {
  const token = label.replaceAll('`', '')
  return { index, start: text.indexOf(label), end: text.indexOf(label) + label.length, label, token, name: token.split('/').pop() }
}
const ASKED = 'Summarise ~/in.txt'
const WROTE = 'Wrote `/out/report.md` and /out/shot.png. See [the site](https://example.com).'
const ROWS = [
  { kind: 'user', id: 'm1', at: 1000, text: ASKED, files: [place(ASKED, '~/in.txt', 0)] },
  { kind: 'assistant', id: 'm2', at: 1001, text: WROTE, files: [place(WROTE, '`/out/report.md`', 0), place(WROTE, '/out/shot.png', 1)] }
]
const REPORT = { status: 'ok', name: 'report.md', path: '/resolved/out/report.md', size: 8, kind: 'markdown', text: 'The **report** body' }
const SHOT = { status: 'ok', name: 'shot.png', path: '/resolved/out/shot.png', size: 4, kind: 'image', media_type: 'image/png', data: 'AAAA' }

/** A backend whose reads answer when the test says. */
function backend() {
  const reads = []
  return { reads, api: { get: path => new Promise((resolve, reject) => reads.push({ path, resolve, reject })) } }
}

// The rows in the thread's own list (TaskPanel.jsx Thread).
const listed = (api, { openFile = null, rows = ROWS, source = true } = {}) => {
  const files = source ? { api, dest, occurrence: null, openFile } : undefined
  return createElement('ol', { className: 'rk-thread', tabIndex: -1 }, createElement(page.ChatRows, { rows, files, onToggle: () => {}, board: () => null }))
}
async function mount(api, options) {
  const root = createRoot(document.getElementById('root'))
  await act(async () => root.render(listed(api, options)))
  return root
}
// A file link carries a key made when the page loads, so it is found by its shape and index.
const link = (row, index) => [...document.querySelectorAll(`[data-row="${row}"] a[href^="#rk-file-"]`)].find(anchor => new RegExp(`^#rk-file-[0-9a-f]{16}-${index}$`).test(anchor.getAttribute('href')))
const boxes = () => [...document.querySelectorAll('.rk-msg-file')]
const region = () => document.querySelector('.rk-msg-file [role="region"]')
const button = label => [...document.querySelectorAll('.rk-msg-file button')].find(item => item.textContent === label)
async function click(element) {
  const event = new window.MouseEvent('click', { bubbles: true, cancelable: true })
  await act(async () => element.dispatchEvent(event))
  return event
}
const answer = (read, body) => act(async () => read.resolve(body))

test('a path a message names is a link, and nothing else changes until it is clicked', async () => {
  const { api, reads } = backend()
  const root = await mount(api)
  try {
    assert.equal(link('user', 0).textContent, '~/in.txt')
    assert.equal(link('assistant', 0).innerHTML, '<code>/out/report.md</code>')
    assert.equal(link('assistant', 1).textContent, '/out/shot.png')
    // The link stays in the page: it opens no window of its own.
    assert.equal(link('assistant', 0).getAttribute('target'), null)
    assert.equal(document.querySelector('[data-row="assistant"] a[href="https://example.com"]').getAttribute('target'), '_blank')
    assert.deepEqual(boxes(), [])
    assert.deepEqual(reads, [])
  } finally {
    await act(async () => root.unmount())
  }
})

test('clicking a path shows its preview under that message, and clicking it again closes it', async () => {
  const { api, reads } = backend()
  const root = await mount(api)
  try {
    const event = await click(link('assistant', 0))
    assert.ok(event.defaultPrevented, 'the click goes nowhere else')
    assert.deepEqual(reads.map(read => read.path), ['/task-links/owner/link/chat/files/m2/0?profile=default'])
    assert.equal(boxes().length, 1)
    assert.ok(document.querySelector('[data-row="assistant"] .rk-msg-file'), 'under the message that names it')
    assert.equal(region().getAttribute('aria-busy'), 'true')
    assert.equal(region().textContent, 'Loading preview…')
    assert.equal(link('assistant', 0).getAttribute('aria-expanded'), 'true')
    assert.equal(link('assistant', 0).getAttribute('aria-controls'), region().id)

    await answer(reads[0], REPORT)
    assert.equal(region().getAttribute('aria-label'), 'Preview of report.md')
    assert.equal(region().getAttribute('aria-busy'), null)
    assert.equal(region().querySelector('strong').textContent, 'report')
    assert.equal(document.querySelector('.rk-msg-file .rk-file-name').textContent, 'report.md')
    assert.equal(document.querySelector('.rk-msg-file .rk-file-tile').textContent, 'MD')

    await click(link('assistant', 0))
    assert.deepEqual(boxes(), [])
    assert.equal(link('assistant', 0).getAttribute('aria-expanded'), 'false')
    assert.equal(reads.length, 1)
  } finally {
    await act(async () => root.unmount())
  }
})

test('another path in the message takes the preview, and Hide preview closes it', async () => {
  const { api, reads } = backend()
  const root = await mount(api)
  try {
    await click(link('assistant', 0))
    await click(link('assistant', 1))
    assert.deepEqual(reads.map(read => read.path.split('?')[0].split('/').slice(-2).join('/')), ['m2/0', 'm2/1'])
    // The first file's answer comes late: the preview is the second file's now.
    await answer(reads[0], REPORT)
    assert.equal(region().textContent, 'Loading preview…')
    await answer(reads[1], SHOT)
    const image = region().querySelector('img')
    assert.equal(image.getAttribute('src'), 'data:image/png;base64,AAAA')
    assert.equal(image.getAttribute('alt'), 'shot.png')
    assert.equal(boxes().length, 1)
    assert.equal(link('assistant', 0).getAttribute('aria-expanded'), 'false')
    assert.equal(link('assistant', 1).getAttribute('aria-expanded'), 'true')
    // A message keeps its own preview: your message's file opens beside it.
    await click(link('user', 0))
    assert.equal(boxes().length, 2)
    assert.equal(reads[2].path, '/task-links/owner/link/chat/files/m1/0?profile=default')
    await click(button('Hide preview'))
    assert.equal(boxes().length, 1)
  } finally {
    await act(async () => root.unmount())
  }
})

// A message from the shared list, as the one assistant row of a chat.
const shared = starts => {
  const message = MESSAGES.find(item => item.text.startsWith(starts))
  return [{ kind: 'assistant', id: 'm2', at: 1001, text: message.text, files: message.files }]
}
const asked = reads => reads.map(read => read.path.split('?')[0].split('/').slice(-2).join('/'))
const names = () => Array.from(document.querySelectorAll('.rk-msg-file .rk-file-name'), name => name.textContent)

test('a picture the message shows has its preview open under it without a click', async () => {
  const { api, reads } = backend()
  const rows = shared('![shot](/a/shot.png) and /c/d.md')
  const root = await mount(api, { rows })
  try {
    assert.deepEqual(asked(reads), ['m2/0'])
    assert.deepEqual(names(), ['shot.png'])
    assert.equal(region().getAttribute('aria-busy'), 'true')
    assert.equal(link('assistant', 0).textContent, 'shot')
    assert.equal(link('assistant', 0).getAttribute('aria-expanded'), 'true')
    assert.equal(link('assistant', 0).getAttribute('aria-controls'), region().id)
    assert.equal(link('assistant', 1).getAttribute('aria-expanded'), 'false')
    await answer(reads[0], SHOT)
    assert.equal(region().querySelector('img').getAttribute('src'), 'data:image/png;base64,AAAA')
    assert.ok(button('Hide preview'))

    // The path beside it is click to open, and opens under the picture, which stays.
    await click(link('assistant', 1))
    assert.deepEqual(names(), ['shot.png', 'd.md'])
    assert.equal(new Set(Array.from(document.querySelectorAll('.rk-msg-file [role="region"]'), box => box.id)).size, 2)
    assert.equal(link('assistant', 1).getAttribute('aria-controls'), document.querySelectorAll('.rk-msg-file [role="region"]')[1].id)
    await click(link('assistant', 1))
    assert.deepEqual(names(), ['shot.png'])

    // Hidden stays hidden: drawing the chat again opens nothing, and a click brings it back.
    await click(button('Hide preview'))
    assert.deepEqual(boxes(), [])
    assert.equal(link('assistant', 0).getAttribute('aria-expanded'), 'false')
    await act(async () => root.render(createElement('ol', null, createElement(page.ChatRows, { rows: rows.map(row => ({ ...row })), files: { api, dest, occurrence: null, openFile: null }, onToggle: () => {}, board: () => null }))))
    assert.deepEqual(boxes(), [])
    assert.equal(reads.length, 2)
    await click(link('assistant', 0))
    assert.deepEqual(asked(reads).slice(2), ['m2/0'])
    assert.deepEqual(names(), ['shot.png'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('Hide preview gives the keyboard back to the link whose preview it closed, and each box says which file its buttons are for', async () => {
  // Review round 4, F28: Hide took itself off the page and the keyboard with it, and every open
  // box's Hide had the one name.
  const { api, reads } = backend()
  const root = await mount(api, { openFile: async () => true, rows: shared('![shot](/a/shot.png) and /c/d.md') })
  try {
    await answer(reads[0], SHOT)
    await click(link('assistant', 1))
    await answer(reads[1], REPORT)
    const named = text => [...document.querySelectorAll('.rk-msg-file button')].filter(item => item.textContent === text)
    // The name starts with the words the button shows, and no words are added to the box.
    assert.deepEqual(named('Hide preview').map(item => item.getAttribute('aria-label')), ['Hide preview of shot.png', 'Hide preview of d.md'])
    assert.deepEqual(named('Open').map(item => item.getAttribute('aria-label')), ['Open shot.png', 'Open d.md'])
    assert.deepEqual(Array.from(document.querySelectorAll('.rk-msg-file .rk-file-row'), row => row.textContent), ['PNGshot.pngOpenHide preview', 'MDd.mdOpenHide preview'])
    const [, second] = named('Hide preview')
    second.focus()
    await click(second)
    assert.deepEqual(names(), ['shot.png'])
    assert.equal(document.activeElement, link('assistant', 1))
    // The picture that opened by itself goes back to its own link.
    const [first] = named('Hide preview')
    first.focus()
    await click(first)
    assert.deepEqual(boxes(), [])
    assert.equal(document.activeElement, link('assistant', 0))
    // Closing from the link itself leaves the keyboard on the link.
    await click(link('assistant', 1))
    link('assistant', 1).focus()
    await click(link('assistant', 1))
    assert.equal(document.activeElement, link('assistant', 1))
  } finally {
    await act(async () => root.unmount())
  }
})

test('Hide preview goes back to the link that opened the preview, and to the thread when no link is left', async () => {
  // Review round 5, F33: two links to one file share an index, and Hide went to the first.
  const twice = shared('[First](/tmp/report.md) and [Second](/tmp/report.md)')
  const links = () => [...document.querySelectorAll('[data-row="assistant"] a[href^="#rk-file-"]')]
  const hide = () => button('Hide preview')
  const press = async also => {
    hide().focus()
    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true })
    await act(async () => {
      hide().dispatchEvent(event)
      also?.()
    })
  }
  const { api, reads } = backend()
  const root = await mount(api, { rows: twice })
  try {
    assert.deepEqual(links().map(item => item.textContent), ['First', 'Second'])
    for (const [at, opener] of [[1, 'Second'], [0, 'First'], [1, 'Second']]) {
      await click(links()[at])
      await answer(reads.at(-1), REPORT)
      await press()
      assert.deepEqual(boxes(), [])
      assert.equal(document.activeElement.textContent, opener)
      assert.equal(document.activeElement, links()[at])
    }
    // A preview opened from one link and closed from the other: the next one opened is the one
    // Hide goes back to.
    await click(links()[1])
    await answer(reads.at(-1), REPORT)
    await click(links()[0])
    assert.deepEqual(boxes(), [])
    await click(links()[0])
    await answer(reads.at(-1), REPORT)
    await press()
    assert.equal(document.activeElement, links()[0])
    // A refresh that takes the link away as Hide is pressed (the message no longer names the
    // file): the keyboard goes to the thread's list, which is always there.
    const thread = document.querySelector('ol.rk-thread')
    await click(links()[1])
    await answer(reads.at(-1), REPORT)
    await press(() => root.render(listed(api, { rows: [{ kind: 'assistant', id: 'm2', at: 1001, text: 'Nothing to show.' }] })))
    assert.deepEqual([boxes().length, links().length], [0, 0])
    assert.equal(document.activeElement, thread)
    // And one that takes the whole message away.
    await act(async () => root.render(listed(api, { rows: twice })))
    await click(links()[1])
    await answer(reads.at(-1), REPORT)
    await press(() => root.render(listed(api, { rows: [] })))
    assert.equal(document.querySelector('[data-row]'), null)
    assert.equal(document.activeElement, thread)
  } finally {
    await act(async () => root.unmount())
  }
  // The popup's thread is that list, and it can take the keyboard.
  const popped = await openPopup(ROWS)
  try {
    const thread = document.querySelector('[data-row="assistant"]').closest('.rk-thread')
    assert.equal(thread.tagName, 'OL')
    assert.equal(thread.getAttribute('tabindex'), '-1')
  } finally {
    await act(async () => popped.unmount())
  }
})

test('a picture keeps the words the message gave it, and any other file its name', async () => {
  // Review round 4, F28: `![A descriptive plot](/tmp/a.png)` was shown with the alt text a.png.
  const { api, reads } = backend()
  const root = await mount(api, { rows: shared('![A descriptive plot](/tmp/a.png)') })
  try {
    await answer(reads[0], SHOT)
    assert.equal(region().querySelector('img').getAttribute('alt'), 'A descriptive plot')
    assert.equal(region().getAttribute('aria-label'), 'Preview of a.png')
  } finally {
    await act(async () => root.unmount())
  }
  // Review round 5, F34: the path written out first, then shown as a picture. The picture's
  // description speaks for the file, wherever in the message it comes; one with no words leaves
  // the name.
  for (const [starts, alt] of [['See /tmp/plot.png.', 'Paint coverage over time'], ['![](/tmp/plot.png) and ![Paint coverage', 'Paint coverage over time'], ['![](/a/shot.png) then', 'shot.png']]) {
    const told = backend()
    const drawn = await mount(told.api, { rows: shared(starts) })
    try {
      await answer(told.reads[0], SHOT)
      assert.equal(region().querySelector('img').getAttribute('alt'), alt, starts)
    } finally {
      await act(async () => drawn.unmount())
    }
  }
  // A path in the words that turns out to be a picture has no description: its name.
  const bare = backend()
  const other = await mount(bare.api)
  try {
    await click(link('assistant', 1))
    await answer(bare.reads[0], SHOT)
    assert.equal(region().querySelector('img').getAttribute('alt'), 'shot.png')
  } finally {
    await act(async () => other.unmount())
  }
})

test('a media line and a link to a picture open themselves; a path in the words does not', async () => {
  for (const [starts, opened] of [
    ['MEDIA:/tmp/plot.png', ['plot.png']],
    ['Chart: MEDIA: /tmp/plot.png:12', ['plot.png']], // the data file beside it is a link
    ['[the shot](/a/shot.png) and `/a/shot.png`', ['shot.png']],
    ['![](/a/shot.png) then ![ ](file:///a/my%20shot.png)', ['shot.png', 'my shot.png']]
  ]) {
    const { api, reads } = backend()
    const root = await mount(api, { rows: shared(starts) })
    try {
      assert.deepEqual(names(), opened, starts)
      assert.equal(reads.length, opened.length, starts)
    } finally {
      await act(async () => root.unmount())
    }
  }
  // A picture's path written bare or in backticks was never drawn as a picture: click to open.
  const { api, reads } = backend()
  const root = await mount(api)
  try {
    assert.equal(link('assistant', 1).textContent, '/out/shot.png')
    assert.deepEqual(boxes(), [])
    assert.deepEqual(reads, [])
  } finally {
    await act(async () => root.unmount())
  }
})

test('four pictures open themselves and the rest stay links', async () => {
  const { api, reads } = backend()
  const root = await mount(api, { rows: shared('![one](/p/1.png)') })
  try {
    assert.deepEqual(asked(reads), ['m2/0', 'm2/1', 'm2/2', 'm2/3'])
    assert.deepEqual(names(), ['1.png', '2.jpg', '3.gif', '4.webp'])
    assert.equal(link('assistant', 4).textContent, 'five')
    assert.equal(link('assistant', 4).getAttribute('aria-expanded'), 'false')
    // An answer goes to its own picture, whatever order they come back in.
    await answer(reads[2], { ...SHOT, name: '3.gif', data: 'CCCC' })
    await answer(reads[0], { ...SHOT, name: '1.png', data: 'BBBB' })
    const regions = [...document.querySelectorAll('.rk-msg-file [role="region"]')]
    assert.equal(regions[0].querySelector('img').getAttribute('src'), 'data:image/png;base64,BBBB')
    assert.equal(regions[2].querySelector('img').getAttribute('src'), 'data:image/png;base64,CCCC')
    assert.equal(regions[1].textContent, 'Loading preview…')
    // Hiding one opens no other, and the fifth opens on a click, beside the rest.
    await click([...document.querySelectorAll('.rk-msg-file button')].find(item => item.textContent === 'Hide preview'))
    assert.deepEqual(names(), ['2.jpg', '3.gif', '4.webp'])
    assert.equal(reads.length, 4)
    await click(link('assistant', 4))
    assert.deepEqual(names(), ['2.jpg', '3.gif', '4.webp', '5.png'])
    assert.deepEqual(asked(reads).slice(4), ['m2/4'])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a picture that cannot be shown says why where it would have been', async () => {
  for (const [body, words] of [
    [{ status: 'missing', name: 'shot.png' }, 'This file was moved or deleted.'],
    [{ status: 'refused', name: 'shot.png' }, "Hermes isn't allowed to show this file."],
    [{ status: 'too_large', name: 'shot.png', path: '/resolved/a/shot.png' }, 'Too large to preview.'],
    [new Error('500'), "Couldn't load the preview."]
  ]) {
    const { api, reads } = backend()
    const root = await mount(api, { rows: shared('![shot](/a/shot.png) and /c/d.md') })
    try {
      await act(async () => (body instanceof Error ? reads[0].reject(body) : reads[0].resolve(body)))
      assert.equal(region().textContent, words)
      assert.deepEqual(names(), ['shot.png'])
      assert.ok(button('Hide preview'))
    } finally {
      await act(async () => root.unmount())
    }
  }
})

test('a file that cannot be shown says why in place of the preview', async () => {
  const cases = [
    [{ status: 'missing', name: 'report.md' }, 'This file was moved or deleted.'],
    [{ status: 'refused', name: 'report.md' }, "Hermes isn't allowed to show this file."],
    [{ status: 'too_large', name: 'report.md', path: '/resolved/out/report.md' }, 'Too large to preview.'],
    [{ status: 'not_previewable', name: 'report.md', path: '/resolved/out/report.md' }, 'No preview for this kind of file.'],
    [{ status: 'unavailable', name: 'report.md' }, "Couldn't load the preview."],
    [new Error('404: Not Found'), "Couldn't load the preview."]
  ]
  for (const [body, words] of cases) {
    const { api, reads } = backend()
    const root = await mount(api, { openFile: async () => true })
    try {
      await click(link('assistant', 0))
      await act(async () => (body instanceof Error ? reads[0].reject(body) : reads[0].resolve(body)))
      assert.equal(region().textContent, words)
      // Open goes only to a file Hermes let through.
      assert.equal(Boolean(button('Open')), Boolean(body.path), words)
    } finally {
      await act(async () => root.unmount())
    }
  }
})

test('Open launches the file where Hermes found it, only on the Mac that has it', async () => {
  const opened = []
  const { api, reads } = backend()
  let root = await mount(api, { openFile: async path => (opened.push(path), opened.length === 1) })
  try {
    await click(link('assistant', 0))
    assert.equal(button('Open'), undefined, 'not before Hermes says where the file is')
    await answer(reads[0], REPORT)
    assert.equal(button('Open').getAttribute('aria-label'), 'Open report.md')
    await click(button('Open'))
    assert.deepEqual(opened, ['/resolved/out/report.md'])
    assert.equal(document.querySelector('.rk-msg-file [role="alert"]'), null)
    await click(button('Open'))
    assert.equal(document.querySelector('.rk-msg-file [role="alert"]').textContent, "Couldn't open it. It may have been moved or deleted.")
  } finally {
    await act(async () => root.unmount())
  }
  // Anywhere else (another Mac, the browser page) there is no Open.
  const elsewhere = backend()
  root = await mount(elsewhere.api)
  try {
    await click(link('assistant', 0))
    await answer(elsewhere.reads[0], REPORT)
    assert.equal(button('Open'), undefined)
    assert.ok(button('Hide preview'))
  } finally {
    await act(async () => root.unmount())
  }
})

test('other links and messages without files are left alone', async () => {
  const { api, reads } = backend()
  let root = await mount(api)
  try {
    const event = await click(document.querySelector('[data-row="assistant"] a[href="https://example.com"]'))
    assert.equal(event.defaultPrevented, false)
    assert.deepEqual(reads, [])
  } finally {
    await act(async () => root.unmount())
  }
  // Rows drawn without a backend to read from (an earlier run's thread) keep their text as written.
  root = await mount(api, { source: false })
  try {
    assert.equal(document.querySelector('a[href^="#rk-file-"]'), null)
    assert.match(document.querySelector('[data-row="assistant"]').textContent, /Wrote \/out\/report\.md and \/out\/shot\.png\./)
  } finally {
    await act(async () => root.unmount())
  }
})

test('a link whose name runs over two lines is clickable on the browser page, like the path beside it', async () => {
  const message = MESSAGES.find(item => item.text.startsWith('[Report\nv2]('))
  const { api, reads } = backend()
  const root = await mount(api, { rows: [{ kind: 'assistant', id: 'm2', at: 1001, text: message.text, files: message.files }] })
  try {
    assert.equal(link('assistant', 0).textContent, 'Report v2')
    assert.equal(link('assistant', 1).textContent, '/tmp/notes.md')
    assert.equal(document.querySelector('[data-row="assistant"] .rk-dash-md').textContent, 'Report v2 and /tmp/notes.md')
    await click(link('assistant', 0))
    await click(link('assistant', 1))
    assert.deepEqual(reads.map(read => read.path.split('?')[0].split('/').slice(-2).join('/')), ['m2/0', 'm2/1'])
  } finally {
    await act(async () => root.unmount())
  }
})

/** The task's popup over a chat holding `entries`; `reads` collects the file previews it asks for. */
async function openPopup(entries, reads = [], file = REPORT) {
  const chat = { status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat: { session: 's1', running: false, queued: 0, queue: [], truncated: false, entries } }
  const task = { status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'active', host_status: 'running', actions: [], comments: [], attempts: [], occurrence_ids: [] }
  const api = {
    get: async path => {
      if (path.includes('/chat/files/')) return reads.push(path), file
      return path.includes('/chat?') ? chat : path === '/attention' || path === '/occurrences' ? { status: 'ok', tasks: [] } : task
    },
    post: async () => ({})
  }
  const root = createRoot(document.getElementById('root'))
  await act(async () => root.render(createElement(popup.TaskConversation, { api, dest, onClose: () => {}, openFile: async () => true, title: 'Report' })))
  await act(async () => {})
  return root
}
// Desktop's file card has no mark of its own: it is a file's name, titled with its path, beside
// the buttons that open it (apps/desktop/src/components/chat/preview-attachment.tsx).
const CARD = /<span title="[^"]*">[^<]*<\/span><button/
const TABLE = JSON.parse(await readFile(new URL('./fixtures/host-markdown.json', import.meta.url), 'utf8'))
const hostHtml = text => TABLE[text].active
const hostCards = () => Array.from(document.querySelectorAll('[data-row] span[title] ~ button:last-child'), card => card.previousElementSibling.previousElementSibling.getAttribute('title'))

test('in the popup a click on a path is caught before Desktop acts on it', async () => {
  const reads = []
  const root = await openPopup(ROWS, reads)
  try {
    const anchor = link('assistant', 0)
    assert.equal(anchor.getAttribute('target'), '_blank')
    for (const type of ['auxclick', 'click']) {
      const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, button: type === 'click' ? 0 : 1 })
      await act(async () => anchor.dispatchEvent(event))
      assert.ok(event.defaultPrevented, type)
    }
    assert.deepEqual(reads, ['/task-links/owner/link/chat/files/m2/0?profile=default'])
    assert.equal(region().getAttribute('aria-label'), 'Preview of report.md')
    assert.ok(button('Open'))
  } finally {
    await act(async () => root.unmount())
  }
})

test('a link the message wrote itself in a file link\'s shape previews nothing', async () => {
  const text = '[Appendix](#rk-file-0) and /out/report.md'
  const rows = [{ kind: 'assistant', id: 'm2', at: 1001, text, files: [place(text, '/out/report.md', 0)] }]
  // The browser page: the message's own link stays the text it is.
  const { api, reads } = backend()
  let root = await mount(api, { rows })
  try {
    assert.equal(document.querySelectorAll('[data-row="assistant"] a').length, 1)
    assert.match(document.querySelector('[data-row="assistant"]').textContent, /\[Appendix\]\(#rk-file-0\) and \/out\/report\.md/)
    assert.equal(link('assistant', 0).textContent, '/out/report.md')
  } finally {
    await act(async () => root.unmount())
  }
  // Desktop draws a fragment link as a link, and the popup made no such link: links off.
  root = await openPopup(rows, reads)
  try {
    const row = document.querySelector('[data-row="assistant"]')
    assert.ok(row.querySelector('[data-preview-only]'))
    assert.equal(row.querySelector('a'), null)
    assert.match(row.textContent, /Appendix and \/out\/report\.md/)
    assert.deepEqual(reads, [])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a message that writes this page\'s own file link opens no preview: only links the page made do', async () => {
  // The key is in every link the page draws, so a reader of the page can copy it into a message.
  const keyOf = () => /^#rk-file-([0-9a-f]{16})-/.exec(document.querySelector('a[href^="#rk-file-"]').getAttribute('href'))[1]
  const rowsWith = key => {
    const text = `[Open the notes](#rk-file-${key}-0) beside /out/secret.md`
    return [{ kind: 'assistant', id: 'm2', at: 1001, text, files: [place(text, '/out/secret.md', 0)] }]
  }
  // Desktop: the message is drawn with links off, so there is nothing to click.
  const reads = []
  let root = await openPopup(ROWS, reads)
  const key = keyOf()
  await act(async () => root.unmount())
  root = await openPopup(rowsWith(key), reads)
  try {
    const row = document.querySelector('[data-row="assistant"]')
    assert.ok(row.querySelector('[data-preview-only]'))
    assert.equal(row.querySelector('a'), null)
    assert.match(row.textContent, /Open the notes beside \/out\/secret\.md/)
    assert.deepEqual(hostCards(), [])
    assert.deepEqual(reads, [])
  } finally {
    await act(async () => root.unmount())
  }
  // The browser page: the written link is a plain fragment link, and a click on it reads nothing.
  const { api, reads: asked } = backend()
  root = await mount(api)
  const pageKey = keyOf()
  await act(async () => root.unmount())
  root = await mount(api, { rows: rowsWith(pageKey) })
  try {
    const anchors = [...document.querySelectorAll('[data-row="assistant"] a')]
    assert.deepEqual(anchors.map(anchor => anchor.textContent), ['Open the notes'])
    const event = await click(anchors[0])
    assert.equal(event.defaultPrevented, false)
    assert.equal(anchors[0].getAttribute('aria-expanded'), null)
    assert.deepEqual(asked, [])
    assert.deepEqual(boxes(), [])
  } finally {
    await act(async () => root.unmount())
  }
})

test('no message draws a file card of the host\'s own behind the popup', async () => {
  // The renderer here is the host's: a file link it is handed whole is a file card.
  const { hostMarkdown } = await loadPlugin(`export { hostMarkdown } from './test/helpers/host-markdown.jsx'`, '')
  // Handed the messages as written, it would draw a card for most of them and a local picture
  // for others.
  const written = MESSAGES.filter(message => message.inert || message.files.some(file => message.text.includes(`[${file.label}](`)))
  assert.ok(written.filter(message => CARD.test(hostMarkdown(message.text))).length >= 10, 'the table holds file links')
  assert.ok(written.filter(message => /<img alt="[^"]*" src="file:/.test(hostMarkdown(message.text))).length >= 2, 'the table holds local pictures')

  const entries = MESSAGES.flatMap((message, at) => [
    { kind: 'user', id: `u${at}`, at: 1000 + at * 2, text: message.text, files: message.files.length ? message.files : undefined, inert: message.inert },
    { kind: 'assistant', id: `a${at}`, at: 1001 + at * 2, text: message.text, files: message.files.length ? message.files : undefined, inert: message.inert }
  ])
  const root = await openPopup(entries)
  try {
    const drawn = [...document.querySelectorAll('[data-row="assistant"]')]
    assert.equal(drawn.length, MESSAGES.length)
    assert.deepEqual(hostCards(), [])
    for (const [at, message] of MESSAGES.entries()) {
      const row = drawn[at]
      // The message's own words: a picture's preview, open under them, is the popup's.
      const words = selector => [...row.querySelectorAll(selector)].filter(element => !element.closest('.rk-msg-file'))
      // A message this reader could not rewrite is drawn with the host's links off, as written.
      assert.equal(words('[data-preview-only]').length > 0, Boolean(message.inert), message.text)
      if (message.inert) assert.deepEqual(row.querySelectorAll('a, img, .rk-msg-file').length, 0, message.text)
      // The others keep their links: one for each place, each to a file of the plugin's own.
      else assert.deepEqual(words('a').map(anchor => /^#rk-file-[0-9a-f]{16}-(\d+)$/.exec(anchor.getAttribute('href'))?.[1]).filter(Boolean).map(Number), message.files.map(file => file.index), message.text)
      // Its pictures are open under it, four at most, and nothing else is.
      const pictures = [...new Set((message.inert ? [] : message.files).filter(file => file.picture).map(file => file.name))].slice(0, 4)
      assert.deepEqual(Array.from(row.querySelectorAll('.rk-msg-file .rk-file-name'), name => name.textContent), pictures, message.text)
    }
    // A picture that is a link to a file: as text, with neither the picture nor a file card.
    const thumb = drawn[MESSAGES.findIndex(message => message.text.startsWith('[![thumb]('))]
    assert.equal(thumb.querySelector('[data-preview-only]').textContent, 'thumb and /c/d.md')
    assert.equal(drawn[MESSAGES.findIndex(message => message.text.includes('[Report [v2]]'))].querySelector('a[href^="#rk-file-"]').textContent, 'Report [v2]')
  } finally {
    await act(async () => root.unmount())
  }
})

test('what the host draws is read back: a message the backend called clean is drawn with links off when it is not', async () => {
  // Each of these got past the backend in a review; here it is handed over as if it still did.
  const missed = ['[Report](#pre[1]view/%2Ftmp%2Freport.md) and /c/d.md', '<img src="/tmp/plot.png" alt="Plot"> and /c/d.md', '![shot](/a/shot.png) and /c/d.md']
  // With no place of its own, then with the path beside it linked.
  for (const [text, files] of [...missed.map(text => [text, undefined]), ...missed.slice(1).map(text => [text, [place(text, '/c/d.md', 0)]])]) {
    const reads = []
    const root = await openPopup([{ kind: 'assistant', id: 'm2', at: 1001, text, files }, { kind: 'user', id: 'm3', at: 1002, text, files }], reads)
    try {
      for (const kind of ['assistant', 'user']) {
        const row = document.querySelector(`[data-row="${kind}"]`)
        assert.ok(row.querySelector('[data-preview-only]'), text)
        assert.equal(row.querySelector('a, img, button'), null, text)
        assert.match(row.textContent, /and \/c\/d\.md/)
        assert.equal(row.style.visibility, '')
      }
      assert.deepEqual(hostCards(), [])
      assert.deepEqual(reads, [])
    } finally {
      await act(async () => root.unmount())
    }
  }
})

test('a file card the host draws after the first paint flips the message too', async () => {
  const text = 'See the report and `/out/notes.md`.'
  const card = hostHtml('See [the report](/out/report.md) and `/out/notes.md`.')
  // The host stand-in swaps the card in when told (helpers/host-markdown.jsx).
  let arrive = null
  globalThis.hostLate = (drawn, previewOnly) => (drawn === text && !previewOnly ? { html: card, when: go => (arrive = go) } : null)
  const reads = []
  const root = await openPopup([{ kind: 'assistant', id: 'm2', at: 1001, text }], reads)
  try {
    const row = document.querySelector('[data-row="assistant"]')
    assert.equal(row.querySelector('[data-preview-only]'), null)
    await act(async () => arrive())
    assert.ok(row.querySelector('[data-preview-only]'), 'drawn again with links off')
    assert.deepEqual(hostCards(), [])
    assert.equal(row.style.visibility, '')
    assert.match(row.textContent, /See the report and \/out\/notes\.md\./)
  } finally {
    delete globalThis.hostLate
    await act(async () => root.unmount())
  }
})

test('in the popup a picture opens itself only while the message is drawn with its links, and closes when it is not', async () => {
  const rows = shared('![shot](/a/shot.png) and /c/d.md')
  const card = hostHtml('See [the report](/out/report.md) and `/out/notes.md`.')
  let arrive = null
  globalThis.hostLate = (drawn, previewOnly) => (drawn.startsWith('[shot](#rk-file-') && !previewOnly ? { html: card, when: go => (arrive = go) } : null)
  const reads = []
  const root = await openPopup(rows, reads, SHOT)
  try {
    assert.deepEqual(reads, ['/task-links/owner/link/chat/files/m2/0?profile=default'])
    assert.equal(region().querySelector('img').getAttribute('alt'), 'shot')
    assert.ok(button('Open'))
    // The picture's own preview is not something the host drew: the message keeps its links.
    assert.equal(document.querySelector('[data-row="assistant"] [data-preview-only]'), null)
    await act(async () => arrive())
    assert.ok(document.querySelector('[data-row="assistant"] [data-preview-only]'))
    assert.deepEqual(boxes(), [])
    assert.equal(reads.length, 1)
  } finally {
    delete globalThis.hostLate
    await act(async () => root.unmount())
  }
  // A message the backend called inert opens nothing, whatever places it is handed.
  const inert = await openPopup(rows.map(row => ({ ...row, inert: true })), reads, SHOT)
  try {
    assert.deepEqual(boxes(), [])
    assert.equal(reads.length, 1)
  } finally {
    await act(async () => inert.unmount())
  }
})

test('in the popup a picture whose description holds a tag that ends its line still shows', async () => {
  // Review round 4, F27: `[<p>Plot</p>](#…)` came back from the host as three links, the message
  // was drawn with its links off and the picture was gone. The link is written without the tag.
  const reads = []
  const root = await openPopup(shared('![<p>Plot</p>](/tmp/plot.png)'), reads, SHOT)
  try {
    assert.equal(document.querySelector('[data-row="assistant"] [data-preview-only]'), null)
    assert.equal(link('assistant', 0).textContent, 'Plot')
    assert.equal(document.querySelectorAll('[data-row="assistant"] a').length, 1)
    assert.deepEqual(reads, ['/task-links/owner/link/chat/files/m2/0?profile=default'])
    assert.equal(region().querySelector('img').getAttribute('src'), 'data:image/png;base64,AAAA')
  } finally {
    await act(async () => root.unmount())
  }
  // A file link's label the same way, beside a picture with a rule in its description.
  const both = await openPopup(shared('[<p>Report</p>](/tmp/report.md) and ![a<hr>b](/tmp/plot.png)'), [], SHOT)
  try {
    assert.equal(document.querySelector('[data-row="assistant"] [data-preview-only]'), null)
    assert.deepEqual([link('assistant', 0).textContent, link('assistant', 1).textContent], ['Report', 'a b'])
    assert.deepEqual(names(), ['plot.png'])
  } finally {
    await act(async () => both.unmount())
  }
})

test('in the popup a web picture that fails to load leaves the message its links', async () => {
  const reads = []
  const root = await openPopup(shared('![thumb](https://example.com/thumb.png) beside'), reads)
  try {
    const row = document.querySelector('[data-row="assistant"]')
    const slot = row.querySelector('[data-slot="aui_markdown-image"]')
    assert.match(slot.querySelector('img').getAttribute('src'), /^https:/)
    // The host swaps its own line into the picture's slot, then the picture as the gateway got it.
    for (const later of ['Couldn\'t load thumb.png. <button type="button">Open image</button>', '<button aria-label="Open image" type="button"><img alt="thumb" src="data:image/png;base64,AAAA"></button>']) {
      await act(async () => (slot.innerHTML = later))
      await act(async () => {})
      assert.equal(row.querySelector('[data-preview-only]'), null, later)
      assert.equal(link('assistant', 0).textContent, '/tmp/report.md')
    }
    await click(link('assistant', 0))
    assert.deepEqual(reads, ['/task-links/owner/link/chat/files/m2/0?profile=default'])
    // A picture the host never drew from the web is still a local one: links off.
    await act(async () => slot.insertAdjacentHTML('afterend', '<span data-slot="aui_markdown-image"><img alt="x" src="data:image/png;base64,AAAA"></span>'))
    await act(async () => {})
    assert.ok(row.querySelector('[data-preview-only]'))
    assert.deepEqual(boxes(), [])
  } finally {
    await act(async () => root.unmount())
  }
})

test('a click on a link opens a preview only when the host drew that link for one of the popup\'s places', async () => {
  const reads = []
  const root = await openPopup(ROWS, reads)
  try {
    // A second link with the page's own target, put in and clicked before anything else runs.
    const real = link('assistant', 0)
    const copy = real.cloneNode(true)
    copy.textContent = 'Notes'
    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true })
    await act(async () => {
      real.parentElement.append(copy)
      copy.dispatchEvent(event)
    })
    assert.ok(event.defaultPrevented)
    assert.deepEqual(reads, [])
    assert.deepEqual(boxes(), [])
    assert.ok(document.querySelector('[data-row="assistant"] [data-preview-only]'))
  } finally {
    await act(async () => root.unmount())
  }
})

test('on the browser page every place stays a link', async () => {
  const { api } = backend()
  for (const message of MESSAGES.filter(message => !message.inert && message.files.length)) {
    const root = await mount(api, { rows: [{ kind: 'assistant', id: 'm2', at: 1001, text: message.text, files: message.files }] })
    try {
      assert.equal(document.querySelectorAll('[data-row="assistant"] a[href^="#rk-file-"]').length, message.files.length, message.text)
      const event = await click(document.querySelector('[data-row="assistant"] a[href^="#rk-file-"]'))
      assert.ok(event.defaultPrevented, message.text)
    } finally {
      await act(async () => root.unmount())
    }
  }
})

test('places that do not fit the message, or a chat with nothing to read from, leave no file link for the host', async () => {
  const text = 'See [the report](/out/report.md) and `/out/notes.md`.'
  const files = [place(text, '[the report](/out/report.md)', 0), place(text, '`/out/notes.md`', 1)]
  files[0] = { ...files[0], label: 'the report', token: '/out/report.md', name: 'report.md' }
  // Places that are off by one: nothing is linked, and the text is drawn with the host's links off.
  let root = await openPopup([{ kind: 'assistant', id: 'm2', at: 1001, text, files: files.map(file => ({ ...file, start: file.start + 1 })) }])
  try {
    assert.deepEqual(hostCards(), [])
    assert.ok(document.querySelector('[data-row="assistant"] [data-preview-only]'))
    assert.equal(document.querySelector('[data-row="assistant"] a'), null)
    assert.match(document.querySelector('[data-row="assistant"]').textContent, /See the report and \/out\/notes\.md\./)
  } finally {
    await act(async () => root.unmount())
  }
  // Rows with no chat to read from: each place shows its label, and no link to a file is left.
  const drawn = await loadPlugin(`export { ChatRows } from './src/task-link/ChatPreview.jsx'`, `export const Codicon = () => null
export const Tip = ({ children }) => children
export const Button = props => <button {...props} />
export { MessageTextContent } from './test/helpers/host-markdown.jsx'`)
  root = createRoot(document.getElementById('root'))
  await act(async () => root.render(createElement('ol', null, createElement(drawn.ChatRows, { rows: [{ kind: 'assistant', id: 'm2', at: 1001, text, files }], onToggle: () => {}, board: () => null }))))
  try {
    assert.deepEqual(hostCards(), [])
    assert.equal(document.querySelector('[data-row="assistant"] a'), null)
    assert.equal(document.querySelector('[data-row="assistant"] [data-preview-only]'), null)
    assert.equal(document.querySelector('[data-row="assistant"] code').textContent, '/out/notes.md')
    assert.match(document.querySelector('[data-row="assistant"]').textContent, /See the report and \/out\/notes\.md\./)
  } finally {
    await act(async () => root.unmount())
  }
})

test('a previewed Markdown file draws no file card of the host\'s either', async () => {
  const reads = []
  const root = await openPopup(ROWS, reads, { ...REPORT, text: 'See [the keys](/etc/hosts) and ![shot](/a/shot.png) and [docs](https://example.com/).' })
  try {
    await click(link('assistant', 0))
    await act(async () => {})
    assert.deepEqual(hostCards(), [])
    assert.ok(region().querySelector('[data-preview-only]'))
    assert.equal(region().querySelectorAll('a').length, 1)
    assert.equal(region().querySelector('a').getAttribute('href'), 'https://example.com/')
    assert.equal(region().querySelector('img'), null)
  } finally {
    await act(async () => root.unmount())
  }
})

// Review round 5, F31. The Files list above Accept previews a result's file in the same box: a
// Markdown file's own links must not reach the host alive there either.
test('a result file previewed above Accept draws no file card or picture of the host\'s', async () => {
  const files = await loadPlugin(`export { ResultFiles } from './src/task-link/ResultFiles.jsx'`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export { MessageTextContent } from './test/helpers/host-markdown.jsx'
`)
  const attention = { kind: 'result', run_id: 7, token: 'k:3', files_mac: 'Studio Mac', files: [{ index: 0, name: 'notes.md', size: 90, available: true, path: '/Users/n/out/notes.md' }] }
  const api = { get: async () => ({ status: 'ok', name: 'notes.md', size: 90, kind: 'markdown', text: 'See [the keys](/etc/hosts) and ![shot](/a/shot.png) and [docs](https://example.com/).' }) }
  const root = createRoot(document.getElementById('root'))
  await act(async () => root.render(createElement(files.ResultFiles, { api, attention, openFile: async () => true, resultRun: 7, taskId: 't_1' })))
  try {
    await click([...document.querySelectorAll('.rk-files button')].find(item => item.textContent === 'Preview'))
    await act(async () => {})
    const shown = document.querySelector('.rk-files [role="region"]')
    assert.equal(shown.getAttribute('aria-label'), 'Preview of notes.md')
    assert.deepEqual([...shown.querySelectorAll('span[title] ~ button:last-child, img, video, audio')], [])
    assert.ok(shown.querySelector('[data-preview-only]'))
    assert.deepEqual(Array.from(shown.querySelectorAll('a'), anchor => anchor.getAttribute('href')), ['https://example.com/'])
    assert.match(shown.textContent, /the keys/)
  } finally {
    await act(async () => root.unmount())
  }
})

// The task's own record (its saved results, what you typed, comments), drawn where no chat is:
// when the chat misses its second, for the run a Run again replaced, and for a reply being sent.
const SAVED = 'Done:\n\n- [Report](/tmp/report.md)\n- the chart\n\n| File | Note |\n| --- | --- |\n| /tmp/a.md | first |\n\nMEDIA:/tmp/plot.png'
const TYPED = 'Read [the notes](/tmp/notes.md) first'
const NOTED = 'See [the log](/tmp/run.log)'
const record = ({ summary = SAVED, typed = TYPED, comments = [{ id: 3, author: 'someone', body: NOTED, created_at: 1002 }] } = {}) => ({
  status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'question', actions: ['comment'], comments, occurrence_ids: [],
  attempts: [{ id: 1, status: 'blocked', outcome: 'blocked', summary, started_at: 1000, ended_at: 1001, metadata: { submit: { request: 'r1' }, typed: { text: typed } } }]
})
const QUESTION = { status: 'ok', tasks: [{ task_id: 't_1', attention: { token: 'tok', kind: 'question', payload: { kind: 'needs_input', reason: 'Which one?' } } }] }
const chatOf = entries => ({ status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat: { session: 's1', running: false, queued: 0, queue: [], truncated: false, entries } })
const NEVER = new Promise(() => {})
/** The popup over a backend the test writes: `answer(path)` gives each read's answer (a promise to hold it). */
async function openTask(answer, props = {}) {
  const posts = []
  const api = {
    get: async path => (path === '/occurrences' ? { status: 'ok', tasks: [] } : answer(path)),
    post: async (path, body) => (posts.push({ path, body }), { status: 'submitted' })
  }
  const root = createRoot(document.getElementById('root'))
  await act(async () => root.render(createElement(popup.TaskConversation, { api, dest, onClose: () => {}, openFile: async () => true, title: 'Report', ...props })))
  await act(async () => {})
  return { root, posts }
}
// What the host would have drawn of its own inside `scope`: a file card, or a file it reads itself.
const hostOwn = scope => [...scope.querySelectorAll('span[title] ~ button:last-child, img[src^="file:"], video, audio')].filter(element => !element.closest('.rk-msg-file'))
const messages = scope => [...scope.querySelectorAll('.rk-msg')]

test('the task record that stands in for a slow chat draws no file card or picture of the host\'s', async () => {
  const { root } = await openTask(path => (path.includes('/chat?') ? NEVER : path === '/attention' ? QUESTION : record()))
  try {
    await act(() => new Promise(resolve => setTimeout(resolve, 1_100)))
    const thread = document.querySelector('.rk-thread')
    assert.deepEqual(messages(thread).map(row => row.className), ['rk-msg rk-msg-you', 'rk-msg rk-msg-hermes', 'rk-msg rk-msg-hermes'])
    assert.deepEqual(hostOwn(thread), [])
    // Each message is drawn with the host's links off, and keeps its list and its table.
    for (const row of messages(thread)) assert.ok(row.querySelector('[data-preview-only]'), row.textContent)
    assert.equal(thread.querySelectorAll('a, img, .rk-msg-file').length, 0)
    const [, saved] = messages(thread)
    assert.deepEqual(Array.from(saved.querySelectorAll('li'), item => item.textContent), ['Report', 'the chart'])
    assert.deepEqual(Array.from(saved.querySelectorAll('td'), cell => cell.textContent), ['/tmp/a.md', 'first'])
    assert.match(saved.textContent, /Image: plot\.png/)
  } finally {
    await act(async () => root.unmount())
  }
})

test('a task with no chat draws its record the same way', async () => {
  const { root } = await openTask(path => (path.includes('/chat?') ? { status: 'resolved', task_id: 't_1', chat: null } : path === '/attention' ? QUESTION : record()))
  try {
    const thread = document.querySelector('.rk-thread')
    assert.equal(messages(thread).length, 3)
    assert.deepEqual(hostOwn(thread), [])
    for (const row of messages(thread)) assert.ok(row.querySelector('[data-preview-only]'), row.textContent)
  } finally {
    await act(async () => root.unmount())
  }
})

// The run a Run again replaced: its record, read from its own occurrence, and its chat.
const BEFORE = { key: 'K0', date: 'Nov 7' }
const earlierChat = [
  { kind: 'user', id: 'm1', at: 1000, request: 'r1', text: ASKED, files: [place(ASKED, '~/in.txt', 0)] },
  { kind: 'handback', id: 'm2:c1:0', at: 1001, ask: true, text: WROTE, files: [place(WROTE, '`/out/report.md`', 0), place(WROTE, '/out/shot.png', 1)] }
]
const earlier = (chat, summary = WROTE) => path => {
  const before = path.includes('occurrence=K0')
  if (path.includes('/chat/files/')) return REPORT
  if (path.includes('/chat?')) return before ? chat : chatOf([{ kind: 'user', id: 'm9', at: 2000, text: 'The **report** body' }])
  if (path === '/attention') return QUESTION
  return before ? record({ summary, typed: ASKED }) : { ...record({ summary: null, typed: null, comments: [] }), state: 'active', host_status: 'running', actions: [] }
}

test('an earlier run\'s messages get the links its chat holds, and its other words draw nothing of the host\'s', async () => {
  const reads = []
  // The record keeps the result as Hermes saved it; the chat trims it.
  const answer = earlier(chatOf(earlierChat), `${WROTE}\n`)
  const { root } = await openTask(path => (path.includes('/chat/files/') && reads.push(path), answer(path)), { previous: BEFORE })
  try {
    const history = document.querySelector('.rk-tl-history')
    const [asked, wrote, noted] = messages(history)
    assert.deepEqual(hostOwn(history), [])
    // The run's result is linked as its chat links it: the handback of the run's own turn.
    assert.deepEqual(Array.from(wrote.querySelectorAll('a[href^="#rk-file-"]'), anchor => anchor.textContent), ['/out/report.md', '/out/shot.png'])
    assert.equal(wrote.querySelector('[data-preview-only]'), null)
    // What you typed and a comment are tied to no chat entry by the record: links off (F30).
    for (const row of [asked, noted]) {
      assert.ok(row.querySelector('[data-preview-only]'))
      assert.equal(row.querySelectorAll('a').length, 0)
    }
    // A click reads that run's own chat entry.
    await click(wrote.querySelector('a[href^="#rk-file-"]'))
    assert.deepEqual(reads, ['/task-links/owner/link/chat/files/m2%3Ac1%3A0/0?profile=default&occurrence=K0'])
    assert.equal(history.querySelector('.rk-msg-file [role="region"]').getAttribute('aria-label'), 'Preview of report.md')
    // The preview's id is the run's own: the chat on screen can hold the same entry id.
    assert.equal(history.querySelector('.rk-msg-file [role="region"]').id, 'rk-chat-file-K0-m2-c1-0-0')
  } finally {
    await act(async () => root.unmount())
  }
})

test('an earlier run whose chat is slow, missing or says other words is drawn with links off', async () => {
  const other = chatOf([{ ...earlierChat[0], text: `${ASKED} please` }, { ...earlierChat[1], inert: true, files: undefined }])
  for (const chat of [NEVER, { status: 'resolved', task_id: 't_1', chat: null }, { status: 'resolved', task_id: 't_2', chat: chatOf(earlierChat).chat }, other]) {
    const { root } = await openTask(earlier(chat), { previous: BEFORE })
    try {
      if (chat === NEVER) await act(() => new Promise(resolve => setTimeout(resolve, 1_100)))
      const history = document.querySelector('.rk-tl-history')
      assert.equal(messages(history).length, 3)
      assert.deepEqual(hostOwn(history), [])
      for (const row of messages(history)) assert.ok(row.querySelector('[data-preview-only]'), row.textContent)
      assert.equal(history.querySelectorAll('a[href^="#rk-file-"], .rk-msg-file').length, 0)
    } finally {
      await act(async () => root.unmount())
    }
  }
})

test('a reply being sent draws no file card of the host\'s', async () => {
  const { root, posts } = await openTask(path => (path.includes('/chat?') ? chatOf([{ kind: 'handback', id: 'm2:c1:0', at: 1001, ask: true, text: 'The **report** body' }]) : path === '/attention' ? QUESTION : record({ summary: 'The **report** body', typed: null, comments: [] })))
  try {
    const field = document.querySelector('textarea')
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(field, '[Report](/tmp/report.md)')
      field.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await act(async () => field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    assert.equal(posts.at(-1)?.body.text, '[Report](/tmp/report.md)')
    const pending = document.querySelector('.rk-thread [data-pending]')
    assert.ok(pending.querySelector('[data-preview-only]'))
    assert.equal(pending.textContent, 'You · SendingReport')
    assert.deepEqual(hostOwn(document.querySelector('.rk-thread')), [])
  } finally {
    await act(async () => root.unmount())
  }
})
