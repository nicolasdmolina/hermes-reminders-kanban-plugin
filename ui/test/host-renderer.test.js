// Compare the full renderer output to either the 0.23.6 table or that table with 1.0.0 overrides.
//
//   RK_HERMES_SOURCE=<Hermes checkout> npm test
//
// The checkout needs its Desktop dependencies installed; it is read and run, never written.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { JSDOM } from 'jsdom'

import { FILE_FRAGMENT } from '../src/lib/chat-files.js'
import { drawnFiles } from '../src/lib/drawn-files.js'
import { normal, record, TABLE, TABLE_1_OVERRIDES, texts } from './helpers/host-render.js'

const SOURCE = process.env.RK_HERMES_SOURCE
const skip = SOURCE ? false : 'set RK_HERMES_SOURCE=<Hermes checkout>'
const MESSAGES = JSON.parse(readFileSync(new URL('./fixtures/chat-file-spans.json', import.meta.url), 'utf8'))
let drawn = null
const real = () => (drawn ??= record(SOURCE))

const base = JSON.parse(readFileSync(TABLE, 'utf8'))
const overrides = JSON.parse(readFileSync(TABLE_1_OVERRIDES, 'utf8'))
const hermes1 = { ...base, ...overrides }
const matchesHost = actual => isDeepStrictEqual(actual, base) || isDeepStrictEqual(actual, hermes1)

test('host captures cover the same messages and cannot be mixed', () => {
  assert.deepEqual(texts(), Object.keys(base), 'node test/host/record.mjs <0.23.6 checkout> adds a text')
  for (const [text, row] of Object.entries(overrides)) {
    assert.ok(Object.hasOwn(base, text), text)
    assert.notDeepEqual(row, base[text], text)
  }
  assert.ok(matchesHost(base))
  assert.ok(matchesHost(hermes1))
  const [first] = Object.keys(overrides)
  assert.ok(first !== undefined, 'Missing Hermes 1.0.0 overrides')
  assert.ok(!matchesHost({ ...base, [first]: overrides[first] }))
  assert.ok(!matchesHost({ ...hermes1, [first]: base[first] }))
})

test('this Hermes draws one complete host capture', { skip }, () => {
  assert.ok(matchesHost(real()), 'Renderer output differs from both captures. Compare with test/host/record.mjs.')
  assert.equal(normal('<p class="x" node="y"><a class="ref" href="#a" rel="z">a</a><svg class="i"><path d="M0"></path></svg></p>'), '<p><a href="#a">a</a><svg></svg></p>')
})

test('no shared message, handed over as the popup hands it, comes out as a file card, a local picture or a preview', { skip }, () => {
  for (const message of MESSAGES) {
    // What the popup gives the host: an inert message as written with links off, any other with
    // its places made file links. Read back as the popup reads it (lib/drawn-files.js).
    const html = message.inert ? real()[message.text].previewOnly : real()[message.linked].active
    const row = new JSDOM(`<li>${html.replaceAll('#rk-file-KEY-', FILE_FRAGMENT)}</li>`).window.document.querySelector('li')
    const links = drawnFiles(row, message.files)
    assert.deepEqual(links && [...links.values()], message.files.map(file => file.index), message.text)
  }
  // Handed over as written, the three that got through review round 3 are what it said they were.
  const written = text => new JSDOM(real()[text].active).window.document
  assert.ok(written('[Report](#pre[1]view/%2Ftmp%2Freport.md)').querySelector('span[title="/tmp/report.md"] ~ button'))
  assert.equal(written('<img src="/tmp/plot.png" alt="Plot"> and /tmp/report.md').querySelector('img').getAttribute('src'), 'file:///tmp/plot.png')
  assert.equal(written('[Notes](#rk-file-KEYA[1]KEYB-0) and [/tmp/report.md](#rk-file-KEY-0)').querySelectorAll('a[href="#rk-file-KEY-0"]').length, 2)
})

test('a media tag names the file this Hermes draws for it: a path with spaces, parentheses, words after it', { skip }, () => {
  // What the host shows for the message as written: a picture by its source, any other file as
  // a card titled with its path. Each is the path of the place the backend made of that tag.
  const shown = text => [...new JSDOM(real()[text].active).window.document.querySelectorAll('img[src^="file://"], span[title]')].map(node => node.getAttribute('title') ?? node.getAttribute('src').slice('file://'.length))
  const tagged = MESSAGES.filter(message => !message.inert && message.text.includes('MEDIA:'))
  for (const message of tagged) {
    const places = message.files.filter(file => message.text.slice(file.start, file.end).startsWith('MEDIA:'))
    assert.deepEqual(places.map(file => file.token), shown(message.text), message.text)
    for (const file of places) assert.equal(message.text.slice(file.end - file.token.length, file.end), file.token, message.text)
  }
  const seen = tagged.map(message => message.text)
  for (const text of ['MEDIA:/tmp/plot.png (final).png', 'MEDIA:~/My Shots/my plot.png', 'See MEDIA:/tmp/my plot.png (final).png and more', 'MEDIA:/tmp/plot.png trailing words', 'MEDIA:/tmp/my plot.png and /c/d.md']) assert.ok(seen.includes(text), text)
})
