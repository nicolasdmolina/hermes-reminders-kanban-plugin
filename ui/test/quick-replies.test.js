import assert from 'node:assert/strict'
import { test } from 'node:test'

import { offeredChoices, quickKey, quickPicker } from '../src/lib/quick-replies.js'

const asked = (payload, kind = 'question') => ({ attention: { kind, token: 'a:1', payload } })
const choices = ['Navy', 'Teal', 'Sky blue']
const rows = picker => picker.rows.map(({ number, text, picked, enabled, retry }) => [number, text, picked, enabled, retry])

test('a question offers its choices from the attention entry', () => {
  assert.deepEqual(offeredChoices(asked({ kind: 'needs_input', reason: 'Which blue?', choices })), choices)
})

test('a question without choices, a result, or a malformed list offers none', () => {
  assert.equal(offeredChoices(asked({ kind: 'needs_input', reason: 'Which blue?' })), null)
  assert.equal(offeredChoices(asked({ summary: 'Painted it.', choices }, 'result')), null)
  assert.equal(offeredChoices(asked({ choices: ['Navy'] })), null)
  assert.equal(offeredChoices(asked({ choices: ['1', '2', '3', '4', '5', '6', '7'] })), null)
  assert.equal(offeredChoices(asked({ choices: ['Navy', ' '] })), null)
  assert.equal(offeredChoices(asked({ choices: ['Navy', 3] })), null)
  assert.equal(offeredChoices(asked({ choices: 'Navy or teal' })), null)
  assert.equal(offeredChoices(null), null)
  assert.equal(offeredChoices({ attention: null }), null)
})

test('a question without choices has no picker: the reply box shows as before', () => {
  assert.equal(quickPicker({ choices: null }), null)
})

test('each choice is a numbered row, then "Type your own"; nothing is picked', () => {
  const picker = quickPicker({ choices })
  assert.deepEqual(rows(picker), [
    [1, 'Navy', false, true, false],
    [2, 'Teal', false, true, false],
    [3, 'Sky blue', false, true, false]
  ])
  assert.deepEqual(picker.own, { number: 4, open: false, enabled: true })
})

test('pressing a row number picks it; "Type your own" has the next number', () => {
  const picker = quickPicker({ choices })
  assert.deepEqual(quickKey(picker, { key: '2' }), { pick: 1 })
  assert.deepEqual(quickKey(picker, { key: '4' }), { own: true })
  assert.equal(quickKey(picker, { key: '5' }), null)
  assert.equal(quickKey(picker, { key: '0' }), null)
})

test('Enter alone, other keys, a held modifier, a repeat or typing in a field pick nothing', () => {
  const picker = quickPicker({ choices })
  assert.equal(quickKey(picker, { key: 'Enter' }), null)
  assert.equal(quickKey(picker, { key: 'a' }), null)
  assert.equal(quickKey(picker, { key: '12' }), null)
  assert.equal(quickKey(picker, { key: '1', modified: true }), null)
  assert.equal(quickKey(picker, { key: '1', repeat: true }), null)
  assert.equal(quickKey(picker, { key: '1', typing: true }), null)
  assert.equal(quickKey(null, { key: '1' }), null)
})

test('while a pick sends, it stays marked and no row can be picked', () => {
  const picker = quickPicker({ choices, picked: 'Teal', sending: true })
  assert.deepEqual(rows(picker), [
    [1, 'Navy', false, false, false],
    [2, 'Teal', true, false, false],
    [3, 'Sky blue', false, false, false]
  ])
  assert.equal(picker.own.enabled, false)
  assert.equal(quickKey(picker, { key: '1' }), null)
})

test('a sent pick stays marked and nothing else can be sent', () => {
  const picker = quickPicker({ choices, picked: 'Teal', sent: true })
  assert.deepEqual(rows(picker).map(row => row.slice(2)), [[false, false, false], [true, false, false], [false, false, false]])
  assert.equal(picker.own.enabled, false)
})

test('until replies can be sent, no row can be picked', () => {
  const picker = quickPicker({ choices, ready: false })
  assert.deepEqual(picker.rows.map(row => row.enabled), [false, false, false])
  assert.equal(picker.own.enabled, false)
  assert.equal(quickKey(picker, { key: '1' }), null)
})

test('a pick whose answer never arrived offers only a retry of that same pick', () => {
  const picker = quickPicker({ choices, replay: 'Teal' })
  assert.deepEqual(rows(picker), [
    [1, 'Navy', false, false, false],
    [2, 'Teal', true, true, true],
    [3, 'Sky blue', false, false, false]
  ])
  assert.equal(picker.own.enabled, false)
  assert.deepEqual(quickKey(picker, { key: '2' }), { pick: 1 })
  assert.equal(quickKey(picker, { key: '1' }), null)
  assert.equal(quickKey(picker, { key: '4' }), null)
})

test('a pick that was refused keeps its mark and a retry, and another row can still be picked', () => {
  const picker = quickPicker({ choices, picked: 'Teal', failed: true })
  assert.deepEqual(rows(picker), [
    [1, 'Navy', false, true, false],
    [2, 'Teal', true, true, true],
    [3, 'Sky blue', false, true, false]
  ])
  assert.equal(picker.own.enabled, true)
})

test('"Type your own" opens the reply box in its row; a saved draft opens it too', () => {
  assert.equal(quickPicker({ choices, typing: true }).own.open, true)
  assert.equal(quickPicker({ choices, draft: 'Darker' }).own.open, true)
  assert.equal(quickPicker({ choices, draft: '  ' }).own.open, false)
  // The choices stay pickable above the open box.
  assert.deepEqual(quickKey(quickPicker({ choices, typing: true }), { key: '1' }), { pick: 0 })
})

test('a typed reply whose answer never arrived reopens the box and locks every choice', () => {
  const picker = quickPicker({ choices, replay: 'Darker please' })
  assert.equal(picker.own.open, true)
  assert.deepEqual(picker.rows.map(row => row.enabled), [false, false, false])
  assert.equal(quickKey(picker, { key: '1' }), null)
})
