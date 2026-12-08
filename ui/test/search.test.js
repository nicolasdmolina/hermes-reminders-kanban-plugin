import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { JSDOM } from 'jsdom'

import { setTitleLabels } from '../src/lib/cards.js'
import { focusesSearch, isSearching, overlayOpen, searchColumns, titleMatches } from '../src/lib/search.js'

const card = (id, title) => ({ id, source: { title } })
const groups = () => [
  { name: 'To do', cards: [card('poster', 'Print the science fair poster'), card('milk', 'Buy milk')] },
  { name: 'Ready for Agent', cards: [card('ready', '[Agent · Ready] Draft the poster blurb')] },
  { name: 'In progress', cards: [] },
  { name: 'Needs you', cards: [card('essay', '[Agent] Review the essay outline'), card('agenda', '[Agent] Answer about the agenda'), card('posterq', '[Agent] Which poster size?')] },
  { name: 'Done', cards: [card('done', 'Posted the flyer')] }
]
const ids = result => Object.fromEntries(result.groups.map(group => [group.name, group.cards.map(entry => entry.id)]))
const hidden = result => Object.fromEntries(result.groups.map(group => [group.name, group.hidden]))

afterEach(() => setTitleLabels(null))

test('typing narrows every column to cards whose visible title contains the text, ignoring case', () => {
  const result = searchColumns(groups(), 'POSTER')
  assert.deepEqual(ids(result), {
    'To do': ['poster'],
    'Ready for Agent': ['ready'],
    'In progress': [],
    'Needs you': ['posterq'],
    Done: []
  })
  assert.deepEqual(hidden(result), { 'To do': 1, 'Ready for Agent': 0, 'In progress': 0, 'Needs you': 2, Done: 1 })
})

test('the text matches anywhere in the title, and display order is kept', () => {
  assert.deepEqual(ids(searchColumns(groups(), 'the'))['Needs you'], ['essay', 'agenda'])
  assert.deepEqual(ids(searchColumns(groups(), 'ilk'))['To do'], ['milk'])
})

test('a title label is not searchable text', () => {
  const result = searchColumns(groups(), 'agent')
  assert.deepEqual(ids(result)['Ready for Agent'], [])
  assert.deepEqual(ids(result)['Needs you'], [])
  assert.equal(titleMatches(card('x', '[Agent · Ready] Draft'), 'ready'), false)
  assert.equal(titleMatches(card('x', '[Agent · Ready] Draft'), 'draft'), true)
})

test("the board's own title labels are stripped too", () => {
  setTitleLabels({ agent: '[Bot]', ready: '[Bot go]' })
  assert.equal(titleMatches(card('x', '[Bot go] Plan the trip'), 'go'), false)
  assert.equal(titleMatches(card('x', '[Bot] Plan the trip'), 'bot'), false)
  assert.equal(titleMatches(card('x', '[Bot] Plan the trip'), 'trip'), true)
})

test('a card with no title matches what the board shows for it', () => {
  assert.equal(titleMatches(card('x', ''), 'untitled'), true)
  assert.equal(titleMatches({ id: 'x' }, 'untitled'), true)
})

test('hiddenAttention counts the Needs you cards the search hid', () => {
  assert.equal(searchColumns(groups(), 'poster').hiddenAttention, 2)
  assert.equal(searchColumns(groups(), 'milk').hiddenAttention, 3)
  assert.equal(searchColumns(groups(), 'essay').hiddenAttention, 2)
  assert.equal(searchColumns(groups(), 'outline agenda').hiddenAttention, 3)
})

test('no search returns every column as it was', () => {
  for (const text of ['', '   ', null, undefined]) {
    const result = searchColumns(groups(), text)
    assert.deepEqual(ids(result), ids({ groups: groups() }))
    assert.equal(result.hiddenAttention, 0)
    assert.equal(isSearching(text), false)
  }
})

