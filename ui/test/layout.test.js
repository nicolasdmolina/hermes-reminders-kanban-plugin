import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { cardMeta } from '../src/lib/card-meta.js'
import { COLUMNS, groupCards } from '../src/lib/cards.js'
import {
  BOARD_GAP,
  BOARD_INSET,
  BOARD_LANE,
  columnCount,
  DEFAULT_LAYOUTS,
  LAYOUT_OPTIONS,
  LAYOUTS,
  listSections,
  NARROW_BAND,
  NARROW_WIDTH,
  rowsClass,
  shownLayout,
  STACKED_ROWS_WIDTH,
  widthClass,
  WIDTHS
} from '../src/lib/layout.js'
import { DEFAULT_PREFERENCES, preferencesReducer, readPreferences } from '../src/lib/preferences.js'
import { arrangeBoard } from '../src/lib/views.js'
import { searchColumns } from '../src/lib/search.js'

test('a wide page shows the board and a narrow one the list until the switch is used, and the switch offers exactly the layouts there are', () => {
  assert.deepEqual(DEFAULT_LAYOUTS, { wide: 'board', narrow: 'list' })
  assert.deepEqual(LAYOUTS, ['board', 'list'])
  assert.deepEqual(WIDTHS, ['wide', 'narrow'])
  assert.deepEqual(
    LAYOUT_OPTIONS.map(option => option.label),
    ['Board', 'List']
  )
  assert.equal(shownLayout(undefined), 'board')
  assert.equal(shownLayout(undefined, 'narrow'), 'list')
  assert.equal(shownLayout(DEFAULT_PREFERENCES, 'wide'), 'board')
  assert.equal(shownLayout(DEFAULT_PREFERENCES, 'narrow'), 'list')
  // Before the page is measured it counts as wide.
  assert.equal(shownLayout(DEFAULT_PREFERENCES, null), 'board')
  assert.equal(shownLayout({ layouts: { wide: 'grid', narrow: 'grid' } }, 'wide'), 'board')
  assert.equal(shownLayout({ layouts: { wide: 'grid', narrow: 'grid' } }, 'narrow'), 'list')
})

// The class a page lands in from each side of the breakpoint: fresh (not measured yet), coming from
// wide, coming from narrow.
const BELOW = NARROW_WIDTH - 0.05
const ABOVE = NARROW_WIDTH + 0.05

test('a page narrower than the breakpoint is narrow, and one at it or wider is wide', () => {
  for (const previous of [null, 'wide']) {
    assert.equal(widthClass(BELOW, previous), 'narrow', `just below, from ${previous}`)
    assert.equal(widthClass(NARROW_WIDTH, previous), 'wide', `at, from ${previous}`)
    assert.equal(widthClass(ABOVE, previous), 'wide', `just above, from ${previous}`)
  }
  assert.equal(widthClass(20, null), 'narrow')
  assert.equal(widthClass(90, null), 'wide')
})

test('a narrow page stays narrow until it clears the band above the breakpoint, so resting on it does not flicker', () => {
  assert.ok(NARROW_BAND > 0)
  assert.equal(widthClass(BELOW, 'narrow'), 'narrow')
  assert.equal(widthClass(NARROW_WIDTH, 'narrow'), 'narrow')
  assert.equal(widthClass(ABOVE, 'narrow'), 'narrow')
  assert.equal(widthClass(NARROW_WIDTH + NARROW_BAND - 0.05, 'narrow'), 'narrow')
  assert.equal(widthClass(NARROW_WIDTH + NARROW_BAND, 'narrow'), 'wide')
  // A page jittering a pixel either side of the breakpoint settles once and stays.
  let width = null
  for (const rem of [ABOVE, BELOW, ABOVE, BELOW, NARROW_WIDTH, ABOVE]) width = widthClass(rem, width)
  assert.equal(width, 'narrow')
  for (const rem of [NARROW_WIDTH + NARROW_BAND, ABOVE, NARROW_WIDTH, ABOVE]) width = widthClass(rem, width)
  assert.equal(width, 'wide')
})

