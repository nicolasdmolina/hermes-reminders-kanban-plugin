// A table in a Hermes message, in the Desktop popup and on the browser task page (both load
// task-link.css): the message's prose may break anywhere, but a table's cells break between words
// only, so a table wider than the message scrolls sideways in its own box.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const css = readFileSync(new URL('../src/task-link/task-link.css', import.meta.url), 'utf8')

test('a table cell in a message never breaks inside a word', () => {
  assert.match(/\.rk-msg-prose \{([^}]*)\}/.exec(css)[1], /overflow-wrap: anywhere;/, 'the prose rule the cells undo')
  assert.match(css, /\n\.rk-msg-prose :where\(th, td\) \{\s*overflow-wrap: normal;\s*\}/)
})
