import assert from 'node:assert/strict'
import { test } from 'node:test'

import { arrivals, groupCards, placesOf } from '../src/lib/cards.js'
import { canFold, DEFAULT_PREFERENCES, isCollapsed, isFolded, preferencesReducer, readPreferences } from '../src/lib/preferences.js'

const COLUMNS = ['To do', 'Ready for Agent', 'In progress', 'Needs you', 'Done']

test('a first visit, or a record that is not one, starts with Done open', () => {
  for (const stored of [null, undefined, 'folded', 1, [], ['doneFolded']]) assert.deepEqual(readPreferences(stored), DEFAULT_PREFERENCES)
  assert.deepEqual(readPreferences({ doneFolded: 'yes' }), DEFAULT_PREFERENCES)
})

test('a saved fold comes back as saved', () => {
  assert.deepEqual(readPreferences({ doneFolded: true }), { ...DEFAULT_PREFERENCES, doneFolded: true })
  assert.deepEqual(readPreferences({ doneFolded: false }), DEFAULT_PREFERENCES)
})

test('Done folds and unfolds', () => {
  const folded = preferencesReducer(DEFAULT_PREFERENCES, { type: 'fold', column: 'Done' })
  assert.equal(folded.doneFolded, true)
  assert.equal(isFolded(folded, 'Done'), true)
  const open = preferencesReducer(folded, { type: 'unfold', column: 'Done' })
  assert.equal(open.doneFolded, false)
  assert.equal(isFolded(open, 'Done'), false)
})

test('a fold that changes nothing returns the same record, so nothing is saved', () => {
  const folded = { doneFolded: true }
  assert.equal(preferencesReducer(folded, { type: 'fold', column: 'Done' }), folded)
  assert.equal(preferencesReducer(DEFAULT_PREFERENCES, { type: 'unfold', column: 'Done' }), DEFAULT_PREFERENCES)
  assert.equal(preferencesReducer(folded, { type: 'something-else' }), folded)
  assert.equal(preferencesReducer(folded, undefined), folded)
})

test('only Done folds: Needs you and every other column stay open whatever is asked', () => {
  assert.deepEqual(COLUMNS.filter(canFold), ['Done'])
  for (const column of COLUMNS.filter(name => name !== 'Done')) {
    assert.equal(preferencesReducer(DEFAULT_PREFERENCES, { type: 'fold', column }), DEFAULT_PREFERENCES, column)
    assert.equal(isFolded({ doneFolded: true }, column), false, column)
  }
})

test('a wide page shows the board and a narrow one the list; saved picks come back as saved, anything else reads as its default', () => {
  assert.deepEqual(DEFAULT_PREFERENCES.layouts, { wide: 'board', narrow: 'list' })
  assert.deepEqual(readPreferences({ layouts: { wide: 'list', narrow: 'board' } }).layouts, { wide: 'list', narrow: 'board' })
  assert.deepEqual(readPreferences({ layouts: { wide: 'list' } }).layouts, { wide: 'list', narrow: 'list' })
  for (const layout of ['grid', 'List', null, 3]) assert.deepEqual(readPreferences({ layouts: { wide: layout, narrow: layout } }).layouts, DEFAULT_PREFERENCES.layouts, String(layout))
  // A record saved before the switch existed keeps its fold and starts on the defaults.
  assert.deepEqual(readPreferences({ doneFolded: true }), { doneFolded: true, layouts: { wide: 'board', narrow: 'list' }, listCollapsed: ['Done'] })
})

test('the one pick saved before widths had their own becomes the wide pick; a narrow page still starts on the list', () => {
  assert.deepEqual(readPreferences({ layout: 'list' }).layouts, { wide: 'list', narrow: 'list' })
  assert.deepEqual(readPreferences({ layout: 'board' }).layouts, { wide: 'board', narrow: 'list' })
  assert.deepEqual(readPreferences({ layout: 'grid' }).layouts, DEFAULT_PREFERENCES.layouts)
  assert.equal('layout' in readPreferences({ layout: 'list' }), false)
  // Once saved with both, the old field is not read again.
  assert.deepEqual(readPreferences({ layout: 'list', layouts: { wide: 'board', narrow: 'board' } }).layouts, { wide: 'board', narrow: 'board' })
})