test('a page with no width (hidden) keeps its class; the breakpoint and band are parameters', () => {
  for (const previous of ['wide', 'narrow']) for (const width of [0, -1, NaN, undefined]) assert.equal(widthClass(width, previous), previous)
  assert.equal(widthClass(0, null), 'wide')
  assert.equal(widthClass(50, null, { narrow: 60 }), 'narrow')
  assert.equal(widthClass(61, 'narrow', { narrow: 60, band: 2 }), 'narrow')
  assert.equal(widthClass(62, 'narrow', { narrow: 60, band: 2 }), 'wide')
})

const css = file => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const rule = (sheet, selector) => sheet.match(new RegExp(`^${selector.replace(/[.[\]()'>]/g, '\\$&')} \\{([^}]*)\\}`, 'm'))?.[1] ?? ''
const value = (body, property) => body.match(new RegExp(`(?:^|\\s)${property}: ([^;]+);`))?.[1]

test('the breakpoint is the board at its narrowest, so a wide page never cuts a column off', () => {
  const board = css('board/board.css')
  assert.equal(value(rule(board, '.rk-column'), 'min-width'), `${BOARD_LANE}rem`)
  assert.equal(value(rule(board, '.rk-board'), 'gap'), `${BOARD_GAP}rem`)
  assert.equal(value(rule(board, '.rk-board'), 'padding').split(' ')[1], `${BOARD_INSET}rem`)
  assert.equal(NARROW_WIDTH, COLUMNS.length * BOARD_LANE + (COLUMNS.length - 1) * BOARD_GAP + 2 * BOARD_INSET)
  // Hermes's sidebar turns into a pop-over below a 640px window, so the page widens by itself there.
  for (const px of [480, 576, 600, 632, 640, 700, 900, 991]) for (const previous of [null, 'wide', 'narrow']) assert.equal(widthClass(px / 16, previous), 'narrow', `${px}px from ${previous}`)
  assert.equal(widthClass(992 / 16, 'wide'), 'wide')
  assert.equal(widthClass(992 / 16, 'narrow'), 'narrow')
  assert.equal(widthClass(1016 / 16, 'narrow'), 'wide')
})

test('a 1280px window with the Hermes sidebar docked shows the board, narrowed to it or widened to it (ticket 218)', () => {
  // Hermes's docked sidebar and the window chrome take 260px of the window (measured in ticket 218).
  const page = (1280 - 260) / 16
  for (const previous of [null, 'wide', 'narrow']) assert.equal(widthClass(page, previous), 'wide', `from ${previous}`)
})