test('leading and trailing spaces are ignored, inner ones are kept', () => {
  assert.equal(isSearching('  milk '), true)
  assert.deepEqual(ids(searchColumns(groups(), '  buy milk '))['To do'], ['milk'])
  assert.deepEqual(ids(searchColumns(groups(), 'buymilk'))['To do'], [])
})

test('search runs only on the columns it is given, so it combines with View filters', () => {
  // The View already hid "milk" (an owner filter, say): search can only narrow what is left.
  const viewed = groups().map(group => (group.name === 'To do' ? { ...group, cards: group.cards.filter(entry => entry.id !== 'milk') } : group))
  assert.deepEqual(ids(searchColumns(viewed, 'milk'))['To do'], [])
  assert.equal(searchColumns(viewed, 'milk').groups[0].hidden, 1)
})

test('a board without columns has nothing to hide', () => {
  assert.deepEqual(searchColumns(undefined, 'poster'), { groups: [], hiddenAttention: 0 })
  assert.equal(searchColumns([{ name: 'To do', cards: [] }], 'poster').hiddenAttention, 0)
})

const press = (key, target = { tagName: 'BUTTON' }, flags = {}) => ({ key, target, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...flags })

test('/ focuses the search box from the board', () => {
  assert.equal(focusesSearch(press('/')), true)
  assert.equal(focusesSearch(press('/', { tagName: 'BODY' })), true)
  // Some layouts type / with Shift.
  assert.equal(focusesSearch(press('/', { tagName: 'BUTTON' }, { shiftKey: true })), true)
})

test('typing / inside a text field types a slash', () => {
  assert.equal(focusesSearch(press('/', { tagName: 'INPUT' })), false)
  assert.equal(focusesSearch(press('/', { tagName: 'TEXTAREA' })), false)
  assert.equal(focusesSearch(press('/', { tagName: 'SELECT' })), false)
  assert.equal(focusesSearch(press('/', { tagName: 'DIV', isContentEditable: true })), false)
})

test('/ with a modifier, mid-composition or already handled is left alone', () => {
  assert.equal(focusesSearch(press('/', undefined, { metaKey: true })), false)
  assert.equal(focusesSearch(press('/', undefined, { ctrlKey: true })), false)
  assert.equal(focusesSearch(press('/', undefined, { altKey: true })), false)
  assert.equal(focusesSearch(press('/', undefined, { isComposing: true })), false)
  assert.equal(focusesSearch(press('/', undefined, { defaultPrevented: true })), false)
  assert.equal(focusesSearch(press('?')), false)
  assert.equal(focusesSearch(press('s')), false)
  assert.equal(focusesSearch(undefined), false)
})

const screen = html => new JSDOM(`<body><div class="rk-page"><button aria-label="Refresh">R</button></div>${html}</body>`).window.document

test('an open dialog, menu or popover keeps / from the search box', () => {
  assert.equal(overlayOpen(screen('<div role="dialog">Task details</div>')), true)
  assert.equal(overlayOpen(screen('<div role="alertdialog">Discard?</div>')), true)
  assert.equal(overlayOpen(screen('<div data-radix-popper-content-wrapper><div role="menu">Snooze</div></div>')), true)
  assert.equal(overlayOpen(screen('<div data-radix-popper-content-wrapper><div role="listbox">Lists</div></div>')), true)
  assert.equal(overlayOpen(screen('<div data-radix-popper-content-wrapper><div>Hover card</div></div>')), true)
})

test('a tooltip under the pointer does not keep / from the search box', () => {
  assert.equal(overlayOpen(screen('')), false)
  assert.equal(overlayOpen(screen('<div data-radix-popper-content-wrapper><div role="tooltip">Refresh</div></div>')), false)
  assert.equal(overlayOpen(screen('<div data-radix-popper-content-wrapper><div class="bubble">Refresh<span role="tooltip">Refresh</span></div></div>')), false)
})
