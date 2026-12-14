// What the host drew for a message, read back before a click can reach it (task-chat-parity
// ticket 03, lib/drawn-files.js). The HTML is Hermes Desktop's own, from the recorded table
// (fixtures/host-markdown.json, held to a real Hermes by test/host-renderer.test.js).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'

import { FILE_FRAGMENT } from '../src/lib/chat-files.js'
import { drawnFiles } from '../src/lib/drawn-files.js'

const { document } = new JSDOM('<body></body>').window
const TABLE = JSON.parse(readFileSync(new URL('./fixtures/host-markdown.json', import.meta.url), 'utf8'))
const MESSAGES = JSON.parse(readFileSync(new URL('./fixtures/chat-file-spans.json', import.meta.url), 'utf8'))
/** A message row holding what the host drew for `text`. */
function row(text, mode = 'active') {
  const item = document.createElement('li')
  item.innerHTML = TABLE[text][mode].replaceAll('#rk-file-KEY-', FILE_FRAGMENT)
  return item
}
const at = (...indexes) => indexes.map(index => ({ index }))
const indexes = links => links && [...links.values()]

test('a message drawn as the popup handed it over has one link for each place, in order', () => {
  for (const message of MESSAGES.filter(message => !message.inert)) {
    const links = drawnFiles(row(message.linked), message.files)
    assert.deepEqual(indexes(links), message.files.map(file => file.index), message.text)
    for (const anchor of links.keys()) assert.equal(anchor.tagName, 'A')
  }
  assert.ok(MESSAGES.some(message => message.files.length > 2), 'a message with several places')
})

test('anything the host drew of its own for a file makes the message unsafe', () => {
  const unsafe = [
    ['the [notes](<~/My Notes/todo.md>).', 'a file card'],
    ['[Report](#pre[1]view/%2Ftmp%2Freport.md)', 'a preview the host spelled back together'],
    ['<img src="/tmp/plot.png" alt="Plot"> and /tmp/report.md', 'a local picture from HTML'],
    ['![shot](/a/shot.png) and /c/d.md', 'a local picture'],
    ['MEDIA: /tmp/clip.mp4', 'a media line'],
    ['[clip](/tmp/demo.mp4) and [song](/tmp/a.mp3)', 'a local video and sound'],
    ['[Appendix](#rk-file-0) and /out/report.md', 'a fragment link that is not the page\'s'],
    ['[top](#top) and ![web](https://example.com/a.png) and [docs](https://example.com/)', 'another fragment link']
  ]
  for (const [text, what] of unsafe) assert.equal(drawnFiles(row(text), []), null, what)
  // With the places the popup did link beside it too.
  assert.equal(drawnFiles(row('<img src="/tmp/plot.png" alt="Plot"> and [/c/d.md](#rk-file-KEY-0)'), at(0)), null)
  assert.equal(drawnFiles(row('![shot](/a/shot.png) and [/c/d.md](#rk-file-KEY-0)'), at(0)), null)
  assert.equal(drawnFiles(row('[Appendix](#rk-file-0) and [/out/report.md](#rk-file-KEY-0)'), at(0)), null)
})

test('the links the host drew must be the places the popup made, one for one', () => {
  // Review round 3, F15: the host spelled the page's key back together in a link of the message's.
  const twice = '[Notes](#rk-file-KEYA[1]KEYB-0) and [/tmp/report.md](#rk-file-KEY-0)'
  assert.equal(drawnFiles(row(twice), at(0)), null)
  const three = '[/a/b.md](#rk-file-KEY-0) then [`/a/b.md`](#rk-file-KEY-0) then [/c/d.py:42](#rk-file-KEY-1)'
  assert.deepEqual(indexes(drawnFiles(row(three), at(0, 0, 1))), [0, 0, 1])
  for (const other of [at(0, 1), at(0, 0), at(0, 1, 0), at(0, 0, 1, 1), at(), at(1, 1, 2)]) assert.equal(drawnFiles(row(three), other), null, JSON.stringify(other))
  // A link the popup made that the host did not draw is a mismatch as well.
  assert.equal(drawnFiles(row('Wrote /Users/me/report.md today.'), at(0)), null)
})

test('what the host draws for the web, for code and for a table is safe', () => {
  for (const text of ['![web](https://example.com/a.png) and [docs](https://example.com/)', '```js\nconst a = 1\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |', '[Guide](guide.html?lang=en&theme=dark) and /tmp/report.md', 'No paths here, only https://example.com/a/b.md']) {
    assert.deepEqual(indexes(drawnFiles(row(text), [])), [], text)
  }
  // With its links off the host draws nothing of its own, whatever the message wrote.
  for (const text of Object.keys(TABLE)) {
    const links = drawnFiles(row(text, 'previewOnly'), [])
    assert.deepEqual(indexes(links), [], text)
  }
})

