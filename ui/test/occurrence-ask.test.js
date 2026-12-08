// A repeating reminder's interrupted run offers Ask for changes like a one-off task's (#173 S3), and
// keeps the safety order: Stop and Ask while the run needs a check, Retry only once it is cleared,
// and never Accept. Mounted OccurrenceActions with the dialog's two contexts (TaskPanel provides them).
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'

import { loadPlugin } from './helpers/load-plugin.js'

const dom = new JSDOM('<body><div id="root"></div></body>')
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.pickupHost = {
  navigate: () => {},
  activeConnectionId: () => 'local',
  state: { profile: { get: () => 'default' }, connectionId: { get: () => 'local' } }
}
const product = await loadPlugin(`
  export { OccurrenceActions } from './src/recurring/Occurrence.jsx'
  export { AskForChangesContext, TaskViewContext } from './src/recurring/taskView.js'
  export { agentState } from './src/lib/placement.js'
`, `${await readFile(new URL('./helpers/pickup-sdk.jsx', import.meta.url), 'utf8')}
export const StatusDot = () => null
`)

const occurrence = reconciliation => {
  const row = {
    scope: 'this_occurrence', key: 'occ-1', task_id: 't_1', status: 'ready', state: 'ready',
    recovery: { run_id: 1, cause: 'ordinary', reconciliation, column: 'Needs you', action: reconciliation === 'resolved' ? 'retry' : 'reconcile' }
  }
  return { id: 'c1', source: { title: '[RK-202] Weekly report', due: null }, agent: { ...product.agentState(row), row } }
}

/** The footer's buttons, in order, for `card` in a dialog showing `selected` with Ask set or not. */
async function buttons(card, { selected = 'occ-1', ask = () => {} } = {}) {
  const root = createRoot(document.getElementById('root'))
  const view = { kind: 'resolved', selectedOccurrence: selected, attempts: [] }
  const recurring = { act: async () => ({ result: { status: 'ok' } }), rerunning: () => false }
  await act(async () => root.render(
    createElement(product.TaskViewContext.Provider, { value: view },
      createElement(product.AskForChangesContext.Provider, { value: ask },
        createElement(product.OccurrenceActions, { card, recurring })))
  ))
  const found = [...document.querySelectorAll('button')].map(button => button.textContent.trim())
  await act(async () => root.unmount())
  return found
}

test('a freshly interrupted occurrence needs a check: Stop and Ask for changes, no Retry or Accept', async () => {
  assert.deepEqual(await buttons(occurrence('required')), ['Stop', 'Ask for changes'])
})

test('once the check clears it, Retry leads after Stop and Ask for changes', async () => {
  assert.deepEqual(await buttons(occurrence('resolved')), ['Stop', 'Ask for changes', 'Retry'])
})

test('no Ask for changes without a partial result, or for another occurrence than the one on screen', async () => {
  assert.deepEqual(await buttons(occurrence('required'), { ask: null }), ['Stop'])
  assert.deepEqual(await buttons(occurrence('resolved'), { selected: 'occ-0' }), ['Stop', 'Retry'])
})
