// A card pickup holds before its first prompt (ADR 005, reason pickup_ineligible): the board says so
// honestly, and the dialog's Delegate sends the owner's normal deliberate `ready` for that reminder.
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

import { markNotPicked } from '../src/lib/agent-settings.js'
import { agentState, PICKUP_HELD } from '../src/lib/placement.js'
import { holdActivity, holdQueued, QUEUED_PICKUP_OFF, startableReady } from '../src/lib/reconciliation.js'
import { boardPill } from '../src/recurring/dialog.js'

const queuedHeld = { task_id: 't1', status: 'waiting_source', expected: { id: 'r1' }, guard: { status: 'waiting_source', reason: 'pickup_ineligible' } }
const prepHeld = { task_id: 't2', status: 'preparation_attention', reason: 'pickup_ineligible', expected: { id: 'r2' } }

test('a held card reads Pickup paused, in Ready for Agent, with Delegate as its next step', () => {
  for (const row of [queuedHeld, prepHeld]) {
    const state = agentState(row)
    assert.deepEqual([state.column, state.label, state.action, state.pickupHeld], [PICKUP_HELD.column, 'Pickup paused for this card', 'delegate', true])
    assert.equal(state.recovery, null)
  }
  // The live projection alone (state waiting_source, wait_reason pickup_ineligible) says the same.
  const live = agentState({ task_id: 't1', status: 'ready', expected: { id: 'r1' } }, null, { state: 'waiting_source', waiting: true, wait_reason: 'pickup_ineligible', required_action: null })
  assert.deepEqual([live.label, live.action], ['Pickup paused for this card', 'delegate'])
  // A real Reminders wait and a real link failure keep their own words.
  assert.equal(agentState({ ...queuedHeld, guard: { status: 'waiting_source' } }).label, 'Waiting for Reminders')
  assert.equal(agentState({ ...prepHeld, reason: 'link write failed' }).label, "Couldn't add the task link")
  // Finished rows are never relabeled.
  assert.equal(agentState({ ...queuedHeld, status: 'stopped' }).label, 'Stopped')
})

test('the dialog line says why when the board can tell, and pickup off does not relabel it', () => {
  const card = list => ({ id: 'c', column: 'Ready for Agent', source: { id: 'r1', calendarId: list, title: '[Agent · Ready] Paint' }, agent: agentState(queuedHeld) })
  assert.equal(markNotPicked([card('home')], ['work'], ['work', 'home'], '[Agent · Ready]')[0].agent.heldWhy, 'list')
  const unlabeled = { ...card('work'), source: { ...card('work').source, title: 'Paint' } }
  assert.equal(markNotPicked([unlabeled], null, ['work'], '[Agent · Ready]')[0].agent.heldWhy, 'label')
  assert.equal(markNotPicked([card('work')], null, ['work'], '[Agent · Ready]')[0].agent.heldWhy, 'other')
  assert.equal(holdQueued([card('work')], QUEUED_PICKUP_OFF)[0].agent.label, 'Pickup paused for this card')
  assert.equal(startableReady([card('work')]), 0) // never promised as starting by itself
})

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
  const dir = await mkdtemp(join(tmpdir(), 'rk-held-'))
  const result = await build({
    stdin: { contents: `export { AgentActions, DelegateAction } from './src/delegation/Agent.jsx'`, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'js' },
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

test('Delegate on a held card sends the deliberate ready for exactly that reminder', async () => {
  const dom = new JSDOM('<div id="root"></div>')
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const module = await loadAgent()
  const root = createRoot(document.getElementById('root'))
  const sent = []
  const source = { id: 'r1', externalId: 'ext-1', calendarId: 'home', title: '[Agent · Ready] Paint', rules: [] }
  const card = { id: 'c1', column: 'Ready for Agent', source, agent: { ...agentState(queuedHeld), row: queuedHeld, heldWhy: 'list' } }
  const delegation = { pickup: true, data: { status: 'ok' }, act: async (action, which) => (sent.push([action, which.source]), { result: { status: 'ok' }, shown: { message: 'Delegated' } }) }
  const editor = { pending: {}, unsure: false, move: () => assert.fail('a held card is not moved, it is delegated'), announce: () => {}, refreshBoard: () => {} }
  try {
    await act(async () => root.render(createElement('div', null, createElement(module.DelegateAction, { card, delegation, editor }), createElement(module.AgentActions, { card, delegation, editor }))))
    const text = document.body.textContent
    assert.match(text, /Its list isn't picked for pickup/)
    assert.doesNotMatch(text, /task link|Waiting for Reminders/)
    const delegate = [...document.querySelectorAll('button')].find(button => /Delegate/.test(button.textContent))
    assert.ok(delegate, 'Delegate is offered')
    await act(async () => delegate.click())
    assert.deepEqual(sent, [['ready', source]]) // the owner's normal action, with the reminder as read
  } finally {
    await act(async () => root.unmount())
    await module.dispose()
  }
})

test('the dialog says Pickup paused, never Queued or a generic Paused, for a held card only', () => {
  for (const row of [queuedHeld, prepHeld]) {
    const agent = agentState(row)
    assert.deepEqual(boardPill({ column: 'Ready for Agent', agent }), { label: 'Pickup paused for this card', tone: 'muted' })
    assert.deepEqual(holdActivity(agent), { kind: 'waiting', label: 'Pickup paused for this card', since: null, pill: 'Pickup paused for this card' })
  }
  // Ordinary queued work keeps its own pill and line.
  const queued = agentState({ task_id: 't3', status: 'ready', expected: { id: 'r3' } })
  assert.deepEqual(boardPill({ column: 'Ready for Agent', agent: queued }), { label: 'Queued', tone: 'agent' })
  assert.equal(holdActivity(queued), null)
})