test('pictures still loading, frames, and the popup\'s own preview box', () => {
  const held = html => {
    const item = row('Wrote /Users/me/report.md today.')
    item.insertAdjacentHTML('beforeend', html)
    return drawnFiles(item, [])
  }
  // A local picture has no image yet while the host loads it.
  assert.equal(held('<span data-slot="aui_markdown-image"></span>'), null)
  assert.equal(held('<iframe srcdoc="<p>x</p>"></iframe>'), null)
  assert.equal(held('<img src="data:image/png;base64,AAAA">'), null)
  assert.equal(held('<img srcset="https://example.com/a.png 1x, /tmp/b.png 2x">'), null)
  assert.equal(held('<video poster="/tmp/a.png" src="https://example.com/a.mp4"></video>'), null)
  assert.equal(held('<a href="vscode://file/tmp/a">x</a>'), null)
  assert.deepEqual(indexes(held('<img src="https://example.com/a.png"><a href="mailto:a@example.com">a</a><a>no target</a>')), [])
  // The host's diagram and its footnote links pass by their own marks, and by nothing less.
  const svg = 'data:image/svg+xml;charset=utf-8,%3Csvg%3E%3C%2Fsvg%3E'
  assert.deepEqual(indexes(held(`<button aria-label="Open diagram"><img alt="d" src="${svg}"></button><a data-footnote-ref href="#user-content-fn-1">1</a><a data-footnote-backref href="#user-content-fnref-1">b</a>`)), [])
  assert.equal(held(`<img alt="Mermaid diagram" src="${svg}">`), null)
  assert.equal(held('<button aria-label="Open diagram"><img src="data:image/png;base64,AAAA"></button>'), null)
  assert.equal(held(`<span data-slot="aui_markdown-image"><button aria-label="Open diagram"><img src="${svg}"></button></span>`), null)
  assert.equal(held('<a href="#user-content-fn-1">1</a>'), null)
  assert.equal(held('<a data-footnote-ref href="#preview/%2Ftmp%2Fa.md">1</a>'), null)
  // The preview the popup opened under the message is its own: a file's bytes, a path as a title.
  assert.deepEqual(indexes(held('<div class="rk-file rk-msg-file"><span title="/tmp/a.md">a.md</span><button>Hide preview</button><img src="data:image/png;base64,AAAA"><a href="/x">x</a></div>')), [])
})

test('a web picture that fails to load, or that the gateway fetches, does not turn the message to text', () => {
  // The slot the host drew for a web picture, and what it puts there later
  // (apps/desktop/src/components/assistant-ui/markdown-text.tsx MarkdownImageContent).
  const message = MESSAGES.find(item => item.text.startsWith('![thumb](https://example.com/thumb.png)'))
  const FAILED = 'Couldn\'t load thumb.png. <button type="button">Open image</button>'
  const PROXIED = '<span data-slot="aui_zoomable-image"><button aria-label="Open image" type="button"><img alt="thumb" src="data:image/png;base64,AAAA"></button></span>'
  const drawn = () => {
    const item = row(message.linked)
    return [item, item.querySelector('[data-slot="aui_markdown-image"]')]
  }
  // Loading, the picture names the web: safe with nothing remembered.
  let [item, slot] = drawn()
  assert.match(slot.querySelector('img').getAttribute('src'), /^https:/)
  assert.deepEqual(indexes(drawnFiles(item, message.files)), [0])
  // Read once while it named the web, the same slot may hold the host's line or the fetched bytes.
  const web = new WeakSet()
  assert.deepEqual(indexes(drawnFiles(item, message.files, undefined, web)), [0])
  for (const later of [FAILED, PROXIED, FAILED]) {
    slot.innerHTML = later
    assert.deepEqual(indexes(drawnFiles(item, message.files, undefined, web)), [0], later)
    // A reading that never saw the web picture there takes it for a local one, as before.
    assert.equal(drawnFiles(item, message.files, undefined, new WeakSet()), null, later)
    assert.equal(drawnFiles(item, message.files), null, later)
  }
  // Nothing else is let into that slot: a file, a video, a second source.
  for (const other of ['<img src="file:///tmp/a.png">', '<img src="/tmp/a.png">', '<img src="blob:x">', '<video src="data:video/mp4;base64,AAAA"></video>', '<img src="data:image/png;base64,AAAA" srcset="/tmp/a.png 2x">', '<iframe src="data:text/html,x"></iframe>']) {
    slot.innerHTML = other
    assert.equal(drawnFiles(item, message.files, undefined, web), null, other)
  }
  // A slot that starts with no picture, or with bytes, is a local picture however it ends up.
  for (const first of ['Loading shot.png...', PROXIED, FAILED]) {
    ;[item, slot] = drawn()
    slot.innerHTML = first
    const seen = new WeakSet()
    assert.equal(drawnFiles(item, message.files, undefined, seen), null, first)
    slot.innerHTML = PROXIED
    assert.equal(drawnFiles(item, message.files, undefined, seen), null, first)
  }
  // And a web picture beside it does not vouch for another slot.
  ;[item, slot] = drawn()
  const beside = new WeakSet()
  drawnFiles(item, message.files, undefined, beside)
  slot.insertAdjacentHTML('afterend', `<span data-slot="aui_markdown-image">${PROXIED}</span>`)
  assert.equal(drawnFiles(item, message.files, undefined, beside), null)
})