test('a narrow board shows as many whole columns as fit beside the folded Done rail, never narrower than on the wide board', () => {
  const board = css('board/board.css')
  const steps = [...board.matchAll(/@container rk-page \(min-width: ([\d.]+)rem\) \{\s*\.rk-page\[data-width='narrow'\] \.rk-board \{\s*--rk-lanes: (\d+);/g)].map(m => [Number(m[1]), Number(m[2])])
  assert.deepEqual(steps.map(([, lanes]) => lanes), [2, 3, 4])
  const aside = value(rule(board, ".rk-page[data-width='narrow'] .rk-board:has(> .rk-column[data-folded])"), '--rk-aside')
  assert.equal(aside, '5.75rem')
  for (const [at, lanes] of steps) assert.equal(at, lanes * (BOARD_LANE + BOARD_GAP) - BOARD_GAP + parseFloat(aside), `${lanes} lanes from ${at}rem`)
  assert.ok(steps.at(-1)[0] < NARROW_WIDTH)
})

test('list rows stack below their own breakpoint and stay stacked across its band, so a page resting on it does not rearrange them', () => {
  assert.equal(rowsClass(STACKED_ROWS_WIDTH - 0.05, null), 'stacked')
  assert.equal(rowsClass(STACKED_ROWS_WIDTH, null), 'inline')
  assert.equal(rowsClass(STACKED_ROWS_WIDTH, 'inline'), 'inline')
  assert.equal(rowsClass(STACKED_ROWS_WIDTH, 'stacked'), 'stacked')
  assert.equal(rowsClass(STACKED_ROWS_WIDTH + NARROW_BAND - 0.05, 'stacked'), 'stacked')
  assert.equal(rowsClass(STACKED_ROWS_WIDTH + NARROW_BAND, 'stacked'), 'inline')
  for (const previous of ['inline', 'stacked']) for (const width of [0, NaN, undefined]) assert.equal(rowsClass(width, previous), previous)
  assert.equal(rowsClass(0, null), 'inline')
  // A page wobbling a pixel either side of each edge: down once, up once.
  let rows = 'inline'
  let changes = 0
  for (const px of [577, 575, 577, 575, 576, 577, 575, 599, 598, 600, 599, 600]) {
    const next = rowsClass(px / 16, rows)
    if (next !== rows) changes++
    rows = next
  }
  assert.equal(changes, 2)
  // Away from the layout switch, and list.css follows the class rather than a query with no band.
  assert.ok(STACKED_ROWS_WIDTH + NARROW_BAND < NARROW_WIDTH)
  const list = css('list/list.css')
  assert.ok(!/@container rk-page/.test(list))
  assert.match(rule(list, ".rk-page[data-rows='stacked'] .rk-row"), /'glyph title list'/)
})

test('every pair of picks shows the right layout at, just below and just above the breakpoint, from either side', () => {
  for (const wide of LAYOUTS) {
    for (const narrow of LAYOUTS) {
      const preferences = readPreferences({ layouts: { wide, narrow } })
      for (const previous of [null, 'wide', 'narrow']) {
        const at = (rem, expected) => assert.equal(shownLayout(preferences, widthClass(rem, previous)), expected, `${wide}/${narrow} at ${rem}rem from ${previous}`)
        at(BELOW, narrow)
        at(NARROW_WIDTH, previous === 'narrow' ? narrow : wide)
        at(ABOVE, previous === 'narrow' ? narrow : wide)
        at(NARROW_WIDTH + NARROW_BAND, wide)
      }
    }
  }
})

test('the switch sets the pick for the width on screen only: the other width keeps its own', () => {
  const narrowBoard = preferencesReducer(DEFAULT_PREFERENCES, { type: 'layout', layout: 'board', width: 'narrow' })
  assert.equal(shownLayout(narrowBoard, 'narrow'), 'board')
  assert.equal(shownLayout(narrowBoard, 'wide'), 'board')
  const wideList = preferencesReducer(DEFAULT_PREFERENCES, { type: 'layout', layout: 'list', width: 'wide' })
  assert.equal(shownLayout(wideList, 'wide'), 'list')
  assert.equal(shownLayout(wideList, 'narrow'), 'list')
  // Board picked in a narrow window, then the window widened and List picked there: both stick.
  const both = preferencesReducer(narrowBoard, { type: 'layout', layout: 'list', width: 'wide' })
  assert.deepEqual(both.layouts, { wide: 'list', narrow: 'board' })
})

const card = (id, column, extra = {}) => ({ id, column, source: { title: id }, ...extra })
const board = groupCards(COLUMNS, [
  card('essay', 'To do'),
  card('slides', 'To do'),
  card('draft', 'Ready for Agent'),
  card('build', 'In progress'),
  card('answer', 'Needs you'),
  card('milk', 'Done')
])

test('the list has the board columns as sections, Needs you first and Done last, with the same cards in the same order', () => {
  const sections = listSections(board)
  assert.deepEqual(
    sections.map(group => group.name),
    ['Needs you', 'In progress', 'Ready for Agent', 'To do', 'Done']
  )
  // The same column objects: nothing re-sorted or re-filtered on the way.
  for (const group of board) assert.equal(sections.find(section => section.name === group.name), group)
  assert.deepEqual(
    sections.find(group => group.name === 'To do').cards.map(c => c.id),
    ['essay', 'slides']
  )
  assert.equal(listSections(board).length, board.length)
  assert.deepEqual(listSections(null), [])
})

test('a column the list order does not name keeps its place after the named ones', () => {
  const groups = [{ name: 'Snoozed', cards: [] }, ...board, { name: 'Later', cards: [] }]
  assert.deepEqual(
    listSections(groups).map(group => group.name),
    ['Needs you', 'In progress', 'Ready for Agent', 'To do', 'Done', 'Snoozed', 'Later']
  )
})

test('both layouts count a column the same way: Needs you every waiting card, Done its whole window', () => {
  const arranged = {
    groups: board,
    done: { total: 9, hidden: 8, all: false },
    needsYou: { total: 3, hidden: 2, reveal: null }
  }
  const named = name => board.find(group => group.name === name)
  assert.equal(columnCount(named('Needs you'), arranged), 3)
  assert.equal(columnCount(named('Done'), arranged), 9)
  assert.equal(columnCount(named('To do'), arranged), 2)
  // Before the View answers: what the reminders read shows.
  assert.equal(columnCount(named('Done'), null), 1)
  assert.equal(columnCount(named('Needs you'), null), 1)
})

test('while searching, Done counts its matches and Needs you still counts every waiting card', () => {
  const arranged = { groups: board, done: { total: 9, hidden: 8, all: false }, needsYou: { total: 1, hidden: 0, reveal: null } }
  const { groups } = searchColumns(board, 'zzz')
  const named = name => groups.find(group => group.name === name)
  assert.equal(columnCount(named('Done'), arranged, true), 0)
  assert.equal(columnCount(named('Needs you'), arranged, true), 1)
  assert.equal(columnCount(named('Needs you'), null, true), 1)
  // The list orders the searched columns like any others.
  assert.equal(listSections(groups)[0], named('Needs you'))
})

test('a row and a card say the same about a reminder', () => {
  const now = new Date(2026, 11, 2, 12)
  assert.deepEqual(cardMeta(card('milk', 'Done', { source: { title: 'milk', completed: true, completedAt: '2026-12-02T09:00:00' } }), now), {
    done: true,
    agent: false,
    running: false,
    status: null,
    due: null,
    completed: 'Today',
    doneOccurrence: null,
    waiting: null
  })
  // A stopped task the person started is plain work in progress: its link copy, no "Stopped".
  const stopped = card('build', 'In progress', { owner: 'agent', agent: { status: 'stopped', tone: 'muted' }, linkCopy: { status: 'linked', label: 'Linked' } })
  assert.deepEqual(cardMeta(stopped, now).status, stopped.linkCopy)
  // A stopped task left in Done without being completed is not done.
  assert.equal(cardMeta(card('x', 'Done', { agent: { status: 'stopped' } }), now).done, false)
  const running = card('run', 'In progress', { owner: 'agent', agent: { status: 'running', tone: 'running' } })
  assert.equal(cardMeta(running, now).running, true)
  assert.equal(cardMeta({ ...running, agent: { ...running.agent, waiting: true } }, now).running, false)
  const due = cardMeta(card('pay', 'To do', { source: { title: 'pay', due: { year: 2026, month: 12, day: 1 } } }), now).due
  assert.deepEqual(due, { text: 'Yesterday', overdue: true })
})

test('a Needs you row and its card say what it waits on and since when, and nothing else does', () => {
  const now = new Date(2026, 11, 2, 12)
  const since = Date.UTC(2026, 11, 2, 16, 30)
  const asks = { status: 'needs_input', action: 'reply', waitingText: 'Which blue?', waitingSince: since }
  const asking = card('fence', 'Needs you', { owner: 'agent', agent: asks })
  assert.deepEqual(cardMeta(asking, now).waiting, { text: 'Which blue?', since })
  // A wait with no recorded start or no line still marks the card as waiting: each shows what it has.
  assert.deepEqual(cardMeta(card('old', 'Needs you', { owner: 'agent', agent: { status: 'paused' } }), now).waiting, { text: null, since: null })
  // Outside Needs you, a leftover line or start never shows.
  for (const column of ['To do', 'Ready for Agent', 'In progress', 'Done']) {
    assert.equal(cardMeta(card('fence', column, { owner: 'agent', agent: asks }), now).waiting, null, column)
  }
  assert.equal(cardMeta(card('milk', 'Needs you'), now).waiting, null)
})

test('the View answer the board arranges is what the list lays out, order and counts included', () => {
  const cards = board.flatMap(group => group.cards)
  const response = { order: ['slides', 'essay', 'milk', 'answer', 'build', 'draft'], done: { hidden: 4, window: { mode: 'recent' } }, attention: { hidden: ['other'] } }
  const arranged = arrangeBoard(COLUMNS, cards, { response, sent: cards.map(c => c.id) })
  const sections = listSections(arranged.groups)
  assert.deepEqual(
    sections.find(group => group.name === 'To do').cards.map(c => c.id),
    ['slides', 'essay']
  )
  assert.deepEqual(
    sections.map(group => columnCount(group, arranged)),
    [2, 1, 1, 2, 5]
  )
})
