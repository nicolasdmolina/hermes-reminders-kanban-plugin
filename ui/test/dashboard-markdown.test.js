// The browser task page has no host Markdown renderer: dashboard/sdk.js draws a result's shapes
// itself. What it draws for a table and for a list under a list item is checked here as rendered
// markup.
import assert from 'node:assert/strict'
import test from 'node:test'

import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// The shim takes React from the host's plugin SDK global, as the dashboard provides it.
globalThis.__HERMES_PLUGIN_SDK__ = { React }
const { MessageTextContent } = await import('../src/task-link/dashboard/sdk.js')
const html = text => renderToStaticMarkup(React.createElement(MessageTextContent, { text }))

test('a Markdown table is a real table on the browser page, in a box that can scroll sideways', () => {
  const out = html('| Brand | Price |\n| --- | ---: |\n| **Harbor** | $42 |\n| [Northline](https://example.com/n) | `$31` |')
  assert.match(out, /<div class="rk-dash-table"><table><thead><tr><th>Brand<\/th><th data-align="right">Price<\/th><\/tr><\/thead><tbody>/)
  assert.match(out, /<tr><td><strong>Harbor<\/strong><\/td><td data-align="right">\$42<\/td><\/tr>/)
  assert.match(out, /<td><span><a href="https:\/\/example.com\/n"[^>]*>Northline<\/a><\/span><\/td><td data-align="right"><span><code>\$31<\/code><\/span><\/td>/)
  assert.doesNotMatch(out, /\||---/)
})

test('the rest of a result keeps its shapes beside the table', () => {
  const out = html('## Title\n\n- one\n- two\n\n1. first\n\n```\nx = 1\n```')
  assert.equal(out, '<div class="aui-md rk-dash-md"><h3>Title</h3><ul><li>one</li><li>two</li></ul><ol start="1"><li>first</li></ol><pre>x = 1</pre></div>')
})

test('a bullet indented under another sits inside it, so the page indents it', () => {
  const out = html('- Harbor\n  - Two **coats**\n  1. Sand\n- Northline')
  assert.equal(out, '<div class="aui-md rk-dash-md"><ul><li>Harbor<ul><li>Two <strong>coats</strong></li></ul><ol start="1"><li>Sand</li></ol></li><li>Northline</li></ul></div>')
  // An explanation indented under the bullet does not push its steps out to the top level.
  assert.equal(html('- Prep\n  It takes an hour.\n  1. Sand'), '<div class="aui-md rk-dash-md"><ul><li>Prep\nIt takes an hour.<ol start="1"><li>Sand</li></ol></li></ul></div>')
  // Nor does one that comes after the first of those steps.
  assert.equal(html('- Prep\n  - Sand\n\n  Let it *dry*.\n  - Prime\n- Paint'), '<div class="aui-md rk-dash-md"><ul><li>Prep<ul><li>Sand</li></ul><p>Let it <em>dry</em>.</p><ul><li>Prime</li></ul></li><li>Paint</li></ul></div>')
})
