import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { capabilitiesOf, effectiveLevel, effectiveModel, markNotPicked, modelAvailable, modelName, notPicked, pickedLists, pickupListsLabel, reasoningLevels, reasoningRowState, toggleList } from '../src/lib/agent-settings.js'
import { startableReady } from '../src/lib/reconciliation.js'

const shared = JSON.parse(readFileSync(new URL('./fixtures/model-availability.json', import.meta.url)))

test('one availability rule, shared with agent_settings.available in Python', () => {
  for (const { model, available } of shared.cases) assert.equal(modelAvailable(shared.catalog, model), available, JSON.stringify(model))
  assert.equal(modelAvailable(null, shared.cases[0].model), false)
})

test('a saved model Hermes no longer lists is stale and new tasks use the default', () => {
  const sonnet = { model: 'claude-sonnet-5-5', provider: 'anthropic' }
  assert.deepEqual(effectiveModel(null, shared.catalog), { model: sonnet, stale: false })
  assert.deepEqual(effectiveModel(sonnet, shared.catalog), { model: sonnet, stale: false })
  const opus = { model: 'claude-opus-5-5', provider: 'anthropic' }
  assert.deepEqual(effectiveModel(opus, shared.catalog), { model: sonnet, stale: true })
  assert.deepEqual(effectiveModel(opus, undefined), { model: opus, stale: false })
  assert.equal(modelName({ model: 'openai/gpt-5.5' }), 'gpt-5.5')
})

test('reasoning offers exactly the route levels, none for a model without thinking, null while unknown', () => {
  assert.deepEqual(reasoningLevels(['none', 'low', 'medium', 'high'], { reasoning: true }), ['low', 'medium', 'high'])
  assert.deepEqual(reasoningLevels(['none', 'low', 'high'], { reasoning: true, can_disable_reasoning: true }), ['none', 'low', 'high'])
  assert.deepEqual(reasoningLevels(['low', 'high'], { reasoning: false }), [])
  assert.equal(reasoningLevels(null, null), null)
  assert.equal(reasoningLevels([], { reasoning: true }), null)
  const catalog = { providers: [{ slug: 'p', models: ['m'], capabilities: { m: { reasoning: false, fast: false } } }] }
  assert.deepEqual(capabilitiesOf(catalog, { model: 'm', provider: 'p' }), { reasoning: false, fast: false })
})

test('a saved level the model lacks is shown as what Hermes will send', () => {
  assert.equal(effectiveLevel('high', ['low', 'medium', 'high']), 'high')
  assert.equal(effectiveLevel('xhigh', ['low', 'medium', 'high']), 'high')
  assert.equal(effectiveLevel('minimal', ['none', 'low', 'high']), 'low')
  assert.equal(effectiveLevel(null, ['low']), null)
  assert.equal(effectiveLevel('high', null), 'high')
})

test('pickup lists: Same as board, a choice among board lists, or none', () => {
  const board = ['a', 'b', 'c']
  assert.deepEqual(pickedLists(null, board), board)
  assert.deepEqual(pickedLists(['c', 'gone', 'a'], board), ['a', 'c'])
  assert.equal(pickupListsLabel(null, board), 'Same as board')
  assert.equal(pickupListsLabel([], board), 'No lists selected')
  assert.equal(pickupListsLabel(['b'], board), '1 list')
  assert.equal(pickupListsLabel(['a', 'b', 'c'], board), 'All lists')
  assert.deepEqual(toggleList(null, board, 'b'), ['a', 'c'])
  assert.deepEqual(toggleList(['a'], board, 'c'), ['a', 'c'])
})

test('a Ready card in an unpicked list is marked and never counted as starting', () => {
  const ready = list => ({ id: list, column: 'Ready for Agent', imported_ready: true, source: { calendarId: list, rules: [] } })
  const cards = [ready('a'), ready('b'), { ...ready('b'), id: 'queued', agent: { status: 'ready' } }]
  assert.equal(notPicked(cards[1], null, ['a', 'b']), false)
  const marked = markNotPicked(cards, ['a'], ['a', 'b'])
  assert.deepEqual(marked.map(card => Boolean(card.notPicked)), [false, true, false])
  assert.equal(markNotPicked(cards, null, ['a', 'b']), cards)
  assert.equal(startableReady(marked), 2)
  assert.equal(startableReady(cards), 3)
})

test('with the saved model unavailable, Reasoning is not interactive and says Default', () => {
  assert.deepEqual(reasoningRowState({ saved: 'high', stale: true, levels: ['low', 'high'] }), { interactive: false, level: null, note: 'stale' })
  assert.deepEqual(reasoningRowState({ saved: null, stale: true, levels: ['low', 'high'] }), { interactive: false, level: null, note: 'stale' })
  // An available model (or the default) again: the row works as before.
  assert.deepEqual(reasoningRowState({ saved: 'high', stale: false, levels: ['low', 'high'] }), { interactive: true, level: 'high', note: null })
  assert.deepEqual(reasoningRowState({ saved: 'xhigh', stale: false, levels: ['low', 'high'] }), { interactive: true, level: 'high', note: 'clamped' })
  assert.deepEqual(reasoningRowState({ saved: null, stale: false, levels: ['low'] }), { interactive: true, level: null, note: null })
})
