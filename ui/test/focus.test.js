import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'

import { BOARD_FOCUS, boardTabStop, dialogReturn, focusLeftBehind, layoutLanding, layoutStop, refocus } from '../src/lib/focus.js'

const page = notice => new JSDOM(`<body><div class="rk-page">
  <header><button class="rk-lists-trigger">Home, Work</button><button aria-label="Refresh">R</button></header>
  ${notice ? `<div class="rk-notice"><div class="rk-notice-actions"><button>Open Privacy Settings</button><button ${notice === 'checking' ? 'disabled' : ''}>Check again</button></div></div>` : ''}
  <div class="rk-card" data-rk-card="" tabindex="0">Prepare slides</div>
</div></body>`).window.document

test('after Check again, focus goes to what is on screen instead of the page', () => {
  // Access is back: the notice is gone, so the header's Refresh takes focus.
  let doc = page(null)
  assert.equal(doc.activeElement, doc.body)
  assert.equal(refocus(doc, BOARD_FOCUS), true)
  assert.equal(doc.activeElement.getAttribute('aria-label'), 'Refresh')

  // Still denied: back on the notice's own Check again, not Open Privacy Settings.
  doc = page('denied')
  refocus(doc, BOARD_FOCUS)
  assert.equal(doc.activeElement.textContent, 'Check again')

  // A disabled control is skipped.
  doc = page('checking')
  doc.querySelector('[aria-label="Refresh"]').disabled = true
  refocus(doc, BOARD_FOCUS)
  assert.equal(doc.activeElement.className, 'rk-lists-trigger')
})

test('the pressed button gets focus back once it is enabled again', () => {
  const doc = page(null)
  const refresh = doc.querySelector('[aria-label="Refresh"]')
  assert.equal(refresh.isConnected, true)
  refocus(doc, [refresh, ...BOARD_FOCUS])
  assert.equal(doc.activeElement, refresh)
  // One that went away is skipped for what is there now.
  const gone = doc.createElement('button')
  doc.body.focus()
  refresh.blur()
  refocus(doc, [gone, '.rk-page .rk-card'])
  assert.equal(doc.activeElement.className, 'rk-card')
})

test('focus someone already placed is left alone', () => {
  const doc = page('denied')
  const card = doc.querySelector('.rk-card')
  card.focus()
  assert.equal(refocus(doc, BOARD_FOCUS), false)
  assert.equal(doc.activeElement, card)
})

test('a dialog that reports its close late does not take focus from a control pressed since', () => {
  const doc = page('denied')
  const dialog = doc.createElement('div')
  dialog.innerHTML = '<button>Cancel</button>'
  doc.body.append(dialog)
  const cancel = dialog.querySelector('button')
  cancel.focus()
  assert.equal(focusLeftBehind({ target: dialog }, doc), true, 'focus still in the closing form')
  dialog.remove()
  assert.equal(focusLeftBehind({ target: dialog }, doc), true, 'focus went with it')
  const check = [...doc.querySelectorAll('button')].find(button => button.textContent === 'Check again')
  check.focus()
  assert.equal(focusLeftBehind({ target: dialog }, doc), false, 'Check again keeps it')
})

// The list's Needs you section with a card snoozed out of it (the board's column is the same
// shape): rows, then the Snoozed group with one row per snoozed card.
const snoozedList = () => new JSDOM(`<body><div class="rk-list">
  <section data-rk-column="Needs you">
    <button class="rk-list-head">Needs you</button>
    <div class="rk-list-rows">
      <button class="rk-row" data-card-id="gym" data-rk-card="">Book the gym slot</button>
      <div class="rk-snoozed">
        <button class="rk-snoozed-toggle">Snoozed</button>
        <ul class="rk-snoozed-list">
          <li><button class="rk-snoozed-title" data-snoozed-id="bake">Plan the bake sale</button><button>Wake</button></li>
          <li><button class="rk-snoozed-title" data-snoozed-id="it's &quot;plants&quot;">Water the plants</button><button>Wake</button></li>
        </ul>
      </div>
    </div>
  </section>
  <section data-rk-column="Done" data-collapsed=""><button class="rk-list-head" data-rk-rail="">Done</button></section>
</div></body>`).window.document

test("closing a snoozed card's dialog puts focus back on its row in the Snoozed group", () => {
  const doc = snoozedList()
  const entry = id => doc.querySelector(`[data-snoozed-id="${id}"]`)
  // Opened from the Snoozed group: back on the row that opened it, not another row or the group.
  assert.equal(dialogReturn(doc, { card: 'bake', column: 'Needs you' }), entry('bake'))
  assert.equal(dialogReturn(doc, { card: 'it\'s "plants"', column: 'Needs you' }).textContent, 'Water the plants')
  // Snoozed from its dialog: focus follows it to the group, as from the card's clock.
  assert.equal(dialogReturn(doc, { card: 'bake', column: 'Needs you', snoozed: true }).className, 'rk-snoozed-toggle')
  // A card with a row of its own gets it back, snoozed or not.
  assert.equal(dialogReturn(doc, { card: 'gym', column: 'Needs you' }).textContent, 'Book the gym slot')
  // Accepted into a collapsed section: its header. Gone with nothing to stand for it: the first card.
  assert.equal(dialogReturn(doc, { card: 'shop', column: 'Done' }).textContent, 'Done')
  assert.equal(dialogReturn(doc, { card: 'shop', column: 'To do' }).textContent, 'Book the gym slot')
})

