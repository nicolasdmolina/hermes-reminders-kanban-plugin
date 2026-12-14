// C12. Escape in the task popup, against the layers Hermes really draws: the host's dialog and
// tooltip are Radix (apps/desktop/src/components/ui/dialog.tsx, tooltip.tsx), and these are the
// same primitives at the host's versions. The topmost layer takes an Escape first: an open
// tooltip closes and nothing else happens; then the edit ends; then the popup closes. An Escape
// that an IME takes for its candidates ends nothing.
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
globalThis.localStorage = dom.window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.getComputedStyle = dom.window.getComputedStyle
// What the layers ask of a browser that jsdom leaves out.
for (const name of ['Node', 'Element', 'HTMLElement', 'KeyboardEvent', 'MutationObserver', 'DocumentFragment', 'CustomEvent', 'Event']) globalThis[name] = dom.window[name]
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame = run => setTimeout(run, 0)
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame = clearTimeout
globalThis.ResizeObserver = dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
globalThis.pickupHost = { navigate: () => {}, state: { profile: { get: () => 'default' } } }

const { createRoot } = await import('react-dom/client')
const double = await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')
const product = await loadPlugin(`
  export { TaskDialog } from './src/task/TaskDialog.jsx'
  export { bindClient } from './src/api/client.js'
`, `${double.replace(/^export const (Tip|Dialog|DialogContent|DialogTitle) = passthrough\n/gm, '')}
import * as RealDialog from '@radix-ui/react-dialog'
import * as RealTooltip from '@radix-ui/react-tooltip'
export const StatusDot = () => null
export const GlyphSpinner = () => null
export const Loader = () => null
export const MessageTextContent = ({ text }) => <div>{text}</div>
export const Dialog = props => <RealDialog.Root {...props} />
export const DialogTitle = props => <RealDialog.Title {...props} />
export const DialogContent = ({ bodyClassName, showCloseButton, children, ...props }) => (
  <RealDialog.Portal>
    <RealDialog.Overlay />
    <RealDialog.Content {...props}>{children}</RealDialog.Content>
  </RealDialog.Portal>
)
export const Tip = ({ label, children }) => (
  <RealTooltip.Provider delayDuration={0}>
    <RealTooltip.Root>
      <RealTooltip.Trigger asChild>{children}</RealTooltip.Trigger>
      <RealTooltip.Portal>
        <RealTooltip.Content data-test-tip="">{label}</RealTooltip.Content>
      </RealTooltip.Portal>
    </RealTooltip.Root>
  </RealTooltip.Provider>
)
`)

const editable = { id: 'a1', key: null, text: 'first', state: 'queued', can: ['edit', 'remove', 'steer'] }
const link = { status: 'resolved', binding: { task: 't_1', profile: 'default' }, state: 'active', host_status: 'running', actions: ['say'], comments: [], attempts: [], occurrence_ids: [] }
const chat = () => ({
  status: 'resolved', task_id: 't_1', now: Date.now() / 1000,
  chat: { session: 's1', running: true, queued: 1, queue: [editable], truncated: false, entries: [{ kind: 'user', id: 'm1', at: 1000, text: 'Paint the fence' }] }
})
const card = {
  id: 'r1', column: 'In progress', owner: 'agent',
  source: { title: 'Paint the fence', notes: '', calendarTitle: 'Home', rules: [] },
  agent: { status: 'active', label: 'Working', column: 'In progress', row: { destination: { owner_id: 'owner', link_id: 'link' } } }
}

/** The popup as the board opens it: the real TaskDialog, over a backend that answers at once. */
async function open() {
  localStorage.clear()
  const closed = []
  const unbind = product.bindClient({
    os: { openExternal: async () => true },
    rest: async (path, options) => (options?.method === 'POST' ? new Promise(() => {}) : path.includes('/chat?') ? chat() : path.startsWith('/task-links/') ? link : { status: 'ok', tasks: [] })
  })
  const root = createRoot(document.getElementById('root'))
  await act(async () => root.render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(product.TaskDialog, { card, onClose: () => closed.push('closed') }))))
  await act(async () => {})
  await act(async () => {})
  return { closed, close: async () => (await act(async () => root.unmount()), unbind()) }
}
const field = () => document.querySelector('.rk-say .rk-composer-field')
const tips = () => document.querySelectorAll('[data-test-tip]').length
const editing = () => Boolean(document.querySelector('.rk-say .rk-edit-banner'))
/** A key press as the browser sends it: to the document first, where the layers listen. */
const press = (target, init = {}) => act(async () => target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })))
async function edit() {
  await press(field(), { key: 'ArrowUp' })
  assert.equal(editing(), true)
  assert.equal(field().value, 'first')
}

test('the popup is the real dialog, and Escape with nothing open closes it', async () => {
  const popup = await open()
  try {
    assert.ok(document.querySelector('[role="dialog"] .rk-say'), 'the composer sits inside the dialog layer')
    await press(field())
    assert.deepEqual(popup.closed, ['closed'])
  } finally {
    await popup.close()
  }
})

test('Escape goes to the topmost layer first: a tooltip, then the edit, then the popup', async () => {
  const popup = await open()
  try {
    await edit()
    // The tip of the row's Delete shows: the button has keyboard focus (or the pointer rests on
    // it while the caret is in the box).
    const remove = document.querySelector('.rk-say .rk-queue-row [data-act="remove"]')
    await act(async () => remove.focus())
    assert.ok(tips() > 0, 'a real tooltip layer is open')
    await press(remove)
    assert.equal(tips(), 0, 'the tooltip took the press')
    assert.equal(editing(), true, 'and the edit is still open')
    assert.equal(field().value, 'first')
    assert.deepEqual(popup.closed, [])
    await press(remove)
    assert.equal(editing(), false, 'the next one ends the edit')
    assert.deepEqual(popup.closed, [], 'and the popup stays')
    await press(field())
    assert.deepEqual(popup.closed, ['closed'])
  } finally {
    await popup.close()
  }
})

test('an Escape the IME takes for its candidates ends no edit and closes nothing', async () => {
  const popup = await open()
  try {
    await edit()
    await press(field(), { isComposing: true })
    assert.equal(editing(), true)
    assert.deepEqual(popup.closed, [])
    await press(field(), { keyCode: 229 })
    assert.equal(editing(), true)
    assert.deepEqual(popup.closed, [])
    await press(field())
    assert.equal(editing(), false)
    // With nothing open in the box it is still the IME's alone.
    await press(field(), { isComposing: true })
    assert.deepEqual(popup.closed, [])
    await press(field())
    assert.deepEqual(popup.closed, ['closed'])
  } finally {
    await popup.close()
  }
})