test('switching layouts saves the pick for that width; picking the shown one, an unknown one or no width saves nothing', () => {
  const list = preferencesReducer(DEFAULT_PREFERENCES, { type: 'layout', layout: 'list', width: 'wide' })
  assert.deepEqual(list.layouts, { wide: 'list', narrow: 'list' })
  assert.equal(list.doneFolded, DEFAULT_PREFERENCES.doneFolded)
  assert.deepEqual(preferencesReducer(list, { type: 'layout', layout: 'board', width: 'wide' }).layouts, { wide: 'board', narrow: 'list' })
  assert.deepEqual(preferencesReducer(list, { type: 'layout', layout: 'board', width: 'narrow' }).layouts, { wide: 'list', narrow: 'board' })
  assert.equal(preferencesReducer(list, { type: 'layout', layout: 'list', width: 'wide' }), list)
  assert.equal(preferencesReducer(list, { type: 'layout', layout: 'list', width: 'narrow' }), list)
  assert.equal(preferencesReducer(list, { type: 'layout', layout: 'grid', width: 'wide' }), list)
  assert.equal(preferencesReducer(list, { type: 'layout', layout: 'board' }), list)
  assert.equal(preferencesReducer(list, { type: 'layout', layout: 'board', width: 'tall' }), list)
})

test('in the list, Done starts collapsed and any section collapses and expands', () => {
  assert.equal(isCollapsed(DEFAULT_PREFERENCES, 'Done'), true)
  assert.equal(isCollapsed(undefined, 'Done'), true)
  for (const name of COLUMNS.filter(name => name !== 'Done')) assert.equal(isCollapsed(DEFAULT_PREFERENCES, name), false, name)
  const open = preferencesReducer(DEFAULT_PREFERENCES, { type: 'expand', section: 'Done' })
  assert.deepEqual(open.listCollapsed, [])
  assert.equal(isCollapsed(open, 'Done'), false)
  const shut = preferencesReducer(preferencesReducer(open, { type: 'collapse', section: 'Needs you' }), { type: 'collapse', section: 'To do' })
  // Saved in column order whatever order they were collapsed in, so equal records save the same.
  assert.deepEqual(shut.listCollapsed, ['To do', 'Needs you'])
  assert.equal(preferencesReducer(shut, { type: 'collapse', section: 'To do' }), shut)
  assert.equal(preferencesReducer(shut, { type: 'expand', section: 'Done' }), shut)
  assert.equal(preferencesReducer(shut, { type: 'collapse', section: 'Snoozed' }), shut)
})

test('an expanded Done stays expanded; a saved list of sections drops names that are not columns', () => {
  assert.deepEqual(readPreferences({ listCollapsed: [] }).listCollapsed, [])
  assert.deepEqual(readPreferences({ listCollapsed: ['Done', 'Nope', 'To do', 'Done', 7] }).listCollapsed, ['To do', 'Done'])
  assert.deepEqual(readPreferences({ listCollapsed: 'Done' }).listCollapsed, ['Done'])
})

test("the board's Done fold and the list's Done section never move each other", () => {
  const folded = preferencesReducer(DEFAULT_PREFERENCES, { type: 'fold', column: 'Done' })
  assert.equal(folded.listCollapsed, DEFAULT_PREFERENCES.listCollapsed)
  const open = preferencesReducer(folded, { type: 'expand', section: 'Done' })
  assert.equal(isFolded(open, 'Done'), true)
  assert.equal(isCollapsed(open, 'Done'), false)
})

test('a card moved into Done is an arrival; cards already there, new or newly shown are not', () => {
  const before = placesOf(
    groupCards(COLUMNS, [
      { id: 'essay', column: 'To do' },
      { id: 'draft', column: 'Needs you' },
      { id: 'milk', column: 'Done' }
    ])
  )
  const after = groupCards(COLUMNS, [
    { id: 'essay', column: 'Done' },
    { id: 'draft', column: 'Done' },
    { id: 'milk', column: 'Done' },
    { id: 'shown-by-a-filter', column: 'Done' }
  ])
  assert.deepEqual(arrivals(before, after, 'Done'), ['essay', 'draft'])
  assert.deepEqual(arrivals(placesOf(after), after, 'Done'), [])
  assert.deepEqual(arrivals(new Map(), after, 'Done'), [])
})

test('a card leaving Done (a reopen or a rollback) is no arrival', () => {
  const before = placesOf(groupCards(COLUMNS, [{ id: 'essay', column: 'Done' }]))
  assert.deepEqual(arrivals(before, groupCards(COLUMNS, [{ id: 'essay', column: 'To do' }]), 'Done'), [])
})