test('the board Tab stop stays on a card with a tile when the last focused one went into folded Done', () => {
  const groups = [
    { name: 'To do', cards: [{ id: 'a' }, { id: 'b' }] },
    { name: 'Done', cards: [{ id: 'c' }] }
  ]
  const doneFolded = name => name === 'Done'
  assert.equal(boardTabStop(groups, 'b'), 'b')
  assert.equal(boardTabStop(groups, 'c'), 'c')
  assert.equal(boardTabStop(groups, 'c', doneFolded), 'a')
  assert.equal(boardTabStop([{ name: 'Done', cards: [{ id: 'c' }] }], 'c', doneFolded), undefined)
})

// The board and the list as the page shows them: each reminder carries its id, each column its name.
const boardPage = ({ doneFolded = false } = {}) =>
  new JSDOM(`<body><div class="rk-page" tabindex="-1"><input aria-label="Find reminders">
  <div class="rk-board">
    <section data-rk-column="To do"><header><span>To do</span></header>
      <button data-rk-card="" data-card-id="essay" tabindex="0">Essay</button><button data-rk-card="" data-card-id="slides" tabindex="-1">Slides</button></section>
    <section data-rk-column="Needs you"><header><span>Needs you</span></header></section>
    ${doneFolded ? '<section data-rk-column="Done" data-folded=""><button data-rk-rail="">Done</button></section>' : '<section data-rk-column="Done"><header><button class="rk-fold">Fold Done</button></header><button data-rk-card="" data-card-id="milk" tabindex="-1">Milk</button></section>'}
  </div></div></body>`).window.document
const listPage = ({ doneCollapsed = true } = {}) =>
  new JSDOM(`<body><div class="rk-page" tabindex="-1"><input aria-label="Find reminders">
  <div class="rk-list">
    <section data-rk-column="Needs you"><button class="rk-list-head">Needs you</button></section>
    <section data-rk-column="To do"><button class="rk-list-head">To do</button>
      <button data-rk-card="" data-card-id="essay" tabindex="0">Essay</button><button data-rk-card="" data-card-id="slides" tabindex="-1">Slides</button></section>
    <section data-rk-column="Done">${doneCollapsed ? '<button class="rk-list-head" data-rk-rail="">Done</button>' : '<button class="rk-list-head">Done</button><button data-rk-card="" data-card-id="milk" tabindex="-1">Milk</button>'}</section>
  </div></div></body>`).window.document

// What the page does when a resize swaps the layout: note the stop, swap, land it.
const swap = (from, select, to) => {
  const stop = layoutStop(select(from))
  const page = to.querySelector('.rk-page')
  refocus(to, stop ? layoutLanding(page, stop) : [])
  return to.activeElement
}

test('a reminder focused when the layout swaps is focused in the other layout', () => {
  const slides = doc => doc.querySelector('[data-card-id="slides"]')
  assert.deepEqual(layoutStop(slides(boardPage())), { card: 'slides', column: 'To do' })
  assert.equal(swap(boardPage(), slides, listPage()).getAttribute('data-card-id'), 'slides')
  assert.equal(swap(listPage(), slides, boardPage()).getAttribute('data-card-id'), 'slides')
})

test('a reminder with no row or card in the other layout lands on what stands for its column', () => {
  const milk = doc => doc.querySelector('[data-card-id="milk"]')
  // Done collapsed in the list: its header.
  assert.equal(swap(boardPage(), milk, listPage()).textContent, 'Done')
  // Done folded on the board: its rail.
  assert.equal(swap(listPage({ doneCollapsed: false }), milk, boardPage({ doneFolded: true })).hasAttribute('data-rk-rail'), true)
  // The folded rail goes to the collapsed header, and back.
  const rail = doc => doc.querySelector('[data-rk-rail]')
  assert.equal(swap(boardPage({ doneFolded: true }), rail, listPage()).textContent, 'Done')
  assert.equal(swap(listPage(), rail, boardPage({ doneFolded: true })).hasAttribute('data-rk-rail'), true)
  // Fold Done goes to Done's header in the list; a list header has no counterpart on an open board,
  // so the page takes focus and keeps the keys.
  const fold = doc => doc.querySelector('.rk-fold')
  assert.equal(swap(boardPage(), fold, listPage({ doneCollapsed: false })).textContent, 'Done')
  assert.equal(swap(listPage(), doc => doc.querySelector('[data-rk-column="Needs you"] .rk-list-head'), boardPage()).className, 'rk-page')
})

test('focus outside the board and the list is no stop: the swap leaves it where it is', () => {
  const doc = boardPage()
  const search = doc.querySelector('input')
  assert.equal(layoutStop(search), null)
  assert.equal(layoutStop(doc.body), null)
  assert.equal(layoutStop(null), null)
  search.focus()
  assert.equal(refocus(doc, layoutLanding(doc.querySelector('.rk-page'), { card: 'essay', column: 'To do' })), false)
  assert.equal(doc.activeElement, search)
})
