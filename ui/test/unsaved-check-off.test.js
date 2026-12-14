// Sol round 4 (T9): Hermes accepted a result and the write that checks the reminder off then
// failed. The board's own complete refuses it (tests/test_delegation.py), so the card has to
// say what does finish it: checking the reminder off in Reminders.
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

import { agentState } from '../src/lib/placement.js'

const sdk = `
import { createElement } from 'react'
export const atom = value => { let v = value; return { get: () => v, set: next => { v = next }, listen: () => () => {} } }
export const useValue = a => a.get()
export const host = { state: { profile: { get: () => 'default' }, connectionId: { get: () => 'local' } }, activeConnectionId: () => 'local' }
export const randomUuid = () => 'uuid'
export const Button = ({ size, variant, children, ...props }) => createElement('button', props, children)
export const Tip = ({ children }) => children
export const Codicon = () => null
export const useQuery = () => ({ data: undefined })
export const useQueryClient = () => ({})
export const DropdownMenu = Codicon, DropdownMenuContent = Codicon, DropdownMenuItem = Codicon, DropdownMenuSeparator = Codicon, DropdownMenuTrigger = Codicon, Checkbox = Codicon
export const reasoningEffortLabel = level => level
export const gatewayActivationEpoch = () => 0
`

async function loadAgent() {
  const dir = await mkdtemp(join(tmpdir(), 'rk-unsaved-'))
  const result = await build({
    stdin: { contents: `export { AgentActions } from './src/delegation/Agent.jsx'`, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'js' },
    bundle: true, format: 'esm', platform: 'node', jsx: 'automatic', write: false, loader: { '.css': 'text' },
    plugins: [{ name: 'host-boundary', setup(builder) {
      builder.onResolve({ filter: /^react(?:\/.*)?$/ }, args => ({ path: fileURLToPath(import.meta.resolve(args.path)), external: true }))
      builder.onResolve({ filter: /^@hermes\/plugin-sdk$/ }, () => ({ path: 'sdk', namespace: 'double' }))
      builder.onLoad({ filter: /.*/, namespace: 'double' }, () => ({ contents: sdk }))
    } }]
  })
  const path = join(dir, 'agent.mjs')
  await writeFile(path, result.outputFiles[0].text)
  return { ...await import(pathToFileURL(path)), dispose: () => rm(dir, { recursive: true, force: true }) }
}

test('an accepted result whose check-off did not save says to check the reminder off in Reminders', async () => {
  const dom = new JSDOM('<div id="root"></div>')
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const module = await loadAgent()
  const root = createRoot(document.getElementById('root'))
  // The row as the workflow leaves it after the failed write.
  const row = { task_id: 't1', accepted: true, status: 'needs_reconciliation', expected: { id: 'r1' }, completion: { status: 'needs_reconciliation', reason: 'source_not_completed' } }
  const agent = agentState(row)
  assert.deepEqual([agent.column, agent.label], ['Needs you', 'Check what happened'])
  const source = { id: 'r1', externalId: 'ext-1', calendarId: 'home', title: 'Paint', rules: [] }
  const card = { id: 'c1', column: 'Needs you', source, agent: { ...agent, row } }
  const delegation = { pickup: true, data: { status: 'ok' }, act: async () => assert.fail('nothing is sent') }
  const editor = { pending: {}, unsure: false, move: () => assert.fail('the card is not moved'), announce: () => {}, refreshBoard: () => {} }
  try {
    await act(async () => root.render(createElement(module.AgentActions, { card, delegation, editor })))
    assert.match(document.body.textContent, /Check the reminder in Reminders/)
    assert.equal([...document.querySelectorAll('button')].filter(button => /done/i.test(button.textContent)).length, 0)
  } finally {
    await act(async () => root.unmount())
    await module.dispose()
  }
})
