import assert from 'node:assert/strict'
import { test } from 'node:test'

import { clearFilters, filterChips, removeFilter, showsClearAll } from '../src/lib/filter-chips.js'
import { DEFAULT_VIEW, isCustomized, toggleList } from '../src/lib/views.js'

const LISTS = [
  { id: 'work', title: 'Work' },
  { id: 'home', title: 'Home' },
  { id: 'errands', title: 'Errands' },
  { id: 'school', title: 'School' }
]
const view = patch => ({ ...DEFAULT_VIEW, ...patch })
const labels = chips => chips.map(chip => chip.label)

test('an unfiltered view and no search make no chips, so nothing renders', () => {
  assert.deepEqual(filterChips(DEFAULT_VIEW, LISTS, ''), [])
  assert.deepEqual(filterChips(DEFAULT_VIEW, LISTS, '   '), [], 'whitespace alone is no search')
  assert.equal(showsClearAll([]), false)
})

test('sort never makes a chip, and the Done window has its own toggle in Done', () => {
  for (const sort of ['due', 'priority', 'created', 'title']) assert.deepEqual(filterChips(view({ sort }), LISTS, ''), [])
  assert.deepEqual(filterChips(view({ done: 'all' }), LISTS, ''), [])
})

test('Owner and Repeats make a chip each when not All, named with the View panel’s words', () => {
  assert.deepEqual(labels(filterChips(view({ owner: 'human' }), LISTS, '')), ['Owner: You'])
  assert.deepEqual(labels(filterChips(view({ owner: 'agent' }), LISTS, '')), ['Owner: Agent'])
  assert.deepEqual(labels(filterChips(view({ repeats: 'recurring' }), LISTS, '')), ['Repeats: Repeating'])
  assert.deepEqual(labels(filterChips(view({ repeats: 'one_off' }), LISTS, '')), ['Repeats: One-off'])
})

test('a narrowed Lists selection is one chip: names for one or two lists, a count past two', () => {
  assert.deepEqual(labels(filterChips(view({ listIds: ['home'] }), LISTS, '')), ['List: Home'])
  assert.deepEqual(labels(filterChips(view({ listIds: ['home', 'work'] }), LISTS, '')), ['Lists: Work, Home'], 'in the lists’ own order')
  assert.deepEqual(labels(filterChips(view({ listIds: ['work', 'home', 'school'] }), LISTS, '')), ['Lists: 3'])
  assert.deepEqual(labels(filterChips(view({ listIds: [] }), LISTS, '')), ['Lists: None'], 'every list unticked')
})

test('the chips follow the View control: unticking a list in the panel makes the Lists chip', () => {
  const integrated = LISTS.map(list => list.id)
  const unticked = toggleList(null, 'school', integrated)
  assert.deepEqual(labels(filterChips(view({ listIds: unticked }), LISTS, '')), ['Lists: 3'])
  assert.deepEqual(filterChips(view({ listIds: toggleList(unticked, 'school', integrated) }), LISTS, ''), [], 'ticking it back is no filter')
})

test('a search makes a chip with the trimmed text, after the View’s chips', () => {
  const chips = filterChips(view({ owner: 'agent', repeats: 'one_off', listIds: ['work'] }), LISTS, '  poster ')
  assert.deepEqual(labels(chips), ['Owner: Agent', 'Repeats: One-off', 'List: Work', 'Search: poster'])
  assert.deepEqual(labels(filterChips(DEFAULT_VIEW, LISTS, 'poster')), ['Search: poster'], 'search alone')
})

test('every remove button is named for the filter it removes', () => {
  const chips = filterChips(view({ owner: 'agent', repeats: 'recurring', listIds: ['work', 'home'] }), LISTS, 'poster')
  assert.deepEqual(
    chips.map(chip => [chip.id, chip.remove]),
    [
      ['owner', 'Remove the Owner filter'],
      ['repeats', 'Remove the Repeats filter'],
      ['lists', 'Remove the Lists filter'],
      ['search', 'Clear the search']
    ]
  )
})

test('Clear all shows only with two or more chips', () => {
  assert.equal(showsClearAll(filterChips(view({ owner: 'agent' }), LISTS, '')), false)
  assert.equal(showsClearAll(filterChips(DEFAULT_VIEW, LISTS, 'poster')), false)
  assert.equal(showsClearAll(filterChips(view({ owner: 'agent' }), LISTS, 'poster')), true)
  assert.equal(showsClearAll(filterChips(view({ owner: 'agent', repeats: 'recurring' }), LISTS, '')), true)
})

test('removing a chip puts only its filter back to the default, and its chip goes', () => {
  const start = view({ owner: 'agent', repeats: 'recurring', listIds: ['work'], sort: 'due', done: 'all' })
  const cases = [
    ['owner', { owner: 'all' }],
    ['repeats', { repeats: 'all' }],
    ['lists', { listIds: null }]
  ]
  for (const [id, reset] of cases) {
    const next = removeFilter(start, id)
    assert.deepEqual(next, { ...start, ...reset }, id)
    assert.deepEqual(
      filterChips(next, LISTS, '').map(chip => chip.id),
      ['owner', 'repeats', 'lists'].filter(other => other !== id),
      `${id}: the other chips stay`
    )
  }
  assert.equal(removeFilter(start, 'search'), start, 'the search chip clears the search, not the view')
})

test('removing the last filter chip leaves the view uncustomized when sort is the default', () => {
  assert.equal(isCustomized(removeFilter(view({ owner: 'human' }), 'owner')), false)
  assert.deepEqual(filterChips(removeFilter(view({ listIds: ['home'] }), 'lists'), LISTS, ''), [])
})

test('Clear all resets every filter and keeps the sort and the Done window', () => {
  const start = view({ owner: 'human', repeats: 'one_off', listIds: ['home', 'errands'], sort: 'priority', done: 'all' })
  const cleared = clearFilters(start)
  assert.deepEqual(cleared, { owner: 'all', repeats: 'all', listIds: null, sort: 'priority', done: 'all' })
  assert.deepEqual(filterChips(cleared, LISTS, ''), [], 'with the search cleared too, no chip is left')
  assert.equal(isCustomized(cleared), true, 'the sort still marks the View as customized')
})
