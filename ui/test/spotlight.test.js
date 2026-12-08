import assert from 'node:assert/strict'
import { test } from 'node:test'

import { dimmed, spotlight } from '../src/lib/spotlight.js'

const lists = ['work', 'home', 'errands']

test('clicking a list spotlights it; clicking it again clears', () => {
  const on = spotlight(null, { type: 'toggle', listId: 'home', lists })
  assert.equal(on, 'home')
  assert.equal(spotlight(on, { type: 'toggle', listId: 'home', lists }), null)
})

test('clicking another list moves the spotlight there', () => {
  assert.equal(spotlight('home', { type: 'toggle', listId: 'work', lists }), 'work')
})

test('Esc clears the spotlight', () => {
  assert.equal(spotlight('home', { type: 'clear' }), null)
  assert.equal(spotlight(null, { type: 'clear' }), null)
})

test('a single selected list cannot be spotlit', () => {
  assert.equal(spotlight(null, { type: 'toggle', listId: 'work', lists: ['work'] }), null)
  assert.equal(spotlight(null, { type: 'toggle', listId: 'work', lists: [] }), null)
  assert.equal(spotlight(null, { type: 'toggle', listId: 'work' }), null)
})

test('a list that is not selected cannot be spotlit', () => {
  assert.equal(spotlight(null, { type: 'toggle', listId: 'someday', lists }), null)
  assert.equal(spotlight('home', { type: 'toggle', listId: 'someday', lists }), null)
  assert.equal(spotlight(null, { type: 'toggle', listId: null, lists }), null)
})

test('deselecting the spotlit list clears it', () => {
  assert.equal(spotlight('home', { type: 'lists', lists: ['work', 'errands'] }), null)
})

test('narrowing the board to one list clears the spotlight, even on that list', () => {
  assert.equal(spotlight('home', { type: 'lists', lists: ['home'] }), null)
  assert.equal(spotlight('home', { type: 'lists', lists: [] }), null)
})

test('the spotlight survives selection changes that keep its list and another', () => {
  assert.equal(spotlight('home', { type: 'lists', lists: ['home', 'someday'] }), 'home')
  assert.equal(spotlight(null, { type: 'lists', lists }), null)
})

test('every card outside the spotlit list dims, and none dims without a spotlight', () => {
  const card = list => ({ id: `${list}-1`, source: { calendarId: list } })
  assert.equal(dimmed(card('home'), 'home'), false)
  assert.equal(dimmed(card('work'), 'home'), true)
  assert.equal(dimmed({ id: 'x', source: {} }, 'home'), true)
  assert.equal(dimmed(card('work'), null), false)
  assert.equal(dimmed(card('work'), undefined), false)
})
