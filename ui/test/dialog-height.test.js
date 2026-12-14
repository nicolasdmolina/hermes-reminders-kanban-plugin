// How tall the task popup is, for every task state the backend can answer
// (fixtures/link-states.json). A running chat, a question and a result get the tall conversation
// height; a task with no box (not started yet, stopped, done) fits what it shows. The real
// TaskDialog is mounted and the real stylesheet (src/task/task.css) decides: each height below is
// the declaration that wins for the popup on screen.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, createElement } from 'react'

import { loadPlugin } from './helpers/load-plugin.js'

const { states } = JSON.parse(await readFile(new URL('./fixtures/link-states.json', import.meta.url), 'utf8'))
const css = await readFile(new URL('../src/task/task.css', import.meta.url), 'utf8')

const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.MutationObserver = dom.window.MutationObserver
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }
// A window on screen, so the popup re-reads its task when the window gets focus.
Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
const { createRoot } = await import('react-dom/client')
const double = await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')
// The host's dialog, cut to what sizes it: the popup's own classes on the element Hermes draws.
const product = await loadPlugin(`
  export { TaskDialog } from './src/task/TaskDialog.jsx'
  export { bindClient } from './src/api/client.js'
`, `${double.replace(/^export const DialogContent = passthrough\n/m, '')}
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div className="rk-msg">{text}</div>
export const DialogContent = ({ className, children }) => <div className={className} role="dialog">{children}</div>
`)

/** The stylesheet's rules in order, each with the media query it sits in (null: always). */
function parse(text) {
  const out = []
  const walk = (chunk, media) => {
    for (const [, head, body] of chunk.matchAll(/([^{}]+)\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
      const name = head.trim()
      if (name.startsWith('@media')) walk(body, name)
      else if (!name.startsWith('@')) out.push({ media, selectors: name.split(/,(?![^(]*\))/).map(part => part.trim()), body })
    }
  }
  walk(text.replace(/\/\*[\s\S]*?\*\//g, ''), null)
  return out
}
const RULES = parse(css)
/** Classes, attributes and pseudo-classes in a selector: what ranks one rule over another here. */
const weight = selector => (selector.match(/\.[\w-]+|\[[^\]]+\]|:(?!not\(|has\(|is\(|where\()[\w-]+/g) ?? []).length
const matches = (element, selector) => {
  try {
    return element.matches(selector)
  } catch {
    return false
  }
}
/** What a rule's body sets one property to (height is not min-height or --rk-tall-height). */
const valueOf = (body, property) => new RegExp(`(?:^|;|\\s)${property}:\\s*([^;]+);`).exec(body)?.[1]
/** The value the stylesheet gives the element for one property: the heaviest matching rule, the
 *  later one on a tie. narrow: a window 720px wide or less, where the popup is full-bleed. */
function declared(element, property, { narrow = false } = {}) {
  let best = null
  for (const rule of RULES) {
    if (rule.media && !(narrow && rule.media.includes('max-width: 720px'))) continue
    const value = valueOf(rule.body, property)
    if (value === undefined) continue
    for (const selector of rule.selectors) {
      if (matches(element, selector) && (!best || weight(selector) >= best.weight)) best = { weight: weight(selector), value }
    }
  }
  return best?.value ?? null
}

const read = link => ({ status: 'resolved', binding: { task: 't_1', profile: 'default' }, comments: [], attempts: [], occurrence_ids: [], ...link })
const message = { kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }
/** The card as the board has it for a link read: waiting tasks sit in Ready for Agent. */
const cardFor = link => ({
  id: 'r1', owner: 'agent', column: link.state === 'ready' ? 'Ready for Agent' : 'In progress',
  source: { title: 'Paint the fence', notes: '', calendarTitle: 'Home', rules: [] },
  agent: { status: link.state, label: 'Working', column: link.state === 'ready' ? 'Ready for Agent' : 'In progress', row: { destination: { owner_id: 'owner', link_id: 'link' } } }
})

/** The popup as the board opens it, over a backend whose answers the test can change. */
async function open(link, { entries = [], started = true } = {}) {
  localStorage.clear()
  const now = { link, entries }
  const unbind = product.bindClient({
    os: { openExternal: async () => true },
    rest: async (path, options) => {
      if (options?.method === 'POST') return new Promise(() => {})
      if (path.includes('/chat?')) {
        const chat = !started ? null : { session: 's1', running: now.link.state === 'active', queued: 0, queue: [], truncated: false, entries: now.entries }
        return { status: 'resolved', task_id: 't_1', now: Date.now() / 1000, chat }
      }
      return path.startsWith('/task-links/') ? read(now.link) : { status: 'ok', tasks: [] }
    }
  })
  const root = createRoot(document.getElementById('root'))
  await act(async () => root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(product.TaskDialog, { card: cardFor(link), onClose: () => {} }))))
  await act(async () => {})
  await act(async () => {})
  return {
    now,
    /** The popup reads the task again, as it does when the window gets focus back. */
    reread: async () => {
      await act(async () => window.dispatchEvent(new window.Event('focus')))
      await act(async () => {})
      await act(async () => {})
    },
    close: async () => (await act(async () => root.unmount()), unbind())
  }
}
const popup = () => document.querySelector('.rk-task-dialog')
const field = () => document.querySelector('.rk-task-dialog .rk-composer-field')
const TALL = /^max\(min\(var\(--rk-tall-height\)/

test('the stylesheet reader finds the popup\'s height rules', () => {
  assert.ok(RULES.some(rule => rule.media === null && rule.selectors.includes('.rk-task-dialog-tall') && TALL.test(valueOf(rule.body, 'height') ?? '')))
  assert.ok(RULES.some(rule => rule.media?.includes('max-width: 720px') && rule.selectors.includes('.rk-task-dialog-tall')))
})

for (const state of states) {
  test(`${state.name}: the popup ${state.box ? 'is the tall conversation' : 'fits what it shows'}`, async () => {
    const shown = await open(state.link, { entries: state.box === 'working' ? [message] : [], started: !state.not_started })
    try {
      assert.ok(popup().classList.contains('rk-task-dialog-tall'), 'a Hermes task')
      assert.equal(field()?.placeholder ?? null, state.box ? { working: 'Message Hermes', question: 'Reply to Hermes', result: 'Ask for changes' }[state.box] : null)
      if (state.box) assert.match(declared(popup(), 'height'), TALL)
      else assert.equal(declared(popup(), 'height'), 'auto')
      if (state.box === 'working') assert.ok(document.querySelector('.rk-task-dialog .rk-msg'), 'with its chat above the box')
      // Full-bleed on a small window, whatever the state.
      assert.equal(declared(popup(), 'height', { narrow: true }), '100dvh')
      assert.equal(declared(popup(), 'max-height', { narrow: true }), '100dvh')
    } finally {
      await shown.close()
    }
  })
}
