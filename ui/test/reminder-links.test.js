import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

const sdk = `
import { createElement } from 'react'
const none = () => null
export const Codicon = none, GlyphSpinner = none, Loader = none, MessageTextContent = none, StatusDot = none, Tip = ({ children }) => children
export const KbdGroup = none, DisclosureCaret = none, composerInputBacking = '', PRIMARY_ICON_BTN = '', useI18n = () => ({ t: {} }), icons = { Pencil: none, SteeringWheel: none }
export const Button = ({ size, variant, children, ...props }) => createElement('button', props, children)
export const Dialog = ({ children }) => children
export const DialogContent = ({ children }) => createElement('div', { role: 'dialog' }, children)
export const DialogTitle = ({ children, ...props }) => createElement('h2', props, children)
export const atom = value => ({ get: () => value })
export const useValue = value => value.get()
export const gatewayActivationEpoch = () => 0
export const host = { state: { profile: atom('default') } }
// The task chat's model pills (ticket 06) are bundled with the dialog; a reminder shows none.
export const DropdownMenu = none, DropdownMenuContent = none, DropdownMenuItem = none, DropdownMenuSeparator = none, DropdownMenuTrigger = none
export const useQuery = () => ({}), useQueryClient = () => ({})
`

async function loadDialog() {
  const dir = await mkdtemp(join(tmpdir(), 'rk-reminder-links-'))
  const result = await build({
    stdin: {
      contents: `export { TaskDialog } from './src/task/TaskDialog.jsx'; export { bindClient } from './src/api/client.js'`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'js'
    },
    bundle: true, format: 'esm', platform: 'node', jsx: 'automatic', write: false,
    loader: { '.css': 'text' },
    plugins: [{ name: 'host-boundary', setup(builder) {
      builder.onResolve({ filter: /^react(?:\/.*)?$/ }, args => ({ path: fileURLToPath(import.meta.resolve(args.path)), external: true }))
      builder.onResolve({ filter: /^@hermes\/plugin-sdk$/ }, () => ({ path: 'sdk', namespace: 'double' }))
      builder.onLoad({ filter: /.*/, namespace: 'double' }, () => ({ contents: sdk, resolveDir: fileURLToPath(new URL('..', import.meta.url)) }))
    } }]
  })
  const path = join(dir, 'dialog.mjs')
  await writeFile(path, result.outputFiles[0].text)
  return { ...await import(pathToFileURL(path)), dispose: () => rm(dir, { recursive: true, force: true }) }
}

const card = {
  id: 'r1',
  column: 'To do',
  owner: 'you',
  source: {
    title: 'Read https://example.test/search?q=path%3A*.md&type=code before the call',
    notes: 'Agenda: [the doc](https://docs.example.test/a?b=1)\nAlso see https://en.wikipedia.org/wiki/Mercury_(planet).\nNot a link: www.example.test or javascript:alert(1)',
    url: 'https://source.example.test/page',
    calendarTitle: 'Home',
    rules: []
  }
}

test('links in a reminder dialog title and notes open in the browser; the Link row stays its own', async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'file:///board' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const module = await loadDialog()
  const opened = []
  const unbind = module.bindClient({ os: { openExternal: url => (opened.push(url), Promise.resolve(true)) } })
  const root = createRoot(document.getElementById('root'))
  try {
    await act(async () => root.render(createElement(module.TaskDialog, { card, onClose: () => {} })))

    const title = document.querySelector('h2.rk-task-title')
    assert.equal(title.textContent, 'Read https://example.test/search?q=path%3A*.md&type=code before the call', 'title text kept whole around its link')
    const [titleLink] = title.querySelectorAll('a')
    assert.equal(titleLink.getAttribute('href'), 'https://example.test/search?q=path%3A*.md&type=code')
    assert.equal(titleLink.className, 'rk-inline-link')

    const notes = document.querySelector('.rk-notes')
    assert.equal(notes.textContent, 'Agenda: the doc\nAlso see https://en.wikipedia.org/wiki/Mercury_(planet).\nNot a link: www.example.test or javascript:alert(1)')
    assert.deepEqual(
      [...notes.querySelectorAll('a')].map(a => [a.textContent, a.getAttribute('href')]),
      [['the doc', 'https://docs.example.test/a?b=1'], ['https://en.wikipedia.org/wiki/Mercury_(planet)', 'https://en.wikipedia.org/wiki/Mercury_(planet)']],
      'only http(s) links, trailing period left out'
    )

    for (const link of [titleLink, ...notes.querySelectorAll('a')]) {
      assert.equal(link.hasAttribute('tabindex'), false, 'reached with Tab like any link')
      link.focus()
      assert.equal(document.activeElement, link)
      const click = new window.MouseEvent('click', { bubbles: true, cancelable: true })
      await act(async () => link.dispatchEvent(click))
      assert.equal(click.defaultPrevented, true, 'the Desktop window does not navigate')
    }
    assert.deepEqual(opened, ['https://example.test/search?q=path%3A*.md&type=code', 'https://docs.example.test/a?b=1', 'https://en.wikipedia.org/wiki/Mercury_(planet)'])

    const linkRow = [...document.querySelectorAll('.rk-section')].find(section => section.querySelector('.rk-label')?.textContent === 'Link')
    const button = linkRow.querySelector('button.rk-link')
    assert.equal(button.textContent, 'https://source.example.test/page')
    await act(async () => button.click())
    assert.equal(opened.at(-1), 'https://source.example.test/page')
  } finally {
    await act(async () => root.unmount())
    unbind?.()
    await module.dispose()
    delete globalThis.window
    delete globalThis.document
  }
})
